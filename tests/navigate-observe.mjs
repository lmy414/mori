// npm run test:navigate-observe
import assert from 'node:assert/strict';
import { checkEntries } from './browser-entries.mjs';

await checkEntries('<title>Navigation</title><h1>Fixture</h1><input aria-label="Saved">', async (h, call) => {
  const pageId = (await h.info()).id;
  for (const action of ['navigate', 'open', 'new_page']) {
    for (const observe of [false, undefined, true]) {
      const url = h.url + '?' + action + '=' + observe;
      await h.worker.evaluate('globalThis.__EMAO_LATENCY_DIAGNOSTICS__ = []');
      const reply = await call({ action, url, observe, ...(action === 'navigate' ? { pageId } : { newTab: true }) });
      const observations = await h.worker.evaluate('globalThis.__EMAO_LATENCY_DIAGNOSTICS__.filter(e => e.stage === "observe-start")');
      // Attaching a selected page to the prompt happens before the agent
      // calls the tool. Record those reads separately from navigation.
      const reads = observations.filter(event => !event.sharedContext).length;
      console.log('navigation reads', reads, 'prompt attachments', observations.length - reads);
      assert.equal(reads, observe === false ? 0 : 1, JSON.stringify({ action, observe, reads }));
      assert.ok(reply.pageId);
      assert.equal(reply.currentPageId, reply.pageId);
      assert.equal(reply.observationError, undefined);
      if (observe === false) {
        assert.equal(reply.observationSkipped, true);
        assert.equal(reply.observation, null);
        assert.doesNotMatch(JSON.stringify(reply), /"controls"|Saved/);
        assert.equal((await call({ action: 'snapshot' })).pageId, reply.pageId);
      } else {
        assert.ok(reply.observation.controls.some(control => control.name === 'Saved'));
        assert.equal(reply.observationSkipped, undefined);
      }
      if (action !== 'navigate') await call({ action: 'close_page', pageId: reply.pageId });
    }
  }
});
