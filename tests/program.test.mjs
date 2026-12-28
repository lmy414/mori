import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocket } from 'ws';
import { createBroker } from '../lib/broker.mjs';
import { requestAt } from '../lib/client.mjs';
import { createFakePage } from './fixtures/program-page.mjs';

async function setup(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mori-program-'));
  const broker = await createBroker({ stateDir: dir, persist: options.persist ?? false, warmSessions: false });
  const page = createFakePage(options.page);
  const id = `chromium:${crypto.randomUUID()}`;
  const socket = new WebSocket(`ws://127.0.0.1:${broker.port}/ws/browser?token=${broker.token}`);
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  const ready = new Promise(resolve => socket.on('message', raw => { if (JSON.parse(raw).type === 'ready') resolve(); }));
  const features = { observeViewport: 1, planConditions: 1, planRead: 1, modalGuard: 1, frameConditions: 1, ...(options.features ?? {}) };
  socket.on('message', async raw => {
    const message = JSON.parse(raw);
    if (message.type === 'visual_status') { page.statuses.push(message.status); return; }
    if (message.type !== 'request') return;
    try {
      const result = await page.handle(message.args);
      if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'result', id: message.id, ok: true, result }));
    } catch (error) {
      if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'result', id: message.id, ok: false, error: error.message, ...(error.stage && { stage: error.stage }) }));
    }
  });
  socket.send(JSON.stringify({ type: 'hello', browserId: id, name: 'fixture', state: { paused: false, features }, capabilities: ['snapshot', 'click', 'fill', 'select', 'check', 'wait', 'check_state', 'read_target', 'inspect_target'] }));
  await ready;
  t.after(async () => { socket.close(); await broker.close(); await rm(dir, { recursive: true, force: true }); });
  const scope = { browserId: id, sessionId: 's1', taskId: 't1', pageId: page.id };
  return { broker, page, id, socket, scope, call: body => requestAt(broker, { ...scope, ...body }) };
}

const dynamicFormPlan = {
  version: 1,
  steps: [
    { action: 'fill', name: '标题', text: 'Mori 本地计划', expect: { name: '标题', state: 'value', text: 'Mori 本地计划' } },
    { type: 'if', condition: { name: '分类', state: 'selectedOption', text: '' }, then: [{ action: 'select', name: '分类', text: '科技' }] },
    { type: 'foreach', list: ['标签 A', '标签 B'], item: 'tag', steps: [
      { type: 'if', condition: { name: '{{tag}}', state: 'checked', checked: false }, then: [
        { action: 'check', name: '{{tag}}', checked: true, expect: { name: '{{tag}}', state: 'checked', checked: true } },
      ] },
    ] },
    { action: 'click', name: '打开菜单' },
    { type: 'waitFor', condition: { role: 'menuitem', name: '目标选项', state: 'ready' }, timeout: 1000 },
    { action: 'click', role: 'menuitem', name: '目标选项' },
    { action: 'click', name: '保存草稿' },
    { type: 'assert', condition: { name: '保存状态', state: 'value', text: '已保存 第 1 次' } },
    { type: 'extract', name: 'saved', from: { name: '保存状态', property: 'value' } },
  ],
};

test('an optional read follows a completed run once and is never replayed or journalled', async t => {
  const { call, page } = await setup(t);
  const first = await call({ action: 'observe' });
  const request = { action: 'run', operationId: 'one-feedback', observation: true,
    plan: { version: 1, steps: [{ action: 'click', name: '保存草稿' }] } };
  const writes = () => page.log.filter(a => a.action === 'click').length;
  const result = await call(request);
  assert.equal(result.status, 'completed');
  assert.equal(result.observation.diff.baseline, first.observationId);
  assert.equal(result.observation.revision, first.revision);
  assert.equal(writes(), 1);
  const count = page.requests.length;
  const replay = await call(request);
  assert.deepEqual(replay.completed, result.completed);
  assert.equal(replay.observation, undefined);
  assert.equal(page.requests.length, count);
  const journal = await call({ action: 'result', observation: false });
  assert.equal(journal.observation, undefined);
  assert.equal(writes(), 1);
});

