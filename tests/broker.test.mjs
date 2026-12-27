import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocket } from 'ws';
import { createBroker } from '../lib/broker.mjs';
import { requestAt } from '../lib/client.mjs';

async function setup(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'emao-browser-unit-'));
  const broker = await createBroker({ stateDir: dir, persist: false });
  t.after(async () => { await broker.close(); await rm(dir, { recursive: true, force: true }); });
  return { broker, dir };
}
async function adapter(b, onRequest = a => ({ action: a.action }), id = `chromium:${crypto.randomUUID()}`, features) {
  const socket = new WebSocket(`ws://127.0.0.1:${b.port}/ws/browser?token=${b.token}`);
  await new Promise((r,j) => { socket.once('open',r);socket.once('error',j); });
  const ready = new Promise(r => socket.on('message', raw => { const m=JSON.parse(raw); if(m.type==='ready')r(); }));
  socket.on('message', async raw => { const m=JSON.parse(raw); if(m.type==='request'){ const result = await onRequest(m.args,m,socket);if(result!==undefined&&socket.readyState===1)socket.send(JSON.stringify({type:'result',id:m.id,ok:true,result})); } });
  socket.send(JSON.stringify({type:'hello',browserId:id,name:'fixture',state:{paused:false,features}}));await ready;return {id,socket};
}
test('short refs are bound to the latest task, frame and page before inspection or writing', async t => {
  const { broker } = await setup(t);
  const sent = [];
  const browser = await adapter(broker, a => {
    if (a.action === 'snapshot') return { pageId: a.pageId, frameId: a.frameId ?? 0, revision: 3,
      controls: [{ ref: 'doc-e8', role: 'button', name: 'Save', states: { visible: true } }] };
    sent.push(a);
    if (a.action === 'inspect_target') return { name: 'Save', ref: a.ref, url: 'https://example.com/' };
    return { pageId: a.pageId, revision: 3 };
  }, undefined, { localConditions: 1 });
  const call = a => requestAt(broker, { browserId: browser.id, sessionId: 's', taskId: 'one', pageId: 'p', ...a });
  const obs = await call({ action: 'observe' });
  const ref = obs.controls[0].ref;
  const other = await call({ action: 'observe', taskId: 'two' });
  assert.notEqual(other.controls[0].ref, ref);
  for (const wrong of [{ pageId: 'q' }, { sessionId: 'other' }, { taskId: 'two' }, { frameId: 1 },
    { frame: 'iframe' }, { revision: 4 }, { observationId: other.observationId }, { ref: 'e9999' }]) {
    await assert.rejects(call({ action: 'click', ref, ...wrong }), /STALE_REF/);
  }
  assert.deepEqual(sent, []);
  await call({ action: 'click', ref, observationId: obs.observationId });
  assert.deepEqual(sent.map(a => [a.action, a.ref, a.revision]), [
    ['inspect_target', 'doc-e8', 3], ['click', 'doc-e8', 3],
  ]);
  const newer = await call({ action: 'observe', baseline: 'none' });
  assert.equal(newer.controls[0].ref, ref);
  await assert.rejects(call({ action: 'click', ref, observationId: obs.observationId }), /STALE_REF/);
  assert.equal(sent.length, 2);
  await call({ action: 'check_state', condition: { ref, state: 'ready' }, revision: 3 });
  assert.equal(sent.at(-1).condition.ref, 'doc-e8');
  await call({ action: 'fill', revision: 3, ref, text: 'local', guard: { after: { ref, state: 'value', text: 'local' } } });
  assert.equal(sent.at(-1).ref, 'doc-e8');
  assert.equal(sent.at(-1).guard.after.ref, 'doc-e8');
});

