import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ROOT } from '../lib/paths.mjs';
import { createBroker } from '../lib/broker.mjs';
import { requestAt } from '../lib/client.mjs';
import { isolatedChromiumExtension } from './isolated-chromium.mjs';

const runDir=await fs.mkdtemp(path.join(process.env.EMAO_BROWSER_TEST_DIR || os.tmpdir(),'mori-latency-'));
const stateDir=path.join(runDir,'bridge');
const report={runs:[],checks:[],browser:null};
const check=(name,condition)=>{assert.ok(condition,name);report.checks.push(name);console.log('PASS '+name);};
const until=async fn=>{const end=Date.now()+30000;while(Date.now()<end){const v=await fn();if(v)return v;await new Promise(r=>setTimeout(r,100));}throw Error('connection timeout');};
// Same static button grid and 350ms asynchronous menu as the latency fixture.
// Log click/down/up, but not mousemove on the document: a delegated mousemove
// listener is deliberately treated as an unknown interaction dependency.
const html=`<!doctype html><meta charset="utf-8"><title>Mori isolated latency</title>
<style>body{font:18px system-ui;margin:32px} #grid{display:grid;grid-template-columns:repeat(4,120px);gap:24px} button{height:45px} #menu{margin-top:32px}</style>
<div id="grid"></div><button id="menu">Open test menu</button><div id="sub"></div><button id="spend">Generate</button><label>Note<input id="note"></label><div id="shadow"></div>
<script>
window.events=[]; window.resetRun=()=>{window.events=[];document.querySelector('#sub').replaceChildren();};
const grid=document.querySelector('#grid');for(let i=1;i<=12;i++){const b=document.createElement('button');b.id='b'+i;b.textContent='Test '+i;grid.append(b);}
for(const type of ['pointerdown','pointerup','click'])document.addEventListener(type,e=>{if(e.target.tagName==='BUTTON')events.push({type,id:e.target.id,t:performance.now(),trusted:e.isTrusted,hidden:document.hidden});},true);
document.querySelector('#menu').onclick=()=>setTimeout(()=>{const b=document.createElement('button');b.id='child';b.textContent='Menu item';document.querySelector('#sub').append(b);},350);
</script>`;
const server=http.createServer((_req,res)=>{res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(html);});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const url=`http://127.0.0.1:${server.address().port}/fixture`;
let browser,broker,client,cdp;
// Use the browser's private debugging pipe directly. Playwright normally
// enables focus emulation in each page session, masking real hidden tabs.
function pipeConnection(child){
  let id=0,buffer=Buffer.alloc(0);const pending=new Map();
  child.stdio[4].on('data',chunk=>{buffer=Buffer.concat([buffer,chunk]);let end;while((end=buffer.indexOf(0))>=0){const message=JSON.parse(buffer.subarray(0,end));buffer=buffer.subarray(end+1);const entry=pending.get(message.id);if(!entry)continue;pending.delete(message.id);clearTimeout(entry.timer);if(message.error)entry.reject(Error(message.error.message));else entry.resolve(message.result);}});
  child.on('exit',()=>{for(const entry of pending.values()){clearTimeout(entry.timer);entry.reject(Error('isolated browser exited'));}pending.clear();});
  return (method,params={},sessionId)=>new Promise((resolve,reject)=>{const request=++id;const timer=setTimeout(()=>{pending.delete(request);reject(Error(`${method} timeout`));},30000);pending.set(request,{resolve,reject,timer});child.stdio[3].write(JSON.stringify({id:request,method,params,...(sessionId&&{sessionId})})+'\0');});
}
async function attach(targetId){
  const {sessionId}=await cdp('Target.attachToTarget',{targetId,flatten:true});
  await cdp('Runtime.enable',{},sessionId);
  return {targetId,sessionId,evaluate:async(fn,arg)=>{
    const expression=`(${fn.toString()})(${JSON.stringify(arg)??'undefined'})`;
    const response=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId);
    if(response.exceptionDetails)throw Error(response.exceptionDetails.exception?.description||response.exceptionDetails.text);
    return response.result.value;
  }};
}
try{
  broker=await createBroker({stateDir});
  const extension=await isolatedChromiumExtension(runDir);
  const executablePath=process.env.EMAO_BROWSER_CHROME || path.join(process.env['PROGRAMFILES(X86)'],'Microsoft','Edge','Application','msedge.exe');
  browser=spawn(executablePath,['--headless=new','--remote-debugging-pipe','--enable-unsafe-extension-debugging','--no-first-run','--no-default-browser-check','--disable-sync','--disable-background-networking','--window-size=1280,900',`--user-data-dir=${path.join(runDir,'profile')}`,'about:blank'],{windowsHide:true,stdio:['ignore','ignore','ignore','pipe','pipe']});
  cdp=pipeConnection(browser);
  report.browser=(await cdp('Browser.getVersion')).product;
  await cdp('Extensions.loadUnpacked',{path:extension});
  const workerTarget=await until(async()=> (await cdp('Target.getTargets')).targetInfos.find(target=>target.type==='service_worker'&&target.url.endsWith('/bridge.js')));
  const worker=await attach(workerTarget.targetId);
  await until(()=>worker.evaluate(()=>typeof chrome!=='undefined'&&!!chrome.storage?.local));
  await worker.evaluate(endpoint=>chrome.storage.local.set({endpoint,emaoLanguage:'zh-CN'}),{port:broker.port,token:broker.token});
  const browserId=await until(async()=>{const list=await requestAt(broker,{action:'browsers'});return list.browsers[0]?.id;});
  const call=(args,signal)=>requestAt(broker,{browserId,sessionId:'latency',taskId:'latency',...args},signal);
  client=new Client({name:'mori-latency-test',version:'1.0.0'});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(ROOT,'bin/mcp-server.mjs'),'--state-dir',stateDir],env:{EMAO_AGENT_SESSION_ID:'latency',EMAO_BROWSER_DEFAULT_BROWSER:browserId}}));
  const mcp=async args=>{const r=await client.callTool({name:'emao_browser',arguments:{taskId:'latency',...args}},undefined,{timeout:90000});assert.ok(!r.isError,r.content[0]?.text);return JSON.parse(r.content[0].text);};
  const page=await attach((await cdp('Target.createTarget',{url,background:false})).targetId);
  await until(()=>page.evaluate(()=>document.readyState==='complete'&&typeof resetRun==='function'));
  const other=(await cdp('Target.createTarget',{url:'about:blank',background:true})).targetId;
  await cdp('Target.activateTarget',{targetId:other});
  await until(()=>page.evaluate(()=>document.hidden));
  const p=(await call({action:'list_pages'})).pages.find(p=>p.url===url);
  assert.ok(p);
  const act=(args,signal)=>call({pageId:p.id,...args},signal);
  const tabId=Number(p.id.split(':t').at(-1));
  const snapshot=()=>act({action:'snapshot',compact:true});
  let snap=await snapshot();
  check('isolated target is genuinely hidden',(await page.evaluate(()=>document.visibilityState))==='hidden');
  const refs=()=>Array.from({length:5},(_,i)=>snap.controls.find(c=>c.name===`Test ${i+1}`).ref);
  const stats=()=>worker.evaluate(async tabId=>(await chrome.scripting.executeScript({target:{tabId},func:()=>globalThis.__EMAO_PAGE_TOOLS__.scanStats()}))[0].result,tabId);
  await worker.evaluate(()=>{
    globalThis.latencyTrace={ws:[],cdp:[]};
    const send=WebSocket.prototype.send;
    WebSocket.prototype.send=function(data){const m=JSON.parse(data);if(m.type==='result')latencyTrace.ws.push({bytes:new TextEncoder().encode(data).length,observation:!!m.result?.observation,actionResult:!!m.result?.dispatched});return send.call(this,data);};
    const command=chrome.debugger.sendCommand;
    chrome.debugger.sendCommand=async (target,method,params)=>{const start=performance.now();try{return await command(target,method,params);}finally{if(method==='Input.dispatchMouseEvent')latencyTrace.cdp.push({type:params.type,wall:performance.now()-start});}};
  });
  async function measure(mode,round){
    await page.evaluate(()=>resetRun());
    const before=await stats();await worker.evaluate(()=>{latencyTrace.ws=[];latencyTrace.cdp=[];});
    const steps=refs().map(ref=>({action:'click',ref}));
    const start=performance.now();let results;
    if(mode==='batch')results=[await mcp({action:'batch',pageId:p.id,revision:snap.revision,steps})];
    else{results=[]; for(const step of steps)results.push(await mcp({...step,pageId:p.id,revision:snap.revision}));}
    const wall=performance.now()-start;
    const after=await stats(),trace=await worker.evaluate(()=>latencyTrace),events=await page.evaluate(()=>window.events);
    const clicks=events.filter(e=>e.type==='click');
    const expected=Array.from({length:5},(_,i)=>`b${i+1}`);
    assert.deepEqual(clicks.map(e=>e.id),expected);
    assert.ok(clicks.every(e=>e.trusted&&e.hidden));
    for(const type of ['pointerdown','pointerup'])assert.deepEqual(events.filter(e=>e.type===type).map(e=>e.id),expected);
    if(mode==='batch'){
      assert.equal(results[0].status,'completed',JSON.stringify(results[0].stopped));
      assert.equal(results[0].completed.length,5);
      assert.ok(results[0].observation.controls.length);
      assert.equal(results[0].result.observation,undefined);
      assert.equal(after.observations-before.observations,1,'only the last click observes');
      assert.equal(trace.ws.filter(r=>r.observation).length,1,'only the last click transmits observation');
    }else assert.equal(after.observations-before.observations,5);
    assert.equal(trace.cdp.filter(e=>e.type==='mouseMoved').length,0,'ordinary hidden buttons omit move');
    assert.equal(trace.cdp.filter(e=>e.type==='mousePressed').length,5);
    const record={mode,round,wall,toolCalls:results.length,clicks,fullObservations:after.observations-before.observations,treeWalks:after.treeWalks-before.treeWalks,reusedWalks:after.reusedWalks-before.reusedWalks,wsBytes:trace.ws.reduce((sum,e)=>sum+e.bytes,0),toolBytes:results.reduce((sum,r)=>sum+Buffer.byteLength(JSON.stringify(r)),0),trace};
    report.runs.push(record);console.log(JSON.stringify({mode,round,wall,fullObservations:record.fullObservations,treeWalks:record.treeWalks,wsBytes:record.wsBytes,toolBytes:record.toolBytes}));
  }
  for(let i=1;i<=3;i++)await measure('batch',i);
  await measure('sequential',1);
  check('known five clicks use one MCP request, no intermediate snapshot, trusted direct input',true);

  // Dynamic menu appears after an async wait; the unknown child keeps native move.
  await page.evaluate(()=>resetRun());
  await worker.evaluate(()=>{latencyTrace.cdp=[];});
  const menu=await mcp({action:'batch',pageId:p.id,revision:snap.revision,steps:[{action:'click',ref:snap.controls.find(c=>c.name==='Open test menu').ref},{action:'wait',role:'button',name:'Menu item',timeout:10000},{action:'click',role:'button',name:'Menu item'},{action:'wait',role:'button',name:'Menu item',timeout:1000}]});
  check('dynamic menu wait resolves and final observation is current',menu.status==='completed'&&menu.observation.controls.some(c=>c.name==='Menu item'));
  assert.deepEqual(await page.evaluate(()=>events.filter(e=>e.type==='click').map(e=>e.id)),['menu','child']);
  check('unobserved dynamic menu child preserves native move',(await worker.evaluate(()=>latencyTrace.cdp)).some(e=>e.type==='mouseMoved'));

  // Cache only structural membership: value/property updates, renamed controls,
  // new shadow roots and replacement must be visible to the next observation.
  await page.evaluate(()=>{document.querySelector('#note').value='changed';document.querySelector('#b2').textContent='Renamed';const root=document.querySelector('#shadow').attachShadow({mode:'open'});root.innerHTML='<button>Shadow added</button>';});
  const updated=await snapshot();
  check('live properties and new open shadow roots are observed',updated.controls.some(c=>c.name==='Note'&&c.value==='changed')&&updated.controls.some(c=>c.name==='Shadow added')&&updated.controls.some(c=>c.name==='Renamed'));
  await page.evaluate(()=>{const root=document.querySelector('#shadow').shadowRoot;const button=document.createElement('button');button.textContent='Shadow mutation';root.append(button);});
  check('existing shadow-root structural mutation invalidates cached membership',(await snapshot()).controls.some(c=>c.name==='Shadow mutation'));
  await page.evaluate(()=>{const host=document.createElement('div');host.id='manual-slot';const root=host.attachShadow({mode:'open',slotAssignment:'manual'});const slot=document.createElement('slot');root.append(slot);for(const name of ['Slot A','Slot B']){const el=document.createElement('button');el.textContent=name;host.append(el);}document.body.append(host);slot.assign(host.children[0]);});
  check('manual slot initial assignment is observed',(await snapshot()).controls.some(c=>c.name==='Slot A'));
  await page.evaluate(()=>{const host=document.querySelector('#manual-slot');host.shadowRoot.querySelector('slot').assign(host.children[1]);});
  const assigned=await snapshot();
  check('manual slot changes invalidate membership without DOM mutation',assigned.controls.some(c=>c.name==='Slot B')&&!assigned.controls.some(c=>c.name==='Slot A'));
  const stale=snap.controls.find(c=>c.name==='Test 2').ref;
  await page.evaluate(()=>{const old=document.querySelector('#b2');old.replaceWith(old.cloneNode(true));resetRun();});
  const replaced=await mcp({action:'batch',pageId:p.id,revision:snap.revision,steps:[{action:'click',ref:refs()[0]},{action:'click',ref:stale},{action:'click',ref:refs()[2]}]});
  check('replaced target stops without stale observation or replay',replaced.status==='stopped'&&replaced.completed.length===1&&replaced.observation.controls.some(c=>c.name==='Renamed'));
  assert.deepEqual(await page.evaluate(()=>events.filter(e=>e.type==='click').map(e=>e.id)),['b1']);
  snap=await snapshot();
  await page.evaluate(()=>{resetRun();const r=document.querySelector('#b3').getBoundingClientRect();const cover=document.createElement('div');cover.id='cover';Object.assign(cover.style,{position:'fixed',inset:'auto',left:r.x+'px',top:r.y+'px',width:r.width+'px',height:r.height+'px',zIndex:10000,background:'white'});document.body.append(cover);});
  const blocked=await mcp({action:'batch',pageId:p.id,revision:snap.revision,steps:[{action:'click',ref:snap.controls.find(c=>c.name==='Test 3').ref},{action:'click',ref:snap.controls.find(c=>c.name==='Test 4').ref}]});
  check('occluded target stops before input',blocked.status==='stopped'&&blocked.completed.length===0&&/TARGET_OCCLUDED/.test(blocked.stopped.error));
  assert.deepEqual(await page.evaluate(()=>events),[]);
  await page.evaluate(()=>document.querySelector('#cover').remove());
  const spend=await mcp({action:'batch',pageId:p.id,revision:snap.revision,steps:[{action:'click',ref:snap.controls.find(c=>c.name==='Test 1').ref},{action:'click',ref:snap.controls.find(c=>c.name==='Generate').ref},{action:'click',ref:snap.controls.find(c=>c.name==='Test 4').ref}]});
  check('spend confirmation stops and refreshes without clicking spend target',spend.status==='confirmation_required'&&spend.completed.length===1&&spend.confirmation.confirmId&&spend.observation.controls.some(c=>c.name==='Generate'));
  assert.deepEqual(await page.evaluate(()=>events.filter(e=>e.type==='click').map(e=>e.id)),['b1']);
  await page.evaluate(()=>{const style=document.createElement('style');style.id='hover-test';style.textContent='#b1:hover + #b2 { display:none }';document.head.append(style);});
  await worker.evaluate(()=>{latencyTrace.cdp=[];});
  await act({action:'click',ref:snap.controls.find(c=>c.name==='Test 1').ref,revision:snap.revision});
  check('layout-changing CSS hover preserves native move',(await worker.evaluate(()=>latencyTrace.cdp)).some(e=>e.type==='mouseMoved'));
  await page.evaluate(()=>document.querySelector('#hover-test').remove());
  await page.evaluate(()=>{resetRun();document.querySelector('#b1').addEventListener('pointermove',()=>{document.body.dataset.hoverSeen='yes';});});
  await worker.evaluate(()=>{latencyTrace.cdp=[];});
  await act({action:'click',ref:snap.controls.find(c=>c.name==='Test 1').ref,revision:snap.revision});
  check('hover listener preserves mouse move',(await worker.evaluate(()=>latencyTrace.cdp)).some(e=>e.type==='mouseMoved')&&(await page.evaluate(()=>document.body.dataset.hoverSeen))==='yes');
  await page.evaluate(()=>{resetRun();document.querySelector('#b4').onclick=()=>{location.href='/next';};});
  const nav=await mcp({action:'batch',pageId:p.id,revision:snap.revision,steps:[{action:'click',ref:snap.controls.find(c=>c.name==='Test 4').ref},{action:'click',role:'button',name:'Test 5'}]});
  check('unexpected navigation stops the known sequence',nav.status==='stopped'&&nav.completed.length<=1);
  await until(()=>page.evaluate(()=>location.pathname==='/next'&&document.readyState==='complete'));
  assert.equal(await page.evaluate(()=>events.filter(e=>e.type==='click').length),0);
  snap=await snapshot();
  const cancel=new AbortController();
  const pending=act({action:'batch',revision:snap.revision,steps:[{action:'click',ref:snap.controls.find(c=>c.name==='Test 1').ref},{action:'wait',role:'button',name:'Absent',timeout:10000},{action:'click',ref:snap.controls.find(c=>c.name==='Test 5').ref}]},cancel.signal);
  const rejected=assert.rejects(pending);
  await until(()=>page.evaluate(()=>events.some(e=>e.type==='click'&&e.id==='b1')));cancel.abort();await rejected;
  await new Promise(resolve=>setTimeout(resolve,300));
  check('cancel does not execute later click',await page.evaluate(()=>events.filter(e=>e.type==='click').map(e=>e.id).join(',')==='b1'));
}catch(error){report.error=String(error);throw error;}
finally{
  await client?.close().catch(()=>{});await cdp?.('Browser.close').catch(()=>{});
  if(browser){for(let i=0;i<30&&browser.exitCode===null&&browser.signalCode===null;i++)await new Promise(resolve=>setTimeout(resolve,100));if(browser.exitCode===null&&browser.signalCode===null)browser.kill();}
  await broker?.close().catch(()=>{});
  await new Promise(resolve=>server.close(resolve));
  const output=process.env.EMAO_BROWSER_TEST_REPORT || path.join(runDir,'report.json');
  await fs.writeFile(output,JSON.stringify(report,null,2));
  if(process.env.EMAO_BROWSER_TEST_REPORT)await fs.rm(runDir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  console.log('Report: '+output);
}
