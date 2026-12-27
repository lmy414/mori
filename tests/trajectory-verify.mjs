import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { artifactDir, createLatencyHarness, delay, now, until } from './latency-harness.mjs';

const output = path.resolve(process.env.MORI_TRAJECTORY_REPORT || path.join(artifactDir, 'trajectory-verify.json'));
const html = `<!doctype html><meta charset="utf-8"><title>Mori trajectory fixture</title>
<style>html,body{margin:0;background:white;color:#202020;font:16px sans-serif}input,button{position:absolute;padding:12px;font:inherit;border:1px solid #999;background:#fff}#anchor{left:60px;top:100px}#title{left:400px;top:125px;width:220px}#description{left:90px;top:340px;width:240px}#save{left:680px;top:260px}#finish{left:310px;top:500px}output{position:absolute;left:60px;top:560px}</style>
<button id="anchor" type="button">Start</button><input id="title" aria-label="Title"><input id="description" aria-label="Description">
<button id="save" type="button">Save draft</button><button id="finish" type="button">Finish local check</button><output id="result"></output>
<script>save.onclick=()=>result.textContent='saved';finish.onclick=()=>result.textContent+=' and checked';</script>`;
const report = { status: 'running', assertions: {}, moves: [], frames: [], events: [], screencast: [] };
let h, recording = false;

