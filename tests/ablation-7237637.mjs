import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT } from '../lib/paths.mjs';
import { connectMcp } from './mcp-client.mjs';
import { artifactDir, createLatencyHarness, delay, fixtureAgent, now, until } from './latency-harness.mjs';

const output = path.resolve(process.env.MORI_ABLATION_REPORT || path.join(artifactDir, 'ablation-report.json'));
const repetitions = Number(process.env.MORI_ABLATION_REPETITIONS || 5);
const fixture = `<!doctype html><meta charset="utf-8"><title>Ablation fixture</title>
<style>body{font:16px sans-serif;padding:22px}#fields{display:grid;grid-template-columns:repeat(2,320px);gap:18px 25px}label{display:flex;justify-content:space-between;align-items:center}input{width:190px;padding:8px;border:1px solid #999}button{padding:10px;margin:10px}output{display:block}</style>
<div id="fields"></div><button id="menu" type="button">Open menu</button><span id="options"></span><button id="save" type="button">Save draft</button><button id="hover-button" type="button">Check local button</button><output id="result"></output>
<script>window.events=[];for(let i=1;i<=8;i++){const l=document.createElement('label');l.textContent='Field '+i;const x=document.createElement('input');x.id='field'+i;x.setAttribute('aria-label','Field '+i);l.append(x);fields.append(l)}
menu.onclick=()=>setTimeout(()=>{if(!document.querySelector('#option')){const b=document.createElement('button');b.id='option';b.textContent='Choose option';b.onclick=()=>{b.dataset.selected='yes'};options.append(b)}},125);
save.onclick=()=>result.textContent='saved';document.querySelector('#hover-button').onclick=e=>{e.target.dataset.count=Number(e.target.dataset.count||0)+1};
for(const type of ['input','click'])document.addEventListener(type,e=>{if(e.target.id)events.push({type,target:e.target.id,at:performance.timeOrigin+performance.now()})},true);
</script>`;
const all = { A: true, B: true, C: true, D: true, E: true };
const conditions = [{ name: 'all-on', switches: all }, ...Object.keys(all).map(feature => ({ name: `${feature}-off`, switches: { ...all, [feature]: false } })),
  { name: 'all-off', switches: Object.fromEntries(Object.keys(all).map(feature => [feature, false])) }];
const report = { status: 'running', repetitions, conditions, raw: [], cells: {}, errors: [], fixture: 'Same eight-field local form, delayed menu, selection, save and final local button. All timed trials use the actual native sidebar and real injected MCP on isolated foreground Edge.' };
const exec = promisify(execFile);
const stat = values => {
  const sorted = values.slice().sort((a,b) => a-b), count = sorted.length;
  assert.ok(count);
  const median = count % 2 ? sorted[(count-1)/2] : (sorted[count/2-1]+sorted[count/2])/2;
  return { count, median, p95: sorted[Math.ceil(count*.95)-1], values };
};

