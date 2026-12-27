import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ROOT } from '../lib/paths.mjs';
import { isolatedChromiumExtension } from './isolated-chromium.mjs';

const implementation = process.env.EMAO_LATENCY_BASELINE_ROOT || ROOT;
const { createBroker } = await import(pathToFileURL(path.join(implementation, 'lib/broker.mjs')));
const { requestAt } = await import(pathToFileURL(path.join(implementation, 'lib/client.mjs')));
const output = process.env.EMAO_BROWSER_TEST_REPORT;
assert.ok(output, 'Set EMAO_BROWSER_TEST_REPORT to an isolated output path');
const runDir = await fs.mkdtemp(path.join(path.dirname(output), 'visual-profile-'));
const stateDir = path.join(runDir, 'bridge');
const recording = process.env.EMAO_RECORD_VISUAL === '1';
const report = { recording, baseline: implementation !== ROOT, actions: [], frames: [] };
const fixture = await fs.readFile(new URL('./fixtures/visual-flow.html', import.meta.url));
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(fixture); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) {
  const end = Date.now() + 30000;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await wait(50); }
  throw Error('Connection timeout');
}
let browser, broker, client, cdp, sessionId;
const frameData = [];
function pipeConnection(child) {
  let id = 0, buffer = Buffer.alloc(0);
  const pending = new Map();
  child.stdio[4].on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    let end;
    while ((end = buffer.indexOf(0)) >= 0) {
      const message = JSON.parse(buffer.subarray(0, end)); buffer = buffer.subarray(end + 1);
      if (message.method === 'Page.screencastFrame') {
        const { data, metadata, sessionId: frameId } = message.params;
        const ack = cdp('Page.screencastFrameAck', { sessionId: frameId }, message.sessionId);
        void ack.catch(() => {});
        frameData.push(Buffer.from(data, 'base64'));
        report.frames.push({ t: metadata.timestamp, received: Date.now(), ...metadata });
      }
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id); clearTimeout(entry.timer);
      if (message.error) entry.reject(Error(message.error.message)); else entry.resolve(message.result);
    }
  });
  child.on('exit', () => { for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(Error('Browser exited')); } pending.clear(); });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const request = ++id, timer = setTimeout(() => { pending.delete(request); reject(Error(`${method} timeout`)); }, 15000);
    pending.set(request, { resolve, reject, timer });
    child.stdio[3].write(JSON.stringify({ id: request, method, params, ...(sessionId && { sessionId }) }) + '\0');
  });
}
async function attach(targetId) {
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await cdp('Runtime.enable', {}, sessionId);
  return { sessionId, evaluate: async (fn, arg) => {
    const response = await cdp('Runtime.evaluate', { expression: `(${fn.toString()})(${JSON.stringify(arg) ?? 'undefined'})`, returnByValue: true, awaitPromise: true }, sessionId);
    if (response.exceptionDetails) throw Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  } };
}
try {
  broker = await createBroker({ stateDir });
  const extension = await isolatedChromiumExtension(runDir, path.join(implementation, 'adapters/chromium/extension'));
  const executable = process.env.EMAO_BROWSER_CHROME || path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  browser = spawn(executable, ['--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking', '--window-size=1200,900', `--user-data-dir=${path.join(runDir, 'profile')}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  cdp = pipeConnection(browser);
  report.browser = (await cdp('Browser.getVersion')).product;
  await cdp('Extensions.loadUnpacked', { path: extension });
  const worker = await attach((await until(async () => (await cdp('Target.getTargets')).targetInfos.find(t => t.type === 'service_worker' && t.url.endsWith('/bridge.js')))).targetId);
  await until(() => worker.evaluate(() => typeof chrome !== 'undefined' && !!chrome.storage?.local));
  await worker.evaluate(endpoint => chrome.storage.local.set({ endpoint, emaoLanguage: 'zh-CN', overlay: true, pointerMotion: 'smooth' }), { port: broker.port, token: broker.token });
  const browserId = await until(async () => (await requestAt(broker, { action: 'browsers' })).browsers[0]?.id);
  client = new Client({ name: 'mori-visual-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(implementation, 'bin/mcp-server.mjs'), '--state-dir', stateDir], env: { EMAO_AGENT_SESSION_ID: 'visual-round3', EMAO_BROWSER_DEFAULT_BROWSER: browserId } }));
  const page = await attach((await cdp('Target.createTarget', { url, background: false })).targetId);
  sessionId = page.sessionId;
  await until(() => page.evaluate(() => document.readyState === 'complete' && !document.hidden && typeof resetRun === 'function'));
  const p = (await requestAt(broker, { browserId, action: 'list_pages' })).pages.find(p => p.url === url);
  assert.ok(p);
  const tabId = Number(p.id.split(':t').at(-1));
  await worker.evaluate(async tabId => chrome.scripting.executeScript({target:{tabId},func:()=>{
    globalThis.visualProbe = { flights: [], input: [] };
    const animate = Element.prototype.animate;
    Element.prototype.animate = function(frames, options) {
      if (this.classList.contains('pointer') && Array.isArray(frames) && frames[0]?.translate) visualProbe.flights.push({ t:performance.now(), from:frames[0].translate, to:frames.at(-1).translate, duration:typeof options==='number'?options:options.duration });
      return animate.call(this,frames,options);
    };
    document.addEventListener('mousedown', event=>{
      const host=document.querySelector('emao-overlay'),root=host&&chrome.dom.openOrClosedShadowRoot(host),pointer=root?.querySelector('.pointer');
      visualProbe.input.push({ id:event.target.id,t:performance.now(),trusted:event.isTrusted,x:event.clientX,y:event.clientY,position:pointer&&getComputedStyle(pointer).translate,flight:pointer?.getAnimations().length,press:pointer?.querySelector('svg').getAnimations().length,effects:root?.querySelectorAll('.effect').length });
    },true);
  }}),tabId);
  const mcp = async args => {
    const started = performance.timeOrigin + performance.now();
    const r = await client.callTool({ name: 'emao_browser', arguments: { pageId: p.id, taskId: 'visual-round3', ...args } }, undefined, { timeout: 120000 });
    assert.ok(!r.isError, r.content[0]?.text);
    const result = JSON.parse(r.content[0].text);
    report.actions.push({ args, started, ack: performance.timeOrigin + performance.now(), status: result.status, completed: result.completed?.length, stopped: result.stopped });
    assert.notEqual(result.status, 'stopped', JSON.stringify(result.stopped));
    return result;
  };
  const click = selector => ({ action: 'click', selector });
  const batch = steps => mcp({ action: 'batch', steps });
  // Attach the normal input debugger before timing so its infobar cannot resize
  // the viewport midway through the first approach. No input is dispatched.
  await mcp({ action:'evaluate', world:'main', script:'() => document.hidden' });
  await wait(250);
  const snap = await mcp({ action: 'snapshot', compact: true });
  const ten = Array.from({ length: 10 }, (_, i) => ({ action: 'click', ref: snap.controls.find(c => c.name === `按钮 ${i+1}`).ref }));
  report.startState = await page.evaluate(() => resetRun());
  if (recording) {
    await cdp('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: 1100, maxHeight: 800, everyNthFrame: 2 }, sessionId);
    await until(() => frameData.length);
  }
  await wait(350);
  await page.evaluate(() => armRun());
  await batch(ten);
  await wait(500);
  await mcp(click('#stage-toggle'));
  await batch(['#nw','#se','#ne','#sw','#center'].map(click));
  await mcp({action:'snapshot',compact:true});
  await wait(1950);
  report.idle = await worker.evaluate(async tabId=>(await chrome.scripting.executeScript({target:{tabId},func:()=>{
    const root=chrome.dom.openOrClosedShadowRoot(document.querySelector('emao-overlay')),pointer=root.querySelector('.pointer');
    return {position:getComputedStyle(pointer).translate,opacity:Number(getComputedStyle(pointer).opacity),flight:pointer.getAnimations().filter(a=>a.effect.getKeyframes().some(f=>f.translate)).length};
  }}))[0].result,tabId);
  await mcp(click('#se'));
  await wait(250);
  await mcp(click('#nw'));
  await wait(350);
  await mcp(click('#nw'));
  await mcp(click('#stage-exit'));
  await mcp({ action: 'scroll', y: 650 });
  await batch([click('#open'), { action:'select', selector:'#category', text:'文档' }, { action:'fill', selector:'#query', text:'示例' }, click('#apply'), { action:'wait', selector:'#ready', timeout:3000 }, click('#choose')]);
  await wait(2000);
  report.page = await page.evaluate(() => ({ events, paints, eventTimings, visibility, hidden:document.hidden, timeOrigin:performance.timeOrigin, count:count.textContent, selected:category.value, query:query.value, chosen:choose.classList.contains('done') }));
  report.overlay = await worker.evaluate(async tabId=>(await chrome.scripting.executeScript({target:{tabId},func:()=>visualProbe}))[0].result,tabId);
  assert.equal(report.page.count, '10 / 10');
  assert.equal(report.page.hidden, false);
  assert.ok(report.page.visibility.every(e=>!e.hidden),'The test page remained visible');
  assert.equal(report.page.selected, '文档'); assert.equal(report.page.query, '示例'); assert.ok(report.page.chosen);
  assert.deepEqual(report.page.events.filter(e => e.type === 'click').map(e => e.id), [...Array.from({length:10},(_,i)=>`b${i+1}`),'stage-toggle','nw','se','ne','sw','center','se','nw','nw','stage-exit','open','apply','choose']);
  assert.ok(report.page.events.filter(e => e.type === 'click').every(e => e.trusted && !e.hidden));
  if (!report.baseline) {
    const point = value => value.split(' ').map(parseFloat);
    const distance = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1]);
    const flights = report.overlay.flights;
    assert.ok(distance(point(flights[0].from),point(flights[0].to)) < 40);
    assert.ok(flights.slice(1).every((f,i)=>distance(point(f.from),point(flights[i].to)) < 2), 'Pointer continued from its preceding landing');
    assert.equal(report.idle.opacity,0,'Pointer fades in place during idle');
    assert.equal(report.idle.flight,0);
    const center=report.overlay.input.find(e=>e.id==='center');
    assert.ok(distance(point(report.idle.position),point(center.position))<2, 'Idle pointer retains the last landing');
    assert.ok(report.overlay.input.every(e=>e.flight===0&&e.press===1&&distance(point(e.position),[e.x,e.y])<2), 'Every trusted input was aligned with the landed pointer');
    assert.equal(report.overlay.input[0].effects,0,'No click pulse before the first native input');
  }
  if (!recording) {
    await page.evaluate(() => { scrollTo(0,0);resetRun(20); });
    const snapshot = await mcp({action:'snapshot',compact:true});
    const refs = Array.from({length:10},(_,i)=>({action:'click',ref:snapshot.controls.find(c=>c.name===`按钮 ${i+1}`).ref}));
    await page.evaluate(() => armRun());
    await batch([...refs,...refs.slice().reverse()]);
    await wait(150);
    report.twenty = await page.evaluate(() => ({events,paints,eventTimings,visibility,hidden:document.hidden,timeOrigin:performance.timeOrigin,count:count.textContent}));
    assert.equal(report.twenty.count,'20 / 20');
    assert.deepEqual(report.twenty.events.filter(e=>e.type==='click').map(e=>e.id),[...Array.from({length:10},(_,i)=>`b${i+1}`),...Array.from({length:10},(_,i)=>`b${10-i}`)]);
    assert.ok(report.twenty.events.filter(e=>e.type==='click').every(e=>e.trusted&&!e.hidden));
  }
} catch (error) { report.error = String(error); throw error; }
finally {
  if (recording && sessionId) await cdp('Page.stopScreencast', {}, sessionId).catch(() => {});
  report.ended = Date.now();
  await client?.close().catch(() => {});
  await cdp?.('Browser.close').catch(() => {});
  if (browser) { for (let i=0;i<30 && browser.exitCode===null && browser.signalCode===null;i++) await wait(100); if (browser.exitCode===null && browser.signalCode===null) browser.kill(); }
  await broker?.close().catch(() => {});
  await new Promise(resolve => server.close(resolve));
  if (recording) {
    const frames = `${output}.frames`; await fs.mkdir(frames, {recursive:true});
    for (let i=0;i<frameData.length;i++) await fs.writeFile(path.join(frames, `${String(i).padStart(5,'0')}.jpg`), frameData[i]);
  }
  await fs.writeFile(output, JSON.stringify(report,null,2));
  await fs.rm(runDir, {recursive:true,force:true,maxRetries:5,retryDelay:100});
  console.log(output);
}
