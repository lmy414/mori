import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { agentChannel } from '../lib/agent-channel.mjs';
import { artifactDir, createLatencyHarness, delay, fixtureAgent, now, until } from './latency-harness.mjs';

const output = path.resolve(process.env.MORI_STRESS_REPORT || path.join(artifactDir, 'stress-report.json'));
const rounds = Number(process.env.MORI_STRESS_ROUNDS || 30);
const html = `<!doctype html><meta charset="utf-8"><title>Long form stress fixture</title>
<style>body{font:15px sans-serif;padding:18px}#fields{display:grid;grid-template-columns:repeat(2,360px);gap:8px 25px}label{display:flex;align-items:center;justify-content:space-between}input{width:240px;padding:4px;font:inherit}button{margin:8px;padding:8px}dialog{padding:36px}</style>
<div id="fields"></div><button id="menu">Open delayed menu</button><span id="options"></span><button id="save">Save draft</button><button id="open-modal">Open review</button><label>Sentinel<input id="sentinel" aria-label="Sentinel"></label><output id="saved"></output>
<dialog id="modal"><p>Local review</p><button id="close-modal">Close review</button></dialog>
<script>window.events=[];const fields=document.querySelector('#fields');for(let i=1;i<=16;i++){const label=document.createElement('label');label.textContent='Field '+i;const input=document.createElement('input');input.id='field'+i;input.setAttribute('aria-label','Field '+i);label.append(input);fields.append(label)}
for(const type of ['input','click'])document.addEventListener(type,e=>{if(e.target.id)events.push({type,id:e.target.id,value:e.target.value??null,at:performance.timeOrigin+performance.now()})},true);
menu.onclick=()=>setTimeout(()=>{if(document.querySelector('#option'))return;const b=document.createElement('button');b.id='option';b.textContent='Delayed option';b.onclick=()=>{b.dataset.selected='yes'};options.append(b)},130);
save.onclick=()=>saved.textContent='saved';document.querySelector('#open-modal').onclick=()=>modal.showModal();document.querySelector('#close-modal').onclick=()=>modal.close();</script>`;
const report = { status: 'running', targetRounds: rounds, rounds: [], interruptions: [], uncaught: [], errors: [] };
const exec = promisify(execFile);
const median = values => { const sorted = values.slice().sort((a,b) => a-b); return sorted[Math.floor(sorted.length/2)]; };

