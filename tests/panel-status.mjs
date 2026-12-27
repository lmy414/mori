// Real side panel cold start, driven through the browser's debugging port.
//
//   node tests/panel-status.mjs
//
// The panel opens before the browser has registered with the local service, so
// it must follow the connection by itself: it recovers when the browser
// registers, reports a later disconnect accurately, and recovers again when the
// service returns. Recovery only re-reads state; no action is ever replayed and
// the panel is never reopened. Isolated profile, isolated broker, 127.0.0.1 only.

import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { WebSocket } from 'ws';
import { chromium } from 'playwright-core';
import { ROOT } from '../lib/paths.mjs';
import { createBroker } from '../lib/broker.mjs';
import { requestAt } from '../lib/client.mjs';
import { isolatedChromiumExtension } from './isolated-chromium.mjs';

const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mori-panel-status-'));
const stateDir = path.join(runDir, 'bridge');
const report = { startedAt: new Date().toISOString(), checks: [] };
const check = (name, condition, detail) => { assert.ok(condition, detail ? `${name}: ${detail}` : name); report.checks.push({ name, pass: true }); console.log(`PASS ${name}`); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (fn, { timeout = 20000, interval = 150, label = 'condition' } = {}) => {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value; } catch (error) { last = error; }
    await sleep(interval);
  }
  throw Error(`等待超时：${label}${last ? `（${last.message}）` : ''}`);
};

