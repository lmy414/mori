import assert from 'node:assert/strict';
import test from 'node:test';
import '../scripts/build-browser-programs.mjs';

const { createBrowserPrograms } = await import('../lib/browser-use/programs.js');

function fixture(t) {
  const programs = createBrowserPrograms();
  t.after(() => programs.clear());
  return (code, options = {}) => programs.run({ sessionId: 'test', input: { code }, ...options });
}

const success = value => ({ result: { ok: true, value } });
const denied = code => ({ result: { ok: false, error: { code, message: 'Denied by host' } } });

test('executes guest branches and page calls in order and revives a locator in a new Worker', async t => {
  const run = fixture(t);
  const calls = [];
  // A provider contract fixture. Browser Core owns the DOM and the actual input.
  const runOp = async op => {
    calls.push(op);
    if (op.op === 'tabs') return success({ currentTabId: 9 });
    if (op.op === 'read') return success('in stock');
    if (op.op === 'click') return { result: { ok: true, step: { write: true, durationMs: 7 } } };
    throw Error(`Unexpected operation ${op.op}`);
  };
  const result = await run(`
    globalThis.scratch = true;
    const page = await browser.page();
    state.item = page.getByRole('button', { name: 'Item', exact: true });
    const data = [];
    for (let i = 0; i < 2; i++) data.push(await state.item.textContent());
    if (data.every(x => x === 'in stock')) await state.item.click();
    await sleep(1);
    return data;
  `, { runOp });
  assert.equal(result.details.browserProgram.ok, true, result.text);
  assert.equal(result.details.browserProgram.opMs, 7);
  assert.equal(result.programmatic.data.writes.length, 1);
  assert.deepEqual(result.programmatic.data.value, ['in stock', 'in stock']);
  assert.deepEqual(calls.map(call => call.op), ['tabs', 'read', 'read', 'click']);
  assert.deepEqual(calls[3].target, { tabId: 9, chain: [{ by: 'role', role: 'button', name: 'Item', exact: true }] });
  const next = await run('return [typeof scratch, await state.item.textContent()]', { runOp });
  assert.deepEqual(next.programmatic.data.value, ['undefined', 'in stock']);
  assert.deepEqual(calls[4].target, calls[3].target);
  assert.deepEqual((await run('return state', { sessionId: 'other' })).programmatic.data.value, {});
});

test('explicit visible labels survive the guest boundary without changing value-based selects', async t => {
  const run = fixture(t);
  const selects = [];
  const result = await run(`
    const field = (await browser.page()).getByLabel("Option");
    await field.selectOption({label:"A"});
    await field.selectOption("A");
  `, { runOp: async op => {
    if (op.op === 'tabs') return success({ currentTabId: 9 });
    selects.push(op);
    return success({});
  } });
  assert.equal(result.programmatic.data.ok, true);
  assert.deepEqual(selects.map(op => [op.values, op.byLabel]), [[['A'], true], [['A'], undefined]]);
});

test('does not grant the guest host APIs, other tools or a default browser connection', async t => {
  const run = fixture(t);
  const globals = await run(`return [typeof require, typeof process, typeof fetch, typeof WebSocket,
    typeof Buffer, typeof document, typeof __programOp, typeof __programConsole]`);
  assert.deepEqual(globals.programmatic.data.value, Array(8).fill('undefined'));
  assert.equal((await run('return tools')).programmatic.data.failure.name, 'ReferenceError');
  assert.equal((await run('return await browser.page()')).programmatic.data.failure.code, 'BROWSER_CONTROL_DISABLED');
  const syntax = await run('const x = 1;\nreturn x + ;');
  assert.equal(syntax.programmatic.data.failure.name, 'SyntaxError');
  assert.equal(syntax.programmatic.data.failure.line, 2);
  for (const input of [{ code: '' }, { path: 'file.js' }, { code: 'x', timeout: 999 },
    { code: 'x', timeout: 600001 }, { code: 'x'.repeat(200001) }, { code: 'x', runOp: 'anything' }]) {
    await assert.rejects(run('', { input }), TypeError);
  }
});

