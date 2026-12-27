import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, fork } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createBroker } from '../lib/broker.mjs';
import { requestAt } from '../lib/client.mjs';
import { ROOT } from '../lib/paths.mjs';
import { isolatedChromiumExtension } from './isolated-chromium.mjs';

export const artifactDir = path.resolve(process.env.MORI_REPORT_DIR || path.join(os.tmpdir(), 'mori-latency'));
export { delay };
export const fixtureAgent = { id: 'latency-fixture', name: 'Latency fixture', command: process.execPath,
  args: [path.join(ROOT, 'tests/fixtures/latency-agent.mjs')] };
export const now = () => performance.timeOrigin + performance.now();
export async function until(read, description = 'condition', timeout = 30000) {
  const deadline = Date.now() + timeout;
  do { const result = await read(); if (result) return result; await delay(40); } while (Date.now() < deadline);
  throw Error(`Timed out waiting for ${description}`);
}

async function edgeExecutable() {
  const names = [process.env.MORI_EDGE_EXECUTABLE, ...['PROGRAMFILES(X86)', 'PROGRAMFILES', 'LOCALAPPDATA']
    .filter(name => process.env[name]).map(name => path.join(process.env[name], 'Microsoft/Edge/Application/msedge.exe'))].filter(Boolean);
  for (const name of names) if (path.basename(name).toLowerCase() === 'msedge.exe' && await fs.access(name).then(() => true, () => false)) return name;
  throw Error('Microsoft Edge executable not found');
}

async function launchEdge(runDir, headless, extension) {
  const executable = await edgeExecutable();
  const profile = path.join(runDir, 'profile');
  const child = spawn(executable, ['--remote-debugging-pipe', '--load-extension=' + extension, '--disable-sync',
    '--no-first-run', '--no-default-browser-check', '--lang=en-US', '--window-size=1320,940', '--force-device-scale-factor=1',
    ...(headless ? ['--headless=new'] : []), `--user-data-dir=${profile}`, 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: headless });
  const events = new EventEmitter(), pending = new Map(), sessions = new Map();
  let serial = 0, buffer = Buffer.alloc(0), stderr = '';
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-8000); });
  child.stdio[4].on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (let end; (end = buffer.indexOf(0)) >= 0;) {
      const message = JSON.parse(buffer.subarray(0, end).toString('utf8'));
      buffer = buffer.subarray(end + 1);
      if (message.method) {
        if (message.method === 'Target.detachedFromTarget') sessions.delete(message.params.sessionId);
        if (message.method === 'Target.targetDestroyed') for (const [id, target] of sessions) if (target === message.params.targetId) sessions.delete(id);
        events.emit(message.method, message.params, message.sessionId);
      }
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id); clearTimeout(waiter.timer);
        message.error ? waiter.reject(Error(message.error.message)) : waiter.resolve(message.result);
      }
    }
  });
  const exited = once(child, 'exit');
  child.on('error', error => { for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(error); } pending.clear(); });
  child.on('exit', () => { for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(Error(`Edge exited: ${stderr}`)); } pending.clear(); sessions.clear(); });
  function cdp(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (child.exitCode !== null) return reject(Error(`Edge exited: ${stderr}`));
      const id = ++serial;
      const timer = setTimeout(() => { pending.delete(id); reject(Error(`CDP ${method} timed out`)); }, 30000);
      pending.set(id, { resolve, reject, timer });
      child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }) + '\0', error => {
        if (error) { clearTimeout(timer); pending.delete(id); reject(error); }
      });
    });
  }
  async function attach(targetId) {
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
    sessions.set(sessionId, targetId);
    const send = (method, params) => cdp(method, params, sessionId);
    await send('Runtime.enable');
    return { targetId, sessionId, send, async evaluate(expression, userGesture = false) {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result?.value;
    }, async detach() { try { await cdp('Target.detachFromTarget', { sessionId }); } finally { sessions.delete(sessionId); } } };
  }
  async function close() {
    if (child.exitCode === null) {
      await cdp('Browser.close').catch(() => {});
      await Promise.race([exited, delay(3000)]);
      if (child.exitCode === null) child.kill();
    }
    await exited.catch(() => {});
  }
  try {
    const version = await cdp('Browser.getVersion');
    assert.match(version.product, /(?:Edg|Chrome)\//);
    await cdp('Target.setDiscoverTargets', { discover: true });
    return { cdp, attach, events, sessions, child, executable, profile, version, close };
  } catch (error) { await close(); throw error; }
}

