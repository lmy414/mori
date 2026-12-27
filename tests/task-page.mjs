// node tests/task-page.mjs
import assert from 'node:assert/strict';
import { checkEntries } from './browser-entries.mjs';

await checkEntries('<title>Target test</title><label>Title<input></label>', async (h, call) => {
  const first = (await h.info()).id;
  const opened = await call({ action: 'open', url: h.url + '?second', newTab: true });
  assert.notEqual(opened.pageId, first);
  await h.edge.cdp('Target.activateTarget', { targetId: h.page.targetId });
  assert.equal((await call({ action: 'snapshot' })).pageId, opened.pageId);
  await call({ action: 'fill', selector: 'input', text: 'second' });
  assert.equal(await h.page.evaluate('document.querySelector("input").value'), '');
  assert.equal((await call({ action: 'snapshot', pageId: first })).pageId, first);
  await call({ action: 'fill', selector: 'input', text: 'first' });
  assert.equal(await h.page.evaluate('document.querySelector("input").value'), 'first');
  await call({ action: 'snapshot', pageId: opened.pageId });
  const second = (await h.targets()).find(t => t.url === h.url + '?second' && t.type === 'page');
  assert.ok(second);
  await h.worker.evaluate(`chrome.tabs.remove(${Number(opened.pageId.split(':t').at(-1))})`);
  for (let retry = 0; retry < 2; retry++) {
    await assert.rejects(call({ action: 'fill', selector: 'input', text: 'wrong' }), /EXPLICIT_TARGET_REQUIRED/);
  }
  assert.equal(await h.page.evaluate('document.querySelector("input").value'), 'first');
  assert.equal((await call({ action: 'snapshot', pageId: first })).pageId, first);
});
