// node tests/covered-target.mjs
import assert from 'node:assert/strict';
import { checkEntries } from './browser-entries.mjs';

const html = `<!doctype html><title>Cover test</title>
<style>input,button{width:240px;height:60px;display:block} #cover{position:fixed;background:#888;z-index:999}</style>
<input aria-label="Title"><button>Apply</button><div id="cover"></div>
<script>
const counts = { writes: 0, clicks: 0, wrong: 0 };
const input = document.querySelector('input'), button = document.querySelector('button'), cover = document.querySelector('#cover');
input.oninput = () => counts.writes++;
button.onclick = () => counts.clicks++;
cover.onclick = () => counts.wrong++;
function place(target, fraction) {
  const r = target.getBoundingClientRect();
  Object.assign(cover.style, {left:r.x+'px', top:r.y+'px', width:r.width*fraction+'px', height:r.height+'px'});
}
function prepare(selector, mode) {
  document.activeElement.blur();
  const target = document.querySelector(selector);
  place(target, mode === 'late' ? 0 : mode);
  target.onfocus = mode === 'late' ? () => place(target, 1) : null;
}
</script>`;
await checkEntries(html, async (h, call) => {
  const pageId = (await h.info()).id;
  for (const [selector, action] of [['input', 'fill'], ['button', 'click']]) {
    for (const mode of [1, 0.7, 'late', 0.25, 0]) {
      await h.page.evaluate(`prepare("${selector}", ${JSON.stringify(mode)})`);
      const send = () => call({ action, selector, pageId, ...(action === 'fill' && { text: 'value' + mode }) });
      if (mode === 'late' || mode > 0.5) await assert.rejects(send(), /TARGET_OCCLUDED/);
      else await send();
      const expected = mode === 0 ? 2 : mode === 0.25 ? 1 : 0;
      assert.deepEqual(await h.page.evaluate('counts'), {
        wrong: 0, clicks: action === 'click' ? expected : 0, writes: action === 'fill' ? expected : 2,
      });
    }
  }
});
