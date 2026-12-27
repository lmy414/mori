import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ROOT } from '../lib/paths.mjs';
import { isolatedChromiumExtension } from './isolated-chromium.mjs';

const baseline = !!process.env.EMAO_LATENCY_BASELINE_ROOT;
const implementation = process.env.EMAO_LATENCY_BASELINE_ROOT || ROOT;
const { createBroker } = await import(pathToFileURL(path.join(implementation, 'lib/broker.mjs')));
const { requestAt } = await import(pathToFileURL(path.join(implementation, 'lib/client.mjs')));
const runDir = await fs.mkdtemp(path.join(process.env.EMAO_BROWSER_TEST_DIR || os.tmpdir(), 'mori-round2-'));
const stateDir = path.join(runDir, 'bridge');
const report = { baseline, environment: 'isolated Edge headless, real hidden/visible tabs, default smooth overlay', runs: [], checks: [] };
const fixture = await fs.readFile(new URL('./fixtures/latency-demo.html', import.meta.url), 'utf8');
const server = http.createServer((req, res) => {
  if (req.url === '/foreign.css') {
    res.writeHead(200, { 'Content-Type': 'text/css', 'Cache-Control': 'no-store' });
    return res.end('a:hover { outline: 1px solid black }');
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(fixture);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/?case=background`;
let browser, broker, client, cdp;
const until = async fn => {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error('connection timeout');
};

// A private pipe avoids changing page focus or visibility through emulation.
function pipeConnection(child) {
  let id = 0, buffer = Buffer.alloc(0);
  const pending = new Map();
  child.stdio[4].on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    let end;
    while ((end = buffer.indexOf(0)) >= 0) {
      const message = JSON.parse(buffer.subarray(0, end));
      buffer = buffer.subarray(end + 1);
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(Error(message.error.message));
      else entry.resolve(message.result);
    }
  });
  child.on('exit', () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(Error('isolated browser exited'));
    }
    pending.clear();
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const request = ++id;
    const timer = setTimeout(() => { pending.delete(request); reject(Error(`${method} timeout`)); }, 15000);
    pending.set(request, { resolve, reject, timer });
    child.stdio[3].write(JSON.stringify({ id: request, method, params, ...(sessionId && { sessionId }) }) + '\0');
  });
}
async function attach(targetId) {
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await cdp('Runtime.enable', {}, sessionId);
  return { targetId, sessionId, evaluate: async (fn, arg) => {
    const response = await cdp('Runtime.evaluate', { expression: `(${fn.toString()})(${JSON.stringify(arg) ?? 'undefined'})`, returnByValue: true, awaitPromise: true }, sessionId);
    if (response.exceptionDetails) throw Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  } };
}
try {
  broker = await createBroker({ stateDir });
  const extension = await isolatedChromiumExtension(runDir, path.join(implementation, 'adapters/chromium/extension'));
  const executablePath = process.env.EMAO_BROWSER_CHROME || path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  browser = spawn(executablePath, ['--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking', '--window-size=1280,900', `--user-data-dir=${path.join(runDir, 'profile')}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  cdp = pipeConnection(browser);
  report.browser = (await cdp('Browser.getVersion')).product;
  await cdp('Extensions.loadUnpacked', { path: extension });
  const worker = await attach((await until(async () => (await cdp('Target.getTargets')).targetInfos.find(target => target.type === 'service_worker' && target.url.endsWith('/bridge.js')))).targetId);
  await until(() => worker.evaluate(() => typeof chrome !== 'undefined' && !!chrome.storage?.local));
  await worker.evaluate(endpoint => chrome.storage.local.set({ endpoint, emaoLanguage: 'zh-CN', overlay: true, pointerMotion: 'smooth' }), { port: broker.port, token: broker.token });
  const browserId = await until(async () => (await requestAt(broker, { action: 'browsers' })).browsers[0]?.id);
  const call = args => requestAt(broker, { browserId, sessionId: 'round2', taskId: 'round2', ...args });
  client = new Client({ name: 'mori-round2-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(implementation, 'bin/mcp-server.mjs'), '--state-dir', stateDir], env: { EMAO_AGENT_SESSION_ID: 'round2', EMAO_BROWSER_DEFAULT_BROWSER: browserId } }));
  const mcp = async args => {
    const r = await client.callTool({ name: 'emao_browser', arguments: { taskId: 'round2', ...args } }, undefined, { timeout: 120000 });
    assert.ok(!r.isError, r.content[0]?.text);
    return JSON.parse(r.content[0].text);
  };
  const page = await attach((await cdp('Target.createTarget', { url, background: false })).targetId);
  await until(() => page.evaluate(() => document.readyState === 'complete' && typeof resetRun === 'function'));
  const other = (await cdp('Target.createTarget', { url: 'about:blank', background: true })).targetId;
  await cdp('Target.activateTarget', { targetId: other });
  await until(() => page.evaluate(() => document.hidden));
  const p = (await call({ action: 'list_pages' })).pages.find(p => p.url === url);
  assert.ok(p);
  const tabId = Number(p.id.split(':t').at(-1));
  const snapshot = () => mcp({ action: 'snapshot', pageId: p.id, compact: true });
  let current = await snapshot();
  await worker.evaluate(() => {
    globalThis.latencyTrace = { ws: [], cdp: [], scripts: [] };
    globalThis.__EMAO_LATENCY_DIAGNOSTICS__ = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function(data) {
      const m = JSON.parse(data);
      if (m.type === 'result') latencyTrace.ws.push({ at: performance.now(), bytes: new TextEncoder().encode(data).length, observation: !!m.result?.observation, dispatched: !!m.result?.dispatched });
      return send.call(this, data);
    };
    const command = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = async (target, method, params = {}) => {
      const start = performance.now();
      let result;
      try { result = await command(target, method, params); return result; }
      finally {
        latencyTrace.cdp.push({ method, type: params.type, start, wall: performance.now() - start,
          ...(method === 'DOMDebugger.getEventListeners' && { depth: params.depth, listeners: result?.listeners.map(listener => listener.type).filter(type => /^(?:mouse|pointer)(?:enter|leave|over|out|move)$|^dragstart$/i.test(type)) }) });
      }
    };
    const script = chrome.scripting.executeScript;
    chrome.scripting.executeScript = async args => {
      const start = performance.now();
      const stage = args.args?.[0]?.action || (args.args?.[0]?.operationId ? 'marked-or-verify' : 'script');
      let result;
      try { result = await script(args); return result; }
      finally {
        const value = result?.[0]?.result?.value;
        latencyTrace.scripts.push({ stage, start, wall: performance.now() - start, ...(typeof value?.ordinary === 'boolean' && { ordinary: value.ordinary }), ...(value?.diagnostic && { diagnostic: value.diagnostic }) });
      }
    };
  });
  const stats = () => worker.evaluate(async tabId => (await chrome.scripting.executeScript({ target: { tabId }, func: () => globalThis.__EMAO_PAGE_TOOLS__.scanStats() }))[0].result, tabId);
  const sequence = Array.from({ length: 10 }, (_, i) => i + 1);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  // Same selector structure and layout-affecting declarations as the two
  // rules identified in the daily profile. Use a neutral, local class name.
  const lateCss = `a:where(.unrelated-link):active, a:where(.unrelated-link):hover,
    :where(.unrelated-link) a:active, :where(.unrelated-link) a:hover {
      text-decoration: underline solid currentColor; text-decoration-thickness: 1px;
      outline: 1px solid currentColor;
    }`;
  async function lateStyle() {
    return page.evaluate(css => {
      const style = document.createElement('style');
      style.id = 'round2-late-style';
      style.textContent = css;
      document.head.append(style);
      return performance.now();
    }, lateCss);
  }
  async function reload() {
    const previous = await page.evaluate(() => performance.timeOrigin);
    await cdp('Page.reload', {}, page.sessionId);
    await until(() => page.evaluate(before => performance.timeOrigin !== before && document.readyState === 'complete' && typeof resetRun === 'function', previous).catch(() => false));
    current = await snapshot();
  }
  const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)];
  async function measure(name, ids, options = {}) {
    const refs = ids.map(i => current.controls.find(c => c.name === `测试按钮 ${i}`).ref);
    const before = await stats();
    const startState = (await mcp({ action: 'evaluate', pageId: p.id, revision: current.revision, world: 'main', script: '() => {resetRun();return {age:performance.now(),hidden:document.hidden,timeOrigin:performance.timeOrigin}}' })).result;
    await worker.evaluate(() => { latencyTrace.cdp = []; latencyTrace.ws = []; latencyTrace.scripts = []; __EMAO_LATENCY_DIAGNOSTICS__.length = 0; });
    const start = performance.now();
    const wallStartEpoch = performance.timeOrigin + start;
    const insertion = options.late ? wait(120).then(lateStyle) : undefined;
    const result = await mcp({ action: 'batch', pageId: p.id, revision: current.revision, steps: refs.map(ref => ({ action: 'click', ref })) });
    const wall = performance.now() - start;
    const insertionAge = await insertion;
    const events = await page.evaluate(() => events);
    const trace = await worker.evaluate(() => ({ ...latencyTrace, decisions: __EMAO_LATENCY_DIAGNOSTICS__, timeOrigin: performance.timeOrigin }));
    const after = await stats();
    const intervals = events.map((event, i) => i ? event.t - events[i - 1].t : startState.timeOrigin + event.t - wallStartEpoch);
    const moves = trace.cdp.filter(e => e.type === 'mouseMoved');
    const record = { name, ids, startState, wallStartEpoch, wall, insertionAge, events, intervals,
      p50: percentile(intervals, .5), p95: percentile(intervals, .95), max: Math.max(...intervals), long: intervals.filter(x => x > 1000).length,
      fiveSecondMoves: moves.filter(e => e.wall >= 4500 && e.wall <= 5500).length, moveCount: moves.length,
      status: result.status, completed: result.completed.length, stopCode: result.stopped?.code, calls: 1, observations: after.observations - before.observations, treeWalks: after.treeWalks - before.treeWalks,
      wsBytes: trace.ws.reduce((sum, frame) => sum + frame.bytes, 0), toolBytes: Buffer.byteLength(JSON.stringify(result)), trace };
    report.runs.push(record);
    console.log(JSON.stringify({ name, wall, moves: record.moveCount, long: record.long, max: record.max, observations: record.observations, hidden: events.every(e => e.hidden), insertionAge }));
    // The old eligibility check can change between prepare and verify as a
    // late stylesheet arrives. Preserve that safe stop and the executed
    // prefix rather than discarding the sample or replaying any input.
    const lateBaselineStop = baseline && options.late && result.status === 'stopped' && result.stopped?.code === 'STALE_TARGET';
    if (!lateBaselineStop) assert.equal(result.status, options.stopped ? 'stopped' : 'completed', JSON.stringify(result.stopped));
    const expected = options.stopped ? [] : lateBaselineStop ? ids.slice(0, result.completed.length) : ids;
    assert.deepEqual(events.map(e => e.id), expected.map(i => `b${i}`));
    assert.ok(events.every(e => e.trusted));
    assert.ok(events.every(e => e.hidden === startState.hidden));
    assert.equal(record.observations, 1);
    assert.ok(record.treeWalks <= 1, `${name} repeated structural walks`);
    if (options.move) assert.ok(moves.length > 0, `${name} lost native move semantics`);
    if (!baseline && options.fast) {
      if (startState.hidden) assert.equal(moves.length, 0, `${name} ordinary hidden target unexpectedly moved`);
      assert.ok(wall < (ids.length === 20 ? 4000 : 2000), `${name} exceeded batch latency target`);
      if (startState.hidden) assert.ok(record.max < 500, `${name} exceeded per-click latency target`);
    }
    if (!baseline && options.reason) assert.ok(trace.decisions.some(d => d.stage === 'click-decision' && d.reason === options.reason), `${name} missing decision reason`);
    report.checks.push(name);
    return record;
  }
  for (let round = 1; round <= 3; round++) {
    if (round !== 1) await reload();
    await measure(`cold-${round}`, sequence, { late: true, fast: true });
  }
  // Fresh documents provide the exact 5s and 30s ages. Reuse the 30s page,
  // its references and its late rules for the subsequent long-lived runs.
  const untilAge = async age => wait(Math.max(0, age - await page.evaluate(() => performance.now())));
  await reload();
  await untilAge(1500);
  await lateStyle();
  await untilAge(5000);
  await measure('settled-5s', sequence, { fast: true });
  await reload();
  await untilAge(1500);
  await lateStyle();
  await untilAge(30000);
  await measure('settled-30s', sequence, { fast: true });
  await measure('cross-batch-reverse', [...sequence].reverse(), { fast: true });
  await measure('twenty', [...sequence, ...sequence], { fast: true });
  await untilAge(170000);
  await measure('settled-170s-three', [8, 1, 1], { fast: true });
  await measure('settled-170s-ten', sequence, { fast: true });
  await cdp('Target.activateTarget', { targetId: page.targetId });
  await until(() => page.evaluate(() => !document.hidden));
  for (let i = 1; i <= 3; i++) await measure(`visible-${i}`, sequence, { fast: true });
  await cdp('Target.activateTarget', { targetId: other });
  await until(() => page.evaluate(() => document.hidden));
  if (!baseline) {
    // Keep the actual late rules in place for the positive/negative controls.
    await page.evaluate(() => {
      const host = document.body.appendChild(document.createElement('div'));
      host.id = 'unrelated-panel'; host.style.display = 'none';
      const root = host.attachShadow({ mode: 'open' });
      const child = root.appendChild(document.createElement('span'));
      child.addEventListener('pointermove', () => {});
      const frame = root.appendChild(document.createElement('iframe'));
      frame.style.display = 'none';
    });
    await measure('after-visible', [1], { fast: true });
    await measure('unrelated-shadow-listener', [8, 1, 1], { fast: true });
    await page.evaluate(() => {
      const sheet = document.querySelector('#round2-late-style').sheet;
      sheet.insertRule('a:is(.unrelated-link, .other-link)[data-panel]:hover { display:none }', sheet.cssRules.length);
    });
    await measure('unrelated-functional-attribute', [1, 2, 3], { fast: true });
    await page.evaluate(() => {
      const target = document.querySelector('#round2-late-style').sheet;
      target.insertRule('#b1:where(button):hover + #b2 { visibility:hidden }', target.cssRules.length);
    });
    await measure('live-cssom-related', [1], { move: true, reason: 'css-hover' });
    await page.evaluate(() => { const sheet = document.querySelector('#round2-late-style').sheet; sheet.deleteRule(sheet.cssRules.length - 1); });
    await measure('cssom-removed-recovery', [2], { fast: true });
    await measure('cssom-removed', [1, 2, 3], { fast: true });
    await page.evaluate(() => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync('#grid:has(#b1:hover) #b2 { visibility:hidden }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      window.round2Adopted = sheet;
    });
    await measure('related-has', [1], { move: true, reason: 'css-hover' });
    await page.evaluate(() => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter(s => s !== round2Adopted); });
    await measure('adopted-removed-recovery', [2], { fast: true });
    await page.evaluate(() => {
      const style = document.head.appendChild(document.createElement('style'));
      style.id = 'nested-hover';
      style.textContent = '#b1:hover { & + #b2 { visibility:hidden } }';
    });
    await measure('related-nested', [1], { move: true, reason: 'css-hover' });
    await page.evaluate(() => document.querySelector('#nested-hover').remove());
    await page.evaluate(async port => {
      const link = document.createElement('link');
      link.id = 'unreadable-sheet'; link.rel = 'stylesheet';
      link.href = `http://localhost:${port}/foreign.css`;
      await new Promise((resolve, reject) => { link.onload = resolve; link.onerror = reject; document.head.append(link); });
    }, server.address().port);
    await measure('unreadable-stylesheet', [2], { move: true, reason: 'unreadable-stylesheet' });
    await page.evaluate(() => document.querySelector('#unreadable-sheet').remove());
    await measure('unreadable-removed', [1, 2, 3], { fast: true });
    await page.evaluate(() => { window.round2Hover = () => { document.body.dataset.hoverSeen = 'true'; }; document.addEventListener('pointermove', round2Hover); });
    await measure('late-delegated-hover', [1], { move: true, reason: 'hover-listener' });
    assert.equal(await page.evaluate(() => document.body.dataset.hoverSeen), 'true');
    await page.evaluate(() => { document.removeEventListener('pointermove', round2Hover); });
    await measure('listener-removed-recovery', [2], { fast: true });
    await page.evaluate(() => {
      const button = document.querySelector('#b1');
      window.round2Leave = () => { document.body.dataset.leftPrevious = 'true'; };
      button.addEventListener('pointerleave', round2Leave);
    });
    await measure('previous-hover-entry', [1], { move: true, reason: 'hover-listener' });
    await measure('previous-hover-exit', [2], { move: true, reason: 'hover-listener' });
    assert.equal(await page.evaluate(() => document.body.dataset.leftPrevious), 'true');
    await page.evaluate(() => document.querySelector('#b1').removeEventListener('pointerleave', round2Leave));
    await page.evaluate(() => { const b = document.querySelector('#b1'); b.addEventListener('pointermove', () => { b.style.transform = 'translateX(15px)'; }, { once: true }); });
    await measure('hover-target-drift', [1], { move: true, reason: 'hover-listener', stopped: true });
    await page.evaluate(() => { document.querySelector('#b1').style.transform = ''; });
    current = await snapshot();
    await measure('drift-recovery', [1], { move: true, reason: 'previous-pointer-state' });
    await page.evaluate(() => {
      const panel = document.body.appendChild(document.createElement('div'));
      panel.style.display = 'none';
      for (let i = 0; i < 1500; i++) panel.append(document.createElement('span'));
      document.querySelector('#b1').addEventListener('click', () => panel.append(document.createElement('span')), { once: true });
    });
    current = await snapshot();
    await measure('complex-dom-local-mutation', sequence, { fast: true });
  }
} catch (error) {
  report.error = String(error);
  throw error;
} finally {
  await client?.close().catch(() => {});
  await cdp?.('Browser.close').catch(() => {});
  if (browser) {
    for (let i = 0; i < 30 && browser.exitCode === null && browser.signalCode === null; i++) await new Promise(resolve => setTimeout(resolve, 100));
    if (browser.exitCode === null && browser.signalCode === null) browser.kill();
  }
  await broker?.close().catch(() => {});
  await new Promise(resolve => server.close(resolve));
  const output = process.env.EMAO_BROWSER_TEST_REPORT || path.join(runDir, 'report.json');
  await fs.writeFile(output, JSON.stringify(report, null, 2));
  if (process.env.EMAO_BROWSER_TEST_REPORT) await fs.rm(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  console.log('Report: ' + output);
}