// Recreate verbose descriptions using the actual v0.5.0 schema while keeping
// the candidate's complete accepted field set, operations and execution code.
// Only the schema strings/duplicate nested descriptions differ for C-off.
async function verboseMcp() {
  const dir = await fs.mkdtemp(path.join(artifactDir, 'verbose-schema-'));
  await fs.cp(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
  await fs.mkdir(path.join(dir, 'bin'));
  await fs.copyFile(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
  await fs.symlink(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const current = await fs.readFile(path.join(ROOT, 'bin/mcp-server.mjs'), 'utf8');
  const { stdout: baseline } = await exec('git', ['show', '8426742:bin/mcp-server.mjs'], { cwd: ROOT });
  const shape = /const stepShape = \{[\s\S]*?\n\};/;
  const original = current.match(shape)[0];
  const prior = baseline.match(shape)[0];
  const extra = original.split(/\r?\n/).filter(line => /^  (condition|guard):/.test(line)).join('\n') + "\n  diagnostics: flag('Detailed adapter and Broker timing diagnostics'),";
  let verbose = current.replace(original, prior.replace(/\n\};$/, `\n${extra}\n};`));
  const duplicate = '...Object.fromEntries(Object.entries(stepShape).map(([key, schema]) => [key, schema.meta({ description: undefined })])),';
  assert.ok(verbose.includes(duplicate));
  verbose = verbose.replace(duplicate, '...stepShape,');
  // The handler and the action/operation schemas are all byte-for-byte equal.
  assert.equal(verbose.slice(verbose.indexOf('const operationSchema')), current.slice(current.indexOf('const operationSchema')));
  const file = path.join(dir, 'bin/mcp-server.mjs');
  await fs.writeFile(file, verbose);
  return file;
}

function observePanel(h, panel) {
  const events = [], pending = new Map();
  const inspect = (data, sessionId) => {
    if (sessionId !== panel.sessionId) return;
    let message;
    try { message = JSON.parse(data.response.payloadData); } catch { return; }
    if (message.method && message.id) {
      pending.set(message.id, message.method);
      events.push({ at: now(), kind: 'request', method: message.method, bytes: Buffer.byteLength(data.response.payloadData) });
    } else if (pending.has(message.id)) {
      events.push({ at: now(), kind: 'reply', method: pending.get(message.id), error: message.error || null });
      pending.delete(message.id);
    }
  };
  h.edge.events.on('Network.webSocketFrameSent', inspect);
  h.edge.events.on('Network.webSocketFrameReceived', inspect);
  return { events, close() { h.edge.events.off('Network.webSocketFrameSent', inspect); h.edge.events.off('Network.webSocketFrameReceived', inspect); } };
}

async function verifyHoverCache(optimized, index) {
  // Ordinary-control listener inspection is used for background documents.
  // Measure it in a separate headless Edge window using the identical form,
  // so every timed foreground trial keeps its visible pointer.
  const h = await createLatencyHarness({ name: `hover-cache-${optimized?'on':'off'}-${index}`, html: fixture, headless: true, warmSessions: false, agents: [] });
  let client;
  try {
    await h.worker.evaluate(`globalThis.__EMAO_LATENCY_ABLATION__=${JSON.stringify(optimized?'optimized':'legacy')}`);
    const background = h.page;
    const covering = await h.createPage('about:blank');
    await h.edge.cdp('Target.activateTarget', { targetId: covering.targetId });
    await until(() => background.evaluate('document.hidden'), 'background cache fixture');
    const connected = await connectMcp(h.stateDir, { defaultBrowser: h.browserId });
    client = connected.client; const call = connected.call;
    await background.evaluate(`document.addEventListener('pointermove',()=>{document.body.dataset.hoverObserved='yes'});true`);
    const p = await h.info();
    const tool = async args => { const result = await call(args); assert.ok(!result.isError, result.content[0].text); return result.structuredContent; };
    const snapshot = await tool({ action: 'snapshot', pageId: p.id, revision: p.revision, compact: true });
    const ref = snapshot.controls.find(c => c.name === 'Check local button').ref;
    await h.worker.evaluate('globalThis.__EMAO_LATENCY_DIAGNOSTICS__=[]');
    const started = now();
    const result = await tool({ action: 'batch', pageId: p.id, revision: p.revision, steps: Array.from({ length: 3 }, () => ({ action: 'click', ref })) });
    assert.equal(result.status, 'completed', JSON.stringify(result.stopped));
    const wallMs = now()-started;
    const trace = await h.worker.evaluate('globalThis.__EMAO_LATENCY_DIAGNOSTICS__');
    const actual = await background.evaluate(`({count:Number(document.querySelector('#hover-button').dataset.count),hover:document.body.dataset.hoverObserved})`);
    assert.deepEqual(actual, { count: 3, hover: 'yes' }, JSON.stringify({ actual, events: await background.evaluate('events'), trace: trace.filter(e=>/click-decision|marked-end|hover-listeners/.test(e.stage)) }));
    const scans = trace.filter(e => e.stage === 'hover-listeners-start').length;
    const hits = trace.filter(e => e.stage === 'hover-listeners-cache-hit').length;
    assert.equal(scans + hits, 3);
    assert.equal(hits, optimized ? 2 : 0);
    return { wallMs, scans, hits, actual, trace, runDir: h.runDir, headless: true };
  } finally { await client?.close(); await h.close(); }
}

async function trial(condition, repetition, verboseFile) {
  const switches = condition.switches;
  const id = `${condition.name}-${repetition}`;
  const agents = [{ ...fixtureAgent, env: switches.C ? {} : { MORI_VERBOSE_MCP: verboseFile } }];
  const h = await createLatencyHarness({ name: `ablation-${id}`, html: fixture, warmSessions: switches.A, agents });
  let panelTrace;
  try {
    await h.worker.evaluate(`globalThis.__EMAO_LATENCY_ABLATION__=${JSON.stringify(switches.E?'optimized':'legacy')};globalThis.__EMAO_LATENCY_DIAGNOSTICS__=[]`);
    const panel = await h.openSidebar();
    await panel.send('Network.enable');
    panelTrace = observePanel(h, panel);
    // Sharing the fixture through the ordinary sidebar picker exercises the
    // same shared-page preparation that a user prompt uses.
    if (!await panel.evaluate('document.querySelector("#shared").innerText.includes("Ablation fixture")')) {
      await panel.evaluate('document.querySelector("#atButton").click()');
      await until(() => panel.evaluate(`(()=>{const b=[...document.querySelectorAll('#sheet .sheet-body button')].find(x=>x.innerText.includes('Ablation fixture'));if(!b)return false;if(b.getAttribute('aria-checked')!=='true')b.click();return true})()`), 'shared page picker');
    }
    await until(() => panel.evaluate('document.querySelector("#shared").innerText.includes("Ablation fixture")'), 'shared fixture');
    const operations = Array.from({ length: 8 }, (_, i) => ({ action: 'fill', targetName: `Field ${i+1}`, text: `Value ${i+1}` }));
    operations.push({ action: 'click', targetName: 'Open menu' }, { action: 'wait', role: 'button', name: 'Choose option', timeout: 1000 },
      { action: 'click', role: 'button', name: 'Choose option' }, { action: 'click', targetName: 'Save draft' }, { action: 'click', targetName: 'Check local button' });
    const plan = { id, url: h.url, discovery: !switches.B, segments: [{ operations, sequence: switches.D }] };
    const text = JSON.stringify(plan);
    await panel.evaluate(`(()=>{const input=document.querySelector('#input');input.value=${JSON.stringify(text)};input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await until(() => panel.evaluate('!document.querySelector("#send").disabled'), 'send enabled');
    // Measure completed standby latency, and give every condition an identical
    // short idle period after its preparation criterion has been satisfied.
    const before = switches.A ? await until(async () => { const s = await h.broker.stats(); return s.readyStandbys===1&&s; }, 'fully preheated ACP/MCP') : await h.broker.stats();
    assert.equal(before.readyStandbys, switches.A ? 1 : 0);
    await delay(200);
    await h.edge.cdp('Target.activateTarget', { targetId: h.page.targetId });
    const visible = await h.page.evaluate('!document.hidden'); assert.ok(visible);
    const started = now();
    await panel.evaluate('document.querySelector("#send").click()');
    const file = path.join(h.stateDir, 'fixture-results', `${id}.json`);
    const agent = await until(async () => {
      try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
    }, 'actual sidebar ACP prompt completed', 120000);
    await until(() => panel.evaluate('!document.querySelector("#send").classList.contains("is-running")'), 'native sidebar idle');
    const ended = now();
    assert.ok(!agent.error, agent.error);
    if (switches.D) assert.equal(agent.results[0].status, 'completed', JSON.stringify(agent.results[0].stopped));
    assert.equal(before.standbyPids.includes(agent.pid), switches.A, 'the timed session must actually hit/miss the standby');
    const actual = await h.page.evaluate(`({values:[...document.querySelectorAll('#fields input')].map(x=>x.value),selected:document.querySelector('#option')?.dataset.selected,saved:result.textContent,checked:Number(document.querySelector('#hover-button').dataset.count),hidden:document.hidden,events:events.slice()})`);
    assert.deepEqual(actual.values, operations.slice(0,8).map(op=>op.text)); assert.equal(actual.selected,'yes'); assert.equal(actual.saved,'saved'); assert.equal(actual.checked,1); assert.equal(actual.hidden,false);
    const prompt = panelTrace.events.find(e => e.kind === 'request' && e.method === 'prompt');
    const prepare = panelTrace.events.find(e => e.kind === 'request' && e.method === 'new');
    const prepared = panelTrace.events.find(e => e.kind === 'reply' && e.method === 'new');
    assert.ok(prompt && prepare && prepared, JSON.stringify(panelTrace.events));
    assert.ok(prompt.at >= prepared.at);
    const parseStart = performance.now();
    for (let i=0; i<1000; i++) JSON.parse(agent.schemaWire);
    const parseMs = (performance.now()-parseStart)/1000;
    const schema = { ...agent.schema, parseMs };
    const calls = agent.calls;
    const result = { condition: condition.name, repetition, switches, runDir:h.runDir, actual, schema,
      sendToPromptMs: prompt.at-started, acpNewMs:prepared.at-prepare.at, sendToFirstToolMs:calls[0].start-started,
      sendToFirstInputMs:actual.events[0].at-started, wallMs:ended-started, taskFinishedMs:agent.end-started,
      discoveryMs:calls.find(call=>call.action==='snapshot').end-calls[0].start,
      toolMs:calls.reduce((sum,call)=>sum+call.end-call.start,0), toolCalls:calls.length,
      betweenCallsMs:calls.slice(1).reduce((sum,call,i)=>sum+call.start-calls[i].end,0),
      standbyHit:before.standbyPids.includes(agent.pid), sidebarEvents:panelTrace.events, calls, agent: { pid:agent.pid,mcpPid:agent.mcpPid,createdAt:agent.createdAt,readyAt:agent.readyAt,nativeId:agent.nativeId },
      extensionTrace:await h.worker.evaluate('globalThis.__EMAO_LATENCY_DIAGNOSTICS__') };
    if (condition.name === 'all-on' || condition.name === 'E-off') {
      await h.close();
      result.backgroundHover = await verifyHoverCache(switches.E, repetition);
    }
    return result;
  } finally { panelTrace?.close(); await h.close(); }
}

try {
  const verbose = await verboseMcp(); report.verboseMcp = verbose;
  for (let repetition=1; repetition<=repetitions; repetition++) {
    // Rotate conditions between repetitions so that a fixed time-of-day or
    // cache order cannot systematically favor one condition.
    const offset=(repetition-1)%conditions.length;
    const ordered=[...conditions.slice(offset),...conditions.slice(0,offset)];
    for (const condition of ordered) {
      const raw = await trial(condition, repetition, verbose);
      report.raw.push(raw);
      await fs.writeFile(output, JSON.stringify(report,null,2));
      console.log(`${condition.name} ${repetition}/${repetitions}: ${Math.round(raw.wallMs)} ms, ${raw.toolCalls} MCP calls, preparation ${Math.round(raw.sendToPromptMs)} ms`);
    }
  }
  const summary = name => {
    const rows=report.raw.filter(row=>row.condition===name);
    assert.equal(rows.length,repetitions);
    return Object.fromEntries(['wallMs','taskFinishedMs','sendToPromptMs','acpNewMs','sendToFirstToolMs','sendToFirstInputMs','discoveryMs','toolMs','toolCalls','betweenCallsMs'].map(key=>[key,stat(rows.map(row=>row[key]))]));
  };
  const on = summary('all-on');
  for (const name of Object.keys(all)) {
    const off = summary(`${name}-off`);
    report.cells[name] = { on, off, speedup:off.wallMs.median/on.wallMs.median, savedMs:off.wallMs.median-on.wallMs.median };
  }
  const schema = name => {
    const rows=report.raw.filter(row=>row.condition===name);
    return Object.fromEntries(['toolsListBytes','inputSchemaBytes','listRpcMs','parseMs'].map(key=>[key,stat(rows.map(row=>row.schema[key]))]));
  };
  report.cells.C.schema = { compact: schema('all-on'), verbose: schema('C-off') };
  assert.ok(report.cells.C.schema.compact.toolsListBytes.median < report.cells.C.schema.verbose.toolsListBytes.median);
  const cache = name => {
    const rows=report.raw.filter(row=>row.condition===name).map(row=>row.backgroundHover);
    return Object.fromEntries(['wallMs','scans','hits'].map(key=>[key,stat(rows.map(row=>row[key]))]));
  };
  report.cells.E.backgroundHover = { on:cache('all-on'), off:cache('E-off') };
  const off=summary('all-off'); report.combination={ allOn:on, allOff:off, speedup:off.wallMs.median/on.wallMs.median, savedMs:off.wallMs.median-on.wallMs.median };
  report.status='passed';
} catch(error){report.status='failed';report.errors.push(error.stack||String(error));}
finally{await fs.writeFile(output,JSON.stringify(report,null,2));}
console.log(JSON.stringify({status:report.status, output, cells:Object.keys(report.cells), completedTrials:report.raw.length, combination:report.combination,errors:report.errors}));
if(report.status!=='passed')process.exitCode=1;
