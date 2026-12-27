import assert from 'node:assert/strict';
import { browserUseCalls } from './browser-use-harness.mjs';
import { createLatencyHarness, until } from './latency-harness.mjs';
import { connectMcp } from './mcp-client.mjs';

const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Mori Browser Core · Catalog</title>
<style>
  html { font: 19px system-ui; } body { margin: 36px; } label { display: block; margin: 16px 0; }
  button, input, select { padding: 8px; font: inherit; }
  #stock { position: absolute; opacity: 0; width: 1px; height: 1px; }
  #stock + span { border: 2px solid; padding: 5px; display: inline-block; }
  #stock:checked + span { background: lightgreen; }
  dialog { position: fixed; inset: 0; width: 90vw; height: 90vh; }
</style>
<main><h1>Catalog</h1>
<button id="expand">Filters</button>
<div hidden><button onclick="window.wrong++">Apply</button></div>
<section id="form" hidden>
<label>Region <select id="region"><option>Choose</option><option value="east">East</option></select></label>
<div id="dependent"></div>
<label>First name <input id="first"></label><label>Last name <input id="last"></label>
<label><input type="checkbox" id="stock"><span>In stock</span></label>
<button id="apply">Apply</button></section>
<p role="status" id="status">Results for previous search</p>
<ul id="items"><li>Old result</li></ul><button id="next">Next</button>
<button id="show">Show dialog</button><button id="protected">Protected</button>
<button id="swap" onclick="window.wrong++">Replace on hover</button>
<dialog id="modal">Review changes <button id="cancel">Cancel</button></dialog>
<div style="height:1500px"></div><label>Password<input type="password" value="private-fixture-42"></label>
<input type="hidden" id="opaque" value="private-fixture-42">
<label>Billing<input autocomplete="cc-number" value="private-fixture-42"></label>
<button id="late" onmouseenter="this.textContent='Purchase'" onclick="window.wrong++">Preview</button>
<button id="purchase" onclick="window.reviewed++; this.nextElementSibling.textContent='Local review recorded'">Purchase</button><output></output></main>
<script>
  window.wrong = 0; window.reviewed = 0;
  window.events = [];
  const byId = id => document.getElementById(id);
  for (const type of ['click', 'change', 'input']) addEventListener(type, event => {
    if (event.target.id) window.events.push([event.target.id, type, event.isTrusted]);
  });
  byId('expand').onclick = () => setTimeout(() => byId('form').hidden = false, 90);
  byId('region').onchange = () => setTimeout(() => {
    byId('dependent').innerHTML = '<label>City <select id="city"><option>Choose</option><option value="bay">Bay</option></select></label>';
  }, 120);
  byId('apply').onclick = () => setTimeout(() => {
    byId('status').textContent = [byId('first').value, byId('last').value, byId('region').value,
      byId('city').value, byId('stock').checked ? 'in stock' : 'all'].join(' ');
    byId('items').innerHTML = '<li>Quartz</li><li>Pearl</li>';
  }, 250);
  byId('next').onclick = () => setTimeout(() => byId('items').innerHTML = '<li>Jade</li>', 170);
  byId('swap').addEventListener('mouseenter', event => {
    const copy = event.target.cloneNode(true);
    copy.dataset.replaced = 'true';
    event.target.replaceWith(copy);
  });
  byId('show').onclick = () => byId('modal').showModal();
  byId('protected').onclick = () => window.wrong++;
  byId('cancel').onclick = () => byId('modal').close();
