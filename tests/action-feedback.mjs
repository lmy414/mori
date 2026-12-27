// Real isolated Edge via stdio and the native side panel. The ACP peer is
// deterministic. Timings from this regression are not model measurements.
import assert from 'node:assert/strict';
import { checkEntries } from './browser-entries.mjs';

const html = `<title>Order status</title>
<button>Confirm</button><button>Keep busy</button><button>Immediate</button>
<div id="root"></div>
<script>
  const root = document.querySelector('#root').attachShadow({ mode: 'open' });
  const status = document.createElement('output');
  status.setAttribute('role', 'status');
  root.append(status);
  window.writes = 0;
  const [confirm, busy, immediate] = document.querySelectorAll('button');
  confirm.onclick = () => {
    const id = ++writes;
    status.setAttribute('aria-busy', 'true');
    status.textContent = 'pending';
    setTimeout(() => status.textContent = 'loading', 20);
    setTimeout(() => {
      status.textContent = 'receipt-' + id;
      status.removeAttribute('aria-busy');
    }, 150);
  };
  busy.onclick = () => {
    writes++;
    status.setAttribute('aria-busy', 'true');
    status.textContent = 'pending';
  };
  immediate.onclick = () => {
    status.removeAttribute('aria-busy');
    status.textContent = 'receipt-' + ++writes;
  };
</script>`;

await checkEntries(html, async (h, call) => {
  const observed = await call({ action: 'observe' });
  const ref = name => observed.controls.find(control => control.name === name).ref;
  const click = { action: 'click', ref: ref('Confirm') };
  const plan = { action: 'run', operationId: 'confirm-once', observation: true,
    plan: { version: 1, steps: [click] } };
  let count = 0;
  for (const request of [click, { action: 'sequence', operations: [click] },
    { action: 'sequence', operations: [click, { action: 'snapshot' }] }, plan]) {
    await h.worker.evaluate('globalThis.__EMAO_LATENCY_DIAGNOSTICS__ = []');
    const response = await call(request);
    const snapshots = await h.worker.evaluate(`globalThis.__EMAO_LATENCY_DIAGNOSTICS__
      .filter(e => e.stage === 'observe-start' && !e.sharedContext).length`);
    assert.equal(snapshots, 1);
    assert.equal(await h.page.evaluate('writes'), ++count);
    assert.ok(response.observation.alerts.some(a => a.text === 'receipt-' + count),
      JSON.stringify(response.observation.alerts));
    assert.equal(response.observation.settle.reason, 'quiet');
    assert.equal(response.observation.settle.pending, false);
    assert.equal(response.observation.settle.busyCleared, true);
    if (request.operations?.length === 2) assert.equal(response.completed.length, 2);
  }
  await call(plan);
  assert.equal(await h.page.evaluate('writes'), count);
  const blocked = await call({ action: 'click', name: 'Keep busy' });
  assert.equal(blocked.observation.settle.pending, true);
  assert.equal(blocked.observation.settle.reason, 'busy');
  assert.notEqual(blocked.observation.settle.busyCleared, true);
  const next = await call({ action: 'click', name: 'Immediate' });
  assert.equal(next.observation.settle.pending, false);
  assert.equal(await h.page.evaluate('writes'), count + 2);
});