test('an optional read rejects a replaced frame document before registering its refs', async t => {
  const { call, page } = await setup(t);
  await call({ action: 'observe' });
  const handle = page.handle;
  page.handle = async args => {
    const answer = await handle(args);
    if (args.action === 'snapshot') return { ...answer, documentId: 'replacement', frameId: 17 };
    return answer;
  };
  const result = await call({ action: 'run', operationId: 'frame-changed', observation: true,
    plan: { version: 1, steps: [{ action: 'click', name: '保存草稿' }] } });
  assert.equal(result.status, 'completed');
  assert.equal(result.observation, null);
  assert.match(result.observationError, /STALE_TARGET/);
  assert.equal(result.safeToContinue, false);
  assert.equal(page.log.length, 1);
});

test('a failed final read keeps the action receipt and cannot cause another write', async t => {
  const { call, page } = await setup(t);
  await call({ action: 'observe' });
  const handle = page.handle;
  page.handle = args => {
    if (args.action === 'snapshot') throw Error('STALE_TARGET');
    return handle(args);
  };
  const request = { action: 'run', operationId: 'lost-feedback', observation: true,
    plan: { version: 1, steps: [{ action: 'click', name: '保存草稿' }] } };
  const result = await call(request);
  assert.equal(result.status, 'completed');
  assert.equal(result.observation, null);
  assert.match(result.observationError, /STALE_TARGET/);
  assert.equal(result.safeToContinue, false);
  const replay = await call(request);
  assert.equal(replay.status, 'completed');
  assert.equal(replay.safeToContinue, false);
  assert.equal(page.log.length, 1);
});

test('observe returns short refs, redacts sensitive controls and never exposes raw page values', async t => {
  const { call } = await setup(t);
  const observation = await call({ action: 'observe' });
  assert.equal(observation.diff.mode, 'full');
  assert.equal(observation.pageId, 'page-1');
  assert.equal(observation.revision, 1);
  const names = observation.controls.map(control => control.name);
  assert.ok(names.includes('标题') && names.includes('保存草稿'));
  assert.ok(observation.controls.every(control => /^e\d+$/.test(control.ref)));
  const password = observation.controls.find(control => control.name === '密码');
  assert.equal(password.sensitive, true);
  assert.equal(password.value, undefined);
  const token = observation.controls.find(control => control.name === 'API 令牌');
  assert.equal(token.sensitive, true);
  assert.equal(token.value, undefined);
  assert.ok(observation.omitted.sensitiveValues >= 2);
  assert.ok(!JSON.stringify(observation).includes('sk-abcdef1234567890'));
  assert.ok(!JSON.stringify(observation).includes('doc-e1'));
});

test('a second observe is a delta, an explicit baseline can force full, and navigation falls back safely', async t => {
  const { call, page } = await setup(t);
  const first = await call({ action: 'observe' });
  const unchanged = await call({ action: 'observe' });
  assert.equal(unchanged.diff.mode, 'delta');
  assert.equal(unchanged.diff.unchanged, true);
  assert.equal(unchanged.diff.baseline, first.observationId);
  assert.equal(unchanged.controls, undefined);

  page.controls.get('title').value = '已改';
  const changed = await call({ action: 'observe' });
  assert.equal(changed.diff.mode, 'delta');
  assert.deepEqual(changed.diff.changed.map(entry => entry.name), ['标题']);

  const full = await call({ action: 'observe', baseline: 'none' });
  assert.equal(full.diff.mode, 'full');
  assert.ok(Array.isArray(full.controls));

  page.revision += 1;
  const navigated = await call({ action: 'observe' });
  assert.equal(navigated.diff.mode, 'full');
  assert.equal(navigated.diff.reason, 'navigation_changed');

  const missing = await call({ action: 'observe', baseline: 'obs_missing' });
  assert.equal(missing.diff.mode, 'full');
  assert.equal(missing.diff.reason, 'baseline_missing');
});

