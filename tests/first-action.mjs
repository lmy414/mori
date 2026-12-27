// Isolated Edge. The ACP peer checks the transport, not model performance.
import assert from 'node:assert/strict';
import { checkEntries } from './browser-entries.mjs';

const html = `<title>First action</title><label>Project<input></label>
  <button>Save draft</button><output role="status"></output>
  <script>
    window.writes = 0;
    document.querySelector('input').oninput = () => writes++;
    document.querySelector('button').onclick = () => {
      writes++;
      document.querySelector('output').textContent = document.querySelector('input').value;
    };
  </script>`;

await checkEntries(html, async (h, call) => {
  const observed = await call({ action: 'observe' });
  const ref = name => observed.controls.find(item => item.name === name).ref;
  const title = ref('Project'), save = ref('Save draft');
  assert.match(title, /^e\d+$/);
  await call({ action: 'fill', ref: title, text: 'first' });
  await call({ action: 'click', ref: save });
  assert.equal(await h.page.evaluate('document.querySelector("output").textContent'), 'first');
  assert.equal(await h.page.evaluate('writes'), 2);

  // A different task, another frame and a new document must never inherit a target.
  for (const other of [{ taskId: 'other' }, { frameId: 1234 }, { observationId: 'expired' }]) {
    await assert.rejects(call({ action: 'click', ref: save, ...other }), /STALE_REF/);
  }
  assert.equal(await h.page.evaluate('writes'), 2);
  const next = await call({ action: 'navigate', pageId: observed.pageId, url: h.url + '?next' });
  assert.equal(await h.page.evaluate('location.search'), '?next');
  await h.info(h.url + '?next');
  await assert.rejects(call({ action: 'fill', ref: title, text: 'wrong' }), /STALE_REF/);
  assert.equal(await h.page.evaluate('writes'), 0);
  const controls = next.observation.controls;
  const result = await call({ action: 'sequence', operations: [
    { action: 'fill', ref: controls.find(c => c.name === 'Project').ref, text: 'second' },
    { action: 'click', ref: controls.find(c => c.name === 'Save draft').ref },
  ] });
  assert.equal(result.status, 'completed');
  assert.equal(await h.page.evaluate('document.querySelector("output").textContent'), 'second');
  assert.equal(await h.page.evaluate('writes'), 2);
});