test('authentication rejects HTTP and WebSocket requests from unrelated pages',async t=>{
  const {broker:b}=await setup(t);
  const response=await fetch(`http://127.0.0.1:${b.port}/health`);assert.equal(response.status,403);
  const cross=await fetch(`http://127.0.0.1:${b.port}/health`,{headers:{Authorization:`Bearer ${b.token}`,Origin:'https://example.com'}});assert.equal(cross.status,403);
  const ws=new WebSocket(`ws://127.0.0.1:${b.port}/ws/browser?token=wrong`);await assert.rejects(new Promise((r,j)=>{ws.once('open',r);ws.once('error',j)}),/403/);
  const health = await fetch(`http://127.0.0.1:${b.port}/health`, { headers: { Authorization: `Bearer ${b.token}` } }).then(r => r.json());
  assert.equal(health.service, 'emao-browser');
  assert.deepEqual(health.features, ['client-autoconnect']);
});
test('browser selection is explicit when multiple browsers are connected',async t=>{
  const {broker:b}=await setup(t);const a=await adapter(b),c=await adapter(b);
  assert.equal((await requestAt(b,{action:'browsers'})).browsers.length,2);
  await assert.rejects(requestAt(b,{action:'list_pages'}),/多个浏览器/);
  assert.equal((await requestAt(b,{action:'snapshot',browserId:a.id})).browserId,a.id);
  c.socket.close();
});
test('per-browser requests are serial and cancelled queued writes never dispatch',async t=>{
  const {broker:b}=await setup(t);let release;const seen=[];
  await adapter(b,async a=>{seen.push(a.action);if(a.action==='first')await new Promise(r=>release=r);return {done:true};});
  const first=requestAt(b,{action:'first'});while(!release)await new Promise(r=>setTimeout(r,5));
  const controller=new AbortController();const cancelled=requestAt(b,{action:'write'},controller.signal);const rejection=assert.rejects(cancelled);await new Promise(r=>setTimeout(r,20));controller.abort();await rejection;
  const last=requestAt(b,{action:'last'});await new Promise(r=>setTimeout(r,20));release();await first;await last;
  assert.deepEqual(seen,['first','last']);assert.equal(b.pending.size,0);
});
test('sidebar takeover interrupts an in-flight batch and preserves another task in the queue', { timeout: 5000 }, async t => {
  const { broker } = await setup(t);
  const begun = Promise.withResolvers(), seen = [];
  const browser = await adapter(broker, args => {
    seen.push(args.action);
    if (args.action === 'wait') { begun.resolve(); return; }
    return { ok: true };
  });
  const scope = { browserId: browser.id, sessionId: 'chat', taskId: 'reading' };
  const batch = broker.perform({ ...scope, action: 'batch', steps: [{ action: 'wait' }, { action: 'click', x: 1, y: 1 }] });
  const stopped = assert.rejects(batch, { code: 'BATCH_CANCELLED' });
  await begun.promise;
  const other = broker.perform({ ...scope, taskId: 'second', action: 'snapshot' });
  await broker.perform({ ...scope, action: 'task_pause', paused: true });
  await Promise.all([stopped, other]);
  assert.deepEqual(seen, ['wait', 'snapshot', 'task_pause']);
  assert.equal(broker.pending.size, 0);
});
test('only negotiated Chromium batches can suppress feedback, and spend inspection still runs on each click', async t => {
  const {broker:b}=await setup(t);
  const seen=[];
  const handle=(a,m)=>{
    seen.push([a.action,m.batchFeedback]);
    if(a.action==='inspect_target')return {name:'Test',ref:a.ref,url:'http://localhost/'};
    return {pageId:'p',revision:1,dispatched:true,...(!m.batchFeedback?.defer&&{observation:{pageId:'p',revision:1,controls:[]}})};
  };
  const modern=await adapter(b,handle,undefined,{batchFeedback:1});
  const old=await adapter(b,handle);
  const steps=[{action:'click',ref:'one'},{action:'click',ref:'two'}];
  const args={action:'batch',pageId:'p',revision:1,sessionId:'s',steps};
  const result=await requestAt(b,{...args,browserId:modern.id});
  assert.equal(result.status,'completed');
  assert.deepEqual(seen.splice(0),[['inspect_target',undefined],['click',{defer:true}],['inspect_target',undefined],['click',{defer:false,continuousClick:true}]]);
  await requestAt(b,{...args,browserId:old.id,batchFeedback:{defer:true}});
  assert.deepEqual(seen.splice(0),[['inspect_target',undefined],['click',undefined],['inspect_target',undefined],['click',undefined]]);
  await requestAt(b,{action:'click',pageId:'p',ref:'one',browserId:modern.id,batchFeedback:{defer:true,continuousClick:true}});
  assert.deepEqual(seen,[['inspect_target',undefined],['click',undefined]]);
});
test('local conditions negotiate capability and reject an invalid checked batch before its first action', async t => {
  const { broker } = await setup(t);
  const seen = [];
  const handler = args => { seen.push(args.action); return { pageId: 'p', revision: 1, stateChangeVerified: true, condition: { satisfied: true } }; };
  const old = await adapter(broker, handler);
  const firefox = await adapter(broker, handler, `firefox:${crypto.randomUUID()}:Container_1`, { localConditions: 1 });
  const modern = await adapter(broker, handler, undefined, { localConditions: 1, batchFeedback: 1 });
  const scope = { pageId: 'p', revision: 1, sessionId: 's' };
  const condition = { selector: '#unique', state: 'ready' };
  for (const browserId of [old.id, firefox.id]) {
    await assert.rejects(broker.perform({ ...scope, browserId, action: 'check_state', condition }), /UNSUPPORTED_CONDITION/);
  }
  assert.deepEqual(seen, []);
  await assert.rejects(broker.perform({ ...scope, browserId: modern.id, action: 'batch', steps: [
    { action: 'click', selector: '#open', guard: { after: condition } }, { action: 'evaluate', script: '1' },
  ] }), /INVALID_CONDITION/);
  assert.deepEqual(seen, []);
  const result = await broker.perform({ ...scope, browserId: modern.id, action: 'check_state', condition });
  assert.equal(result.stateChangeVerified, true);
  assert.deepEqual(seen, ['check_state']);
});
test('disconnect rejects in-flight work and reconnect never replays it',async t=>{
  const {broker:b}=await setup(t);let sent;const a=await adapter(b,(_args,m,ws)=>{sent=m.id;ws.close();});
  await assert.rejects(requestAt(b,{action:'click',browserId:a.id}),/中断/);assert.ok(sent);assert.equal(b.pending.size,0);
  let replayed=0;await adapter(b,()=>{replayed++;return {};});assert.equal(replayed,0);
});
test('screenshot and downloaded files refuse to overwrite existing local files',async t=>{
  const {broker:b,dir}=await setup(t);const file=path.join(dir,'shot.png');await writeFile(file,'keep');
  await adapter(b,()=>({data:Buffer.from('image').toString('base64'),width:1,height:1}));
  await assert.rejects(requestAt(b,{action:'screenshot',saveAs:file}),/exist/i);assert.equal(await readFile(file,'utf8'),'keep');
});
test('an unwritable screenshot path reports a recovery step and does not leak image data', async t => {
  const { broker, dir } = await setup(t);
  await adapter(broker, () => ({ data: 'cHJpdmF0ZQ==' }));
  const destination = path.join(dir, 'denied.png');
  t.mock.method(fs, 'writeFile', async (file, ...args) => {
    if (file === destination) throw Object.assign(Error('denied'), { code: 'EACCES' });
    return writeFile(file, ...args);
  });
  await assert.rejects(requestAt(broker, { action: 'screenshot', saveTo: destination }), error =>
    /SCREENSHOT_SAVE_FAILED.*EACCES.*写入权限/.test(error.message) && !error.message.includes('cHJpdmF0ZQ=='));
});