test('viewport scoping is reported and an adapter without support never fakes a filtered result', async t => {
  const scoped = await setup(t);
  const observation = await scoped.call({ action: 'observe', viewport: true });
  assert.equal(observation.viewport.applied, true);
  const legacy = await setup(t, { features: { observeViewport: undefined } });
  const fallback = await legacy.call({ action: 'observe', viewport: true });
  assert.equal(fallback.diff.mode, 'full');
  assert.equal(fallback.viewport.applied, false);
  assert.equal(fallback.diff.reason, 'viewport_unavailable');
  assert.equal(fallback.negotiated.viewport, false);
});

test('one run request completes branching, looping, waiting, assertion and extraction locally', async t => {
  const { call, page } = await setup(t, { page: { delayMs: 60 } });
  await call({ action: 'observe' });
  const run = await call({ action: 'run', operationId: 'op-1', plan: dynamicFormPlan });
  assert.equal(run.status, 'completed');
  assert.equal(run.ok, true);
  assert.equal(run.summary.saved, '已保存 第 1 次');
  assert.equal(page.saveCount, 1);
  assert.equal(page.menuPicked, true);
  assert.deepEqual(page.log.map(entry => entry.action), ['fill', 'select', 'check', 'check', 'click', 'click', 'click']);
  assert.equal(run.completed.filter(receipt => receipt.kind === 'write').every(receipt => receipt.outcome === 'verified' || receipt.outcome === 'dispatched_unconfirmed'), true);
  assert.equal(run.completed.find(receipt => receipt.action === 'fill').outcome, 'verified');
  assert.equal(run.limits.atomicSteps, 7);
  assert.equal(run.limits.readSteps, 3);
  assert.equal(run.summary.saved, '已保存 第 1 次');
});

test('the same operationId returns the original receipt and never saves twice; a different plan is rejected', async t => {
  const { call, page } = await setup(t);
  await call({ action: 'observe' });
  const first = await call({ action: 'run', operationId: 'op-1', plan: dynamicFormPlan });
  const dispatches = page.log.length;
  const again = await call({ action: 'run', operationId: 'op-1', plan: dynamicFormPlan });
  assert.equal(again.status, 'completed');
  assert.equal(again.completed.length, first.completed.length);
  assert.equal(page.log.length, dispatches);
  assert.equal(page.saveCount, 1);
  await assert.rejects(call({ action: 'run', operationId: 'op-1', plan: { version: 1, steps: [{ action: 'click', name: '保存草稿' }] } }), /OPERATION_CONFLICT/);
  assert.equal(page.saveCount, 1);
});

test('a lost receipt stays unknown: a later read never verifies it and later writes stop', async t => {
  const { call, page } = await setup(t, { page: { mode: 'drop-receipt' } });
  await call({ action: 'observe' });
  const plan = { version: 1, steps: [
    { action: 'click', name: '保存草稿' },
    { type: 'assert', condition: { name: '保存状态', state: 'text', text: '已保存 第 1 次' } },
    { action: 'click', name: '提交' },
  ] };
  const run = await call({ action: 'run', operationId: 'op-unknown', plan });
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopped.reason, 'unknown_outcome');
  assert.equal(run.completed[0].outcome, 'unknown');
  assert.equal(run.completed[0].verifiedBy, undefined);
  assert.equal(run.completed[1].outcome, 'verified');
  assert.equal(run.completed[1].unverifiedWriteIndex, 0);
  assert.equal(page.saveCount, 1);
  assert.equal(page.log.filter(entry => entry.name === '提交').length, 0);
  assert.equal(run.safeToContinue, false);
});

test('a write that never landed is not verified by an unrelated or already satisfied read', async t => {
  const { call, page } = await setup(t, { page: { mode: 'drop-before' } });
  await call({ action: 'observe' });
  const before = { saves: page.saveCount, status: page.controls.get('status').value };
  const run = await call({ action: 'run', operationId: 'op-never-landed', plan: { version: 1, steps: [
    { action: 'click', name: '保存草稿' },
    { type: 'waitFor', condition: { name: '保存状态', state: 'text', text: before.status }, timeout: 500 },
    { action: 'fill', name: '标题', text: '未知后不应写入' },
  ] } });
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopped.reason, 'unknown_outcome');
  assert.equal(run.completed[0].outcome, 'unknown');
  assert.equal(run.completed[1].outcome, 'verified');
  assert.equal(run.completed[1].unverifiedWriteIndex, 0);
  assert.equal(run.safeToContinue, false);
  assert.equal(page.saveCount, before.saves);
  assert.equal(page.controls.get('status').value, before.status);
  assert.equal(page.log.length, 0);
});

