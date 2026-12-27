import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConditions } from '../lib/conditions.mjs';
import { runBatch } from '../lib/batch.mjs';
import { createSpendGuard } from '../lib/spend-guard.mjs';

const scope = { pageId: 'page-1', revision: 2, sessionId: 'session-1' };
const selected = { selector: '#editor', state: 'selected', text: 'unique text' };
const bold = { ...selected, state: 'bold' };
const press = { action: 'press', selector: '#editor', key: 'Control+B', guard: { before: selected, after: bold, skipIfSatisfied: true } };
const ready = { selector: '#menu', state: 'ready' };
const open = { action: 'click', selector: '#open', guard: { after: ready } };
const click = { action: 'click', selector: '#menu', guard: { before: selected, after: { ...selected, state: 'center' } } };

test('local conditions require a bounded exact target and typed, matching format conditions', () => {
  assert.equal(validateConditions({ ...scope, ...press }), true);
  assert.equal(validateConditions({ ...scope, action: 'press', key: 'Enter' }), false);
  for (const invalid of [
    press, { ...scope, ...press, key: 'Enter' }, { ...scope, ...press, frameId: 2 },
    { ...scope, ...press, confirmId: 'old' }, { ...scope, ...press, ref: 'other' },
    { ...scope, ...press, guard: { ...press.guard, timeout: 3001 } },
    { ...scope, ...press, guard: { ...press.guard, after: { ...bold, text: 'different' } } },
    { ...scope, action: 'evaluate', script: '1', guard: { after: ready } },
    { ...scope, action: 'check_state', condition: { ...ready, expression: 'arbitrary' } },
    { ...scope, action: 'select_text', selector: '#editor', text: '' },
  ]) assert.throws(() => validateConditions(invalid), /INVALID_CONDITION/);
});

test('ready proof binds the following exact click and verification failures stop without replay', async () => {
  const calls = [];
  const result = await runBatch({ ...scope, action: 'batch', steps: [open, click, press] }, async step => {
    calls.push(step);
    if (step.selector === '#open') return { ...scope, dispatched: true, stateChangeVerified: true, condition: { satisfied: true, ref: 'document-e1' } };
    if (step.ref === 'document-e1') return { ...scope, dispatched: true, stateChangeVerified: false, verificationFailure: { code: 'CONDITION_AFTER_FAILED' } };
    throw Error('unexpected step');
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].ref, 'document-e1');
  assert.equal(calls[1].selector, undefined);
  assert.equal(result.status, 'stopped');
  assert.equal(result.completed.length, 1);
  assert.equal(result.stopped.result.dispatched, true);
  assert.equal(result.stopped.result.verificationFailure.code, 'CONDITION_AFTER_FAILED');
});

test('a guarded click retains spend confirmation and rejects unresolved or prohibited targets', async () => {
  const guard = createSpendGuard();
  const browser = { id: 'browser-1' };
  const args = { ...scope, ...open };
  try {
    const pending = await guard.check(browser, args, async inspected => {
      assert.equal(inspected.action, 'inspect_target');
      assert.equal(inspected.guard, undefined, 'inspection must not execute the click postcondition');
      assert.equal(inspected.guardedTarget, true);
      return { name: 'Generate', ref: 'e1', url: 'https://example.test/' };
    });
    assert.equal(pending.confirmation.confirmationRequired, true);
    await assert.rejects(guard.check(browser, args, async () => ({ name: 'Publish', ref: 'e1' })), /CONDITION_UNSAFE_TARGET/);
    await assert.rejects(guard.check(browser, args, async () => { throw Error('STALE_REF：target replaced'); }), /CONDITION_TARGET_UNRESOLVED|STALE_REF/);
  } finally { guard.close(); }
});