test('Gecko refuses unsupported screenshot regions instead of capturing the entire viewport', async t => {
  const { broker } = await setup(t);
  let sent = 0;
  await adapter(broker, () => { sent++; return {}; }, 'firefox:' + crypto.randomUUID() + ':default');
  await assert.rejects(requestAt(broker, { action: 'screenshot', selector: 'input' }), /UNSUPPORTED_SCREENSHOT_OPTION/);
  assert.equal(sent, 0);
});

test('large upload rejection occurs before browser dispatch',async t=>{
  const {broker:b,dir}=await setup(t);let calls=0;await adapter(b,()=>{calls++;return {};});
  const file=path.join(dir,'large');await writeFile(file,Buffer.alloc(16*1024*1024+1));
  await assert.rejects(requestAt(b,{action:'upload',files:[file]}),/16 MiB/);assert.equal(calls,0);
});
test('upload preserves MIME type, Unicode filename and file bytes',async t=>{
  const {broker:b,dir}=await setup(t);let received;await adapter(b,a=>{received=a;return {uploaded:a.files.length};});
  const file=path.join(dir,'图片.PNG');await writeFile(file,Buffer.from([1,2,3]));
  await requestAt(b,{action:'upload',files:[file]});assert.equal(received.files[0].type,'image/png');assert.equal(received.files[0].name,'图片.PNG');assert.equal(received.files[0].data,'AQID');
});
test('Firefox identities register and Gecko accepts only input uploads', async t => {
  const { broker, dir } = await setup(t);
  const firefoxId = `firefox:${crypto.randomUUID()}:Container_42`;
  const camoufoxId = 'camoufox:legacy-instance:default';
  const received = [];
  for (const id of [firefoxId, camoufoxId]) {
    await adapter(broker, args => { received.push(args); return { uploaded: true }; }, id);
  }
  const { browsers } = await requestAt(broker, { action: 'browsers' });
  assert.deepEqual(browsers.map(({ id, adapter }) => [id, adapter]), [[firefoxId, 'firefox'], [camoufoxId, 'camoufox']]);
  const file = path.join(dir, '附件.txt');
  await writeFile(file, 'fixture');
  const upload = { action: 'upload', browserId: firefoxId, files: [file] };
  for (const mode of ['cdp', 'drop']) {
    await assert.rejects(requestAt(broker, { ...upload, mode }), /Firefox 上传仅支持 input 模式/);
    await assert.rejects(requestAt(broker, { ...upload, mode, browserId: camoufoxId }), /Camoufox 上传仅支持 input 模式/);
  }
  assert.equal(received.length, 0);
  await requestAt(broker, upload);
  await requestAt(broker, { ...upload, mode: 'input' });
  assert.deepEqual(received.map(args => args.mode), [undefined, 'input']);
  assert.deepEqual(received[1].filesData, [{ name: '附件.txt', localPath: file, mimeType: 'text/plain', data: 'Zml4dHVyZQ==' }]);
});
test('Firefox registration rejects invalid instance and identity IDs', async t => {
  const { broker } = await setup(t);
  for (const id of ['firefox:short:default', `firefox:${crypto.randomUUID()}:bad/name`, `firefox:${crypto.randomUUID()}:${'a'.repeat(49)}`]) {
    const socket = new WebSocket(`ws://127.0.0.1:${broker.port}/ws/browser?token=${broker.token}`);
    const closed = new Promise((resolve, reject) => { socket.once('close', resolve); socket.once('error', reject); });
    socket.once('open', () => socket.send(JSON.stringify({ type: 'hello', browserId: id })));
    assert.equal(await closed, 1008);
  }
  assert.deepEqual((await requestAt(broker, { action: 'browsers' })).browsers, []);
});
test('identity rename updates its display name while preserving the browser ID',async t=>{
  const {broker:b}=await setup(t);const a=await adapter(b);
  a.socket.send(JSON.stringify({type:'state',state:{identity:'same',displayName:'新的身份名称',paused:false}}));
  let value;for(let n=0;n<20;n++){value=(await requestAt(b,{action:'browsers'})).browsers[0];if(value.name==='新的身份名称')break;await new Promise(r=>setTimeout(r,5));}
  assert.equal(value.id,a.id);assert.equal(value.name,'新的身份名称');
});
test('spend confirmations expire after 60 seconds and coordinate spending requires confirmation', async t => {
  const { broker } = await setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date() });
  let dispatched = 0;
  await adapter(broker, () => { dispatched++; return { clicked: true }; });
  const click = { action: 'click', pageId: 'page', x: 12, y: 18, spend: true };
  const { confirmId, targetName } = await requestAt(broker, click);
  assert.equal(targetName, '坐标点击');
  t.mock.timers.tick(60000);
  await assert.rejects(requestAt(broker, { ...click, confirmId }), { code: 'CONFIRM_EXPIRED' });
  assert.equal(dispatched, 0);
});

