// node tests/entry-reconnect.mjs
import assert from 'node:assert/strict';
import { checkEntries } from './browser-entries.mjs';
import { until } from './latency-harness.mjs';

const html = '<title>Receipt</title><input><script>let writes=0;document.querySelector("input").oninput=()=>writes++</script>';
await checkEntries(html, async (h, call, entry, panel) => {
  const pageId = (await h.info()).id;
  const registrations = () => h.broker.stats().browserRegistrations;
  async function recover(before) {
    await until(() => registrations() > before, 'extension handshake');
    if (panel) await until(() => panel.evaluate('document.querySelector("#status").dataset.state === "connected"'), 'panel recovery');
  }
  // Capture only this temporary extension's browser connection.
  await h.worker.evaluate(`(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (this.url.includes('/ws/browser?')) {
        globalThis.testSocket = this;
        if (globalThis.lostId && JSON.parse(data).id === globalThis.lostId) {
          globalThis.lostId = null;
          this.close();
          return;
        }
      }
      return send.call(this, data);
    };
  })()`);
  await call({ action: 'snapshot', pageId });
  const start = registrations();
  await h.worker.evaluate('testSocket.close()');
  await until(() => !h.broker.stats().browserConnections, 'offline');
  await assert.rejects(h.request({ action: 'fill', pageId, selector: 'input', text: 'before' }), /未连接|没有浏览器/);
  assert.equal(await h.page.evaluate('writes'), 0);
  await recover(start);
  await call({ action: 'observe', pageId, baseline: 'none' });
  const before = registrations();
  await h.worker.evaluate(`testSocket.addEventListener('message', event => {
    const m = JSON.parse(event.data);
    if (m.args?.action === 'fill') globalThis.lostId = m.id;
  })`);
  const run = { action: 'run', operationId: 'loss-on-fill', pageId,
    plan: { version: 1, steps: [{ action: 'fill', selector: 'input', text: 'once' }] } };
  // A disconnected sidebar can lose the ACP turn itself. Its receipt is
  // recovered by the original conversation after the new handshake.
  const interrupted = call(run).catch(error => ({ error: error.message }));
  await until(() => h.page.evaluate('writes === 1'), 'first write', 10000);
  await recover(before);
  assert.notEqual((await interrupted)?.status, 'completed');
  const receipt = await call({ action: 'result', operationId: run.operationId, pageId });
  assert.equal(receipt.safeToContinue, false);
  assert.match(JSON.stringify(receipt), /unknown|receipt_lost/);
  const replay = await call(run).catch(error => ({ error: error.message }));
  assert.notEqual(replay.status, 'completed');
  assert.equal((await call({ action: 'snapshot', pageId })).pageId, pageId);
  assert.equal(await h.page.evaluate('writes'), 1);
});
