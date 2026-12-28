import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createAgentSessions } from '../lib/agent-sessions.mjs';
import { connectAgent } from '../lib/acp-agent.mjs';
import { agentChannel } from '../lib/agent-channel.mjs';
import { createBroker } from '../lib/broker.mjs';
import { runBatch } from '../lib/batch.mjs';
import { sequenceSteps } from '../lib/sequence.mjs';
import { waitForDomQuiet } from '../adapters/shared/dom-quiet.js';
import { createHoverListenerCache } from '../adapters/shared/input-safety.js';
import { connectMcp } from './mcp-client.mjs';
import { ROOT } from '../lib/paths.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do { const value = await read(); if (value) return value; await delay(15); } while (Date.now() < deadline);
  assert.fail('condition did not become true');
}
const fixtureAgent = { id: 'fixture', name: 'Fixture', command: process.execPath, args: [path.join(ROOT, 'tests/fixtures/session-agent.mjs')] };
const chromiumId = 'chromium:00000000-0000-0000-0000-000000000001';
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };

async function setupBroker(t) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mori-regression-'));
  await fs.writeFile(path.join(stateDir, 'agents.json'), JSON.stringify({ agents: [fixtureAgent] }));
  const broker = await createBroker({ stateDir });
  t.after(async () => { await broker.close(); await fs.rm(stateDir, { recursive: true, force: true }); });
  return { broker, stateDir };
}
async function adapter(broker, { id = chromiumId, handler = () => ({}), preheat = false, features = {} } = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${broker.port}/ws/browser?token=${broker.token}`);
  await once(socket, 'open');
  const ready = new Promise(resolve => socket.on('message', async raw => {
    const message = JSON.parse(raw);
    if (message.type === 'ready') resolve();
    if (message.type !== 'request') return;
    try {
      const result = await handler(message.args, message.batchFeedback);
      if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'result', id: message.id, ok: true, result }));
    } catch (error) {
      if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'result', id: message.id, ok: false, error: error.message }));
    }
  }));
  socket.send(JSON.stringify({ type: 'hello', browserId: id, name: 'fixture', preheat, defaultAgent: fixtureAgent.id,
    state: { features }, capabilities: ['list_pages', 'snapshot', 'sequence'] }));
  await ready;
  return socket;
}

test('standby contains a fully created/configured ACP session, reserves it once and replenishes while the first stays active', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mori-warm-'));
  const records = [];
  const alternateAgent = { ...fixtureAgent, id: 'other' };
  const service = createAgentSessions({ stateDir, emit() {}, registry: async () => [fixtureAgent, alternateAgent], connect: async options => {
    const agent = await connectAgent(options);
    const record = { pid: agent.pid, requests: [] };
    records.push(record);
    const create = agent.newSession;
    agent.newSession = async params => {
      const result = await create(params);
      record.requests.push({ params, nativeId: result.sessionId });
      return result;
    };
    return agent;
  } });
  t.after(async () => { await service.close(); await fs.rm(stateDir, { recursive: true, force: true }); });
  const config = { agentId: fixtureAgent.id, browserId: chromiumId, defaults: { model: 'alternate', thought_level: 'medium', mode: 'plan' } };
  const standby = () => until(() => service.stats().readyStandbys === 1 && service.stats().standbyPids[0]);
  await service.request('warm', config);
  const firstPid = await standby();
  const created = records.find(record => record.pid === firstPid).requests[0];
  assert.ok(created.nativeId);
  assert.deepEqual((await service.request('sessions', { ...config, localOnly: true })).sessions, []);
  const first = await service.request('new', config);
  assert.equal(first.nativeId, created.nativeId);
  assert.equal(service.stats().activeAgentPids[0], firstPid);
  assert.deepEqual(first.configOptions.map(option => option.currentValue), ['alternate', 'medium', 'plan']);
  const sparePid = await standby();
  assert.notEqual(sparePid, firstPid);
  const [second, third] = await Promise.all([service.request('new', config), service.request('new', config)]);
  assert.equal(new Set([first.sessionId, second.sessionId, third.sessionId]).size, 3);
  for (const session of [first, second, third]) {
    const creation = records.flatMap(record => record.requests).find(request => request.nativeId === session.nativeId);
    const env = Object.fromEntries(creation.params.mcpServers.find(server => server.name === 'emao-browser').env.map(e => [e.name, e.value]));
    assert.equal(env.EMAO_AGENT_SESSION_ID, session.sessionId);
    assert.equal(env.EMAO_BROWSER_DEFAULT_BROWSER, chromiumId);
  }
  let prior = await standby();
  const changed = { ...config, defaults: { model: 'local', thought_level: 'high' } };
  await service.request('warm', changed);
  await until(() => !alive(prior));
  prior = await standby();
  assert.ok(alive(firstPid));
  await service.request('warm', changed);
  assert.equal(await standby(), prior, 'equivalent configuration keeps the ready process');
  const otherCwd = path.join(stateDir, 'other');
  await fs.mkdir(otherCwd);
  await service.request('warm', { ...changed, cwd: otherCwd });
  await until(() => !alive(prior));
  prior = await standby();
  await service.request('warm', { ...changed, cwd: otherCwd, agentId: alternateAgent.id });
  await until(() => !alive(prior));
  const otherPid = await standby();
  const custom = await service.request('new', { ...changed, cwd: otherCwd, agentId: alternateAgent.id,
    mcpServers: [{ name: 'custom', command: process.execPath, args: ['--version'], env: [] }] });
  assert.ok(!service.stats().activeAgentPids.includes(otherPid), 'custom MCP configuration does not consume the spare');
  assert.ok(records.flatMap(record => record.requests).find(request => request.nativeId === custom.nativeId).params.mcpServers.some(server => server.name === 'custom'));
  await service.forgetBrowser(chromiumId);
  assert.equal(service.stats().activeSessions, 0);
  assert.equal(service.stats().warmSlots, 0);
  assert.ok(records.every(record => !alive(record.pid)), 'all claimed and spare ACP children are gone');
});

test('browser websocket disconnect reclaims real standby and active processes; reconnect prepares a fresh slot', async t => {
  const { broker } = await setupBroker(t);
  const ws = await adapter(broker, { preheat: true });
  const peer = agentChannel(async () => broker);
  t.after(() => peer.close());
  const firstPid = await until(() => broker.stats().standbyPids[0]);
  const session = await peer.request('new', { agentId: fixtureAgent.id, browserId: chromiumId });
  assert.equal(broker.stats().activeAgentPids[0], firstPid);
  const sparePid = await until(() => broker.stats().standbyPids[0]);
  ws.close();
  await until(() => broker.stats().browserConnections === 0 && broker.stats().warmSlots === 0 && !alive(firstPid) && !alive(sparePid));
  await assert.rejects(peer.request('prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'disconnected' }] }), /先连接/);
  const reconnected = await adapter(broker, { preheat: true });
  const nextPid = await until(() => broker.stats().standbyPids[0]);
  assert.ok(nextPid !== firstPid && nextPid !== sparePid);
  reconnected.close();
  await until(() => !alive(nextPid));
});

test('actual MCP uses implicit browser/page routing, returns inventory and pins spend inspection to the same page', async t => {
  const { broker, stateDir } = await setupBroker(t);
  const seen = [];
  const pages = [{ id: 'page-a', revision: 4, title: 'A', url: 'http://fixture/a' }, { id: 'page-b', revision: 7, title: 'B', url: 'http://fixture/b' }];
  let active = pages[0];
  await adapter(broker, { features: { implicitTargets: 1, sequences: 1, batchFeedback: 1 }, handler: args => {
    seen.push(args);
    if (args.action === 'list_pages') return { pages, activePageId: active.id };
    if (args.action === 'open') return { pageId: pages[0].id, url: args.url, revision: pages[0].revision, reused: false };
    if (args.action === 'inspect_target') { active = pages[1]; return { ref: 'a-button', name: 'Save draft', url: pages[0].url, frameId: 0 }; }
    return { pageId: args.pageId, revision: args.revision, title: 'A', controls: [] };
  } });
  const { client, call } = await connectMcp(stateDir);
  t.after(() => client.close());
  // Two tabs and no page of this task: an omitted pageId is refused, never guessed.
  const ambiguous = await call({ action: 'snapshot', compact: true });
  assert.match(ambiguous.content[0].text, /EXPLICIT_TARGET_REQUIRED：有 2 个标签页/);
  assert.deepEqual(seen.map(a => a.action), ['list_pages']);
  seen.length = 0;
  // Once the task opened a page, an omitted pageId means that page.
  await call({ action: 'open', url: pages[0].url, newTab: true });
  seen.length = 0;
  const snapshot = await call({ action: 'snapshot', compact: true });
  assert.ok(!snapshot.isError, snapshot.content[0].text);
  assert.equal(snapshot.structuredContent.browserId, chromiumId);
  assert.equal(snapshot.structuredContent.pageId, 'page-a');
  assert.equal(snapshot.structuredContent.pageSource, 'task');
  assert.deepEqual(snapshot.structuredContent.pages, pages);
  assert.deepEqual(seen.map(a => a.action), ['list_pages', 'snapshot']);
  assert.equal(seen[1].pageId, 'page-a');
  const click = await call({ action: 'click', name: 'Save draft' });
  assert.ok(!click.isError, click.content[0].text);
  assert.deepEqual(seen.slice(-3).map(a => [a.action, a.pageId, a.revision]), [['list_pages', undefined, undefined], ['inspect_target', 'page-a', 4], ['click', 'page-a', 4]]);
  assert.equal(seen.at(-1).ref, 'a-button');
  await adapter(broker, { id: 'chromium:00000000-0000-0000-0000-000000000002', features: { implicitTargets: 1 } });
  const stranger = await connectMcp(stateDir);
  t.after(() => stranger.client.close());
  assert.match((await stranger.call({ action: 'snapshot' })).content[0].text, /多个浏览器/);
});

test('sequence accepts hover, scroll, upload and rejects invalid target, coordinates, files or mode before dispatch', () => {
  const base = { pageId: 'page', revision: 1 };
  const operations = [{ action: 'hover', name: '菜单' }, { action: 'scroll', y: 500 }, { action: 'upload', ref: 'file', files: ['fixture.txt'], mode: 'input' }];
  assert.deepEqual(sequenceSteps({ ...base, operations }), operations);
  for (const step of [
    { action: 'hover' }, { action: 'hover', name: 'menu', selector: '#menu' }, { action: 'hover', name: 'menu', x: 5 },
    { action: 'scroll', selector: '#panel', y: 50 }, { action: 'scroll', y: Infinity }, { action: 'scroll', x: '1' },
    { action: 'upload', ref: 'file' }, { action: 'upload', ref: 'file', files: [] }, { action: 'upload', ref: 'file', files: [1] },
    { action: 'upload', selector: 'input', files: ['a'], mode: 'invalid' }, { action: 'click', ref: 'a', files: ['a'] },
  ]) assert.throws(() => sequenceSteps({ ...base, operations: [step] }), /INVALID_SEQUENCE/);
});

// Exercise the actual Gecko adapter with a WebExtension API fixture. The
// injected code is evaluated so missing scripts, promises and errors follow
// the same paths as Firefox's executeScript API.
async function geckoFixture() {
  const event = () => ({ listeners: new Set(), addListener(fn) { this.listeners.add(fn); }, removeListener(fn) { this.listeners.delete(fn); }, emit(data) { for (const fn of this.listeners) fn(data); } });
  const tab = { id: 1, active: true, windowId: 1, cookieStoreId: 'firefox-container-1', title: 'Fixture', url: 'http://fixture', status: 'complete' };
  const calls = [], mutations = [], injections = [];
  let menu = false, selected = false, modal = false;
  const page = vm.createContext({});
  const pageTools = { async run(a) {
    calls.push(a);
    switch (a.action) {
      case 'modal_state': return modal ? ['dialog'] : [];
      case 'click':
        mutations.push(a.ref);
        if (a.ref === 'menu') setTimeout(() => { menu = true; }, 35);
        if (a.ref === 'option') { assert.ok(menu); selected = true; }
        if (a.ref === 'modal') modal = true;
        return { ok: true, dispatched: true };
      case 'wait_ready': await until(() => menu); return { satisfied: true, ref: 'option' };
      case 'snapshot': return { controls: menu ? [{ ref: 'option' }] : [], selected };
      default: throw Error(`unexpected ${a.action}`);
    }
  } };
  const browser = { runtime: { getURL: () => 'moz-extension://fixture/' }, windows: { getAll: async () => [{ id: 1, focused: true }] },
    tabs: { query: async () => [tab], get: async () => tab, onRemoved: event(), async executeScript(id, options) {
      assert.equal(id, tab.id);
      if (options.file) { injections.push(options.file); if (options.file === 'page-tools.js') page.__EMAO_PAGE_TOOLS__ = pageTools; return []; }
      const result = await vm.runInContext(options.code, page);
      return [structuredClone(result)];
    } }, webNavigation: { onCommitted: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event(), onBeforeNavigate: event(), onErrorOccurred: event(), getAllFrames: async () => [{ frameId: 0, url: tab.url }], getFrame: async () => ({ url: tab.status === 'complete' ? tab.url : 'about:blank' }) } };
  const noop = () => {};
  const EmaoExtensionTools = { createTabGroups: () => ({ supported: false }), groupedActions: new Set(), taskActions: new Set(), installWorkspaceTabs: noop,
    createOverlayController: () => ({ run: (id, args, settings, work) => work(args) }),
    createTaskTabs: () => ({ ready: noop, describe: noop, touch: noop, guard: noop, observed: noop, duringAction: (id, a, work) => work() }) };
  const sandbox = vm.createContext({ browser, EmaoExtensionTools, EMAO_GECKO_TARGET: 'firefox', crypto, Date, setTimeout, clearTimeout, structuredClone });
  vm.runInContext(await fs.readFile(path.join(ROOT, 'adapters/gecko/extension/browser-tools.js'), 'utf8'), sandbox);
  const adapter = sandbox.createEmaoBrowserTools({ nativeInput: false, settingsStore: { read: async () => ({ autoGroup: false }) } });
  return { adapter, browser, tab, calls, mutations, injections, scope: { id: 'one', cookieStoreId: tab.cookieStoreId }, setModal: value => { modal = value; }, resetPage: () => { delete page.__EMAO_PAGE_TOOLS__; } };
}

test('Gecko sequence waits for a late option, defers intermediate observations and rejects a new modal, stale revision and foreign identity', async () => {
  const f = await geckoFixture(), signal = new AbortController().signal;
  const { activePageId: pageId, features } = await f.adapter.state(f.scope);
  assert.equal(features.sequences, 1);
  const run = operations => runBatch({ action: 'batch', sessionId: 'fixture', pageId, revision: 0, steps: sequenceSteps({ pageId, revision: 0, operations }) },
    (step, signal, flags) => f.adapter.execute(step, signal, f.scope, flags && { sequence: flags.sequence, defer: flags.deferFeedback, expectedModalState: flags.expectedModalState }), signal, { adaptiveFeedback: true, sequence: true });
  const result = await run([{ action: 'click', ref: 'menu' }, { action: 'click', role: 'button', name: 'Option' }]);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.deepEqual(f.mutations, ['menu', 'option']);
  assert.equal(f.calls.filter(call => call.action === 'wait_ready').length, 1);
  assert.equal(f.calls.filter(call => call.action === 'snapshot').length, 1);
  assert.equal(result.observation.selected, true);
  assert.equal(f.calls.find(call => call.action === 'snapshot').settleObservation.timeout, 360);
  assert.deepEqual(f.injections, ['vendor/accessibility.js', 'page-tools.js']);
  const stopped = await run([{ action: 'click', ref: 'modal' }, { action: 'click', ref: 'option' }]);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.stopped.code, 'UNEXPECTED_DIALOG');
  assert.deepEqual(f.mutations, ['menu', 'option', 'modal']);
  await assert.rejects(f.adapter.execute({ action: 'snapshot', pageId }, signal, { id: 'two', cookieStoreId: 'firefox-container-2' }), /IDENTITY_MISMATCH/);
  f.browser.webNavigation.onCommitted.emit({ tabId: 1, frameId: 0 });
  f.resetPage();
  await assert.rejects(f.adapter.execute({ action: 'click', pageId, revision: 0, ref: 'option' }, signal, f.scope), /STALE_TARGET/);
  await f.adapter.execute({ action: 'snapshot', pageId, revision: 1 }, signal, f.scope);
  assert.equal(f.injections.length, 4);
});

test('Gecko waits for the restored content document before injecting a read and rejects an old ref on a loading tab', async () => {
  const f = await geckoFixture(), signal = new AbortController().signal;
  const { activePageId: pageId } = await f.adapter.state(f.scope);
  f.tab.status = 'loading';
  await assert.rejects(f.adapter.execute({ action: 'click', pageId, ref: 'old' }, signal, f.scope), /STALE_TARGET/);
  const observation = f.adapter.execute({ action: 'snapshot', pageId }, signal, f.scope);
  await delay(25);
  assert.equal(f.injections.length, 0);
  f.tab.status = 'complete';
  f.browser.webNavigation.onCommitted.emit({ tabId: 1, frameId: 0 });
  const result = await observation;
  assert.equal(result.pageId, pageId);
  assert.equal(result.revision, 1);
  assert.equal(f.injections.length, 2);
});

test('DOM quiet observes late relevant mutations, ignores overlay churn and releases its observer on the quiet interval and deadline', async t => {
  const old = globalThis.MutationObserver;
  let observer;
  globalThis.MutationObserver = class {
    constructor(callback) { this.callback = callback; observer = this; this.roots = []; }
    observe(root) { this.roots.push(root); }
    disconnect() { this.disconnected = true; }
  };
  t.after(() => { if (old) globalThis.MutationObserver = old; else delete globalThis.MutationObserver; });
  const root = {}, shadow = {};
  const then = performance.now();
  const result = waitForDomQuiet([root, shadow], r => !r.overlay, { initialMs: 120, quietMs: 35, timeoutMs: 300 });
  assert.deepEqual(observer.roots, [root, shadow]);
  await delay(12); observer.callback([{ overlay: true }]);
  await delay(25); observer.callback([{ overlay: false }]);
  await delay(12); observer.callback([{ overlay: false }]);
  assert.deepEqual(await result, { changed: true });
  assert.ok(performance.now() - then >= 70);
  assert.equal(observer.disconnected, true);
  const idle = waitForDomQuiet([root], () => false, { initialMs: 20, timeoutMs: 35 });
  observer.callback([{}]);
  assert.deepEqual(await idle, { changed: false });
  assert.equal(observer.disconnected, true);
});

test('DOM quiet ignores identical attribute writes and reports stuck busy output', async t => {
  const original = globalThis.MutationObserver;
  const watchers = [];
  globalThis.MutationObserver = class {
    constructor(callback) { this.callback = callback; watchers.push(this); }
    observe() {}
    disconnect() { this.closed = true; }
  };
  t.after(() => { if (original) globalThis.MutationObserver = original; else delete globalThis.MutationObserver; });
  const root = { getAttributeNS: () => 'unchanged' };
  const same = waitForDomQuiet([root], () => true, { initialMs: 5, timeoutMs: 60, busy: () => false });
  watchers[0].callback([{ type: 'attributes', target: root, oldValue: 'unchanged', attributeName: 'class' }]);
  assert.equal((await same).reason, 'no_change');
  const busy = await waitForDomQuiet([root], () => true, {
    outputChanged: true, quietMs: 5, timeoutMs: 20, busy: () => true,
  });
  assert.equal(busy.pending, true);
  assert.equal(busy.reason, 'busy');
  let pending = true;
  const cleared = waitForDomQuiet([root], () => true, {
    outputChanged: true, quietMs: 5, timeoutMs: 80, busy: () => pending,
  });
  pending = false;
  watchers.at(-1).callback([{ type: 'childList' }]);
  const settled = await cleared;
  assert.equal(settled.busyCleared, true);
  assert.equal(settled.pending, false);
  assert.equal(busy.busyCleared, undefined);
  assert.ok(watchers.every(w => w.closed));
});

test('hover listener cache only reuses conservative proofs and invalidates by document, revision, target and pointer state', () => {
  const cache = createHoverListenerCache(), proof = { ref: 'ref', documentId: 'doc' };
  cache.remember(1, 0, proof, false, 'ordinary');
  assert.equal(cache.get(1, 0, proof, false), undefined, 'a newly installed delegated listener must be inspected');
  cache.remember(1, 0, proof, false, 'hover-listener');
  assert.equal(cache.get(1, 0, proof, false), 'hover-listener');
  assert.equal(cache.get(1, 1, proof, false), undefined);
  assert.equal(cache.get(1, 0, { ...proof, documentId: 'new' }, false), undefined);
  assert.equal(cache.get(1, 0, { ...proof, ref: 'replacement' }, false), undefined);
  assert.equal(cache.get(1, 0, proof, true), undefined);
  assert.equal(cache.get(2, 0, proof, false), undefined);
  cache.invalidate(1);
  assert.equal(cache.get(1, 0, proof, false), undefined);
});