// --- the task's current page -------------------------------------------------
// An omitted pageId may only resolve to the task's own bound page or to a
// browser with a single page. Anything else is a refusal, never a silent pick.
async function pagesAdapter(b, pages, activePageId, onAction) {
  const seen = [];
  const browser = await adapter(b, args => {
    if (args.action === 'list_pages') return { pages, activePageId, features: { implicitTargets: 1 } };
    seen.push({ action: args.action, pageId: args.pageId });
    return onAction?.(args) ?? { pageId: args.pageId, revision: 1, controls: [] };
  }, undefined, { implicitTargets: 1 });
  return { ...browser, seen };
}
const page = (id, revision = 1) => ({ id, title: id, url: `http://127.0.0.1/${id}`, revision });

test('an omitted pageId uses the page the task opened, not the active tab', async t => {
  const { broker } = await setup(t);
  const pages = [page('blank'), page('task-page')];
  const browser = await pagesAdapter(broker, pages, 'blank', args => args.action === 'open' ? { pageId: 'task-page', url: 'http://127.0.0.1/task-page', revision: 1 } : undefined);
  const scope = { browserId: browser.id, sessionId: 'chat', taskId: 'reading' };
  const opened = await requestAt(broker, { ...scope, action: 'open', url: 'http://127.0.0.1/task-page', newTab: true });
  assert.equal(opened.pageId, 'task-page');
  const snapshot = await requestAt(broker, { ...scope, action: 'snapshot' });
  assert.equal(snapshot.pageId, 'task-page');
  assert.equal(snapshot.pageSource, 'task');
  // Opening a page also records the current observation, so the next call can be
  // a plan instead of another lookup.
  assert.ok(opened.observation && opened.observation.controls !== undefined, JSON.stringify(opened.observation));
  assert.deepEqual(browser.seen.filter(entry => entry.action === 'snapshot').at(-1), { action: 'snapshot', pageId: 'task-page' });
});

