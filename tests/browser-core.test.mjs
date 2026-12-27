import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import '../scripts/build-browser-core.mjs';

const { bindBrowserPage } = await import('../lib/browser-use/core.js');

// Execute the original selector diagnostics tests, including every negative assertion.
const compiled = await build({
  entryPoints: ['vendor/minimax-code/packages/browser-core/test/browser-selector-diagnostics.test.ts'],
  alias: { vitest: './tests/browser-selector-assertions.mjs' },
  bundle: true, write: false, platform: 'node', format: 'esm'
});
await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64'));

test('the page gate denies unbound tabs, unsupported operations and refused permissions before CDP', async t => {
  const sent = [];
  const transport = {
    sessionId: 'isolated',
    onEvent: () => () => {},
    send(method) { sent.push(method); throw Error('Unexpected CDP call'); }
  };
  const permissions = [];
  const bound = bindBrowserPage({ tabId: 7, transport, authorize: op => { permissions.push(op.op); return false; } });
  t.after(() => bound.dispose());
  const target = { tabId: 7, chain: [{ by: 'role', role: 'button' }] };
  const rejection = async (op, code, signal) => {
    const { result } = await bound.runOp(op, signal);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code);
  };
  await rejection({ op: 'click', tabId: 8, target }, 'TAB_NOT_CONTROLLED');
  await rejection({ op: 'click', tabId: 7, target: { ...target, tabId: 8 } }, 'TAB_NOT_CONTROLLED');
  await rejection({ op: 'click', tabId: 7, target: { chain: [] } }, 'INVALID_OP');
  await rejection({ op: 'goto', tabId: 7, url: 'file:///private' }, 'INVALID_OP');
  for (const op of ['evaluate', 'run_script', 'mouseClick', 'upload_files', 'rawCDP', 'newPage']) {
    await rejection({ op, tabId: 7 }, 'INVALID_OP');
  }
  await rejection({ op: 'click', tabId: 7, target }, 'BROWSER_CONTROL_DISABLED');
  await rejection({ op: 'tabs' }, 'BROWSER_CONTROL_DISABLED');
  await rejection({ op: 'observe', tabId: 7 }, 'ABORTED', AbortSignal.abort());
  assert.deepEqual(permissions, ['click', 'tabs']);
  assert.deepEqual(sent, []);
});

test('releasing control while approval is pending prevents the action from starting', async () => {
  const pending = Promise.withResolvers();
  const page = bindBrowserPage({
    tabId: 7, transport: { onEvent: () => () => {} }, authorize: () => pending.promise
  });
  const result = page.runOp({ op: 'tabs' });
  page.dispose();
  pending.resolve(true);
  assert.equal((await result).result.error.code, 'BROWSER_CONTROL_DISABLED');
});
