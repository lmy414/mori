// Real isolated Edge + candidate MCP. The optional localhost control endpoint
// serves only this synthetic editor for independent model turns.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ROOT } from '../lib/paths.mjs';
import { createBroker } from '../lib/broker.mjs';
import { requestAt } from '../lib/client.mjs';
import { isolatedChromiumExtension } from './isolated-chromium.mjs';

const output = process.env.EMAO_BROWSER_TEST_REPORT;
const manuscript = process.env.EMAO_TEST_MANUSCRIPT;
assert.ok(output && manuscript, 'Set EMAO_BROWSER_TEST_REPORT and EMAO_TEST_MANUSCRIPT');
const paragraphs = (await fs.readFile(manuscript, 'utf8')).trim().split(/\r?\n/).filter(Boolean).slice(1);
assert.equal(paragraphs.length, 9); assert.equal(paragraphs.join('').length, 530);
const runDir = await fs.mkdtemp(path.join(path.dirname(output), 'editor-profile-'));
const stateDir = path.join(runDir, 'bridge');
const fixture = await fs.readFile(new URL('./fixtures/conditional-editor.html', import.meta.url));
const report = { browser: null, runs: [], negatives: [], modelRuns: [] };
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(fixture); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) {
  const end = Date.now() + 30000;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await wait(50); }
  throw Error('connection timeout');
}
let browser, broker, client, cdp, gateway;
function pipeConnection(child) {
  let id = 0, buffer = Buffer.alloc(0);
  const pending = new Map();
  child.stdio[4].on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    let end;
    while ((end = buffer.indexOf(0)) >= 0) {
      const m = JSON.parse(buffer.subarray(0, end)); buffer = buffer.subarray(end + 1);
      const entry = pending.get(m.id);
      if (!entry) continue;
      pending.delete(m.id); clearTimeout(entry.timer);
      if (m.error) entry.reject(Error(m.error.message)); else entry.resolve(m.result);
    }
  });
  child.on('exit', () => { for (const e of pending.values()) { clearTimeout(e.timer); e.reject(Error('isolated Edge exited')); } pending.clear(); });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const request = ++id;
    const timer = setTimeout(() => { pending.delete(request); reject(Error(`${method} timeout`)); }, 20000);
    pending.set(request, { resolve, reject, timer });
    child.stdio[3].write(JSON.stringify({ id: request, method, params, ...(sessionId && { sessionId }) }) + '\0');
  });
}
async function attach(targetId) {
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await cdp('Runtime.enable', {}, sessionId);
  return { targetId, evaluate: async (fn, arg) => {
    const r = await cdp('Runtime.evaluate', { expression: `(${fn.toString()})(${JSON.stringify(arg) ?? 'undefined'})`, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  } };
}
const condition = (state, text, selector = '#editor') => ({ selector, state, ...(text !== undefined && { text }) });
const select = text => ({ action: 'select_text', selector: '#editor', text });
const checkedPress = (text, italic = false) => ({ action: 'press', selector: '#editor', key: italic ? 'Control+I' : 'Control+B', guard: {
  before: condition('selected', text), after: condition(italic ? 'italic' : 'bold', text), skipIfSatisfied: true,
} });
const checkedOpen = { action: 'click', selector: '#align', guard: { before: condition('selected', paragraphs[8]), after: condition('ready', undefined, '#center'), timeout: 1500 } };
const checkedCenter = { action: 'click', selector: '#center', guard: { before: condition('selected', paragraphs[8]), after: condition('center', paragraphs[8]), skipIfSatisfied: true } };
const initial = { action: 'snapshot', compact: true };
const verify = { action: 'evaluate', world: 'main', script: '() => verifyEditor()' };
const rawSelect = i => ({ action: 'evaluate', world: 'main', script: `()=>{const e=document.querySelector('#editor'),b=e.children[${i}],r=document.createRange();e.focus();r.selectNodeContents(b);const s=getSelection();s.removeAllRanges();s.addRange(r);return {selected:s.toString()===b.textContent,focused:document.activeElement===e,hidden:document.hidden}}` });
const rawPress = italic => ({ action: 'press', selector: '#editor', key: italic ? 'Control+I' : 'Control+B' });
const rawOpen = { action: 'click', selector: '#align' };
const rawWait = { action: 'wait', selector: '#center', timeout: 1500 };
const rawCenter = { action: 'click', selector: '#center' };
const rawSteps = [1,3,6,5].flatMap(i => [rawSelect(i),rawPress(i===5)]).concat(rawSelect(8), rawOpen, rawWait, rawCenter);
const checkedSteps = [1,3,6,5].flatMap(i => [select(paragraphs[i]),checkedPress(paragraphs[i],i===5)]).concat(select(paragraphs[8]),checkedOpen,checkedCenter);
const save = () => fs.writeFile(output, JSON.stringify(report, null, 2));

try {
  broker = await createBroker({ stateDir });
  const extension = await isolatedChromiumExtension(runDir);
  const executable = process.env.EMAO_BROWSER_CHROME || path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  browser = spawn(executable, [...(process.env.EMAO_EDITOR_HEADLESS === '1' ? ['--headless=new'] : []), '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking', '--window-size=1200,900', `--user-data-dir=${path.join(runDir, 'profile')}`, 'about:blank'], { windowsHide: true, stdio: ['ignore','ignore','ignore','pipe','pipe'] });
  cdp = pipeConnection(browser);
  report.browser = (await cdp('Browser.getVersion')).product;
  await cdp('Extensions.loadUnpacked', { path: extension });
  const worker = await attach((await until(async () => (await cdp('Target.getTargets')).targetInfos.find(t => t.type === 'service_worker' && t.url.endsWith('/bridge.js')))).targetId);
  await until(() => worker.evaluate(() => typeof chrome !== 'undefined' && !!chrome.storage?.local).catch(() => false));
  await worker.evaluate(endpoint => chrome.storage.local.set({ endpoint, emaoLanguage: 'zh-CN', overlay: true, pointerMotion: 'smooth', showPresenceBar: true }), { port: broker.port, token: broker.token });
  const browserId = await until(async () => (await requestAt(broker, { action: 'browsers' })).browsers.find(b => b.features?.localConditions === 1)?.id);
  client = new Client({ name: 'mori-conditional-editor-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'bin/mcp-server.mjs'), '--state-dir', stateDir], env: { EMAO_AGENT_SESSION_ID: 'conditional-editor', EMAO_BROWSER_DEFAULT_BROWSER: browserId } }));
  const page = await attach((await cdp('Target.createTarget', { url, background: false })).targetId);
  const other = (await cdp('Target.createTarget', { url: 'about:blank', background: true })).targetId;
  await until(() => page.evaluate(() => typeof resetEditor === 'function'));
  const p = (await requestAt(broker, { browserId, action: 'list_pages' })).pages.find(p => p.url === url);
  assert.ok(p);
  const mcp = async (args, trace, signal) => {
    const start = performance.timeOrigin + performance.now();
    const r = await client.callTool({ name: 'emao_browser', arguments: { pageId: p.id, revision: p.revision, taskId: 'conditional-editor', ...args } }, undefined, { timeout: 120000, signal });
    const end = performance.timeOrigin + performance.now();
    let result;
    try { result = JSON.parse(r.content[0].text); } catch { result = { error: r.content[0].text }; }
    const encoded = JSON.stringify(result);
    const entry = { action: args.action, start, end, bytes: Buffer.byteLength(encoded), timing: result.timing, status: result.status, stopped: result.stopped?.reason,
      stopIndex: result.stopped?.index, stopCode: result.stopped?.code, stopAction: result.stopped?.action, uncertainDispatch: result.stopped?.result?.dispatched,
      completed: result.completed?.map(x => ({ action: x.action, skipped: x.skipped, verified: x.stateChangeVerified, timing: x.timing })), verified: result.stateChangeVerified, error: r.isError ? result.error || 'tool error' : undefined, failure: result.verificationFailure?.code, confirmation: !!(result.confirmationRequired || result.confirmation), observation: !!result.observation };
    if (trace) trace.push(entry);
    if (r.isError) return { ...result, isError: true };
    return result;
  };
  async function reset(options = {}) {
    if (options.hidden !== undefined) {
      await cdp('Target.activateTarget', { targetId: options.hidden ? other : page.targetId });
      await worker.evaluate(async ({ url, hidden }) => {
        const tabs = await chrome.tabs.query({});
        const target = tabs.find(t => hidden ? t.url === 'about:blank' : t.url === url);
        if (target) await chrome.tabs.update(target.id, { active: true });
      }, { url, hidden: options.hidden });
    }
    if (options.hidden !== undefined) await until(() => page.evaluate(hidden => document.hidden === hidden, options.hidden));
    return page.evaluate(({ paragraphs, options }) => resetEditor(paragraphs, options), { paragraphs, options });
  }
  const bad = r => r.isError || r.status === 'stopped' || r.status === 'cancelled' || r.status === 'confirmation_required' || r.confirmationRequired || r.timeout || r.stateChangeVerified === false || r.verificationFailure;
  async function run(kind, options = {}) {
    const state = await reset(options);
    const trace = [], start = performance.timeOrigin + performance.now();
    await mcp(initial, trace);
    const steps = kind === 'C' || kind === 'E' || kind === 'fixed-no-wait' ? rawSteps : checkedSteps;
    let failure;
    if (kind === 'D' || kind === 'E' || kind === 'fixed-no-wait') {
      const r = await mcp({ action: 'batch', steps: (kind === 'fixed-no-wait' ? steps.filter(s => s.action !== 'wait') : steps).map(s => ({ ...s, ...(options.diagnostics && { diagnostics: true }) })) }, trace);
      if (bad(r)) failure = r.status || r.error || r.verificationFailure?.code;
    } else {
      for (const step of steps) {
        const r = await mcp({ ...step, ...(options.diagnostics && { diagnostics: true }) }, trace);
        if (bad(r)) { failure = r.status || r.error || r.verificationFailure?.code || 'condition failed'; break; }
      }
    }
    const final = (await mcp(verify, trace)).result;
    const end = performance.timeOrigin + performance.now();
    const record = { kind, options, state, start, end, wall: end-start, failure, trace, final };
    report.runs.push(record); await save();
    console.log(JSON.stringify({ kind, options, wall: Math.round(record.wall), exact: final?.exact, hidden: final?.hidden, failure }));
    return record;
  }
  // Warm the ordinary debugger and page tools before timing; this is outside all samples.
  await reset({ hidden: false }); await mcp(verify); await mcp(initial);
  if (process.env.EMAO_EDITOR_DIAGNOSTIC === '1') {
    const result = await run('D', { hidden: false, delay: 250, diagnostics: true });
    assert.ok(result.final.exact && result.trace.find(step => step.action === 'batch').completed.every(step => step.timing));
  } else if (process.env.EMAO_EDITOR_VISUAL === '1') {
    const tabId = Number(p.id.split(':t').at(-1));
    await worker.evaluate(async tabId => chrome.scripting.executeScript({ target: { tabId }, func: () => {
      globalThis.conditionalVisualProbe = { flights: [], inputs: [] };
      const animate = Element.prototype.animate;
      Element.prototype.animate = function(frames, options) {
        if (this.classList.contains('pointer') && Array.isArray(frames) && frames[0]?.translate) {
          conditionalVisualProbe.flights.push({ t: performance.now(), from: frames[0].translate, to: frames.at(-1).translate, duration: typeof options === 'number' ? options : options.duration });
        }
        return animate.call(this, frames, options);
      };
      for (const type of ['keydown','mousedown']) document.addEventListener(type, event => {
        if (event.type === 'keydown' && !['b','i'].includes(event.key.toLowerCase())) return;
        const host = document.querySelector('emao-overlay'), root = host && chrome.dom.openOrClosedShadowRoot(host), pointer = root?.querySelector('.pointer');
        conditionalVisualProbe.inputs.push({ type, t: performance.now(), trusted: event.isTrusted, hidden: document.hidden, pointer: pointer && getComputedStyle(pointer).translate, flight: pointer?.getAnimations().length });
      }, true);
    } }), tabId);
    const visual = await run('D', { hidden: false, delay: 250 });
    report.visual = await worker.evaluate(async tabId => (await chrome.scripting.executeScript({ target: { tabId }, func: () => conditionalVisualProbe }))[0].result, tabId);
    assert.ok(visual.final.exact && report.visual.flights.length > 4 && report.visual.inputs.every(input => input.trusted && !input.hidden));
    await save();
  } else if (process.env.EMAO_EDITOR_SMOKE === '1') {
    const cli = async args => {
      const { stdout } = await promisify(execFile)(process.execPath, [path.join(ROOT, 'bin/emao-browser.mjs'), '--state-dir', stateDir, 'call', JSON.stringify({ browserId, pageId: p.id, revision: p.revision, sessionId: 'conditional-editor', taskId: 'conditional-editor', ...args })]);
      return JSON.parse(stdout);
    };
    const selection = await cli(select(paragraphs[1]));
    const pressed = await cli(checkedPress(paragraphs[1]));
    const inspected = await cli({ action: 'check_state', condition: condition('bold', paragraphs[1]) });
    const skipped = await cli(checkedPress(paragraphs[1]));
    await page.evaluate(() => { const field = document.createElement('input'); field.id = 'field'; field.disabled = true; field.setAttribute('aria-label', '本地校验字段'); document.body.append(field); });
    const disabled = await cli({ action: 'check_state', condition: condition('ready', undefined, '#field') });
    assert.equal(disabled.condition.reason, 'disabled');
    await page.evaluate(() => { document.querySelector('#field').disabled = false; });
    const value = await cli({ action: 'fill', selector: '#field', text: 'local verification', guard: { after: condition('value', 'local verification', '#field') } });
    assert.ok(selection.stateChangeVerified && pressed.stateChangeVerified && inspected.stateChangeVerified && skipped.skipped && value.stateChangeVerified);
    report.cli = { select: selection.stateChangeVerified, press: pressed.stateChangeVerified, check: inspected.stateChangeVerified, skip: skipped.skipped, disabled: disabled.condition.reason, fill: value.stateChangeVerified };
    await reset({ hidden: false });
    const pausedRun = mcp({ action: 'batch', steps: [select(paragraphs[8]), { ...checkedOpen, guard: { ...checkedOpen.guard, after: condition('ready', undefined, '#never'), timeout: 3000 } }, checkedCenter] });
    await until(() => page.evaluate(() => verifyEditor().events.some(e => e.action === 'align')));
    const pause = paused => requestAt(broker, { action: 'task_pause', browserId, sessionId: 'conditional-editor', taskId: 'conditional-editor', paused });
    await pause(true);
    const paused = await pausedRun;
    const pausedEvents = await page.evaluate(() => verifyEditor().events);
    await pause(false);
    assert.equal(paused.status, 'cancelled');
    assert.ok(!pausedEvents.some(e => e.action === 'center'));
    report.negatives.push({ case: 'task_pause', status: paused.status, completed: paused.completed?.length, uncertain: paused.uncertain, events: pausedEvents });
    await reset({ hidden: false });
    await page.evaluate(() => document.querySelector('#align').addEventListener('click', () => { location.hash = 'navigation-during-action'; }, { once: true }));
    const navigated = await mcp({ action: 'batch', steps: [select(paragraphs[8]), checkedOpen, checkedCenter] });
    const navigationEvents = await page.evaluate(() => verifyEditor().events);
    assert.equal(navigated.status, 'stopped');
    assert.ok(!navigationEvents.some(e => e.action === 'center'));
    report.negatives.push({ case: 'navigation', status: navigated.status, completed: navigated.completed?.length, stopped: navigated.stopped?.reason, events: navigationEvents });
    await save();
  } else if (process.env.EMAO_EDITOR_GATEWAY === '1') {
    let current, busy = false;
    gateway = http.createServer(async (req, res) => {
      const received = performance.timeOrigin + performance.now();
      const reply = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (busy) return reply(409, { error: 'one call at a time' });
      busy = true;
      try {
        const raw = []; for await (const chunk of req) raw.push(chunk);
        const body = raw.length ? JSON.parse(Buffer.concat(raw).toString()) : {};
        if (req.url === '/start') {
          assert.ok(!current, 'finish previous run');
          const state = await reset({ hidden: body.hidden ?? false, delay: body.delay ?? 0 });
          current = { name: body.name, state, start: performance.timeOrigin + performance.now(), trace: [] };
          const r = await mcp(initial, current.trace);
          return reply(200, { name: current.name, start: current.start, hidden: state.hidden, page: { controls: r.controls?.map(c => ({ name: c.name, role: c.role })) }, frozen: paragraphs.map((text,i) => ({ i, length: text.length, ...([1,3,5,6,8].includes(i) && { text }) })) });
        }
        if (req.url === '/call') {
          assert.ok(current, 'start first');
          const args = body.args;
          // Accept only the exact local fixture plans and verification, so this
          // benchmark endpoint cannot become an arbitrary browser proxy.
          const allowed = [...rawSteps, ...checkedSteps, verify];
          if (args.action === 'batch') assert.deepEqual(args.steps, checkedSteps);
          else assert.ok(allowed.some(step => JSON.stringify(step) === JSON.stringify(args)), 'outside frozen action list');
          const r = await mcp(args, current.trace);
          const entry = current.trace.at(-1);
          const payload = { action: args.action, result: r.result, condition: r.condition, verified: r.stateChangeVerified, selected: r.selected,
            observation: current.name.startsWith('A-') ? r.observation ?? null : !!r.observation,
            dispatched: r.dispatched ?? r.outcome, status: r.status, failure: r.verificationFailure, error: r.error, isError: r.isError,
            completed: r.completed?.map(x => ({ action: x.action, verified: x.stateChangeVerified, skipped: x.skipped })), stopped: r.stopped, found: r.found, timeout: r.timeout, time: entry };
          entry.gatewayReceive = received;
          entry.gatewayReady = performance.timeOrigin + performance.now();
          entry.modelBytes = Buffer.byteLength(JSON.stringify(payload));
          return reply(200, payload);
        }
        if (req.url === '/finish') {
          assert.ok(current); const r = await mcp(verify, current.trace); current.final = r.result;
          current.end = performance.timeOrigin + performance.now(); current.wall = current.end-current.start;
          report.modelRuns.push(current); const finished = current; current = undefined; await save(); return reply(200, finished);
        }
        if (req.url === '/stop') { assert.ok(!current); reply(200, { stopped: true }); gateway.close(); return; }
        return reply(404, { error: 'unknown endpoint' });
      } catch (e) { reply(400, { error: e.message }); }
      finally { busy = false; }
    });
    await new Promise(resolve => gateway.listen(Number(process.env.EMAO_EDITOR_PORT || 49379), '127.0.0.1', resolve));
    console.log('model gateway ready');
    await new Promise(resolve => gateway.once('close', resolve));
  } else {
    const visibility = process.env.EMAO_EDITOR_VISIBILITY;
    for (const hidden of visibility === 'front' ? [false] : visibility === 'back' ? [true] : [false, true]) {
      try { await reset({ hidden }); }
      catch (error) { report.visibilityFailure = { hidden, error: error.message }; await save(); continue; }
      for (const kind of ['C','D','E','D','E','C','E','C','D']) await run(kind, { hidden, delay: 250 });
    }
    if (visibility === 'back') {
      assert.ok(report.runs.length, 'could not obtain actual hidden page');
    } else {
    await run('fixed-no-wait', { hidden: false, delay: 1000 });
    await run('D', { hidden: false, delay: 1000 });
    await run('E', { hidden: false, delay: 1000 });
    await run('D', { hidden: false, partial: true, delay: 250 });
    await run('E', { hidden: false, partial: true, delay: 250 });
    await run('D', { hidden: false, mode: 'unrelated', delay: 250 });
    for (const mode of ['duplicate','drift','replace']) {
      const result = await run('D', { hidden: false, mode, delay: 250 });
      assert.ok(!result.final.exact && result.failure && !result.final.events.some(e => e.action === 'center'), `${mode} must stop without a center click`);
    }
    const timeout = await run('D', { hidden: false, delay: 3000 });
    assert.ok(timeout.failure && !timeout.final.events.some(e => e.action === 'center'));
    for (const diagnostics of [false,true,true,false]) await run('B', { hidden: false, diagnostics, delay: 250 });
    await reset({ hidden: false });
    const trace = [];
    const confirmation = await mcp({ action: 'batch', steps: [{ action: 'click', selector: '#generate', guard: { after: condition('ready', undefined, '#align') } }, select(paragraphs[1])] }, trace);
    report.negatives.push({ case: 'confirmation', status: confirmation.status, completed: confirmation.completed?.length, events: await page.evaluate(() => verifyEditor().events), trace });
    assert.equal(confirmation.status, 'confirmation_required'); assert.equal(confirmation.completed.length, 0);
    await reset({ hidden: false });
    const cancelTrace = [], controller = new AbortController();
    const cancellation = mcp({ action: 'batch', steps: [select(paragraphs[8]), { ...checkedOpen, guard: { ...checkedOpen.guard, after: condition('ready', undefined, '#never'), timeout: 3000 } }, checkedCenter] }, cancelTrace, controller.signal).catch(error => ({ error: error.message }));
    await until(() => page.evaluate(() => verifyEditor().events.some(e => e.action === 'align')));
    controller.abort();
    const cancelled = await cancellation; await wait(300);
    const cancelEvents = await page.evaluate(() => verifyEditor().events);
    report.negatives.push({ case: 'cancel', response: cancelled.status || cancelled.error, events: cancelEvents, trace: cancelTrace });
    assert.ok(!cancelEvents.some(e => e.action === 'center'));
    }
    await save();
    assert.ok(report.runs.find(r => r.kind === 'D' && r.final?.exact), 'no successful checked flow');
  }
} finally {
  await save();
  if (gateway?.listening) gateway.close();
  await client?.close().catch(() => {});
  await broker?.close().catch(() => {});
  if (cdp) await cdp('Browser.close').catch(() => {});
  browser?.kill();
  server.close();
  await fs.rm(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
