// node tests/native-dialog.mjs
// Hold real browser dialogs until the test explicitly dismisses each one.
import assert from 'node:assert/strict';
import { checkEntries } from './browser-entries.mjs';
import { until } from './latency-harness.mjs';

const html = `<title>Dialogs</title><button onclick="ask('confirm')">Ask</button><input>
<script>
function ask(kind) {
  sessionStorage.count = Number(sessionStorage.count || 0) + 1;
  const value = window[kind]('Test dialog');
  sessionStorage.outcome = String(value);
}
const kind = new URLSearchParams(location.search).get('kind');
if (kind) ask(kind);
</script>`;

await checkEntries(html, async (h, call) => {
  const pageId = (await h.info()).id;
  await h.page.send('Page.enable');
  let opened;
  h.edge.events.on('Page.javascriptDialogOpening', (event, session) => {
    if (session === h.page.sessionId) opened = event.type;
  });
  let count = 0;
  const failures = [];
  for (const [kind, observe] of [['alert', true], ['confirm', false], ['prompt', true], ['click', true]]) {
    opened = null;
    const args = kind === 'click'
      ? { action: 'click', selector: 'button', pageId }
      : { action: 'navigate', pageId, url: h.url + '?kind=' + kind, observe };
    const pending = call(args).then(value => ({ value }), error => ({ error: error.message }));
    await until(() => opened, 'native ' + kind, 6000);
    assert.equal(opened, kind === 'click' ? 'confirm' : kind);
    let timer;
    const result = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve({ error: 'timeout' }), 3000); })]);
    clearTimeout(timer);
    if (!/^DIALOG_OPEN/.test(result.error ?? '')) failures.push([kind, result.error ?? 'unexpected success']);
    console.log('dialog', kind, result.error?.split('：')[0] ?? 'unexpected success');
    if (kind === 'click') {
      // The sidebar cannot attach a blocked shared page to another prompt.
      // Use the same isolated host to exercise explicit dialog handling.
      await assert.rejects(h.request({ action: 'handle_dialog', pageId }), /DIALOG_DECISION_REQUIRED/);
      assert.equal((await h.request({ action: 'handle_dialog', pageId, accept: false })).handled, true);
    } else await h.page.send('Page.handleJavaScriptDialog', { accept: false });
    await pending;
    await until(() => h.page.evaluate('document.readyState === "complete"'), 'after dismiss');
    assert.equal(await h.page.evaluate('Number(sessionStorage.count)'), ++count);
    assert.equal(await h.page.evaluate('sessionStorage.outcome'), kind === 'alert' ? 'undefined' : kind === 'prompt' ? 'null' : 'false');
    assert.equal((await call({ action: 'snapshot', pageId })).pageId, pageId);
  }
  assert.deepEqual(failures, []);
  const url = h.url + '?kind=confirm&new=1';
  const openedPage = call({ action: 'new_page', url, front: true, observe: false }).catch(error => ({ error: error.message }));
  const target = await until(async () => (await h.targets()).find(item => item.type === 'page' && item.url === url), 'new dialog tab');
  assert.match((await openedPage).error, /DIALOG_OPEN/);
  const blocked = (await h.request({ action: 'list_pages' })).pages.find(p => p.url === url);
  assert.equal((await h.request({ action: 'handle_dialog', pageId: blocked.id, accept: false })).handled, true);
  const tab = await h.edge.attach(target.targetId);
  await until(() => tab.evaluate('sessionStorage.outcome === "false"'), 'dismissed new tab');
  assert.equal(await tab.evaluate('Number(sessionStorage.count)'), 1);
});
