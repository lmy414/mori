import test from 'node:test';
import assert from 'node:assert/strict';
import { sequenceSteps } from '../lib/sequence.mjs';
import { runBatch } from '../lib/batch.mjs';

const page = { pageId: 'page', revision: 3, sessionId: 'session' };
const batch = operations => ({ action: 'batch', ...page, steps: sequenceSteps({ ...page, operations }) });
const options = { adaptiveFeedback: true, sequence: true };

test('a form sequence fills, waits for a dynamic unique option, pins its ref and verifies without intermediate snapshots', async () => {
  const calls = [];
  const observation = { pageId: page.pageId, revision: 3, controls: [] };
  const result = await runBatch(batch([
    { action: 'fill', ref: 'title', text: 'test' },
    { action: 'fill', ref: 'body', text: 'description' },
    { action: 'click', ref: 'menu' },
    { action: 'click', name: 'Option' },
    { action: 'verify', ref: 'title', text: 'test' },
  ]), async (step, _signal, feedback) => {
    calls.push({ ...step, defer: feedback?.deferFeedback });
    if (step.action === 'wait') return { pageId: page.pageId, revision: 3, readyRef: 'observed-option' };
    if (step.action === 'snapshot') return observation;
    if (step.action === 'check_state') return { pageId: page.pageId, revision: 3, stateChangeVerified: true, condition: { satisfied: true } };
    return { pageId: page.pageId, revision: 3, ...(step.action === 'fill' ? { writeVerification: { matched: true } } : { dispatched: true }) };
  }, undefined, options);
  assert.deepEqual(calls.map(call => call.action), ['fill', 'fill', 'click', 'wait', 'click', 'check_state', 'snapshot']);
  assert.equal(calls[4].ref, 'observed-option');
  assert.equal(calls[4].name, undefined);
  assert.equal(calls[0].defer, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.completed[0].writeVerification.matched, true);
  assert.equal(result.completed[4].stateChangeVerified, true);
  assert.equal(result.observation, observation);
});

test('a bare wait explains the automatic read before any sequence action is dispatched', () => {
  assert.throws(() => batch([{ action: 'click', name: 'Check' }, { action: 'wait', timeout: 100 }]),
    /INVALID_SEQUENCE.*wait.*自动等待/);
});

test('a final snapshot consumes just the preceding deferred click on the pinned revision', async () => {
  const calls = [];
  const reply = await runBatch(batch([{ action: 'click', ref: 'save' }, { action: 'snapshot' }]), async (step, _, flags) => {
    calls.push({ step, flags });
    if (step.action === 'click') return { pageId: page.pageId, revision: 3, dispatched: true, outputChanged: true };
    return { pageId: page.pageId, revision: 3, controls: [], settle: { pending: true, reason: 'busy' } };
  }, undefined, options);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].flags.deferFeedback, true);
  assert.deepEqual(calls[1].step.settleObservation, { timeout: 360, outputChanged: true });
  assert.equal(calls[1].step.revision, 3);
  assert.equal(reply.completed[0].dispatched, true);
  assert.equal(reply.observation.settle.pending, true);
  assert.match(reply.next, /禁止重放/);
  assert.ok(!JSON.stringify(reply).includes('outputChanged'));
});

test('a failed wait, stale ref, ambiguous name or confirmation stops the remaining sequence', async () => {
  for (const failure of ['timeout', 'STALE_REF', 'AMBIGUOUS_TARGET', 'confirmation']) {
    const calls = [];
    const result = await runBatch(batch([
      { action: 'fill', ref: 'title', text: 'test' },
      { action: 'click', name: 'Option' },
      { action: 'fill', ref: 'body', text: 'never' },
    ]), async step => {
      calls.push(step.action);
      if (step.action === 'fill') return { pageId: 'page', revision: 3, writeVerification: { matched: true } };
      if (step.action === 'wait') {
        if (failure === 'timeout') return { timeout: true };
        if (failure === 'AMBIGUOUS_TARGET') throw Error('AMBIGUOUS_TARGET：multiple');
        return { readyRef: 'exact' };
      }
      if (step.action === 'click') {
        if (failure === 'STALE_REF') throw Error('STALE_REF：replaced');
        return { confirmationRequired: true, confirmId: 'confirmed' };
      }
      return { pageId: 'page', revision: 3, controls: [] };
    }, undefined, options);
    assert.equal(result.status, failure === 'confirmation' ? 'confirmation_required' : 'stopped');
    assert.equal(result.completed.length, 1);
    assert.equal(result.stopped.index, 1);
    assert.equal(calls.filter(action => action === 'fill').length, 1);
    if (failure === 'confirmation') assert.equal(result.pending.step.ref, 'exact');
  }
});

test('sequence rejects unbound targets, unsafe arbitrary steps and cross-page overrides before execution', () => {
  for (const operations of [
    [{ action: 'click', name: 'one', ref: 'two' }],
    [{ action: 'press', key: 'Enter' }],
    [{ action: 'evaluate', text: 'script' }],
    [{ action: 'fill', ref: 'x', text: 'y', pageId: 'other' }],
    [{ action: 'wait', name: 'x', timeout: 3001 }],
    [{ action: 'snapshot' }, { action: 'click', name: 'x' }],
  ]) assert.throws(() => sequenceSteps({ ...page, operations }), /INVALID_SEQUENCE/);
  assert.throws(() => sequenceSteps({ pageId: 'page', operations: [{ action: 'click', name: 'x' }] }), /INVALID_SEQUENCE/);
});
