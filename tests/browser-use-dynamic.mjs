import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createLatencyHarness, until } from './latency-harness.mjs';
import { connectMcp } from './mcp-client.mjs';
import { browserUseCalls } from './browser-use-harness.mjs';

const token = () => randomUUID().slice(0, 7);
const scenarios = ['ordinary', 'delayed', 'late-options', 'collision', 'reclassified', 'replaced', 'ambiguous', 'missing', 'duplicate-control', 'stale', 'early', 'unchanged', 'busy', 'intermediate', 'transition'];
process.env.MORI_FIXTURE_PROGRAMS = '1';

// Only this local fixture knows the option values, identifiers and answers.
// Each run has new controls. Its existing status also matches the result prefix.
function fixture(spec, cases) {
  return `<!doctype html><html><meta charset="utf-8"><title>Local query</title>
    <style>body{font:18px system-ui;margin:50px}select,button{font:inherit;padding:8px}label{margin:0 12px}output{display:block;margin-top:20px}</style>
    <main><button aria-expanded="false">${spec.open}</button><div></div>
    <p>Example: ${spec.report} 0123456</p><output role="status">${spec.report} old</output></main>
    <script>
    const s=${JSON.stringify(spec)}, cases=${JSON.stringify(cases)};
    const key=new URL(location.href).searchParams.get('case');
    const expected=cases[key];
    window.events=[];
    const record=type=>window.events.push({type,at:Date.now()});
    const main=document.querySelector('main');
    const result=main.querySelector('output');
    main.querySelector('button').onclick=e=>{
      record('open');e.target.setAttribute('aria-expanded','true');
      setTimeout(()=>{
        const region=main.querySelector('div');
        region.innerHTML='<label>'+s.field+'<select><option>—</option></select></label>'+
          '<label><input type="checkbox">'+s.check+'</label><button>'+s.apply+'</button>';
        if(key==='duplicate-control')region.append(region.firstChild.cloneNode(true));
        const select=region.querySelector('select');
        const box=region.querySelector('input');
        region.addEventListener('change',e=>{if(e.target.tagName==='SELECT')record('selected')});
        box.onchange=()=>record('checked');
        region.querySelector('button').onclick=()=>{
          record('apply');
          if(key==='stale'||key==='unchanged'||!box.checked||select.value!==expected.value)return;
          if(key==='busy'){result.setAttribute('aria-busy','true');return}
          const unmarked=key==='intermediate'||key==='transition';
          result.textContent=unmarked?s.report+' …':'…';
          if(key==='intermediate')return;
          if(!unmarked)result.setAttribute('aria-busy','true');
          setTimeout(()=>{result.textContent=s.report+' '+expected.answer;result.removeAttribute('aria-busy');record('updated')},unmarked?950:290);
        };
        const populate=()=>{
          if(key==='collision')select.add(new Option('other',s.option));
          if(key!=='missing')select.add(new Option(s.option,expected.value));
          if(key==='ambiguous')select.add(new Option(s.option,expected.value+'2'));
        };
        if(key==='reclassified')setTimeout(()=>select.setAttribute('autocomplete','cc-number'),850);
        if(key==='replaced')setTimeout(()=>{
          const next=select.cloneNode(true);
          next.add(new Option(s.option,expected.value));
          select.replaceWith(next);
        },1250);
        else if(key==='late-options'||key==='reclassified')setTimeout(populate,1250);
        else populate();
      },key==='delayed'?950:140);
    };
    </script></html>`;
}

// Offline regression client only. These fields represent the requested labels,
// never DOM ids, the selected option's wire value or a precomputed answer.
function program(spec, early) {
  return String.raw`const p = await browser.page();
    const s = ${JSON.stringify(spec)};
    const button = name => p.getByRole('button',{name,exact:true});
    const field = name => p.getByLabel(name,{exact:true});
    const status = p.getByRole('status');
    const before = await status.innerText();
    await button(s.open).click();
    await field(s.field).selectOption({label:s.option},{timeout:2200});
    await field(s.check).check();
    if (!await field(s.check).isChecked()) throw Error('Unverified selection');
    await button(s.apply).click();
    ${early ? 'return (await p.observe()).feedback.status;' : ''}
    const escape = text => text.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
    const done = status.filter({
      hasText:new RegExp('^'+escape(s.report)+' [0-9a-f]{7}$'),
      hasNotText:new RegExp('^'+escape(before)+'$')
    });
    await done.waitFor({timeout:1400});
    return await done.innerText();`;
}