test('session teardown cancels the owner and cannot resurrect state after a late reply', { timeout: 10000 }, async t => {
  const programs = createBrowserPrograms();
  t.after(() => programs.clear());
  const run = (code, runOp) => programs.run({ sessionId: 'fixture', input: { code }, runOp });
  await run('state.value = 42');
  const started = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const pending = run('await browser.tabs()', async (_op, signal) => {
    started.resolve(signal);
    return answer.promise;
  });
  const signal = await started.promise;
  await assert.rejects(run('return state'), /already running/);
  programs.clearSession('fixture');
  assert.ok(signal.aborted);
  answer.resolve(success({ tabs: [] }));
  assert.equal((await pending).programmatic.data.failure.name, 'AbortError');
  assert.deepEqual((await run('return state')).programmatic.data.value, {});
});

test('preserves the previous session state if the guest exceeds its state budget', async t => {
  const run = fixture(t);
  await run('state.count = 1');
  const result = await run('state.value = "a".repeat(256 * 1024)');
  assert.match(result.programmatic.data.stateNote, /262144-byte limit/);
  assert.deepEqual((await run('return state')).programmatic.data.value, { count: 1 });
});

test('stops guest CPU loops and rejects allocation over the QuickJS heap limit', { timeout: 15000 }, async t => {
  const run = fixture(t);
  const timeout = await run('', { input: { code: 'while (true) {}', timeout: 1000 } });
  assert.equal(timeout.programmatic.data.failure.kind, 'timeout');
  const memory = await run('return new ArrayBuffer(80 * 1024 * 1024).byteLength');
  assert.equal(memory.programmatic.data.failure.kind, 'memory', memory.text);
  assert.equal((await run('return 6 * 7')).programmatic.data.value, 42);
});

test('enforces the upstream 500 operation limit even when guest code catches errors', async t => {
  const run = fixture(t);
  let count = 0;
  const result = await run(`for (let i = 0; i < 502; i++) {
    try { await browser.tabs(); } catch { state.progress = i; }
  }`, { runOp: async () => { count++; return success({ tabs: [] }); } });
  assert.equal(count, 500);
  assert.equal(result.programmatic.data.failure.code, 'BROWSER_OP_LIMIT');
  assert.equal(result.details.browserProgram.refusedOps, 2);
  assert.equal((await run('return state.progress')).programmatic.data.value, 501);
});

test('takeover blocks further calls, disabled control also discards the stale state', async t => {
  const run = fixture(t);
  for (const code of ['BROWSER_USER_TAKEOVER', 'BROWSER_CONTROL_DISABLED', 'BROWSER_SESSION_POISONED']) {
    let count = 0;
    const result = await run(`state.progress = '${code}';
      try { await browser.tabs(); } catch {}
      try { await browser.page(); } catch {}
      return 'cannot turn a stop into success';`, {
      runOp: async () => { count++; return denied(code); }
    });
    assert.equal(count, 1);
    assert.equal(result.isError, true);
    assert.equal(result.programmatic.data.failure.code, code);
    assert.equal((await run('return state.progress')).programmatic.data.value, 'BROWSER_USER_TAKEOVER');
  }
});

test('aborting an in-flight write signals the host and records the unknown outcome once', { timeout: 10000 }, async t => {
  const run = fixture(t);
  const controller = new AbortController();
  const calls = [];
  const runOp = async (op, signal) => {
    calls.push(op.op);
    if (op.op === 'tabs') return success({ currentTabId: 5 });
    controller.abort();
    assert.ok(signal.aborted);
    return { result: { ok: false, step: { write: true }, error: { code: 'DISCONNECTED', writeOutcomeUnknown: true } } };
  };
  const result = await run(`const button = (await browser.page()).ref('submit');
    await button.click(); await button.click()`, { runOp, signal: controller.signal });
  assert.deepEqual(calls, ['tabs', 'click']);
  assert.equal(result.programmatic.data.failure.name, 'AbortError');
  assert.match(result.programmatic.data.writes[0].outcome, /outcome unknown/);
  const stopped = await run('await browser.tabs()', { runOp, signal: controller.signal });
  assert.equal(stopped.programmatic.data.failure.name, 'AbortError');
  assert.deepEqual(calls, ['tabs', 'click']);
});