test('an already satisfied precondition cannot verify a lost receipt either', async t => {
  const { call, page } = await setup(t, { page: { mode: 'drop-receipt' } });
  await call({ action: 'observe' });
  // The condition holds before and after the lost write: it proves nothing.
  const stays = await call({ action: 'run', operationId: 'op-pre-satisfied', plan: { version: 1, steps: [
    { action: 'click', name: '保存草稿', expect: { name: '标题', state: 'value', text: '' }, timeout: 500 },
    { action: 'fill', name: '标题', text: '未知后不应写入' },
  ] } });
  assert.equal(stays.status, 'stopped');
  assert.equal(stays.stopped.reason, 'unknown_outcome');
  assert.equal(stays.completed[0].outcome, 'unknown');
  assert.equal(stays.completed[0].verifiedBy, undefined);
  assert.equal(stays.completed[0].postconditionAlreadySatisfied, true);
  assert.equal(stays.safeToContinue, false);
  assert.equal(page.log.filter(entry => entry.action === 'fill').length, 0);
  assert.equal(page.saveCount, 1);

  // The condition holds before the write and no longer holds afterwards.
  page.mode = 'drop-receipt';
  const changed = await call({ action: 'run', operationId: 'op-pre-satisfied-changed', plan: { version: 1, steps: [
    { action: 'click', name: '保存草稿', expect: { name: '保存状态', state: 'text', text: '未保存' }, timeout: 500 },
  ] } });
  assert.equal(changed.status, 'stopped');
  assert.equal(changed.stopped.reason, 'unknown_outcome');
  assert.equal(changed.completed[0].outcome, 'unknown');
  assert.equal(changed.completed[0].postconditionSatisfied, false);
  assert.equal(changed.safeToContinue, false);
  assert.equal(page.saveCount, 2);
});

test('a dispatched write with an already satisfied condition is neither verified nor failed', async t => {
  const { call, page } = await setup(t);
  await call({ action: 'observe' });
  const before = page.controls.get('status').value;
  const run = await call({ action: 'run', operationId: 'op-unattributable', plan: { version: 1, steps: [
    { action: 'click', name: '保存草稿', expect: { name: '保存状态', state: 'text', text: before }, timeout: 500 },
    { action: 'fill', name: '标题', text: '不应继续' },
  ] } });
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopped.reason, 'postcondition_unattributable');
  assert.equal(run.completed[0].outcome, 'dispatched_unconfirmed');
  assert.equal(run.completed[0].postconditionAlreadySatisfied, true);
  assert.equal(run.completed[0].postconditionUnattributable, true);
  assert.equal(page.log.filter(entry => entry.action === 'fill').length, 0);
  assert.equal(run.safeToContinue, false);
});

test('a read node never promotes a dispatched write that has no postcondition', async t => {
  const { call, page } = await setup(t);
  await call({ action: 'observe' });
  const run = await call({ action: 'run', operationId: 'op-no-promote', plan: { version: 1, steps: [
    { action: 'click', name: '保存草稿' },
    { type: 'assert', condition: { name: '保存状态', state: 'text', text: '已保存 第 1 次' } },
  ] } });
  assert.equal(run.status, 'completed');
  assert.equal(run.completed[0].outcome, 'dispatched_unconfirmed');
  assert.equal(run.completed[0].verifiedBy, undefined);
  assert.equal(run.completed[1].unverifiedWriteIndex, 0);
  assert.equal(page.saveCount, 1);
});