async function startBroker(stateDir, { warmSessions, separateBroker }) {
  if (!separateBroker) return createBroker({ stateDir, warmSessions });
  const child = fork(path.join(ROOT, 'tests/fixtures/latency-broker.mjs'), [stateDir, warmSessions ? 'yes' : 'no'],
    { execArgv: ['--expose-gc'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  const [endpoint] = await once(child, 'message');
  let serial = 0;
  const ask = method => new Promise((resolve, reject) => {
    const id = ++serial;
    const receive = message => { if (message.id === id) { clearTimeout(timer); child.off('message', receive); resolve(message.result); } };
    const timer = setTimeout(() => { child.off('message', receive); reject(Error(`Broker ${method} timed out`)); }, 15000);
    child.on('message', receive);
    child.send({ id, method });
  });
  return { ...endpoint, stats: () => ask('stats'), async close() {
    if (child.exitCode !== null) return;
    const exited = once(child, 'exit');
    await ask('close').catch(() => child.kill());
    await exited;
  } };
}

// Every browser launched here has a unique profile and an unpacked extension
// without the production Native Messaging allowlist key/permission.
export async function createLatencyHarness({ name, html, headless = false, warmSessions = true, separateBroker = false,
  agents = [fixtureAgent], settings = {}, source = path.join(ROOT, 'adapters/chromium/extension') }) {
  await fs.mkdir(artifactDir, { recursive: true });
  const runDir = await fs.mkdtemp(path.join(artifactDir, `${name}-`));
  const stateDir = path.join(runDir, 'bridge');
  await fs.mkdir(stateDir);
  await fs.writeFile(path.join(stateDir, 'agents.json'), JSON.stringify({ agents }));
  const server = createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(html); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/fixture`;
  let broker, edge;
  async function close() {
    await edge?.close().catch(() => {});
    await broker?.close().catch(() => {});
    await new Promise(resolve => server.close(resolve));
  }
  try {
    broker = await startBroker(stateDir, { warmSessions, separateBroker });
    const extension = await isolatedChromiumExtension(runDir, source);
    edge = await launchEdge(runDir, headless, extension);
    const targets = async () => (await edge.cdp('Target.getTargets', { filter: [{}] })).targetInfos;
    const targetFor = (url, type) => until(async () => (await targets()).find(target => target.url === url && (!type || target.type === type)), `target ${url}`);
    const background = await until(async () => (await targets()).find(t =>
      t.type === 'service_worker' && /^chrome-extension:\/\/[a-p]{32}\/bridge\.js$/.test(t.url)), 'Mori service worker');
    const id = new URL(background.url).hostname;
    const worker = await edge.attach(background.targetId);
    await until(() => worker.evaluate('typeof chrome!=="undefined"&&!!chrome.storage?.local'), 'extension storage');
    await worker.evaluate(`chrome.storage.local.set(${JSON.stringify({ endpoint: { port: broker.port, token: broker.token }, emaoDefaultAgent: agents[0]?.id,
      emaoLanguage: 'en-US', overlay: true, pointerMotion: 'smooth', showPresenceBar: true, ...settings })})`);
    const connection = await until(async () => (await requestAt(broker, { action: 'browsers' })).browsers[0], 'extension websocket');
    const browserId = connection.id;
    async function createPage(address = url, background = false) {
      const { targetId } = await edge.cdp('Target.createTarget', { url: address, background });
      const page = await edge.attach(targetId);
      await until(() => page.evaluate('document.readyState!=="loading"'), 'page ready');
      return page;
    }
    const page = await createPage();
    for (const target of await targets()) if (target.type === 'page' && target.url === 'about:blank' && target.targetId !== page.targetId) await edge.cdp('Target.closeTarget', { targetId: target.targetId });
    const windowId = (await edge.cdp('Browser.getWindowForTarget', { targetId: page.targetId })).windowId;
    if (!headless) {
      await edge.cdp('Browser.setWindowBounds', { windowId, bounds: { windowState: 'maximized' } });
      await edge.cdp('Target.activateTarget', { targetId: page.targetId });
      await until(() => page.evaluate('!document.hidden'), 'visible page');
    }
    const request = (args, signal) => requestAt(broker, { browserId, ...args }, signal);
    const info = (address = url) => until(async () => (await request({ action: 'list_pages' })).pages.find(item => item.url === address), 'page ID');
    async function openExtensionPage(file, active = false) {
      const address = `chrome-extension://${id}/${file}`;
      const tabId = await worker.evaluate(`chrome.tabs.create({windowId:${windowId},url:${JSON.stringify(address)},active:${active}}).then(t=>t.id)`);
      const target = await targetFor(address);
      return { ...await edge.attach(target.targetId), tabId };
    }
    async function openSidebar() {
      const options = await openExtensionPage('options.html', true);
      await until(() => options.evaluate('!!document.querySelector("#openAgent")'), 'sidebar launcher');
      await options.evaluate(`chrome.sidePanel.open({windowId:${windowId}}).then(()=>true)`, true);
      const target = await targetFor(`chrome-extension://${id}/sidebar.html`);
      const panel = await edge.attach(target.targetId);
      await worker.evaluate(`chrome.tabs.remove(${options.tabId}).then(()=>true)`);
      await edge.cdp('Target.activateTarget', { targetId: page.targetId });
      await until(() => panel.evaluate(`document.querySelector("#status")?.dataset.state==="connected"&&document.querySelector("#agentButton")?.innerText.includes(${JSON.stringify(agents[0].name)})`), 'connected native sidebar');
      return panel;
    }
    return { runDir, stateDir, url, broker, edge, extensionId: id, worker, page, browserId, request, info, createPage,
      openExtensionPage, openSidebar, targets, close };
  } catch (error) { await close(); throw error; }
}
