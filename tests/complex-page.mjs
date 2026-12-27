// node tests/complex-page.mjs. Record complete MCP result sizes, not estimates.
import assert from 'node:assert/strict';
import { checkEntries } from './browser-entries.mjs';

const html = `<!doctype html><title>Inventory</title><h1>Warehouse</h1>
<div role="status">Ready</div><input aria-label="Filter"><button onclick="add()">Add item</button><main>
${Array.from({length:400}, (_, i) => '<p>Part ' + i + ' · stock level ' + i + '<button>Inspect ' + i + '</button></p>').join('')}
</main><script>
function add() {
  const button = document.createElement('button');
  button.textContent = 'New item';
  document.querySelector('main').prepend(button);
  document.querySelector('[role=status]').textContent = 'Added';
}
</script>`;
await checkEntries(html, async (h, call) => {
  const pageId = (await h.info()).id;
  const run = (action, options = {}) => call({ action, pageId, ...options });
  const first = await run('observe', { baseline: 'none' });
  assert.equal(first.controls.length, 60);
  assert.equal(first.pagination.total, 402);
  assert.ok(first.controls.find(c => c.name === 'Filter'));
  assert.ok(first.outline?.some(item => item.name === 'Warehouse'));
  assert.ok(first.alerts?.some(item => item.text === 'Ready'));
  const again = await run('observe');
  assert.equal(again.diff.unchanged, true);
  assert.equal(again.outline, undefined);
  const filled = await run('fill', { selector: 'input', text: 'A17' });
  assert.equal(filled.observation.visibleByDefault, true);
  assert.ok(filled.observation.controls.find(item => item.name === 'Add item')?.actions.includes('click'));
  assert.equal(await h.page.evaluate('document.querySelector("input").value'), 'A17');
  await run('click', { selector: 'body > button' });
  const changed = await run('observe');
  assert.equal(changed.diff.unchanged, false);
  assert.ok(changed.alerts.some(item => item.text === 'Added'));
  assert.ok(changed.diff.added.some(c => c.name === 'New item'));
  const view = await run('screenshot');
  const raw = await run('screenshot', { raw: true });
  assert.equal(view.mimeType, 'image/jpeg');
  assert.equal(raw.mimeType, 'image/png');
  console.log('image bytes', view.imageBytes, raw.imageBytes);
  const on = await run('navigate', { url: h.url + '?on' });
  const off = await run('navigate', { url: h.url + '?off', observe: false });
  assert.ok(on.observation.controls.length);
  assert.equal(off.observation, null);
});
