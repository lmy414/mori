import test from 'node:test';
import assert from 'node:assert/strict';
import { safeUrl, sanitizeText, isSensitiveControl, normalizeSnapshot, createObservationStore, buildObservationResult } from '../lib/observe.mjs';

test('observation text and urls never carry credentials or query strings', () => {
  assert.equal(safeUrl('https://user:pass@example.com/a?token=abc#x'), 'https://example.com/a');
  assert.equal(safeUrl('not a url with secret=1'), 'not a url with secret=1');
  const { text } = sanitizeText('Authorization: Bearer abcdefghijklmnop and sk-abcdefghijklmnop and 密码: hunter2');
  assert.ok(!text.includes('abcdefghijklmnop') && !text.includes('hunter2'));
  assert.ok(text.includes('[redacted]'));
  assert.equal(isSensitiveControl({ name: 'API 令牌', role: 'textbox' }), true);
  assert.equal(isSensitiveControl({ name: '标题', role: 'textbox' }), false);
});

test('compact feedback keeps live warnings and reports changes outside the text limit', () => {
  const store = createObservationStore();
  const state = store.ensureScope({ browserId: 'b', sessionId: 's', taskId: 't' });
  const record = text => store.record(state, normalizeSnapshot({
    controls: Array.from({ length: 8 }, (_, i) => ({ ref: 'r' + i, name: 'field' + i, role: 'textbox', states: { visible: true } })),
    outline: [{ role: 'heading', name: 'Inventory' }],
    alerts: text ? [{ role: 'status', text }] : [],
  }), { pageId: 'p' });
  const first = record('pending');
  const second = record('ready');
  const update = buildObservationResult({ entry: second, baseline: first });
  assert.equal(update.diff.unchanged, false);
  assert.equal(update.alerts[0].text, 'ready');
  assert.equal(update.outline, undefined);
  const cleared = buildObservationResult({ entry: record(''), baseline: second });
  assert.equal(cleared.diff.unchanged, false);
  assert.deepEqual(cleared.alerts, []);
});

test('a projected snapshot keeps readable state and drops hidden or sensitive values', () => {
  const normalized = normalizeSnapshot({
    title: 'T', url: 'https://example.com/x?y=1', revision: 3, documentId: 'd1',
    controls: [
      { ref: 'doc-e1', role: 'textbox', name: '标题', type: 'text', value: 'v', states: { visible: true, disabled: false }, actions: ['click', 'fill', 'evaluate'] },
      { ref: 'doc-e2', role: 'textbox', name: '密码', type: 'password', value: '[redacted]', sensitive: true, states: { visible: true }, actions: ['fill'] },
      { ref: 'doc-e3', role: 'button', name: '隐藏', states: { visible: false }, actions: ['click'] },
    ],
    text: 'hello', pagination: { offset: 0, limit: 60, total: 3, nextOffset: null }, truncated: { scan: false, controls: false, text: false },
  });
  assert.equal(normalized.url, 'https://example.com/x');
  assert.deepEqual(normalized.controls.map(control => control.name), ['标题', '密码']);
  assert.deepEqual(normalized.controls[0].actions, ['click', 'fill']);
  assert.equal(normalized.controls[1].value, undefined);
  assert.equal(normalized.omittedSensitive, 1);
});

test('short refs are scoped to one task and never reused across a navigation', () => {
  const store = createObservationStore();
  const state = store.ensureScope({ browserId: 'b', sessionId: 's', taskId: 't' });
  const snapshot = revision => normalizeSnapshot({
    title: 'T', url: 'https://example.com/', revision, documentId: `d${revision}`,
    controls: [{ ref: 'doc-e1', role: 'button', name: '保存', states: { visible: true }, actions: ['click'] }],
    text: '', pagination: { offset: 0, limit: 60, total: 1, nextOffset: null }, truncated: {},
  });
  const first = store.record(state, snapshot(1), { pageId: 'p' });
  assert.equal(first.controls[0].ref, 'e1');
  assert.equal(store.resolveRef(state, 'e1'), 'doc-e1');
  const second = store.record(state, snapshot(2), { pageId: 'p' });
  assert.equal(second.controls[0].ref, 'e2');
  assert.equal(store.resolveRef(state, 'e1'), null);
  assert.equal(store.resolveRef(state, 'e2'), 'doc-e1');
  const other = store.ensureScope({ browserId: 'b', sessionId: 's', taskId: 'other' });
  assert.equal(store.resolveRef(other, 'e2'), null);
  assert.equal(store.currentTarget(other.scope, 'p', 0, 'e2'), null);
  assert.equal(store.currentTarget(state.scope, 'p', 0, 'e2').fullRef, 'doc-e1');
  store.record(state, normalizeSnapshot({ revision: 2, documentId: 'd2', controls: [] }), { pageId: 'p' });
  assert.equal(store.currentTarget(state.scope, 'p', 0, 'e2'), null);
  store.cleanupScope(state.scope);
  const recreated = store.record(store.ensureScope(state.scope), snapshot(2), { pageId: 'p' });
  assert.notEqual(recreated.controls[0].ref, 'e2');
  const delta = buildObservationResult({ entry: second, baseline: first });
  assert.equal(delta.diff.mode, 'full');
  assert.equal(delta.diff.reason, 'navigation_changed');
});
