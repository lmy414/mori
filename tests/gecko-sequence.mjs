import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

export const geckoSequenceFixture = `<!doctype html><meta charset="utf-8"><title>Gecko sequence fixture</title>
<label>Title<input id="title"></label><button id="hover" type="button">Hover target</button><label>Attachment<input id="file" type="file"></label>
<button id="menu" type="button">Open asynchronous option</button><span id="options"></span><button id="review" type="button">Open review</button>
<dialog id="modal"><button id="close" type="button">Close review</button></dialog><output id="saved"></output><button id="risk" type="button">Generate</button>
<button id="async-status">Check progress</button><output id="progress" role="status"></output>
<script>
  document.querySelector('#async-status').onclick = () => {
    const status = document.querySelector('#progress');
    status.setAttribute('aria-busy', 'true');
    status.textContent = 'pending';
    setTimeout(() => status.textContent = 'checking', 20);
    setTimeout(() => {
      status.textContent = 'finished';
      status.removeAttribute('aria-busy');
    }, 150);
  };
</script>
<div style="height:1000px"></div>
<script>document.querySelector('#hover').onpointerenter=()=>document.querySelector('#hover').dataset.seen='yes';document.querySelector('#menu').onclick=()=>setTimeout(()=>{if(!document.querySelector('#option')){const b=document.createElement('button');b.id='option';b.textContent='Late option';b.onclick=()=>document.querySelector('#saved').textContent='selected';document.querySelector('#options').append(b)}},130);document.querySelector('#review').onclick=()=>document.querySelector('#modal').showModal();document.querySelector('#close').onclick=()=>document.querySelector('#modal').close();document.querySelector('#risk').onclick=()=>document.querySelector('#risk').dataset.clicked='yes';</script>`;

export async function verifyGeckoSequence({ call, runDir }) {
  const page = await call({ action: 'snapshot', compact: true });
  const scope = { pageId: page.pageId, revision: page.revision };
  const ref = name => { const matches = page.controls.filter(control => control.name === name); assert.equal(matches.length, 1, name); return matches[0].ref; };
  const file = path.join(runDir, 'sequence-attachment.txt');
  await fs.writeFile(file, 'local sequence attachment');
  const seq = operations => call({ action: 'sequence', ...scope, operations });
  const value = script => call({ action: 'evaluate', ...scope, script }).then(result => result.result);
  const result = await seq([{ action: 'fill', ref: ref('Title'), text: 'verified' }, { action: 'hover', ref: ref('Hover target') },
    { action: 'scroll', y: 80 }, { action: 'upload', ref: ref('Attachment'), files: [file], mode: 'input' },
    { action: 'click', ref: ref('Open asynchronous option') }, { action: 'wait', role: 'button', name: 'Late option', timeout: 1500 },
    { action: 'click', role: 'button', name: 'Late option' }, { action: 'verify', ref: ref('Title'), text: 'verified' }]);
  assert.equal(result.status, 'completed', JSON.stringify(result.stopped));
  assert.equal(result.completed.length, 8);
  assert.equal(result.completed.at(-1).stateChangeVerified, true);
  assert.equal((await value(`document.querySelector('#title').value`)), 'verified');
  assert.equal((await value(`document.querySelector('#saved').textContent`)), 'selected');
  assert.equal((await value(`document.querySelector('#file').files[0]?.name`)), 'sequence-attachment.txt');
  assert.equal((await value(`document.querySelector('#hover').dataset.seen`)), 'yes');
  const progress = await seq([{ action: 'click', ref: ref('Check progress') }, { action: 'snapshot' }]);
  assert.equal(progress.status, 'completed');
  assert.ok(progress.observation.alerts.some(a => a.text === 'finished'));
  assert.equal(progress.observation.settle.reason, 'quiet');
  const opened = await seq([{ action: 'click', ref: ref('Open review') }, { action: 'fill', ref: ref('Title'), text: 'forbidden' }]);
  assert.equal(opened.status, 'stopped');
  assert.equal(opened.stopped.code, 'UNEXPECTED_DIALOG');
  assert.equal(await value(`document.querySelector('#title').value`), 'verified');
  assert.equal(await value(`document.querySelector('#modal').open`), true);
  await call({ action: 'click', ...scope, name: 'Close review' });
  const pending = await seq([{ action: 'click', ref: ref('Generate') }, { action: 'fill', ref: ref('Title'), text: 'forbidden' }]);
  assert.equal(pending.status, 'confirmation_required');
  assert.equal(await value(`document.querySelector('#risk').dataset.clicked??null`), null);
  assert.equal(await value(`document.querySelector('#title').value`), 'verified');
}