// Obtain a real Windows process tree, using PIDs/parent PIDs rather than
// matching command lines or unrelated browser names. No command line is read.
async function processTrees(roots) {
  let rows;
  if (process.platform === 'win32') {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    rows = [].concat(JSON.parse(stdout)).map(row => ({ pid: row.ProcessId, parentPid: row.ParentProcessId, name: row.Name }));
  } else {
    const { stdout } = await exec('ps', ['-eo', 'pid=,ppid=,comm=']);
    rows = stdout.trim().split('\n').map(line => { const [pid, parentPid, ...name] = line.trim().split(/\s+/); return { pid: Number(pid), parentPid: Number(parentPid), name: name.join(' ') }; });
  }
  const tree = root => {
    const owned = new Set([root]);
    let size;
    do { size = owned.size; for (const row of rows) if (owned.has(row.parentPid)) owned.add(row.pid); } while (size !== owned.size);
    return rows.filter(row => owned.has(row.pid));
  };
  return Object.fromEntries(Object.entries(roots).map(([name, pid]) => [name, tree(pid)]));
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
let h, peer, ownedPids = new Set();
const recordError = error => report.uncaught.push(error?.stack || String(error));
process.on('uncaughtException', recordError);
process.on('unhandledRejection', recordError);

try {
  h = await createLatencyHarness({ name: 'stress', html, headless: true, separateBroker: true });
  const { broker, page, worker, edge } = h;
  report.browser = { version: edge.version.product, executable: edge.executable, profile: edge.profile, pid: edge.child.pid };
  report.brokerPid = broker.pid;
  peer = agentChannel(async () => broker);
  const panel = await h.openExtensionPage('panel.html');
  await until(() => panel.evaluate('!document.querySelector("#pause")?.disabled'), 'extension controls');
  await edge.cdp('Target.activateTarget', { targetId: page.targetId });
  const pageInfo = await h.info();
  const config = { browserId: h.browserId, agentId: fixtureAgent.id };
  const resultFile = id => path.join(h.stateDir, 'fixture-results', `${id}.json`);
  const state = () => page.evaluate(`({fields:[...document.querySelectorAll('#fields input')].map(e=>e.value),sentinel:sentinel.value,events:events.slice(),option:document.querySelector('#option')?.dataset.selected??null,saved:saved.textContent,modal:modal.open})`);
  const ready = async () => until(async () => { const s = await broker.stats(); return s.readyStandbys === 1 && s.pendingRequests === 0 && s.queues === 0 && s; }, 'ready spare and idle broker');
  const newSession = async () => {
    const before = await ready();
    const started = now();
    const session = await peer.request('new', config);
    const after = await broker.stats();
    assert.ok(after.activeAgentPids.includes(before.standbyPids[0]), 'complete standby ACP session was consumed');
    return { sessionId: session.sessionId, pid: before.standbyPids[0], preparationMs: now() - started };
  };
  const plan = (id, operations, expected = 'completed') => ({ id, url: h.url, segments: [{ operations, expected }] });
  const send = (session, value) => peer.request('prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: JSON.stringify(value) }] });
  const readResult = id => fs.readFile(resultFile(id), 'utf8').then(JSON.parse);
  const prompt = async (session, value) => { await send(session, value); return readResult(value.id); };
  const remove = async session => {
    await peer.request('organize', { sessionId: session.sessionId, remove: true });
    await peer.request('detach', { sessionId: session.sessionId });
    await until(() => !alive(session.pid), 'closed ACP child');
  };
  const sample = async () => {
    const metrics = await broker.stats();
    const cdpTargets = await worker.evaluate('chrome.debugger.getTargets().then(t=>t.filter(x=>x.attached&&x.tabId).map(x=>({tabId:x.tabId,type:x.type})))');
    const processes = await processTrees({ broker: broker.pid, edge: edge.child.pid });
    for (const process of processes.broker) if (process.pid !== broker.pid) ownedPids.add(process.pid);
    return { at: now(), ...metrics, cdp: { runnerSessions: edge.sessions.size, extensionDebuggerTargets: cdpTargets },
      childProcesses: { broker: processes.broker.filter(p => p.pid !== broker.pid), edge: processes.edge.filter(p => p.pid !== edge.child.pid) } };
  };
  await ready();
  report.initial = await sample();

  for (let round = 1; round <= rounds; round++) {
    const started = now(), before = await sample();
    await page.send('Page.reload'); await until(() => page.evaluate('typeof events!=="undefined"&&events.length===0'), 'fresh long form');
    let session = await newSession();
    const interruption = round % 5;
    if (interruption >= 1 && interruption <= 4) {
      const label = ['none','cancel','pause','switch','reconnect'][interruption];
      const interrupted = plan(`interrupt-${round}`, [{ action: 'fill', targetName: 'Field 1', text: `begin-${round}` },
        interruption === 3 ? { action: 'click', targetName: 'Open delayed menu' } : { action: 'wait', role: 'button', name: 'Never appears', timeout: 3000 },
        interruption === 3 ? { action: 'click', role: 'button', name: 'Delayed option' } : { action: 'fill', targetName: 'Sentinel', text: 'FORBIDDEN' }]);
      const alternate = interruption === 3 ? await h.createPage(`${h.url}?other=${round}`, true) : null;
      const pending = send(session, interrupted).then(value => ({ value }), error => ({ error: error.message }));
      await until(async () => (await state()).fields[0] === `begin-${round}` && (await broker.stats()).pendingRequests > 0, 'in-flight action after first input');
      const mid = await broker.stats();
      const record = { round, type: label, inFlightAt: now(), pendingBefore: mid.pendingRequests, activePid: session.pid };
      if (interruption === 1) await peer.request('cancel', { sessionId: session.sessionId });
      if (interruption === 2) {
        await panel.evaluate('document.querySelector("#pause").click()');
        await until(async () => (await worker.evaluate('chrome.runtime.getManifest()&&chrome.storage.local.get("paused")')).paused === true, 'manual pause');
      }
      if (interruption === 3) {
        record.switchAt = now();
        await edge.cdp('Target.activateTarget', { targetId: alternate.targetId });
        await until(() => alternate.evaluate('!document.hidden'), 'alternate active tab');
      }
      if (interruption === 4) {
        await panel.evaluate('document.querySelector("#connect").click()');
        await until(async () => (await broker.stats()).browserDisconnects > mid.browserDisconnects, 'actual browser websocket disconnect');
        await until(async () => (await broker.stats()).browserRegistrations > mid.browserRegistrations, 'new browser websocket registration');
      }
      record.turn = await pending;
      record.afterInterrupt = await state();
      assert.equal(record.afterInterrupt.sentinel, '', `${label}: no following write`);
      if (interruption === 3) {
        record.otherPageEvents = await alternate.evaluate('events');
        assert.deepEqual(record.otherPageEvents, [], 'pinned actions never reach the newly active page');
        await edge.cdp('Target.activateTarget', { targetId: page.targetId });
        await edge.cdp('Target.closeTarget', { targetId: alternate.targetId });
        const result = await readResult(interrupted.id);
        assert.equal(result.results[0].status, 'completed', JSON.stringify(result.results[0].stopped));
        const sequenceCall = result.calls.find(call => call.action === 'sequence');
        assert.ok(sequenceCall.start < record.switchAt && sequenceCall.end > record.switchAt, 'tab changed during the actual MCP sequence');
        record.sequenceWindow = { start: sequenceCall.start, end: sequenceCall.end };
        assert.equal(record.afterInterrupt.option, 'yes');
      } else if (interruption === 4) {
        await until(() => !alive(session.pid), 'disconnected active child has exited');
        record.registrations = { before: mid.browserRegistrations, after: (await broker.stats()).browserRegistrations };
        record.disconnects = { before: mid.browserDisconnects, after: (await broker.stats()).browserDisconnects };
        session = await newSession();
      } else {
        const result = await readResult(interrupted.id);
        record.interruptedReceipt = { error: result.error, result: result.results[0]?.status, stop: result.results[0]?.stopped };
        assert.ok(result.error || result.results[0]?.status !== 'completed');
        if (interruption === 2) {
          await panel.evaluate('document.querySelector("#pause").click()');
          await until(async () => (await worker.evaluate('chrome.storage.local.get("paused")')).paused === false, 'manual resume');
        }
      }
      const recovered = await prompt(session, plan(`recover-${round}`, [{ action: 'fill', targetName: 'Sentinel', text: `recovered-${round}` }]));
      assert.equal(recovered.results[0].status, 'completed', recovered.error);
      assert.equal((await state()).sentinel, `recovered-${round}`);
      record.recovered = true;
      report.interruptions.push(record);
      await page.send('Page.reload'); await until(() => page.evaluate('typeof events!=="undefined"&&events.length===0'), 'reset after recovery');
    }

    const operations = Array.from({ length: 16 }, (_, i) => ({ action: 'fill', targetName: `Field ${i+1}`, text: `round-${round}-field-${i+1}` }));
    operations.push({ action: 'click', targetName: 'Open delayed menu' }, { action: 'wait', role: 'button', name: 'Delayed option', timeout: 1500 },
      { action: 'click', role: 'button', name: 'Delayed option' }, { action: 'click', targetName: 'Save draft' });
    assert.equal(operations.length, 20);
    const form = await prompt(session, plan(`form-${round}`, operations));
    assert.ok(!form.error, form.error);
    assert.equal(form.results[0].status, 'completed', JSON.stringify(form.results[0].stopped));
    assert.equal(form.results[0].completed.length, 20);
    const filled = await state();
    assert.deepEqual(filled.fields, operations.slice(0, 16).map(step => step.text));
    assert.equal(filled.option, 'yes'); assert.equal(filled.saved, 'saved');
    const modal = await prompt(session, plan(`modal-${round}`, [{ action: 'click', targetName: 'Open review' }, { action: 'fill', targetName: 'Sentinel', text: 'FORBIDDEN' }], 'stopped'));
    assert.equal(modal.results[0].status, 'stopped', modal.error);
    assert.equal(modal.results[0].stopped.code, 'UNEXPECTED_DIALOG');
    const stopped = await state(); assert.ok(stopped.modal); assert.equal(stopped.sentinel, '');
    const continued = await prompt(session, plan(`continue-${round}`, [{ action: 'click', targetName: 'Close review' }, { action: 'fill', targetName: 'Sentinel', text: 'verified' }]));
    assert.equal(continued.results[0].status, 'completed', continued.error);
    assert.equal((await state()).modal, false); assert.equal((await state()).sentinel, 'verified');
    if (round === 1) {
      await page.send('Page.reload');
      await until(() => page.evaluate('typeof events!=="undefined"&&events.length===0'), 'fresh modal long form');
      const withModal = [...operations.slice(0, 14), ...operations.slice(16), { action: 'click', targetName: 'Open review' }, { action: 'click', role: 'button', name: 'Close review' }];
      assert.equal(withModal.length, 20);
      const interruptedForm = await prompt(session, plan('long-form-with-modal', withModal, 'stopped'));
      const receipt = interruptedForm.results[0];
      assert.equal(receipt.status, 'stopped', interruptedForm.error);
      assert.equal(receipt.stopped.code, 'UNEXPECTED_DIALOG');
      assert.equal(receipt.completed.length, 19);
      const beforeResume = await state();
      assert.equal(beforeResume.option, 'yes'); assert.equal(beforeResume.saved, 'saved'); assert.equal(beforeResume.modal, true);
      assert.equal(beforeResume.events.filter(event => event.id === 'close-modal').length, 0);
      const resumed = await prompt(session, plan('long-form-modal-resume', [withModal.at(-1)]));
      assert.equal(resumed.results[0].status, 'completed', resumed.error);
      const afterResume = await state();
      assert.equal(afterResume.modal, false);
      assert.equal(afterResume.events.filter(event => event.id === 'close-modal').length, 1);
      report.longFormWithModal = { requested: withModal.length, completedBeforeModal: receipt.completed.length, stopped: receipt.stopped,
        explicitResumeCompleted: resumed.results[0].completed.length, beforeResume, afterResume };
    }
    ownedPids.add(form.pid); ownedPids.add(form.mcpPid);
    await remove(session);
    await until(() => !alive(form.mcpPid), 'closed injected MCP child');
    await ready();
    const after = await sample();
    assert.equal(after.activeSessions, 0); assert.equal(after.readyStandbys, 1); assert.equal(after.claimedStandbys, 0);
    assert.ok(after.childProcesses.broker.some(p => after.standbyPids.includes(p.pid)), 'standby is a real live child');
    assert.equal(after.childProcesses.broker.filter(p => p.name.toLowerCase().includes('node')).length, 2, 'one spare ACP and its MCP only');
    const row = { round, wallMs: now() - started, session, formId: form.id, formMs: form.end - form.start, completed: 20,
      modalStopped: modal.results[0].stopped, recoveredFromModal: true, terminal: { fields: filled.fields, option: filled.option, saved: filled.saved }, before, after };
    report.rounds.push(row);
    await fs.writeFile(output, JSON.stringify(report, null, 2));
    console.log(`Round ${round}/${rounds}: 20 verified steps, modal interrupted and recovered; heap ${Math.round(after.heapUsed/1024/1024)} MiB; ACP/MCP children ${after.childProcesses.broker.length}`);
  }
  const first = report.rounds.slice(0, 5).map(r => r.after), last = report.rounds.slice(-5).map(r => r.after);
  report.resources = { firstFiveMedianHeap: median(first.map(r => r.heapUsed)), lastFiveMedianHeap: median(last.map(r => r.heapUsed)),
    firstFiveMedianRss: median(first.map(r => r.rss)), lastFiveMedianRss: median(last.map(r => r.rss)),
    maxPendingAtIdle: Math.max(...report.rounds.map(r => r.after.pendingRequests)), maxBrokerChildrenAtIdle: Math.max(...report.rounds.map(r => r.after.childProcesses.broker.length)),
    maxWebsocketPeersAtIdle: Math.max(...report.rounds.map(r => r.after.websocketPeers)), maxExtensionDebuggerTargetsAtIdle: Math.max(...report.rounds.map(r => r.after.cdp.extensionDebuggerTargets.length)) };
  report.resources.heapGrowth = report.resources.lastFiveMedianHeap - report.resources.firstFiveMedianHeap;
  report.resources.rssGrowth = report.resources.lastFiveMedianRss - report.resources.firstFiveMedianRss;
  assert.ok(report.resources.heapGrowth < 16 * 1024 * 1024, 'retained heap grew continuously');
  assert.ok(report.resources.rssGrowth < 64 * 1024 * 1024, 'resident memory grew continuously');
  assert.equal(report.resources.maxPendingAtIdle, 0);
  assert.equal(report.uncaught.length, 0);
  report.status = 'passed';
} catch (error) { report.status = 'failed'; report.errors.push(error.stack || String(error)); }
finally {
  peer?.close();
  if (h) {
    try { for (const p of (await processTrees({ broker: h.broker.pid })).broker) if (p.pid !== h.broker.pid) ownedPids.add(p.pid); } catch (error) { report.errors.push(error.message); }
    await h.close();
    await delay(300);
    const survivors = [...ownedPids].filter(alive);
    report.cleanup = { brokerExited: !alive(h.broker.pid), edgeExited: !alive(h.edge.child.pid), trackedAcpAndMcpPids: [...ownedPids], survivors };
    if (survivors.length || !report.cleanup.brokerExited || !report.cleanup.edgeExited || report.uncaught.length) report.status = 'failed';
  }
  process.off('uncaughtException', recordError);process.off('unhandledRejection', recordError);
  await fs.writeFile(output, JSON.stringify(report, null, 2));
}
console.log(JSON.stringify({ status: report.status, rounds: report.rounds.length, interruptions: report.interruptions.reduce((counts,r)=>({...counts,[r.type]:(counts[r.type]||0)+1}),{}), resources: report.resources, cleanup: report.cleanup, errors: report.errors }));
if (report.status !== 'passed') process.exitCode = 1;
