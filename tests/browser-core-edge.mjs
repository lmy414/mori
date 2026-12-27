import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import '../scripts/build-browser-core.mjs';
import { checkBrowserSelect } from './browser-select.mjs';

const { bindBrowserPage } = await import('../lib/browser-use/core.js');
const tabId = 12;
const url = 'https://mori-fixture.test/catalog';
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
<p id="status">Results for previous search</p>
<ul id="items"><li>Old result</li></ul><button id="next">Next</button>
<button id="show">Show dialog</button><button id="protected">Protected</button>
<button id="swap" onclick="window.wrong++">Replace on hover</button>
<dialog id="modal">Review changes <button id="cancel">Cancel</button></dialog>
<div style="height:1500px"></div></main>
<script>
  window.wrong = 0;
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

// Only for this test page. Playwright launches the browser and supplies the CDP
// session. All page interaction below goes through the upstream Browser Core.
function transportFor(cdp) {
  const sent = [];
  async function send(method, params = {}, child, { signal, timeoutMs = 10000 } = {}) {
    if (child) throw Error('Unexpected child target');
    const deadline = AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs)));
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const aborted = () => Object.assign(Error('CDP command interrupted'), {
      code: signal?.aborted ? 'ABORTED' : 'BROWSER_OPERATION_TIMEOUT'
    });
    if (stop.aborted) throw aborted();
    sent.push(method);
    let fail;
    const cancelled = new Promise((_, reject) => { fail = () => reject(aborted()); });
    stop.addEventListener('abort', fail, { once: true });
    try { return await Promise.race([cdp.send(method, params), cancelled]); }
    finally { stop.removeEventListener('abort', fail); }
  }
  return {
    sent, sessionId: 'isolated-edge', send,
    start: signal => send('Page.enable', {}, undefined, { signal }),
    stopLoading: () => send('Page.stopLoading'),
    close: () => cdp.detach(),
    onEvent(listener) {
      cdp.on('event', listener);
      return () => cdp.off('event', listener);
    },
    async waitForEvent(method, timeoutMs = 10000, { signal } = {}) {
      const timeout = AbortSignal.timeout(timeoutMs);
      return (await once(cdp, method, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout }))[0];
    },
    async evaluate(expression, options = {}) {
      const { result, exceptionDetails } = await send('Runtime.evaluate', {
        expression, awaitPromise: options.awaitPromise ?? true, returnByValue: options.returnByValue ?? true,
        userGesture: options.userGesture ?? true
      }, undefined, options);
      if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    }
  };
}