let failures = 0;
for (const entry of ['stdio', 'sidebar']) {
  const spec = Object.fromEntries(['open','field','check','option','apply','report'].map(k=>[k,k+' '+token()]));
  const cases = Object.fromEntries(scenarios.map(k=>[k,{value:token(),answer:token()}]));
  const h = await createLatencyHarness({ name:'dynamic-'+entry, html:fixture(spec,cases), headless:true, warmSessions:false });
  let peer;
  try {
    const sidebar = entry==='sidebar' ? await h.openSidebar() : undefined;
    if (!sidebar) peer = await connectMcp(h.stateDir, { profile:'programs' });
    const io = browserUseCalls(h,entry,sidebar,peer);
    assert.equal((await h.request({ action:'status' })).settings.trajectory,'full');
    for (const key of scenarios) {
      const url = h.url+'?case='+key;
      const first = io.calls;
      const start = Date.now();
      const seen = await io.call('observe',{url});
      assert.equal(seen.observation.elements.some(x=>x.name===spec.open),true);
      assert.equal(seen.observation.elements.some(x=>x.name===spec.field),false);
      const target = await until(async () => (await h.targets()).find(t=>t.url===url),'dynamic page');
      const tab = await h.edge.attach(target.targetId);
      const sent = Date.now();
      const early = ['early','unchanged','busy','intermediate'].includes(key);
      const result = await io.call('execute',{ operationId:key, code:program(spec, early) });
      const ended = Date.now();
      const events = await tab.evaluate('window.events');
      const at = events.map(e=>e.at-start);
      const longest = Math.max(0,...at.slice(1,4).map((ms,i)=>ms-at[i]));
      const code = result.failure?.code ?? result.code ?? 'ok';
      console.log(JSON.stringify({entry,key,code,first:at[0],longest,executeMs:ended-sent,goal:at[4],reply:ended-start,events:events.map(e=>e.type)}));
      try {
        assert.equal(io.calls-first,2);
        if (key === 'intermediate') {
          assert.equal(result.ok, true);
          assert.equal(result.feedback.busy, false);
          assert.equal(result.feedback.statusChange, 'updated');
          assert.deepEqual(result.feedback.status, [spec.report+' …']);
          assert.deepEqual(result.value, result.feedback.status);
          assert.deepEqual(events.map(e=>e.type), ['open','selected','checked','apply']);
        } else if (early) {
          assert.equal(result.ok, true);
          assert.equal(result.feedback.statusChange, { early: 'updated', unchanged: 'unchanged', busy: 'busy' }[key]);
          assert.deepEqual(result.feedback.newStatusIndices, key === 'early' ? [0] : []);
          assert.deepEqual(result.feedback.status, [spec.report+' '+(key === 'early' ? cases[key].answer : 'old')]);
          assert.deepEqual(events.map(e=>e.type),['open','selected','checked','apply',...(key==='early'?['updated']:[])]);
        } else if (['ordinary','delayed','late-options','collision','transition'].includes(key)) {
          assert.equal(result.ok,true);
          assert.equal(result.value,spec.report+' '+cases[key].answer);
          assert.deepEqual(result.feedback.status,[result.value]);
          assert.equal(result.feedback.statusChange, 'updated');
          assert.deepEqual(result.feedback.newStatusIndices, [0]);
          assert.equal(result.feedback.choices[0].options.find(o=>o.selected)?.label,spec.option);
          assert.deepEqual(events.map(e=>e.type),['open','selected','checked','apply','updated']);
          assert.deepEqual(result.writes.map(w=>w.status),Array(4).fill('completed'));
        } else {
          assert.equal(result.ok,false);
          assert.equal(result.value,undefined);
          assert.deepEqual(events.map(e=>e.type),key==='stale'?['open','selected','checked','apply']:['open']);
          const reasons = {
            ambiguous: /AMBIGUOUS/, missing: /NOT_FOUND/, 'duplicate-control': /AMBIGUOUS/,
            reclassified: /STALE_ELEMENT_REF|SENSITIVE_TARGET/, replaced: /STALE_ELEMENT_REF/, stale: /TIMEOUT/
          };
          assert.match(code, reasons[key]);
        }
      } catch (error) {
        failures++;
        console.log('FAIL',entry,key,error.message.slice(0,160));
      }
    }
  } finally { await peer?.client.close(); await h.close(); }
}
assert.equal(failures,0,'dynamic subgoal failures');