</script></html>`;
const code = `const page = await browser.page();
const seen = await page.observe({mode:'outline'});
const ref = seen.elements.find(el=>el.name==='Filters').ref;
await page.ref(ref).click();
const field = name => page.getByLabel(name,{exact:true});
await field('Region').waitFor({timeout:2500});
await field('Region').selectOption('east');
await field('City').waitFor({timeout:2500});
await field('City').selectOption('bay');
for (const [name,value] of [['First name','Ari'],['Last name','Cole']]) await field(name).fill(value);
await page.locator('#stock').check();
await page.getByRole('button',{name:'Apply',exact:true}).click();
await page.getByText('Ari Cole east bay in stock',{exact:true}).waitFor({timeout:3000});
const items=page.locator('#items li');
const first=await items.allTextContents();
await page.getByRole('button',{name:'Next',exact:true}).click();
await page.getByText('Jade',{exact:true}).waitFor({timeout:3000});
const second=await items.allTextContents();
return {first,second,checked:await page.locator('#stock').isChecked()};`;
process.env.MORI_FIXTURE_PROGRAMS = '1';
for (const entry of ['stdio', 'sidebar']) {
  const h = await createLatencyHarness({ name: 'browser-use-' + entry, html, headless: !process.env.MORI_VISIBLE, warmSessions: false });
  let peer;
  try {
    const sidebar = entry === 'sidebar' ? await h.openSidebar() : undefined;
    if (!sidebar) peer = await connectMcp(h.stateDir, { profile: 'programs' });
    const io = browserUseCalls(h, entry, sidebar, peer);
    const { call } = io;
    const observed = await call('observe', { url: h.url });
    assert.ok(observed.observation.elements.some(e => e.name === 'Filters'));
    const target = await until(async () => (await h.targets()).find(t => t.url === h.url && t.targetId !== h.page.targetId), 'task tab');
    const tab = await h.edge.attach(target.targetId);
    const request = { operationId: 'catalog', code };
    const result = await call('execute', request);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.value, { first: ['Quartz', 'Pearl'], second: ['Jade'], checked: true });
    assert.equal(result.writes.length, 8);
    assert.deepEqual(result.feedback.status, ['Ari Cole east bay in stock']);
    assert.equal(result.feedback.choices[0].options[1].label, 'East');
    assert.equal(result.feedback.choices[0].options[1].selected, true);
    assert.ok(await tab.evaluate('!!document.querySelector("[data-emao-overlay]")'));
    const replay = await call('execute', request);
    assert.deepEqual(replay, result);
    const count = await tab.evaluate('window.events.filter(([id,type]) => id === "apply" && type === "click").length');
    assert.equal(count, 1);
    const read = await call('observe', { operationId: 'catalog' });
    assert.equal(read.receipt.completedCount, 8);
    assert.deepEqual(read.observation.feedback.status, ['Ari Cole east bay in stock']);
    assert.equal(read.pageId, observed.pageId);
    if (sidebar) {
      const { conversationId } = io;
      const continued = await connectMcp(h.stateDir, { profile: 'programs' });
      try {
        const other = await continued.client.callTool({
          name: 'observe', arguments: { operationId: 'catalog' }, _meta: { 'ai.opencode/sessionID': conversationId }
        });
        assert.equal(other.structuredContent.pageId, observed.pageId);
        assert.equal(other.structuredContent.receipt.completedCount, 8);
        const isolated = await continued.client.callTool({
          name: 'observe', arguments: { pageId: observed.pageId }, _meta: { 'ai.opencode/sessionID': 'unrelated' }
        });
        assert.equal(isolated.isError, true);
        console.log('PASS same-session sidebar to external continuation, unrelated session refused');
      } finally { await continued.client.close(); }
    }
    if (!sidebar) {
      const redacted = await call('execute', {
        operationId: 'redacted', code: `const p = await browser.page();
          return await p.locator('#opaque,[autocomplete=cc-number],input[type=password]').readAll({field:'value'});`
      });
      assert.ok(redacted.ok);
      assert.deepEqual(redacted.value, Array.from({ length: 3 }, () => ({ field: '[REDACTED]' })));
      const changed = await call('execute', { operationId: 'late-label',
        code: 'await (await browser.page()).locator("#late").click()' });
      assert.equal(changed.ok, false);
      assert.equal(await tab.evaluate('document.querySelector("#late").textContent'), 'Purchase');
      assert.equal(await tab.evaluate('window.wrong'), 0);
      const denied = await call('execute', {
        operationId: 'private', code: 'await (await browser.page()).getByLabel("Password").fill("do-not-send")'
      });
      assert.equal(denied.code, 'SENSITIVE_TARGET');
      const prompt = async (operationId, respond) => {
        const paid = await call('execute', { operationId, code:
          'const p = await browser.page(); await p.locator("#expand").click(); await p.locator("#purchase").click(); await p.locator("#protected").click();'
        });
        assert.equal(paid.code, 'CONFIRMATION_REQUIRED');
        assert.equal(paid.writes[0].status, 'completed');
        assert.equal(paid.writes[1].status, 'not_sent');
        const input = { operationId, confirmId: paid.confirmation.confirmId };
        const waiting = (await h.request({ action: 'list_pages' })).pages.find(p => p.id === observed.pageId);
        assert.equal(waiting.task.waiting, true);
        const mixed = await peer.client.callTool({ name: 'execute', arguments: { ...input, code: 'return 1' } });
        assert.equal(mixed.isError, true);
        const before = await tab.evaluate('window.events.length');
        const resume = call('execute', input);
        const popup = await until(async () => (await h.targets()).find(t =>
          t.url.startsWith('chrome-extension://' + h.extensionId + '/browser-approval.html#')), 'trusted confirmation', 3500);
        const ui = await h.edge.attach(popup.targetId);
        await until(() => ui.evaluate('document.querySelector("#allow")?.disabled===false'), 'approval ready');
        assert.equal(await ui.evaluate('document.activeElement.id'), 'cancel');
        assert.equal(await ui.evaluate('document.querySelector("#target").textContent'), 'Purchase');
        await ui.evaluate('document.querySelector("#allow").click()');
        assert.equal(await tab.evaluate('window.reviewed'), 0);
        if (respond === 'changed') await tab.evaluate('document.querySelector("#purchase").textContent="Send payment"');
        const point = await ui.evaluate(`(() => {
          const box = document.querySelector("#${respond === 'deny' ? 'cancel' : 'allow'}").getBoundingClientRect();
          return { x: box.left + box.width/2, y: box.top + box.height/2 };
        })()`);
        for (const type of ['mousePressed', 'mouseReleased']) {
          await ui.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }).catch(() => {});
        }
        const resumed = await resume;
        const current = (await h.request({ action: 'list_pages' })).pages.find(p => p.id === observed.pageId);
        assert.equal(current.task.waiting, false);
        assert.equal(resumed.writes[0].status, 'completed');
        assert.equal(resumed.writes[1].status, respond === 'allow' ? 'completed' : 'not_sent');
        assert.deepEqual(await tab.evaluate('window.events.slice(' + before + ')'),
          respond === 'allow' ? [['purchase', 'click', true]] : []);
        assert.equal(resumed.ok, respond === 'allow');
        const duplicate = await peer.client.callTool({ name: 'execute', arguments: input });
        assert.equal(duplicate.isError, true);
        if (respond === 'changed') await tab.evaluate('document.querySelector("#purchase").textContent="Purchase"');
      };
      await prompt('decline-purchase', 'deny');
      await prompt('changed-purchase', 'changed');
      await prompt('allow-purchase', 'allow');
      const afterApproval = await call('observe', { operationId: 'allow-purchase' });
      assert.equal(afterApproval.receipt.status, 'completed');
      assert.equal(afterApproval.receipt.completedCount, 2);
      assert.ok(afterApproval.observation.feedback.status.includes('Local review recorded'));
      assert.equal(await tab.evaluate('window.reviewed'), 1);
      console.log('PASS trusted extension confirmation, decline, changed target, single operation and no prefix replay');
    }
    assert.equal(await tab.evaluate('window.wrong'), 0);
    if (!sidebar) {
      const tabId = Number(observed.pageId.split(':t').at(-1));
      const visual = async () => h.worker.evaluate(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: () => {
        const host = document.querySelector('emao-overlay');
        const root = host && chrome.dom.openOrClosedShadowRoot(host);
        if (!root) return null;
        const rect = root.querySelector('button.stop').getBoundingClientRect();
        return { pointer: !root.querySelector('.pointer').hidden, motion: root.querySelector('.layer').dataset.motion,
          stop: !root.querySelector('.presence').hidden, waiting: !!root.querySelector('.presence.waiting'), trail: root.querySelectorAll('.trail g').length,
          x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      }}).then(results => results[0].result)`);
      for (const tier of ['full', 'reduced', 'off']) {
        if (tier !== 'full') await h.worker.evaluate(`chrome.storage.local.set({trajectory:'${tier}'})`);
        const action = call('execute', { operationId: 'tier-' + tier,
          code: 'const p = await browser.page(); await p.locator("#next").hover(); await p.locator("#never").waitFor({timeout:900}).catch(()=>{}); return true;' });
        const state = await until(async () => {
          const value = await visual();
          return value?.stop && (tier === 'off' ? !value.pointer : value.pointer && value.motion === tier) ? value : null;
        }, 'active ' + tier + ' overlay', 5000);
        if (tier !== 'full') assert.equal(state.trail, 0);
        assert.equal((await action).value, true);
      }
      await until(async () => !(await visual())?.stop, 'previous presence hidden');
      const stopping = call('execute', { operationId: 'stop-now', code:
        'const p=await browser.page(); await p.locator("#never").waitFor({timeout:8000}); await p.locator("#apply").click();' });
      const stop = await until(async () => {
        const ui = await visual();
        return ui?.stop && ui.waiting && ui.y > 300 ? ui : null;
      }, 'stop control');
      for (const type of ['mousePressed', 'mouseReleased']) {
        await tab.send('Input.dispatchMouseEvent', { type, x: stop.x, y: stop.y, button: 'left', clickCount: 1 });
      }
      assert.equal((await stopping).ok, false);
      assert.equal(await tab.evaluate('window.events.filter(([id,type]) => id === "apply" && type === "click").length'), 1);
      console.log('PASS all three trajectory levels and stop during wait');
      await h.request({ action: 'setPaused', paused: false });
      const paused = await h.request({ action: 'task_pause', sessionId: (await h.request({ action: 'list_pages' })).pages
        .find(p => p.id === observed.pageId).task.sessionId, paused: true });
      assert.equal(paused.paused, true);
      const pauseResult = await peer.client.callTool({ name: 'execute', arguments: { operationId: 'during-pause', code } });
      assert.equal(pauseResult.isError, true);
      const owned = (await h.request({ action: 'list_pages' })).pages.find(p => p.id === observed.pageId);
      await h.request({ action: 'task_pause', sessionId: owned.task.sessionId, paused: false });
      const guide = await call('observe', { guide: true });
      assert.ok(guide.programGuide && !guide.pageId && !guide.receipt);
      const tooSoon = await peer.client.callTool({ name: 'execute', arguments: { operationId: 'before-review', code } });
      assert.equal(tooSoon.isError, true);
      const refreshed = await call('observe', { pageId: observed.pageId });
      assert.ok(refreshed.ok);
      assert.equal((await call('execute', { operationId: 'post-review', code: 'return await (await browser.page()).title()' })).ok, true);
      assert.equal(await tab.evaluate('window.events.filter(([id,type]) => id === "apply" && type === "click").length'), 1);
      console.log('PASS task takeover, handback requires a new observation, no automatic replay');

      // Fault injection in this isolated test worker only. Let the real browser
      // deliver mouseReleased, then drop its acknowledgement on the private socket.
      await tab.evaluate(`(() => {
        window.landed = 0;
        document.querySelector('#expand').addEventListener('click', () => window.landed++);
      })()`);
      await h.worker.evaluate(`(() => {
        const command = chrome.debugger.sendCommand;
        const send = WebSocket.prototype.send;
        let loseReceipt = false;
        chrome.debugger.sendCommand = async (...args) => {
          const result = await command.apply(chrome.debugger, args);
          if (args[1] === 'Input.dispatchMouseEvent' && args[2]?.type === 'mouseReleased') {
            loseReceipt = true;
            chrome.debugger.sendCommand = command;
          }
          return result;
        };
        WebSocket.prototype.send = function(data) {
          if (loseReceipt && typeof data === 'string') {
            const frame = JSON.parse(data);
            if (frame.type === 'core' && frame.id) {
              WebSocket.prototype.send = send;
              this.close();
              return;
            }
          }
          return send.call(this, data);
        };
      })()`);
      const uncertain = { operationId: 'interrupted', code:
        'const p=await browser.page(); await p.locator("#expand").click(); await p.locator("#protected").click()' };
      const lost = await call('execute', uncertain);
      assert.equal(lost.code, 'OUTCOME_UNKNOWN');
      assert.equal(lost.status, 'unknown');
      assert.deepEqual(lost.writes, [{ op: 'click', status: 'unknown' }]);
      assert.equal(await tab.evaluate('window.landed'), 1);
      await until(async () => (await h.request({ action: 'browsers' })).browsers.some(b => b.id === h.browserId), 'reconnection');
      assert.deepEqual(await call('execute', uncertain), lost);
      const missing = await call('observe', { operationId: 'no-such-receipt' });
      assert.equal(missing.receipt.status, 'not_found');
      assert.equal((await call('observe', { guide: true })).programGuide, guide.programGuide);
      const retry = await call('execute', { ...uncertain, operationId: 'blind-repeat' });
      assert.equal(retry.code, 'OUTCOME_UNKNOWN');
      const receipt = await call('observe', { operationId: uncertain.operationId });
      assert.equal(receipt.receipt.status, 'unknown');
      assert.equal(await tab.evaluate('window.landed'), 1);
      assert.equal(await tab.evaluate('window.wrong'), 0);
      console.log('PASS disconnect after real input, outcome unknown, no second action or replay');
    }
    console.log('PASS', entry, 'observe/execute only, verified results, overlay, deduplication, receipt');
  } finally {
    await peer?.client.close();
    await h.close();
  }
}