test("the action's own postcondition still verifies a lost receipt", async t => {
  const { call, page } = await setup(t, { page: { mode: 'drop-receipt' } });
  await call({ action: 'observe' });
  const run = await call({ action: 'run', operationId: 'op-own-postcondition', plan: { version: 1, steps: [
    { action: 'click', name: '保存草稿', expect: { name: '保存状态', state: 'text', text: '已保存 第 1 次' }, timeout: 1000 },
    { action: 'fill', name: '标题', text: '回读确认后继续' },
  ] } });
  assert.equal(run.status, 'completed');
  assert.equal(run.completed[0].outcome, 'verified');
  assert.equal(run.completed[0].verifiedBy, 'postcondition_after_unknown');
  assert.equal(page.controls.get('title').value, '回读确认后继续');
  assert.equal(page.saveCount, 1);
});

test('an unknown write without a satisfying read-back stops with unknown and no further writes', async t => {
  const { call, page } = await setup(t, { page: { mode: 'drop-receipt' } });
  await call({ action: 'observe' });
  const run = await call({ action: 'run', operationId: 'op-unknown-2', plan: { version: 1, steps: [
    { action: 'click', name: '保存草稿' },
    { action: 'click', name: '提交' },
  ] } });
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopped.reason, 'unknown_outcome');
  assert.equal(run.completed[0].outcome, 'unknown');
  assert.equal(page.saveCount, 1);
  assert.equal(page.log.filter(entry => entry.name === '提交').length, 0);
  assert.equal(run.safeToContinue, false);
});

test('a pre-dispatch rejection stops the plan without sending anything else', async t => {
  const { call, page } = await setup(t, { page: { mode: 'reject' } });
  await call({ action: 'observe' });
  const run = await call({ action: 'run', operationId: 'op-reject', plan: { version: 1, steps: [
    { action: 'fill', name: '标题', text: 'x' },
    { action: 'click', name: '保存草稿' },
  ] } });
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopped.code, 'STALE_TARGET');
  assert.equal(run.completed[0].outcome, 'not_sent');
  assert.equal(run.completed[0].sent, false);
  assert.equal(page.log.length, 0);
  assert.equal(page.saveCount, 0);
});

test('refs are scoped to one task observation and an unknown ref is never guessed', async t => {
  const { call, page, scope, broker } = await setup(t);
  const observation = await call({ action: 'observe' });
  const title = observation.controls.find(control => control.name === '标题');
  const run = await call({ action: 'run', operationId: 'op-ref', plan: { version: 1, steps: [{ action: 'fill', ref: title.ref, text: 'ok' }] } });
  assert.equal(run.status, 'completed');
  assert.equal(page.log.at(-1).ref, 'doc-e1');

  const stale = await call({ action: 'run', operationId: 'op-stale', plan: { version: 1, steps: [{ action: 'fill', ref: 'e999', text: 'no' }] } });
  assert.equal(stale.status, 'stopped');
  assert.equal(stale.stopped.code, 'STALE_REF');
  assert.equal(stale.completed[0].outcome, 'not_sent');
  assert.equal(page.log.length, 1);

  // Another task cannot borrow this task's references at all: without its own
  // observation of the page there is nothing to bind, so nothing is dispatched.
  await assert.rejects(requestAt(broker, { ...scope, taskId: 'other-task', action: 'run', operationId: 'op-foreign',
    plan: { version: 1, steps: [{ action: 'fill', ref: title.ref, text: 'no' }] } }), /OBSERVATION_REQUIRED/);
  assert.equal(page.log.length, 1);
});

test('a spend click suspends the plan before dispatch and only the confirmed step resumes', async t => {
  const { call, page } = await setup(t);
  await call({ action: 'observe' });
  const plan = { version: 1, steps: [
    { action: 'fill', name: '标题', text: '待提交' },
    { action: 'click', name: '提交' },
    { action: 'click', name: '保存草稿' },
  ] };
  const pending = await call({ action: 'run', operationId: 'op-spend', plan });
  assert.equal(pending.status, 'confirmation_required');
  assert.equal(pending.pending.index, 1);
  assert.match(pending.confirmation.confirmId, /^c_/);
  assert.deepEqual(page.log.map(entry => entry.action), ['fill']);
  assert.equal(pending.safeToContinue, false);

  const status = await call({ action: 'result', operationId: 'op-spend', observation: false });
  assert.equal(status.status, 'confirmation_required');
  assert.equal(status.pending.index, 1);

  const resumed = await call({ action: 'run', operationId: 'op-spend', plan, confirmId: pending.confirmation.confirmId });
  assert.equal(resumed.status, 'completed');
  assert.deepEqual(page.log.map(entry => entry.action), ['fill', 'click', 'click']);
  assert.equal(page.log[1].name, '提交');
  const replay = await call({ action: 'run', operationId: 'op-spend', plan });
  assert.equal(replay.status, 'completed');
  assert.equal(page.log.length, 3);
});

