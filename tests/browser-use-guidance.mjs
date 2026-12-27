import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { browserUseCalls } from './browser-use-harness.mjs';
import { createLatencyHarness, until } from './latency-harness.mjs';
import { connectMcp } from './mcp-client.mjs';

const guide = await readFile(new URL('../lib/browser-use/guide.md', import.meta.url), 'utf8');
const blocks = [...guide.matchAll(/\x60{3}js\n([\s\S]*?)\x60{3}/g)].map(m => m[1]);
assert.equal(blocks.length, 6);
process.env.MORI_FIXTURE_PROGRAMS = '1';
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Local work</title>
<style>button,input,select{padding:8px;margin:4px}td{padding:4px}</style>
<main></main><script>
const main = document.querySelector('main');
const part = new URL(location.href).searchParams.get('part');
window.changes = 0;
if (part === 'limits') {
  main.innerHTML = '<button>Shift</button>';
  for (let i=1;i<=7;i++) main.insertAdjacentHTML('beforeend','<output>Item '+i+'</output>');
  main.querySelector('button').onclick = () => main.querySelector('output').remove();
  for (let i=0;i<9;i++) {
    const select = document.createElement('select');
    select.setAttribute('aria-label','x'.repeat(121));
    for (let j=1;j<=16;j++) select.add(new Option('o'.repeat(101),'v'.repeat(101)));
    main.append(select);
  }
} else if (part === '1' || part === '4') {
  let index = 1;
  function paint() {
    main.innerHTML = '<p>Page '+index+'</p><table class="orders"><tbody><tr><td class="id">A</td><td class="status">Canceled</td><td class="total">'+index+'.75</td></tr></tbody></table><button>Next</button>';
    const next = main.querySelector('button');
    next.disabled = index === 2;
    next.onclick = () => { window.changes++; setTimeout(()=>{ index++;paint() },140) };
  }
  paint();
} else if (part === '2' || part === '5') {
  main.innerHTML = '<button>Layout</button><section></section><output role="status">Preview ready: A4 old</output>';
  const mode = new URL(location.href).searchParams.get('mode');
  const output = main.querySelector('output');
  output.style.cssText = 'display:block;min-height:24px';
  output.textContent = ({ empty:'', prefix:'Preview ready: A4', special:'[A4]+ (.*) ?', same:'Preview ready: A4 #7312' })[mode] ?? output.textContent;
  main.insertAdjacentHTML('beforeend','<p>Example: Preview ready: A4 #1234</p>');
  const show = () => {
    main.querySelector('section').innerHTML = '<label>Heading <input></label><label>Paper size <select><option>Letter</option></select></label><label><input type="checkbox">Landscape</label><button>Preview</button>';
    setTimeout(()=>main.querySelector('select').add(new Option('A4','small')),350);
    main.querySelector('section button').onclick = () => {
      window.changes++;
      if (main.querySelector('input').value === 'Annual report' && main.querySelector('select').value === 'small') {
        if (mode === 'same') return;
        // No busy attribute. Even this non-terminal text contains the old example's cue.
        output.textContent = 'Preview ready: A4 ...';
        setTimeout(()=>output.textContent='Preview ready: A4 #7312',950);
      }
    };
  };
  main.querySelector('button').onclick = () => setTimeout(show,220);
  if (part === '5') show();
} else {
  const list = () => {
    main.innerHTML = '<table class="products"><tbody>'+['Product 42','Other'].map(s=>'<tr><td class="sku">'+s+'</td><td class="price">10</td><td><button>Details</button></td></tr>').join('')+'</tbody></table>';
    for(const button of main.querySelectorAll('button')) button.onclick=()=>{
      const name=button.closest('tr').querySelector('td').textContent;
      main.innerHTML='<h1>'+name+'</h1><div class="detail-price">'+(name==='Other'?'9':'10')+'</div><button>Back to list</button>';
      main.querySelector('button').onclick=list;
    };
  };
  list();
}
</script></html>`;

const expected = [
  { orders: 2, cents: 450 },
  { preview: 'Preview ready: A4 #7312', paper: 'small' },
  { checked: 2, partial: false, mismatches: [{ sku: 'Other', price: '9', listed: '10' }] },
  { ids: ['A'], partial: false }, { heading: 'Report', landscape: true }, 'prices match'
];

for (const entry of ['stdio', 'sidebar']) {
  const h = await createLatencyHarness({ name: 'guide-' + entry, html, headless: true, warmSessions: false });
  let peer;
  try {
    const panel = entry === 'sidebar' ? await h.openSidebar() : undefined;
    if (!panel) peer = await connectMcp(h.stateDir, { profile: 'programs' });
    const io = browserUseCalls(h, entry, panel, peer);
    for (const [i, code] of blocks.entries()) {
      const url = h.url + '?part=' + (i + 1);
      const seen = await io.call('observe', { url });
      assert.equal(seen.programGuide, i === 0 ? guide : undefined);
      assert.equal(seen.programState, 'empty');
      if (panel && i === 0) {
        assert.ok(io.latest.shared.length > 0);
        assert.ok(io.latest.shared.every(item => item.preview && !item.routable));
      }
      const result = await io.call('execute', { operationId: 'example-' + i, code });
      assert.ok(result.ok, JSON.stringify(result.failure));
      assert.deepEqual(result.value, expected[i]);
      assert.equal(result.programGuide, undefined);
      if (i < 2) {
        const task = await until(async () => (await h.targets()).find(t => t.url === url), 'example page');
        const page = await h.edge.attach(task.targetId);
        assert.equal(await page.evaluate('window.changes'), 1);
      }
      if (i === 2) {
        const same = await io.call('execute', { operationId: 'check-state', code: 'return state.priceCheck' });
        assert.deepEqual(same.value, expected[2]);
      }
      if (i === 3) {
        const other = await io.call('execute', { operationId: 'other-state', code: 'return state.priceCheck ?? null' });
        assert.equal(other.value, null);
      }
    }
    for (const mode of ['empty', 'prefix', 'special', 'same']) {
      await io.call('observe', { url: h.url + '?part=2&mode=' + mode });
      const result = await io.call('execute', { operationId: 'preview-' + mode, code: blocks[1] });
      console.log(entry, mode, result.value, result.failure?.code);
      assert.ok(result.ok, JSON.stringify(result.failure));
      if (mode === 'same') assert.equal(result.value.unconfirmed, true);
      else assert.deepEqual(result.value, expected[1]);
    }
    const { observation } = await io.call('observe', { url: h.url + '?part=limits' });
    const { feedback } = observation;
    assert.ok(!observation.truncated);
    assert.equal(feedback.statusTruncated, true);
    assert.equal(feedback.status.length, 6);
    assert.equal(feedback.choicesTruncated, true);
    assert.equal(feedback.choices.length, 8);
    const choice = feedback.choices[0];
    assert.equal(choice.name.length, 120);
    assert.equal(choice.options.length, 15);
    assert.equal(choice.options[0].label.length, 100);
    assert.equal(choice.options[0].value.length, 100);
    const shift = await io.call('execute', { operationId: 'shift', code:
      'const p=await browser.page(); await p.getByRole("button").click(); return (await p.observe()).feedback;' });
    assert.equal(shift.value.status.at(-1), 'Item 7');
    assert.equal(shift.feedback.statusChange, 'uncompared');
    assert.deepEqual(shift.feedback.newStatusIndices, []);
    assert.equal(shift.feedback.priorStatusTruncated, true);
    assert.equal(shift.feedback.choicesTruncated, true);
    const fresh = await io.call('observe', { guide: true });
    assert.deepEqual(Object.keys(fresh).sort(), ['ok', 'programGuide']);
    assert.equal(fresh.programGuide, guide);
    const partial = await io.call('execute', { operationId: 'partial', code:
      'const p=await browser.page(); console.warn("private-fixture-42"); state.tooLong="x".repeat(270000); return (await p.locator("body *").readAll({row:"text"},{limit:1})).length;' });
    console.log('partial result', partial.value, partial.warnings, partial.status);
    assert.equal(partial.value, 1);
    assert.ok(partial.warnings.includes('READ_TRUNCATED'));
    assert.ok(partial.warnings.includes('STATE_NOT_SAVED'));
    await io.call('observe', { url: h.url + '?part=list' });
    const bounded = await io.call('execute', { operationId: 'row-limit', code:
      'return (await (await browser.page()).locator("tbody tr").rows({limit:1})).length' });
    assert.ok(bounded.ok, JSON.stringify(bounded.failure));
    assert.equal(bounded.value, 1);
    assert.deepEqual(bounded.warnings, ['READ_TRUNCATED']);
    const cells = await io.call('execute', { operationId: 'cell-limit', code:
      'return (await (await browser.page()).locator("tbody tr").rows({maxChars:3})).length' });
    assert.equal(cells.value, 2);
    assert.deepEqual(cells.warnings, ['READ_TRUNCATED']);
    const full = await io.call('execute', { operationId: 'rows-full', code:
      'return (await (await browser.page()).locator("tbody tr").rows()).length' });
    assert.equal(full.value, 2);
    assert.equal(full.warnings, undefined);
    const cut = await io.call('execute', { operationId: 'too-large', code: 'return "a".repeat(66000)' });
    assert.equal(cut.valueCut, true);
    assert.equal(cut.value, undefined);
    assert.deepEqual(cut.warnings, ['VALUE_TRUNCATED']);
    const stopped = await io.call('execute', { operationId: 'no-page-scripts', code:
      'await (await browser.page()).locator("main").innerHTML()' });
    assert.equal(stopped.ok, false);
    assert.equal(stopped.failure.code, 'BROWSER_CONTROL_DISABLED');
    assert.deepEqual(stopped.writes, []);
    const allowed = await io.call('execute', { operationId: 'safe-read', code: 'return await (await browser.page()).title()' });
    assert.equal(allowed.pageId, stopped.pageId);
    assert.equal(allowed.value, 'Local work');
    assert.ok(stopped.warnings.includes('PROGRAM_STOPPED'));
    assert.ok(stopped.warnings.includes('STATE_NOT_SAVED'));
    if (peer) {
      // Independent conversations on one stdio connection. No binding may cross over.
      const invoke = (id, name, args) => peer.client.callTool({
        name, arguments: args, _meta: { 'ai.opencode/sessionID': id }
      });
      const direct = { operationId: 'cold', code: 'return await (await browser.page()).title()', url: h.url };
      const first = await invoke('cold', 'execute', direct);
      assert.equal(first.structuredContent.value, 'Local work');
      assert.equal(first.content[1].text, guide);
      const repeat = await invoke('cold', 'execute', direct);
      assert.deepEqual(first.structuredContent, repeat.structuredContent);
      assert.equal(repeat.content.length, 1);
      const denied = await invoke('other', 'observe', { pageId: first.structuredContent.pageId });
      assert.equal(denied.isError, true);
      const other = await invoke('other', 'observe', { url: h.url });
      assert.notEqual(other.structuredContent.pageId, first.structuredContent.pageId);
      assert.equal(other.structuredContent.programGuide, guide);
      const long = await invoke('long', 'execute', { ...direct, code: 'return "界".repeat(9000)' });
      assert.equal(long.content.length, 1);
      assert.equal(JSON.parse(long.content[0].text).value, '界'.repeat(9000));
      const reload = await invoke('long', 'observe', { guide: true });
      assert.equal(reload.structuredContent.programGuide, guide);
      const receipt = await invoke('long', 'observe', { operationId: direct.operationId });
      assert.equal(receipt.structuredContent.receipt.status, 'completed');
      assert.deepEqual(receipt.structuredContent.receipt.writes, []);
    }
    console.log('PASS', entry, 'six programs, page boundary, guide recovery, partial read and state warning');
  } finally {
    await peer?.client.close();
    await h.close();
  }
}
