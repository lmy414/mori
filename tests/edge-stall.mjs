// node tests/edge-stall.mjs
// Drop just one read completion in an isolated Edge service worker. The real
// page stays responsive. The test does not assume why a user's tab stalled.
import assert from 'node:assert/strict';
import { createLatencyHarness, until } from './latency-harness.mjs';
import { connectMcp } from './mcp-client.mjs';

const h = await createLatencyHarness({ name: 'edge-stall', warmSessions: false, headless: true,
  html: '<title>Recovery</title><input><script>let writes=0;document.querySelector("input").oninput=()=>writes++</script>' });
let mcp;
try {
  mcp = await connectMcp(h.stateDir);
  const pageId = (await h.info()).id;
  const call = async (action, args = {}, timeout = 2000) => {
    const start = performance.now();
    try {
      const reply = await mcp.call({ action, ...args }, { timeout });
      if (reply.isError) throw Error(reply.content[0].text);
      console.log('PASS', action, Math.round(performance.now() - start), 'ms');
      return reply.structuredContent;
    } catch (error) {
      console.log('ERROR', action, Math.round(performance.now() - start), 'ms', error.message.slice(0, 120));
      return { error: error.message };
    }
  };
  await call('snapshot', { pageId });
  const stallNext = () => h.worker.evaluate(`(() => {
    delete globalThis.finishRead;
    const run = chrome.scripting.executeScript;
    chrome.scripting.executeScript = async options => {
      const reply = await run(options);
      if (options.args?.[0]?.action !== 'snapshot') return reply;
      chrome.scripting.executeScript = run;
      await new Promise(resolve => { globalThis.finishRead = resolve; });
      return reply;
    };
  })()`);
  await stallNext();
  const pending = call('snapshot', { pageId }, 3500);
  await until(() => h.worker.evaluate('typeof finishRead === "function"'), 'stalled injection');
  assert.equal((await call('browsers')).browsers[0].id, h.browserId);
  assert.equal((await call('bind', { browserId: h.browserId })).id, h.browserId);
  // A takeover must interrupt this read before its own client timeout.
  const paused = await call('task_pause', { paused: true });
  const stopped = await pending;
  const listed = await call('list_pages');
  const tabs = await call('tabs');
  const opened = await call('open', { url: h.url + '?new', taskId: 'other', newTab: true, observe: false });
  const retry = await call('list_pages');
  await h.worker.evaluate('finishRead()');
  assert.equal(paused.paused, true);
  assert.match(stopped.error, /取消|中止|暂停|abort/i);
  for (const result of [listed, tabs, retry]) assert.ok(result.pages.some(page => page.id === pageId));
  assert.notEqual(opened.pageId, pageId);
  assert.ok(opened.pageId);
  const refused = await call('fill', { pageId, selector: 'input', text: 'blocked' });
  assert.match(refused.error, /TASK_PAUSED/);
  assert.equal(await h.page.evaluate('writes'), 0);
  assert.equal((await call('task_pause', { paused: false })).paused, false);
  assert.equal((await call('snapshot', { pageId })).pageId, pageId);
  await call('fill', { pageId, selector: 'input', text: 'once' });
  assert.equal(await h.page.evaluate('writes'), 1);
  // Without a manual takeover, an unresponsive API still has a deadline.
  // Inventory and control of a different task stay available in the meantime.
  await stallNext();
  const expired = call('snapshot', { pageId }, 16500);
  await until(() => h.worker.evaluate('typeof finishRead === "function"'), 'second stalled read');
  assert.ok((await call('list_pages')).pages.some(p => p.id === pageId));
  assert.equal((await call('task_pause', { taskId: 'other', paused: true })).paused, true);
  assert.match((await expired).error, /ADAPTER_UNRESPONSIVE/);
  assert.equal((await call('snapshot', { pageId })).pageId, pageId);
  await h.worker.evaluate('finishRead()');
  assert.equal(await h.page.evaluate('writes'), 1);
  assert.equal(h.broker.stats().pendingRequests, 0);
} finally {
  await mcp?.client.close();
  await h.close();
}