const browser = await chromium.launch({
  ...(process.env.EMAO_BROWSER_CHROME ? { executablePath: process.env.EMAO_BROWSER_CHROME } : { channel: 'msedge' }),
  headless: process.env.EMAO_BROWSER_HEADED !== '1', chromiumSandbox: true
});
let bound;
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 }, serviceWorkers: 'block' });
  await page.route('**/*', route => route.request().url() === url
    ? route.fulfill({ contentType: 'text/html', body: html }) : route.abort());
  await page.goto(url, { waitUntil: 'networkidle' });
  const transport = transportFor(await page.context().newCDPSession(page));
  const pointers = [];
  bound = bindBrowserPage({
    tabId, transport, authorize: op => op.tabId === tabId && page.url() === url,
    beforePointerAction: event => pointers.push(event), readLiveFormState: () => true
  });
  const target = step => ({ tabId, chain: [step] });
  const css = selector => target({ by: 'css', selector });
  const role = (role, name) => target({ by: 'role', role, name, exact: true });
  const button = name => role('button', name);
  const label = value => target({ by: 'label', value, exact: true });
  const run = async (op, args = {}) => {
    const { result } = await bound.runOp({ op, tabId, timeoutMs: 3000, ...args });
    if (!result.ok) console.log(await page.evaluate(() => ({ events: window.events, body: document.body.innerText })));
    console.log(op, result.step.durationMs, result.error?.code ?? 'ok');
    assert.ok(result.ok, JSON.stringify(result.error));
    return result.value;
  };
  const click = target => run('click', { target, timeoutMs: 2500 });
  const read = (target, what) => run('read', { target, what });
  const wait = text => run('waitFor', { text, timeoutMs: 3000 });
  console.log('Browser', browser.version());
  const initial = await run('observe', { mode: 'outline' });
  assert.equal(initial.title, 'Mori Browser Core · Catalog');
  assert.ok(initial.outline.includes('Catalog'));
  const filters = initial.elements.find(e => e.name === 'Filters');
  assert.ok(filters?.ref, JSON.stringify(initial.elements));
  await click(target({ by: 'ref', ref: filters.ref }));
  await run('waitFor', { target: label('Region'), state: 'visible' });
  await run('selectOption', { target: label('Region'), values: ['east'] });
  await run('waitFor', { target: label('City'), state: 'visible' });
  await run('selectOption', { target: label('City'), values: ['bay'] });
  for (const [name, value] of [['First name', 'Ari'], ['Last name', 'Cole']]) {
    await run('fill', { target: label(name), value });
    assert.equal(await read(label(name), 'value'), value);
  }
  await run('check', { target: css('#stock') });
  assert.equal(await read(css('#stock'), 'checked'), true);
  await click(button('Apply'));
  await wait('Ari Cole east bay in stock');
  assert.equal(await read(css('#status'), 'text'), 'Ari Cole east bay in stock');
  assert.deepEqual((await run('readAll', { target: css('#items li'), fields: { name: { what: 'text' } } })).rows,
    [{ name: 'Quartz' }, { name: 'Pearl' }]);
  const temp = await mkdtemp(path.join(tmpdir(), 'mori-rows-'));
  const original = new Map(['TEMP', 'TMP', 'TMPDIR'].map(key => [key, process.env[key]]));
  try {
    for (const key of original.keys()) process.env[key] = temp;
    const request = { target: css('#items li'), fields: { name: 'text' }, limit: 1 };
    const first = await run('rows', request);
    assert.deepEqual(first.rows, [{ name: 'Quartz' }]);
    assert.equal(first.totalRows, 2);
    assert.equal(first.nextOffset, 1);
    const second = await run('rows', { ...request, offset: first.nextOffset });
    assert.deepEqual(second.rows, [{ name: 'Pearl' }]);
    assert.deepEqual(await readdir(temp), [], 'paged reads must not spill private rows to disk');
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(temp, { recursive: true, force: true });
  }
  await click(button('Next'));
  await wait('Jade');
  assert.equal(await read(css('#items li'), 'text'), 'Jade');
  await click(button('Show dialog'));
  const inputsBeforeBlock = transport.sent.filter(method => method.startsWith('Input.')).length;
  const blocked = await bound.runOp({ op: 'click', tabId, target: css('#protected'), timeoutMs: 400 });
  assert.equal(blocked.result.ok, false);
  assert.match(blocked.result.error.code, /^(NOT_ACTIONABLE|TIMEOUT)$/);
  assert.match(JSON.stringify(blocked.result.error), /cover|obscur|dialog|intercept/i);
  for (const fields of [
    { op: 'selectOption', target: label('Region'), values: ['Choose'] },
    { op: 'fill', target: label('First name'), value: 'Wrong' },
    { op: 'press', target: label('Last name'), key: 'Enter' }
  ]) {
    const denied = await bound.runOp({ tabId, ...fields, timeoutMs: 400 });
    assert.equal(denied.result.ok, false, fields.op + ' while covered');
    assert.equal(denied.result.error.code, 'NOT_ACTIONABLE', JSON.stringify(denied.result.error));
  }
  assert.equal(transport.sent.filter(method => method.startsWith('Input.')).length, inputsBeforeBlock);
  assert.equal(await page.inputValue('#region'), 'east');
  assert.equal(await page.inputValue('#first'), 'Ari');
  await click(button('Cancel'));
  const replaced = await bound.runOp({ op: 'click', tabId, target: button('Replace on hover'), timeoutMs: 1000 });
  assert.equal(await page.getAttribute('#swap', 'data-replaced'), 'true');
  assert.equal(replaced.result.ok, false, 'the same-name replacement must not receive the click');
  assert.equal(replaced.result.error.code, 'NOT_ACTIONABLE');
  await run('mouseWheel', { x: 1, y: 1, deltaX: 0, deltaY: 450 });
  await page.waitForFunction(() => scrollY > 0);
  const { wrong, events } = await page.evaluate(() => ({ wrong: window.wrong, events: window.events }));
  assert.equal(wrong, 0);
  for (const id of ['expand', 'apply', 'next', 'show', 'cancel']) {
    assert.equal(events.filter(([key, type, trusted]) => key === id && type === 'click' && trusted).length, 1);
  }
  assert.equal(events.filter(([id, type]) => id === 'stock' && type === 'change').length, 1);
  for (const id of ['first', 'last']) assert.ok(events.some(([key, type, trusted]) => key === id && type === 'input' && trusted));
  assert.ok(pointers.length >= 5);
  console.log('Verified dynamic filters, live values, styled checkbox, delayed results, pagination, modal and scroll.',
    { pointers: pointers.length, blocked: blocked.result.error.code, wrong });
  await checkBrowserSelect(page, bound);
} finally {
  bound?.dispose();
  await browser.close();
}