test('an omitted pageId is refused when several tabs exist and the task has no page', async t => {
  const { broker } = await setup(t);
  const browser = await pagesAdapter(broker, [page('one'), page('two')], 'one');
  const scope = { browserId: browser.id, sessionId: 'chat', taskId: 'reading' };
  await assert.rejects(requestAt(broker, { ...scope, action: 'snapshot' }), /EXPLICIT_TARGET_REQUIRED：有 2 个标签页/);
  assert.deepEqual(browser.seen, []);
  // A single tab is not ambiguous.
  const single = await pagesAdapter(broker, [page('only')], 'only');
  const result = await requestAt(broker, { browserId: single.id, sessionId: 'chat', taskId: 'other', action: 'snapshot' });
  assert.equal(result.pageId, 'only');
  assert.equal(result.pageSource, 'single');
});

test('parallel tasks keep their own current page and an explicit target always wins', async t => {
  const { broker } = await setup(t);
  const pages = [page('a'), page('b')];
  const browser = await pagesAdapter(broker, pages, 'a', args => args.action === 'open' ? { pageId: args.url.endsWith('/b') ? 'b' : 'a', url: args.url, revision: 1 } : undefined);
  const first = { browserId: browser.id, sessionId: 'chat-one', taskId: 'reading' };
  const second = { browserId: browser.id, sessionId: 'chat-two', taskId: 'writing' };
  await requestAt(broker, { ...first, action: 'open', url: 'http://127.0.0.1/a', newTab: true });
  await requestAt(broker, { ...second, action: 'open', url: 'http://127.0.0.1/b', newTab: true });
  assert.equal((await requestAt(broker, { ...first, action: 'snapshot' })).pageId, 'a');
  assert.equal((await requestAt(broker, { ...second, action: 'snapshot' })).pageId, 'b');
  // An explicit target is used as given and becomes this task's page.
  const explicit = await requestAt(broker, { ...first, action: 'snapshot', pageId: 'b' });
  assert.equal(explicit.pageId, 'b');
  assert.equal((await requestAt(broker, { ...first, action: 'snapshot' })).pageId, 'b');
});