test('a paused browser blocks every write before dispatch', async t => {
  const { call, page, socket } = await setup(t);
  await call({ action: 'observe' });
  socket.send(JSON.stringify({ type: 'state', state: { paused: true, features: { observeViewport: 1, planConditions: 1, planRead: 1, modalGuard: 1, frameConditions: 1 } } }));
  await new Promise(resolve => setTimeout(resolve, 30));
  const run = await call({ action: 'run', operationId: 'op-paused', plan: { version: 1, steps: [
    { action: 'fill', name: '标题', text: 'x' },
    { action: 'click', name: '保存草稿' },
  ] } });
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopped.code, 'BROWSER_PAUSED');
  assert.equal(page.log.length, 0);
  assert.equal(run.completed[0].outcome, 'not_sent');
});

test('invalid and over-budget plans are rejected before anything is written', async t => {
  const { call, page } = await setup(t);
  await call({ action: 'observe' });
  const steps = Array.from({ length: 65 }, () => ({ action: 'click', name: '保存草稿' }));
  await assert.rejects(call({ action: 'run', operationId: 'op-big', plan: { version: 1, steps } }), /PLAN_LIMIT_EXCEEDED/);
  await assert.rejects(call({ action: 'run', operationId: 'op-loop', plan: { version: 1, steps: [
    { type: 'foreach', list: { var: 'items' }, item: 'item', maxIterations: 21, steps: [{ action: 'click', name: '{{item}}' }] },
  ] } }), /PLAN_LIMIT_EXCEEDED/);
  await assert.rejects(call({ action: 'run', operationId: 'op-deep', plan: { version: 1, steps: [
    { type: 'if', condition: { var: 'a', truthy: true }, then: [{ type: 'if', condition: { var: 'a', truthy: true }, then: [{ type: 'if', condition: { var: 'a', truthy: true }, then: [{ type: 'if', condition: { var: 'a', truthy: true }, then: [{ action: 'click', name: '保存草稿' }] }] }] }] },
  ] } }), /PLAN_LIMIT_EXCEEDED/);
  await assert.rejects(call({ action: 'run', operationId: 'op-unknown-field', plan: { version: 1, steps: [{ action: 'click', name: '保存草稿', script: 'alert(1)' }] } }), /INVALID_PLAN/);
  await assert.rejects(call({ action: 'run', operationId: 'op-eval', plan: { version: 1, steps: [{ action: 'evaluate', script: 'x' }] } }), /UNSUPPORTED_PLAN_ACTION/);
  await assert.rejects(call({ action: 'run', operationId: 'op-version', plan: { version: 2, steps: [{ action: 'click', name: '保存草稿' }] } }), /UNSUPPORTED_PLAN_VERSION/);
  assert.equal(page.log.length, 0);
});

test('result is read-only and reports the latest operation with a current delta', async t => {
  const { call, page } = await setup(t);
  await call({ action: 'observe' });
  const run = await call({ action: 'run', operationId: 'op-result', plan: { version: 1, steps: [{ action: 'fill', name: '标题', text: '结果回读' }] } });
  assert.equal(run.status, 'completed');
  const before = page.log.length;
  const status = await call({ action: 'result' });
  assert.equal(status.action, 'result');
  assert.equal(status.status, 'completed');
  assert.equal(status.operationId, 'op-result');
  assert.equal(status.safeToContinue, true);
  assert.equal(status.completedCount, 1);
  assert.equal(status.observation.diff.mode, 'delta');
  assert.deepEqual(status.observation.diff.changed.map(entry => entry.name), ['标题']);
  assert.equal(page.log.length, before);
  const empty = await call({ action: 'result', operationId: 'never-used', observation: false });
  assert.equal(empty.status, 'none');
});