const page_html = await fs.readFile(path.join(ROOT, 'scripts', 'trial-page.html'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(page_html);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

const PORT = 9800 + Math.floor(Math.random() * 150);
const connectCdp = async () => {
  const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  const socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  let nextId = 1;
  const pending = new Map();
  socket.on('message', raw => {
    const message = JSON.parse(String(raw));
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  return {
    send: (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    }),
    close: () => socket.close(),
  };
};

let context, cdp, endpoint, second;
try {
  endpoint = await createBroker({ stateDir, warmSessions: false });
  const candidates = [
    process.env.EMAO_BROWSER_CHROME,
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  let executablePath;
  for (const candidate of candidates) if (await fs.access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
  if (!executablePath) throw Error('未找到 Chrome 或 Edge。请设置 EMAO_BROWSER_CHROME。');
  const extension = await isolatedChromiumExtension(runDir);
  context = await chromium.launchPersistentContext(path.join(runDir, 'profile'), {
    executablePath, env: { ...process.env, EMAO_BROWSER_STATE_DIR: stateDir },
    headless: false, viewport: { width: 1280, height: 900 },
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--headless=new', `--remote-debugging-port=${PORT}`, '--window-position=-32000,-32000', '--window-size=1400,900',
      '--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check'],
  });
  cdp = await connectCdp();
  const { id: extensionId } = await context.browser().newBrowserCDPSession().then(session => session.send('Extensions.loadUnpacked', { path: extension }));
  const targets = async () => (await cdp.send('Target.getTargets')).targetInfos.map(info => ({ type: info.type, url: info.url, targetId: info.targetId }));
  const attach = async targetId => {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    return {
      sessionId,
      evaluate: async expression => {
        const value = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
        if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description ?? value.exceptionDetails.text);
        return value.result.value;
      },
    };
  };
  const trustedClick = async (session, selector) => {
    const rect = await session.evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return null; node.scrollIntoView({ block: 'center' }); const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
    if (!rect) throw Error(`找不到 ${selector}`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, session.sessionId);
    }
  };

  // A page whose counters prove that no action was replayed by a recovery.
  const trial = await context.newPage();
  await trial.goto(url);
  const pageState = () => trial.evaluate(() => ({
    saves: document.getElementById('save-count').textContent,
    title: document.getElementById('title').value,
    picked: document.getElementById('menu-picked').textContent,
  }));

  // The panel opens while the browser still has no endpoint to register with.
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await options.locator('html[data-ready]').waitFor({ timeout: 20000 }).catch(() => {});
  const optionsSession = await attach((await targets()).find(target => target.url.includes('/options.html')).targetId);
  const before = (await targets()).filter(target => target.url.endsWith('sidebar.html'));
  await trustedClick(optionsSession, '#openAgent');
  const panel = await until(async () => (await targets()).find(target => target.url.endsWith('sidebar.html') && !before.some(item => item.targetId === target.targetId)) ?? null, { label: '侧栏', timeout: 30000 });
  const session = await attach(panel.targetId);
  const probe = `({
    ready: document.documentElement.dataset.ready !== undefined,
    state: document.getElementById('status')?.dataset.state ?? null,
    text: document.getElementById('statusText')?.textContent?.trim() ?? null,
    banner: document.getElementById('banner')?.hidden ? null : document.getElementById('banner')?.textContent?.trim() ?? null,
  })`;
  const read = () => session.evaluate(probe).catch(() => null);

  await until(async () => (await read())?.ready, { label: '面板脚本就绪', timeout: 20000 });
  const cold = await read();
  report.cold = cold;
  check('a_panel_opened_before_registration_is_not_connected_yet', cold.state !== 'connected', JSON.stringify(cold));

  // Now the browser gets its endpoint and registers on its own schedule.
  const registeredAt = { ms: null };
  const startedAt = Date.now();
  void (async () => {
    for (let index = 0; index < 300; index += 1) {
      try {
        const list = await requestAt(endpoint, { action: 'browsers' });
        if (list.browsers?.length) { registeredAt.ms = Date.now() - startedAt; return; }
      } catch { /* not up yet */ }
      await sleep(100);
    }
  })();
  await options.evaluate(value => chrome.storage.local.set({ endpoint: value, emaoLanguage: 'zh-CN' }), { port: endpoint.port, token: endpoint.token });

  const connected = await until(async () => { const value = await read(); return value?.state === 'connected' ? value : null; }, { label: '面板恢复连接', timeout: 30000 });
  report.connected = { ...connected, browserRegisteredMs: registeredAt.ms, panelRecoveredMs: Date.now() - startedAt };
  check('the_panel_follows_a_late_registration_without_being_reopened',
    connected.state === 'connected' && connected.banner === null
      && (await targets()).filter(target => target.url.endsWith('sidebar.html')).length === before.length + 1,
    JSON.stringify({ connected, targets: (await targets()).filter(target => target.url.endsWith('sidebar.html')).length }));

  // The service goes away: the panel must say so accurately.
  await endpoint.close();
  endpoint = null;
  const dropped = await until(async () => { const value = await read(); return value?.state === 'offline' ? value : null; }, { label: '面板报告断开', timeout: 20000 });
  report.dropped = dropped;
  check('a_disconnect_is_reported_accurately',
    dropped.state === 'offline' && typeof dropped.banner === 'string' && dropped.banner.includes('连接已断开') && !dropped.banner.includes('请重新 browsers'),
    JSON.stringify(dropped));

  // The service comes back on the same port; the panel follows again.
  second = await createBroker({ stateDir, warmSessions: false });
  await options.evaluate(value => chrome.storage.local.set({ endpoint: value }), { port: second.port, token: second.token });
  const recovered = await until(async () => { const value = await read(); return value?.state === 'connected' ? value : null; }, { label: '面板再次恢复', timeout: 40000 });
  report.recovered = recovered;
  check('the_panel_recovers_when_the_service_returns',
    recovered.state === 'connected' && recovered.banner === null
      && (await targets()).filter(target => target.url.endsWith('sidebar.html')).length === before.length + 1,
    JSON.stringify(recovered));

  const state = await pageState();
  report.page = state;
  check('recovery_never_replays_an_action', state.saves === '0' && state.title === '' && state.picked === '未选择', JSON.stringify(state));

  report.finishedAt = new Date().toISOString();
  await fs.writeFile(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\n全部 ${report.checks.length} 项通过；报告 ${path.join(runDir, 'report.json')}`);
} finally {
  cdp?.close();
  await context?.close().catch(() => {});
  await endpoint?.close().catch(() => {});
  await second?.close().catch(() => {});
  server.close();
  if (!process.env.MORI_KEEP_RUN_DIR) await fs.rm(runDir, { recursive: true, force: true });
}