// Run in the extension's privileged isolated world. This observes the actual
// computed position of the closed-shadow-root pointer on every browser frame.
// It has no access to the motion plan and does not alter the rendered overlay.
function installRecorder() {
  const frames = [], events = [];
  const read = () => {
    const host = document.querySelector('emao-overlay');
    const root = host && chrome.dom.openOrClosedShadowRoot(host);
    const pointer = root?.querySelector('.pointer'), layer = root?.querySelector('.layer');
    const css = pointer && getComputedStyle(pointer), [x, y] = (css?.translate || '').split(' ').map(parseFloat);
    const arrow = pointer?.querySelector('svg'), rect = arrow?.getBoundingClientRect();
    const visible = !!pointer && !document.hidden && !pointer.hidden && !layer.hidden && css.display !== 'none' && css.visibility !== 'hidden' && Number(css.opacity) > .05 && rect.width > 0;
    return { at: performance.timeOrigin + performance.now(), hidden: document.hidden, closed: !!host && host.shadowRoot === null,
      visible, x: Number.isFinite(x) ? x : null, y: Number.isFinite(y) ? y : null, opacity: css && Number(css.opacity),
      arrow: rect && { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, moving: !!pointer?.getAnimations().some(a => a.playState === 'running') };
  };
  let tick;
  const sample = () => { frames.push(read()); tick = requestAnimationFrame(sample); };
  const event = e => {
    const el = e.target;
    if (!['anchor', 'title', 'description', 'save', 'finish'].includes(el.id)) return;
    const rect = el.getBoundingClientRect();
    events.push({ ...read(), type: e.type, target: el.id, trusted: e.isTrusted, value: el.value ?? null,
      center: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, eventPoint: { x: e.clientX, y: e.clientY } });
  };
  const types = ['pointerover', 'input', 'change', 'pointerdown', 'click'];
  for (const type of types) document.addEventListener(type, event, true);
  tick = requestAnimationFrame(sample);
  globalThis.__moriTrajectoryRecorder = { read, stop() { cancelAnimationFrame(tick); for (const type of types) document.removeEventListener(type, event, true); return { frames, events }; } };
  return true;
}

try {
  h = await createLatencyHarness({ name: 'trajectory', html, warmSessions: false, agents: [] });
  const { page, worker, edge } = h;
  report.browser = { version: edge.version.product, executable: edge.executable, profile: edge.profile, headless: false };
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  const info = await h.info();
  const run = (args, signal) => h.request({ pageId: info.id, revision: info.revision, sessionId: 'trajectory-verification', ...args }, signal);
  const inExtension = async func => worker.evaluate(`chrome.scripting.executeScript({target:{tabId:${info.tabId}},func:${func.toString()}}).then(r=>r[0].result)`);
  await inExtension(installRecorder);
  await run({ action: 'hover', selector: '#anchor' });
  const anchor = await until(async () => { const frame = await inExtension(() => globalThis.__moriTrajectoryRecorder.read()); return frame.visible && frame; }, 'visible starting pointer');
  const viewport = await page.evaluate('({width:innerWidth,height:innerHeight,hidden:document.hidden,dpr:devicePixelRatio,reduced:matchMedia("(prefers-reduced-motion: reduce)").matches})');
  assert.equal(viewport.hidden, false); assert.equal(viewport.reduced, false);
  report.viewport = viewport;
  const center = await page.evaluate('(()=>{const r=document.querySelector("#anchor").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
  assert.ok(Math.hypot(anchor.x - center.x, anchor.y - center.y) <= 3);
  const captures = [];
  const frameEvent = (data, sessionId) => {
    if (sessionId !== page.sessionId) return;
    void page.send('Page.screencastFrameAck', { sessionId: data.sessionId }).catch(() => {});
    captures.push({ at: data.metadata.timestamp ? data.metadata.timestamp * 1000 : now(), receivedAt: now(), metadata: data.metadata, data: data.data });
  };
  edge.events.on('Page.screencastFrame', frameEvent);
  await page.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 }); recording = true;
  const start = now();
  const result = await run({ action: 'sequence', operations: [
    { action: 'fill', selector: '#title', text: 'Mori trajectory title' },
    { action: 'fill', selector: '#description', text: 'Mori trajectory description' },
    { action: 'click', selector: '#save' },
    { action: 'click', selector: '#finish' },
  ] });
  const end = now();
  await delay(100);
  await page.send('Page.stopScreencast'); recording = false;
  edge.events.off('Page.screencastFrame', frameEvent);
  const sampled = await inExtension(() => globalThis.__moriTrajectoryRecorder.stop());
  report.frames = sampled.frames;
  report.events = sampled.events;
  report.elapsedMs = end - start;
  report.sequence = result;
  assert.equal(result.status, 'completed', JSON.stringify(result.stopped));
  assert.equal(result.completed.length, 4);
  report.final = await page.evaluate('({title:document.querySelector("#title").value,description:document.querySelector("#description").value,result:document.querySelector("output").textContent,hidden:document.hidden})');
  let previous = { ...anchor, center };
  for (const [target, type] of [['title', 'input'], ['description', 'input'], ['save', 'click'], ['finish', 'click']]) {
    const event = sampled.events.find(event => event.target === target && event.type === type && event.at >= start);
    assert.ok(event, `${target}: actual ${type} event`);
    const frames = sampled.frames.filter(frame => frame.at >= previous.at && frame.at <= event.at && frame.visible);
    const intermediate = frames.filter(frame => Math.hypot(frame.x - previous.center.x, frame.y - previous.center.y) > 3 && Math.hypot(frame.x - event.center.x, frame.y - event.center.y) > 3 && frame.moving);
    const distinct = new Set(intermediate.map(frame => `${frame.x.toFixed(1)},${frame.y.toFixed(1)}`));
    const hitError = Math.hypot(event.x - event.center.x, event.y - event.center.y);
    const first = frames[0], last = frames.at(-1);
    const movementStart = frames.find(frame => frame.moving);
    const movementEnd = frames.find(frame => movementStart && frame.at >= movementStart.at && Math.hypot(frame.x - event.center.x, frame.y - event.center.y) <= 3);
    const move = { target, type, from: previous.center, first, last, to: event.center, event, intermediate, intermediateCount: distinct.size,
      motionDurationMs: movementStart ? (movementEnd?.at ?? event.at) - movementStart.at : 0, hitErrorPx: hitError };
    report.moves.push(move);
    previous = event;
  }
  // Screencast images corroborate the frame-time DOM measurements. Locate a
  // blue pointer in a small pixel window around an intermediate arrow, using
  // the browser's PNG decoder. Preserve the raw images and matching timestamps.
  const screenDir = path.join(h.runDir, 'screencast'); await fs.mkdir(screenDir);
  for (let i = 0; i < captures.length; i++) {
    const capture = captures[i];
    const file = path.join(screenDir, `${String(i).padStart(3, '0')}.png`);
    await fs.writeFile(file, Buffer.from(capture.data, 'base64'));
    report.screencast.push({ index: i, file, at: capture.at, receivedAt: capture.receivedAt, metadata: capture.metadata });
  }
  for (const move of report.moves) {
    let verified;
    const ranked = captures.flatMap((capture, index) => move.intermediate.map(frame => ({ capture, index, frame, difference: Math.abs(capture.at - frame.at) })))
      .filter(pair => pair.difference <= 60).sort((a,b) => a.difference - b.difference);
    for (const pair of ranked.slice(0, 18)) {
      const { capture, frame, index, difference } = pair;
      const colored = await page.evaluate(`(async()=>{const image=await createImageBitmap(new Blob([Uint8Array.from(atob(${JSON.stringify(capture.data)}),c=>c.charCodeAt(0))]));const c=new OffscreenCanvas(image.width,image.height),ctx=c.getContext('2d');ctx.drawImage(image,0,0);const sx=image.width/innerWidth,sy=image.height/innerHeight;const r=${JSON.stringify(frame.arrow)};const x=Math.max(0,Math.floor((r.x-6)*sx)),y=Math.max(0,Math.floor((r.y-6)*sy)),w=Math.min(image.width-x,Math.ceil((r.width+12)*sx)),h=Math.min(image.height-y,Math.ceil((r.height+12)*sy));const pixels=ctx.getImageData(x,y,w,h).data;let blue=0;for(let i=0;i<pixels.length;i+=4)if(Math.abs(pixels[i]-59)<14&&Math.abs(pixels[i+1]-92)<14&&Math.abs(pixels[i+2]-246)<14)blue++;return blue})()`);
      if (colored >= 12) { verified = { frameIndex: index, differenceMs: difference, bluePixels: colored, coordinate: { x: frame.x, y: frame.y } }; break; }
    }
    move.renderedIntermediate = verified || null;
  }
  report.assertions = {
    foregroundVisibleThroughout: sampled.frames.filter(frame => frame.at >= start && frame.at <= end).every(frame => !frame.hidden) && !report.final.hidden,
    closedShadowRootRendered: report.moves.every(move => move.event.closed && move.event.visible),
    continuousStart: report.moves.every(move => move.first && Math.hypot(move.first.x - move.from.x, move.first.y - move.from.y) <= 3),
    intermediateFramesAndNonzeroDuration: report.moves.every(move => move.intermediateCount >= 1 && move.motionDurationMs > 0),
    renderedIntermediatePixels: report.moves.every(move => move.renderedIntermediate),
    allLandingsWithin3Px: report.moves.every(move => move.hitErrorPx <= 3 && move.last),
    trustedClicks: report.moves.filter(move => move.type === 'click').every(move => move.event.trusted && Math.hypot(move.event.eventPoint.x - move.to.x, move.event.eventPoint.y - move.to.y) <= 3),
    verifiedForm: report.final.title === 'Mori trajectory title' && report.final.description === 'Mori trajectory description' && report.final.result === 'saved and checked',
  };
  for (const [key, value] of Object.entries(report.assertions)) assert.ok(value, key);
  report.status = 'passed';
} catch (error) { report.status = 'failed'; report.error = error.stack || String(error); }
finally {
  if (recording) await h?.page.send('Page.stopScreencast').catch(() => {});
  await h?.close();
  await fs.writeFile(output, JSON.stringify(report, null, 2));
}
console.log(JSON.stringify({ status: report.status, output, assertions: report.assertions,
  moves: report.moves.map(move => ({ target: move.target, durationMs: move.motionDurationMs, intermediate: move.intermediateCount, errorPx: move.hitErrorPx, rendered: move.renderedIntermediate })), error: report.error }));
if (report.status !== 'passed') process.exitCode = 1;