test('a plan without a bound observation, and an unsupported negotiated condition, stop safely', async t => {
  const fresh = await setup(t);
  await assert.rejects(fresh.call({ action: 'run', operationId: 'op-blind', plan: { version: 1, steps: [{ action: 'click', name: '保存草稿' }] } }), /OBSERVATION_REQUIRED/);
  assert.equal(fresh.page.log.length, 0);

  // An adapter without negotiated plan conditions is refused before anything
  // is dispatched, not halfway through the plan.
  const legacy = await setup(t, { features: { planConditions: undefined } });
  await legacy.call({ action: 'observe' });
  await assert.rejects(legacy.call({ action: 'run', operationId: 'op-legacy', plan: { version: 1, steps: [
    { type: 'assert', condition: { name: '标签 A', state: 'checked', checked: true } },
    { action: 'click', name: '保存草稿' },
  ] } }), error => error.code === 'UNSUPPORTED_PLAN_CAPABILITY');
  assert.equal(legacy.page.log.length, 0);
  assert.equal(legacy.page.requests.filter(request => request.action === 'check_state').length, 0);

  const unguarded = await setup(t, { features: { modalGuard: undefined } });
  await unguarded.call({ action: 'observe' });
  await assert.rejects(unguarded.call({ action: 'run', operationId: 'op-unguarded', plan: { version: 1, steps: [
    { action: 'click', name: '保存草稿' },
  ] } }), error => error.code === 'UNSUPPORTED_MODAL_GUARD');
  assert.equal(unguarded.page.log.length, 0);
});

test('task end clears the observation history and operation journal of that task', async t => {
  const { call, broker } = await setup(t, { persist: true });
  await call({ action: 'observe' });
  await call({ action: 'run', operationId: 'op-clean', plan: { version: 1, steps: [{ action: 'fill', name: '标题', text: 'x' }] } });
  assert.ok(broker.stats().program.observations.observations >= 1);
  await call({ action: 'task_end', keepPageIds: ['page-1'] });
  assert.equal(broker.stats().program.observations.observations, 0);
  assert.equal(broker.stats().program.operations.operations, 0);
});

test('a refusal reported before dispatch is not_sent, whatever its message says', async t => {
  const { call, page } = await setup(t, { page: { mode: 'staged-pre' } });
  await call({ action: 'observe' });
  const run = await call({ action: 'run', operationId: 'op-staged-pre', plan: { version: 1, steps: [
    { action: 'fill', name: '标题', text: '不应写入' },
    { action: 'click', name: '提交' },
  ] } });
  assert.equal(run.status, 'stopped');
  assert.equal(run.completed[0].outcome, 'not_sent');
  assert.equal(run.completed[0].sent, false);
  assert.equal(run.completed[0].stage, 'adapter_before_dispatch');
  assert.equal(run.completed.length, 1);
  assert.equal(page.log.length, 0);
  assert.equal(run.safeToContinue, false);
  // A refusal before dispatch asks for a fresh observation, not a replay.
  assert.equal(run.stopped.beforeDispatch, true);
  assert.equal(run.stopped.reobserve, true);
  assert.equal(run.stopped.pageMayHaveChanged, true);
  assert.match(run.next, /重新 observe/);
  // The hint must not claim the page is untouched: preparation may have changed it.
  assert.match(run.next, /本次目标写入未派发/);
  assert.match(run.next, /可能已经改变页面/);
  assert.match(run.next, /调整剩余计划/);
  assert.doesNotMatch(run.next, /页面没有因此变化/);
});

test('a failure reported after dispatch stays unknown and blocks every later write', async t => {
  const { call, page } = await setup(t, { page: { mode: 'staged-post' } });
  await call({ action: 'observe' });
  const run = await call({ action: 'run', operationId: 'op-staged-post', plan: { version: 1, steps: [
    { action: 'click', name: '保存草稿' },
    { action: 'fill', name: '标题', text: '未知后不应写入' },
  ] } });
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopped.reason, 'unknown_outcome');
  assert.equal(run.completed[0].outcome, 'unknown');
  assert.equal(run.completed[0].sent, true);
  assert.equal(run.completed[0].stage, 'adapter_after_dispatch');
  assert.equal(run.safeToContinue, false);
  assert.equal(page.saveCount, 1);
  assert.equal(page.log.filter(entry => entry.action === 'fill').length, 0);
});