test('a closed task page is never replaced by another page', async t => {
  const { broker } = await setup(t);
  let pages = [page('task-page'), page('other')];
  const browser = await adapter(broker, args => {
    if (args.action === 'list_pages') return { pages, activePageId: 'other', features: { implicitTargets: 1 } };
    if (args.action === 'open') return { pageId: 'task-page', url: args.url, revision: 1 };
    if (args.action === 'close_page') { pages = pages.filter(item => item.id !== args.pageId); return { pageId: args.pageId, closed: true }; }
    return { pageId: args.pageId, revision: 1, controls: [] };
  }, undefined, { implicitTargets: 1 });
  const scope = { browserId: browser.id, sessionId: 'chat', taskId: 'reading' };
  await requestAt(broker, { ...scope, action: 'open', url: 'http://127.0.0.1/task-page', newTab: true });
  assert.equal((await requestAt(broker, { ...scope, action: 'snapshot' })).pageId, 'task-page');
  // The page disappears behind the task's back: the binding must not slide to
  // the remaining tab.
  pages = [page('other')];
  await assert.rejects(requestAt(broker, { ...scope, action: 'snapshot' }), /EXPLICIT_TARGET_REQUIRED：当前任务页 task-page 已关闭/);
  await assert.rejects(requestAt(broker, { ...scope, action: 'fill', selector: 'input', text: 'retry' }), /EXPLICIT_TARGET_REQUIRED/);
  // An explicit target still works and becomes the task's page again.
  assert.equal((await requestAt(broker, { ...scope, action: 'snapshot', pageId: 'other' })).pageId, 'other');
  assert.equal((await requestAt(broker, { ...scope, action: 'snapshot' })).pageId, 'other');
});

test('closing the task page or ending the task forgets the binding', async t => {
  const { broker } = await setup(t);
  const pages = [page('task-page'), page('other')];
  const browser = await pagesAdapter(broker, pages, 'other', args => {
    if (args.action === 'open') return { pageId: 'task-page', url: args.url, revision: 1 };
    if (args.action === 'close_page') return { pageId: args.pageId, closed: true };
    if (args.action === 'task_end') return { ended: true };
    return { pageId: args.pageId, revision: 1, controls: [] };
  });
  const scope = { browserId: browser.id, sessionId: 'chat', taskId: 'reading' };
  await requestAt(broker, { ...scope, action: 'open', url: 'http://127.0.0.1/task-page', newTab: true });
  await requestAt(broker, { ...scope, action: 'close_page', pageId: 'task-page' });
  await assert.rejects(requestAt(broker, { ...scope, action: 'snapshot' }), /EXPLICIT_TARGET_REQUIRED：当前任务页 task-page 已关闭/);
  await requestAt(broker, { ...scope, action: 'open', url: 'http://127.0.0.1/task-page', newTab: true });
  await requestAt(broker, { ...scope, action: 'task_end' });
  await assert.rejects(requestAt(broker, { ...scope, action: 'snapshot' }), /EXPLICIT_TARGET_REQUIRED：有 2 个标签页/);
});

test('a reconnect forgets the task page instead of reusing a stale binding', async t => {
  const { broker } = await setup(t);
  const pages = [page('task-page'), page('other')];
  const first = await pagesAdapter(broker, pages, 'other', args => args.action === 'open' ? { pageId: 'task-page', url: args.url, revision: 1 } : undefined);
  const scope = { browserId: first.id, sessionId: 'chat', taskId: 'reading' };
  await requestAt(broker, { ...scope, action: 'open', url: 'http://127.0.0.1/task-page', newTab: true });
  assert.equal((await requestAt(broker, { ...scope, action: 'snapshot' })).pageId, 'task-page');
  first.socket.close();
  await new Promise(resolve => setTimeout(resolve, 50));
  // The same identity comes back with new page ids.
  const again = await adapter(broker, args => args.action === 'list_pages'
    ? { pages: [page('new-task-page'), page('other')], activePageId: 'other', features: { implicitTargets: 1 } }
    : { pageId: args.pageId, revision: 1, controls: [] }, first.id, { implicitTargets: 1 });
  await assert.rejects(requestAt(broker, { ...scope, action: 'snapshot' }), /EXPLICIT_TARGET_REQUIRED：有 2 个标签页/);
  assert.equal((await requestAt(broker, { ...scope, action: 'snapshot', pageId: 'new-task-page' })).pageId, 'new-task-page');
  again.socket.close();
});