test('the same operationId on another page is refused instead of returning the old receipt', async t => {
  const { call, page } = await setup(t);
  await call({ action: 'observe' });
  const plan = { version: 1, steps: [{ action: 'click', name: '保存草稿' }] };
  const first = await call({ action: 'run', operationId: 'op-cross-page', plan });
  assert.equal(first.status, 'completed');
  assert.equal(first.pageId, page.id);
  assert.ok(typeof first.documentKey === 'string' && first.documentKey.includes(page.id));
  await assert.rejects(
    call({ action: 'run', operationId: 'op-cross-page', pageId: 'page-2', plan }),
    error => error.code === 'OPERATION_SCOPE_CONFLICT' && /page-1/.test(error.message),
  );
  assert.equal(page.saveCount, 1);
});

test('the same operationId after a navigation is refused', async t => {
  const { call, page } = await setup(t);
  await call({ action: 'observe' });
  const plan = { version: 1, steps: [{ action: 'click', name: '保存草稿' }] };
  await call({ action: 'run', operationId: 'op-cross-document', plan });
  page.navigate();
  await call({ action: 'observe' });
  await assert.rejects(
    call({ action: 'run', operationId: 'op-cross-document', plan }),
    error => error.code === 'OPERATION_SCOPE_CONFLICT',
  );
  assert.equal(page.saveCount, 1);
});

test('a frame-scoped condition is refused before execution when the adapter cannot scope it', async t => {
  const { call, page } = await setup(t, { features: { frameConditions: 0 } });
  await call({ action: 'observe' });
  await assert.rejects(
    call({ action: 'run', operationId: 'op-frame-refused', plan: { version: 1, steps: [
      { type: 'waitFor', condition: { frameId: 3, name: '保存状态', state: 'text', text: '未保存' }, timeout: 200 },
      { action: 'click', name: '保存草稿' },
    ] } }),
    error => error.code === 'UNSUPPORTED_CONDITION_SCOPE',
  );
  assert.equal(page.log.length, 0);
  assert.equal(page.requests.filter(request => request.action === 'check_state').length, 0);
});

test('a frame-scoped condition is read inside its own frame', async t => {
  const { call, page } = await setup(t);
  await call({ action: 'observe' });
  const run = await call({ action: 'run', operationId: 'op-frame-scoped', plan: { version: 1, steps: [
    { type: 'assert', condition: { frameId: 3, name: '保存状态', state: 'text', text: '未保存' } },
    { type: 'extract', name: 'status', from: { frameId: 3, name: '保存状态', property: 'value' } },
  ] } });
  assert.equal(run.status, 'completed');
  assert.equal(run.summary.status, '未保存');
  const reads = page.requests.filter(request => ['check_state', 'inspect_target', 'read_target'].includes(request.action));
  assert.ok(reads.length > 0);
  assert.ok(reads.every(request => request.frameId === 3));
});

test('a host wait shows the waiting state and clears it, an instant read does not', async t => {
  const { call, page } = await setup(t);
  await call({ action: 'observe' });
  const waited = await call({ action: 'run', operationId: 'op-waiting', plan: { version: 1, steps: [
    { action: 'click', name: '打开菜单' },
    { type: 'waitFor', condition: { role: 'menuitem', name: '目标选项', state: 'ready' }, timeout: 1000 },
  ] } });
  assert.equal(waited.status, 'completed');
  assert.deepEqual(page.statuses, ['waiting', 'clear']);
  page.statuses.length = 0;
  await call({ action: 'run', operationId: 'op-instant', plan: { version: 1, steps: [
    { type: 'assert', condition: { name: '保存状态', state: 'text', text: '未保存' } },
  ] } });
  assert.deepEqual(page.statuses, []);
});
