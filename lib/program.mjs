// Local Mori host for observe / run / result.
//
// One host serves both entry points (external MCP and the native sidebar,
// which injects the same MCP server into its ACP agent). It owns task
// identity, plan validation, bounded interpretation, observation history,
// receipts and cancellation. The extension only ever receives the atomic
// actions it already implements; no plan, program or dynamic code is sent to
// a page, content script or service worker.

import { validatePlan, planHash, planExecution, planFrameScopes } from './plan.mjs';
import { createObservationStore, normalizeSnapshot, buildObservationResult, sanitizeText, isSensitiveControl } from './observe.mjs';
import { createOperationStore } from './operations.mjs';

const PROGRAM_ACTIONS = new Set(['observe', 'run', 'result']);
const TARGET_FIELDS = ['ref', 'selector', 'role', 'name'];
const FRAME_FIELDS = ['frameId', 'frameRef', 'frame'];
const NEGOTIATED_CONDITION_STATES = new Set(['checked', 'selectedOption', 'hidden', 'text']);
// Fallback for adapters that do not report a dispatch stage. Everything not
// listed here is treated as "may have been dispatched", so a lost receipt can
// never cause a replay. DIALOG_OPEN is deliberately absent: a native dialog
// can open while an action is already in flight.
const PRE_DISPATCH = /^(STALE_REF|STALE_TARGET|TARGET_NOT_FOUND|TARGET_HIDDEN|TARGET_DISABLED|TARGET_NOT_EDITABLE|TARGET_OCCLUDED|AMBIGUOUS_TARGET|FRAME_NOT_FOUND|FRAME_ACCESS_DENIED|TARGET_NOT_FRAME|IDENTITY_MISMATCH|EXPLICIT_TARGET_REQUIRED|UNEXPECTED_DIALOG|CONDITION_[A-Z_]+|INVALID_[A-Z_]+|UNSUPPORTED_[A-Z_]+|CONFIRM_EXPIRED|INVALID_CONFIRM_ID|NATIVE_INPUT_REQUIRED|OPTION_DISABLED|RADIO_CANNOT_UNCHECK|QUERY_REQUIRED|ACCESSIBILITY_ASSET_MISSING|PLAN_[A-Z_]+|EXTRACT_[A-Z_]+|TASK_PAUSED|TASK_MISMATCH|PAGE_TAKEN_OVER|NOT_TASK_PAGE)/;
const PRE_DISPATCH_TEXT = [
  [/网页操作已被用户暂停/, 'BROWSER_PAUSED'],
  [/^浏览器已断开/, 'BROWSER_DISCONNECTED'],
  [/^排队的操作已取消/, 'QUEUE_CANCELLED'],
  [/没有浏览器连接|未连接|会话已关联其他浏览器身份|预热会话尚未启用/, 'BROWSER_UNAVAILABLE'],
];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const fail = (message, code) => Object.assign(Error(`${code}：${message}`), { code });
const clampInt = (value, min, max, fallback) => Number.isInteger(value) ? Math.max(min, Math.min(max, value)) : fallback;

export function classifyError(error) {
  const message = String(error?.message ?? error ?? '');
  const code = typeof error?.code === 'string' ? error.code : message.match(/^([A-Z][A-Z0-9_]{2,})\s*[：:]/)?.[1] ?? null;
  // A reported stage is authoritative: the host or the adapter already knows
  // whether anything could have reached the page.
  const stage = error?.stage;
  if (stage === 'host_before_dispatch' || stage === 'before_dispatch') {
    return { code, preDispatch: true, knownFailure: false, stage: stage === 'before_dispatch' ? 'adapter_before_dispatch' : 'host_before_dispatch' };
  }
  if (stage === 'after_dispatch') return { code, preDispatch: false, knownFailure: false, stage: 'adapter_after_dispatch' };
  if (code && PRE_DISPATCH.test(code)) return { code, preDispatch: true, knownFailure: false, stage: 'validated_before_dispatch' };
  for (const [pattern, name] of PRE_DISPATCH_TEXT) {
    if (pattern.test(message)) return { code: name, preDispatch: true, knownFailure: false, stage: 'host_before_dispatch' };
  }
  return { code, preDispatch: false, knownFailure: false, stage: 'transport_or_page' };
}

function normalizeWithin(within) {
  if (within === undefined || within === null) return null;
  if (!object(within)) throw fail('within 必须是对象。', 'INVALID_OBSERVE');
  for (const key of Object.keys(within)) if (!TARGET_FIELDS.includes(key)) throw fail(`within 含未知字段 ${key}。`, 'INVALID_OBSERVE');
  const target = {};
  for (const key of TARGET_FIELDS) {
    if (within[key] === undefined) continue;
    if (typeof within[key] !== 'string' || !within[key].trim()) throw fail(`within 的 ${key} 无效。`, 'INVALID_OBSERVE');
    target[key] = within[key];
  }
  const methods = Number(target.ref !== undefined) + Number(target.selector !== undefined) + Number(target.role !== undefined || target.name !== undefined);
  if (methods !== 1) throw fail('within 需要唯一的 ref、selector 或精确 role/name。', 'INVALID_OBSERVE');
  if (target.role !== undefined && target.name === undefined) throw fail('within 的 role 需要同时提供精确 name。', 'INVALID_OBSERVE');
  return target;
}

function evalVariable(condition, vars) {
  const present = own(vars, condition.var);
  const value = present ? vars[condition.var] : undefined;
  switch (condition.op) {
    case 'exists': return { satisfied: present === condition.value };
    case 'truthy': return { satisfied: (present && !!value) === condition.value };
    case 'equals': return { satisfied: present && value === condition.value };
    case 'notEquals': return { satisfied: !present || value !== condition.value };
    case 'contains': return { satisfied: present && typeof value === 'string' && value.includes(condition.value) };
    case 'in': return { satisfied: present && condition.value.includes(value) };
    default: return { satisfied: false };
  }
}

function sanitizeReceipt(receipt) {
  const { error, name, ...rest } = receipt;
  const result = { ...rest };
  if (name !== undefined) result.name = sanitizeText(name, 80).text;
  if (error !== undefined) result.error = sanitizeText(String(error), 300).text;
  return result;
}

export function createProgramHost({ stateDir, persist = true } = {}) {
  const observations = createObservationStore();
  const operations = createOperationStore({ stateDir, persist });
  const ready = operations.load();

  const scopeOf = (browser, params) => ({ browserId: browser.id, sessionId: params.sessionId, taskId: params.taskId || 'default' });
  const negotiatedOf = browser => {
    const features = browser.state?.features ?? {};
    return { observe: true, viewport: features.observeViewport === 1, planConditions: features.planConditions === 1, planRead: features.planRead === 1,
      modalGuard: features.modalGuard === 1, frameConditions: features.frameConditions === 1 };
  };
  // A receipt belongs to one document, not merely to one page id.
  const documentKeyOf = entry => `${entry.pageId}:${entry.revision ?? 'unknown'}:${entry.documentId ?? entry.url ?? ''}`;
  const baseArgs = (params, pageId, revision) => ({
    pageId, revision, sessionId: params.sessionId, clientName: params.clientName, taskId: params.taskId,
  });
  const frameArgs = (params, fallbackFrameId) => {
    const args = {};
    for (const key of FRAME_FIELDS) if (params[key] !== undefined) args[key] = params[key];
    if (args.frameId === undefined && Number.isInteger(fallbackFrameId) && fallbackFrameId !== 0) args.frameId = fallbackFrameId;
    return args;
  };

  function resolveBaseline(state, baseline, pageId, frameId) {
    if (baseline === 'none') return { entry: null, reason: undefined };
    if (typeof baseline === 'string' && baseline !== 'last') {
      const entry = observations.get(state, baseline);
      return entry ? { entry } : { entry: null, reason: 'baseline_missing' };
    }
    return { entry: observations.latest(state, pageId, frameId) ?? null, reason: undefined };
  }

  async function observe({ browser, params, execute, signal, afterAction }) {
    const scope = scopeOf(browser, params);
    const state = observations.ensureScope(scope);
    const pageId = params.pageId;
    if (typeof pageId !== 'string' || !pageId) throw fail('observe 需要明确的 pageId。', 'EXPLICIT_TARGET_REQUIRED');
    if (params.baseline !== undefined && params.baseline !== 'last' && params.baseline !== 'none' && typeof params.baseline !== 'string') {
      throw fail('baseline 只能是 "last"、"none" 或 observationId。', 'INVALID_OBSERVE');
    }
    const within = normalizeWithin(params.within);
    const limit = clampInt(params.limit, 1, 200, 60);
    const offset = clampInt(params.offset, 0, 5000, 0);
    const maxText = clampInt(params.maxText, 0, 8000, 1200);
    const viewport = params.viewport === true;
    const requestedFrame = Number.isInteger(params.frameId) ? params.frameId : 0;
    const baseline = resolveBaseline(state, params.baseline, pageId, requestedFrame);
    const args = {
      action: 'snapshot', pageId, compact: true, limit, offset, maxText,
      ...frameArgs(params), ...(within ?? {}), ...(viewport && { viewport: true }),
      ...(afterAction && { revision: afterAction.revision, settleObservation: afterAction.settleObservation }),
      sessionId: params.sessionId, clientName: params.clientName, taskId: params.taskId,
    };
    const result = await execute(browser, args, signal);
    if (afterAction && (result.pageId !== pageId || (result.frameId ?? 0) !== afterAction.frameId ||
        result.revision !== afterAction.revision ||
        afterAction.documentId && result.documentId !== afterAction.documentId)) {
      throw fail('动作后的文档已变化，请核对页面及回执。', 'STALE_TARGET');
    }
    const normalized = normalizeSnapshot(result, { offset, limit, maxText, frameId: result.frameId, revision: result.revision });
    // A filtered observation is only reported when the adapter negotiated it.
    const applied = result.viewportApplied === true && browser.state?.features?.observeViewport === 1;
    const entry = observations.record(state, normalized, {
      pageId, viewport, viewportApplied: applied,
      ...(viewport && !applied && { viewportReason: 'viewport_unavailable' }),
      withinKey: within ? JSON.stringify(within) : null, maxText,
    });
    const built = buildObservationResult({ entry, baseline: baseline.entry, options: { reason: baseline.reason } });
    return {
      ...built, ...(result.settle && { settle: result.settle }),
      browserId: browser.id, taskId: scope.taskId, negotiated: negotiatedOf(browser),
      next: built.diff.mode === 'delta'
        ? '这是相对上次观察的差量。当前控件可直接用 ref 操作，多步用 sequence，条件计划用 run。'
        : '当前控件可直接用 ref 操作，多步用 sequence，条件计划用 run。无需为同一目标重复读页。',
    };
  }

  async function run({ browser, params, execute, signal, notify }) {
    const scope = scopeOf(browser, params);
    const state = observations.ensureScope(scope);
    const operationId = params.operationId;
    if (typeof operationId !== 'string' || !operationId) throw fail('run 需要 operationId。', 'INVALID_PLAN');
    const compiled = validatePlan(params.plan, { operationId });
    const hash = planHash(compiled.plan);
    const pageId = params.pageId;
    if (typeof pageId !== 'string' || !pageId) throw fail('run 需要明确的 pageId。', 'EXPLICIT_TARGET_REQUIRED');
    const negotiated = negotiatedOf(browser);
    const features = browser.state?.features ?? {};
    const frameId = Number.isInteger(params.frameId) ? params.frameId : 0;
    // Capability gates run before anything is created or dispatched.
    if (features.planConditions !== 1 || features.planRead !== 1) {
      throw fail('当前扩展不支持计划级条件或只读目标读取；已拒绝执行，未派发任何动作。', 'UNSUPPORTED_PLAN_CAPABILITY');
    }
    if (features.modalGuard !== 1) {
      throw fail('当前扩展不支持计划级弹窗门禁；已拒绝执行，未派发任何动作。', 'UNSUPPORTED_MODAL_GUARD');
    }
    const frameScopes = planFrameScopes(compiled.plan);
    if (frameScopes.length && features.frameConditions !== 1) {
      throw fail(`计划在 ${frameScopes[0].label} 使用了 frame 内条件（frameId ${frameScopes[0].frameId}），当前扩展不支持按作用域核验；已拒绝执行，未派发任何动作，不会回落到顶层文档。`, 'UNSUPPORTED_CONDITION_SCOPE');
    }

    // A frame run may bind to the page observation; semantic targets resolve
    // inside the frame, while short refs stay scoped to the observed document.
    const bound = typeof params.observationId === 'string' ? observations.get(state, params.observationId)
      : observations.latest(state, pageId, frameId) ?? observations.latest(state, pageId, 0);
    if (typeof params.observationId === 'string' && !bound) throw fail('指定的 observationId 不属于当前任务。', 'OBSERVATION_SCOPE_MISMATCH');
    const documentKey = bound ? documentKeyOf(bound) : null;

    const existing = operations.get(scope, operationId);
    if (existing) {
      if (existing.planHash !== hash) throw fail('同一 operationId 已绑定另一份计划。', 'OPERATION_CONFLICT');
      const annotate = result => ({ ...result, operationId, pageId: existing.pageId ?? pageId, documentKey: existing.documentKey ?? documentKey ?? null });
      if (existing.status === 'receipt_lost') {
        return annotate({ action: 'run', status: 'receipt_lost', ok: false, completed: [], completedCount: existing.completedCount ?? 0,
          safeToContinue: false, next: '本机服务重启后原回执已丢失，禁止重放同一 operationId。请重新 observe 并使用新的 operationId。' });
      }
      // A receipt is only ever returned for the task, browser, page and
      // document it was produced for.
      if (existing.pageId !== undefined && existing.pageId !== pageId) {
        throw fail(`同一 operationId 绑定的是页面 ${existing.pageId}，不是当前页面 ${pageId}；请使用新的 operationId。`, 'OPERATION_SCOPE_CONFLICT');
      }
      if (documentKey && existing.documentKey && existing.documentKey !== documentKey) {
        throw fail('同一 operationId 绑定的是另一文档（页面已跳转或文档已变化）；请重新 observe 并使用新的 operationId。', 'OPERATION_SCOPE_CONFLICT');
      }
      if (existing.status === 'running') {
        return annotate({ action: 'run', status: 'running', ok: false, completed: (existing.result?.completed ?? []).map(sanitizeReceipt),
          safeToContinue: false, next: '同一 operationId 的计划正在执行，请用 result 查询。' });
      }
      if (existing.status === 'confirmation_required' && existing.iterator) {
        if (params.confirmId === undefined) return annotate({ ...existing.result });
        return finishRun(existing, { confirmId: params.confirmId });
      }
      if (existing.result) return annotate({ ...existing.result });
      throw fail('原回执不可用，请使用新的 operationId 重新观察。', 'RECEIPT_LOST');
    }

    if (!bound) throw fail('请先 observe 当前页面，再提交计划。', 'OBSERVATION_REQUIRED');
    if (bound.pageId !== pageId) throw fail('绑定的观察不属于该页面。', 'OBSERVATION_SCOPE_MISMATCH');
    if (params.observationId !== undefined && params.revision !== undefined && params.revision !== bound.revision) {
      throw fail('run 的 revision 与绑定观察不一致。', 'OBSERVATION_SCOPE_MISMATCH');
    }

    const record = operations.create(scope, operationId, { planHash: hash, pageId, frameId, documentKey, status: 'running' });
    let generator;
    const revision = bound.revision;
    // A resumed confirmation can arrive with a different latest observation.
    // Use the original identity for its read, just as we do for its writes.
    record.readScope = { revision, frameId: bound.frameId, documentId: bound.documentId };
    // Every plan action carries the modal guard and skips the redundant
    // post-action observation: the host verifies with its own reads.
    const programFeedback = { program: true, deferFeedback: true, expectedModalState: [] };
    const conditionFrame = condition => (Number.isInteger(condition?.frameId) ? { frameId: condition.frameId } : frameArgs(params, frameId));
    const sleep = (ms, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(Object.assign(Error('操作已取消。'), { code: 'CANCELLED' }));
      const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
      const abort = () => { clearTimeout(timer); reject(Object.assign(Error('操作已取消。'), { code: 'CANCELLED' })); };
      signal?.addEventListener('abort', abort, { once: true });
    });

    const resolveTarget = target => {
      const args = {};
      for (const key of TARGET_FIELDS) if (target[key] !== undefined) args[key] = target[key];
      if (args.ref !== undefined) {
        const full = observations.resolveRef(state, args.ref);
        if (!full) return null;
        args.ref = full;
      }
      return args;
    };

    const readOnce = async (condition, signal) => {
      if (condition.kind === 'text') {
        const result = await execute(browser, { action: 'snapshot', pageId, revision, compact: true, limit: 1, maxText: 4000,
          ...conditionFrame(condition), sessionId: params.sessionId, clientName: params.clientName, taskId: params.taskId }, signal, programFeedback);
        const { text } = sanitizeText(result.text ?? '', 4000);
        const present = text.includes(condition.text);
        return { satisfied: condition.gone ? !present : present };
      }
      let target = resolveTarget(condition);
      if (!target) return { satisfied: false, detail: { code: 'STALE_REF' } };
      if (NEGOTIATED_CONDITION_STATES.has(condition.state) && features.planConditions !== 1) {
        throw fail('当前扩展不支持 checked / selectedOption / hidden / text 条件。', 'UNSUPPORTED_CONDITION');
      }
      if (target.name !== undefined && target.role === undefined && target.ref === undefined && target.selector === undefined) {
        // The shared local-condition contract wants a ref, selector or exact
        // role/name. Prove the unique name-only target first, then read it by ref.
        try {
          const proven = await execute(browser, { action: 'inspect_target', name: target.name, ...baseArgs(params, pageId, revision), ...conditionFrame(condition) }, signal, programFeedback);
          target = { ref: proven.ref };
        } catch (error) {
          const message = String(error?.message ?? error);
          if (/^(TARGET_NOT_FOUND|TARGET_HIDDEN|STALE_REF)/.test(message)) {
            return condition.state === 'hidden' ? { satisfied: true, detail: { reason: 'absent' } } : { satisfied: false, detail: { reason: 'not_visible' } };
          }
          throw error;
        }
      }
      const check = { ...target, state: condition.state };
      if (condition.text !== undefined) check.text = condition.text;
      if (condition.checked !== undefined) check.checked = condition.checked;
      let result;
      try {
        result = await execute(browser, { action: 'check_state', condition: check, ...baseArgs(params, pageId, revision), ...conditionFrame(condition) }, signal, programFeedback);
      } catch (error) {
        // A missing or hidden target is an unsatisfied condition, never a
        // licence to guess. Ambiguity and access errors stay hard failures.
        const message = String(error?.message ?? error);
        if (!/^(TARGET_NOT_FOUND|TARGET_HIDDEN|STALE_REF)/.test(message)) throw error;
        if (condition.state === 'hidden') return { satisfied: true, detail: { reason: 'absent' } };
        return { satisfied: false, detail: { reason: 'not_visible' } };
      }
      return { satisfied: result?.condition?.satisfied === true, detail: result?.condition?.reason };
    };

    // A host-side wait shows the real waiting state and always clears it.
    async function readCondition(condition, { timeoutMs, signal, phase }) {
      let waiting = false;
      const showWaiting = () => { if (!waiting) { waiting = true; try { notify?.('waiting'); } catch { /* prompts are best effort */ } } };
      try {
        if (condition.kind === 'text' && phase === 'wait' && timeoutMs > 0) {
          showWaiting();
          const result = await execute(browser, { action: 'wait', text: condition.text, gone: condition.gone === true, timeout: timeoutMs,
            ...baseArgs(params, pageId, revision), ...conditionFrame(condition) }, signal, programFeedback);
          if (result?.timeout === true) return { satisfied: false };
          return { satisfied: result?.found === (condition.gone !== true) };
        }
        const deadline = performance.now() + Math.max(0, timeoutMs);
        if (timeoutMs > 0 && condition.kind === 'element' && condition.state === 'ready') {
          // Let the page report readiness instead of polling it from here.
          const target = resolveTarget(condition);
          if (target) {
            showWaiting();
            const ready = await execute(browser, { action: 'wait', ready: true, timeout: Math.max(0, Math.round(deadline - performance.now())),
              ...target, ...baseArgs(params, pageId, revision), ...conditionFrame(condition) }, signal, programFeedback);
            if (ready?.found === true) return { satisfied: true, detail: { reason: 'ready' } };
            if (ready?.timeout === true) return { satisfied: false, detail: { reason: 'not_ready' } };
          }
        }
        for (;;) {
          const result = await readOnce(condition, signal);
          if (result.satisfied) return result;
          const left = deadline - performance.now();
          if (left <= 0) return result;
          showWaiting();
          await sleep(Math.min(80, left), signal);
        }
      } finally {
        if (waiting) { try { notify?.('clear'); } catch { /* prompts are best effort */ } }
      }
    }

    const hooks = {
      now: () => performance.now(),
      resolveRef: ref => observations.resolveRef(state, ref),
      shortRef: full => observations.shortRef(state, full),
      async canWrite(step, { signal }) {
        if (signal?.aborted) return { ok: false, code: 'CANCELLED', reason: '操作已取消，未派发写入。' };
        if (browser.state?.paused) return { ok: false, code: 'BROWSER_PAUSED', reason: '浏览器网页操作已被用户暂停，未派发写入。' };
        return { ok: true };
      },
      async registerIntent(step, { index, path }) {
        operations.update(record, { intent: { index, action: step.action, path } });
      },
      async executeAction(step, { signal, confirmId }) {
        const { expect, expectTimeoutMs, skipIfSatisfied, _label, _depth, ...action } = step;
        const args = { ...baseArgs(params, pageId, revision), ...frameArgs(params, frameId), ...action,
          ...(confirmId !== undefined && { confirmId }) };
        const receipt = await execute(browser, args, signal, programFeedback);
        record.lastWrite = { action: args.action, outputChanged: receipt?.outputChanged === true };
        return receipt;
      },
      classifyError,
      async evaluateCondition(condition, { timeoutMs, signal, phase, vars }) {
        if (condition.kind === 'variable') return { ...evalVariable(condition, vars), detail: { var: condition.var, op: condition.op } };
        return readCondition(condition, { timeoutMs, signal, phase });
      },
      async extractValue(from, { signal, vars }) {
        if (from.kind === 'variable') {
          if (!own(vars, from.var)) throw fail(`变量 ${from.var} 未定义。`, 'PLAN_VARIABLE_MISSING');
          return vars[from.var];
        }
        if (features.planRead !== 1) throw fail('当前扩展不支持只读目标读取。', 'UNSUPPORTED_EXTRACT');
        const target = resolveTarget(from);
        if (!target) throw fail('提取目标引用已失效。', 'STALE_REF');
        const fromFrame = Number.isInteger(from?.frameId) ? { frameId: from.frameId } : frameArgs(params, frameId);
        let result;
        try {
          result = await execute(browser, { action: 'read_target', ...target, ...baseArgs(params, pageId, revision), ...fromFrame }, signal, programFeedback);
        } catch (error) {
          if (from.property === 'visible' && /TARGET_NOT_FOUND|TARGET_HIDDEN|STALE_REF/.test(String(error?.message))) return false;
          throw error;
        }
        if (result?.sensitive === true || isSensitiveControl({ name: result?.name, type: result?.type, role: result?.role })) {
          throw fail('目标为敏感控件，拒绝读取。', 'EXTRACT_SENSITIVE');
        }
        const text = value => sanitizeText(value ?? '', 500).text;
        switch (from.property) {
          case 'value': return text(result.value);
          case 'name': return text(result.name);
          case 'text': return text(result.text);
          case 'role': return text(result.role);
          case 'checked': return result.checked === true;
          case 'selectedOption': return text(result.selectedOption);
          case 'visible': return result.visible !== false;
          default: throw fail('未知提取属性。', 'INVALID_PLAN');
        }
      },
      notify: status => { try { notify?.(status); } catch { /* a prompt must never break a run */ } },
      async persistReceipt() {
        operations.update(record, { completedCount: generator?.receipts?.length ?? 0 });
      },
    };

    record.onStop = status => notify?.(status);
    generator = planExecution({ compiled, hooks, signal });
    record.iterator = generator;
    operations.update(record, { status: 'running' });
    return finishRun(record, {});

    // MiniMax Code local-browser-observe.ts: keep the write receipt even
    // when its optional follow-up read fails. Persist before reading. Cached
    // receipts never trigger another read or store page content.
    async function finishRun(operation, resume) {
      const receipt = await drive(operation, resume);
      if (params.observation !== true || receipt.status !== 'completed') return receipt;
      const last = operation.lastWrite;
      const afterAction = {
        ...operation.readScope,
        settleObservation: ['click', 'press'].includes(last?.action)
          ? { timeout: 360, outputChanged: last.outputChanged } : undefined,
      };
      const reply = await withObservation(receipt, { browser, params, execute, signal, afterAction });
      if (!reply.safeToContinue) {
        // Keep the warning on idempotent retries without journalling the page.
        operations.update(operation, { result: { ...receipt, safeToContinue: false, next: reply.next } });
      }
      return reply;
    }
  }

  async function drive(record, resume) {
    const generator = record.iterator;
    const annotate = result => ({ ...result, operationId: record.operationId, pageId: record.pageId ?? null, documentKey: record.documentKey ?? null });
    let step;
    try {
      step = await generator.next(resume.confirmId !== undefined ? { confirmId: resume.confirmId } : undefined);
      while (!step.done) {
        if (step.value?.type === 'confirmation_required') {
          operations.update(record, { status: 'confirmation_required', result: generator.result() });
          return annotate(generator.result());
        }
        step = await generator.next();
      }
      const result = step.value ?? generator.result();
      record.iterator = null;
      operations.update(record, { status: result.status, result, intent: null });
      if (result.status === 'stopped') {
        // The page prompt never claims success for an unconfirmed outcome.
        record.notified = result.stopped?.reason === 'unknown_outcome' ? 'unknown' : 'stopped';
        try { record.onStop?.(record.notified); } catch { /* prompts are best effort */ }
      }
      return annotate(result);
    } catch (error) {
      record.iterator = null;
      operations.update(record, { status: 'unknown', result: null, intent: null });
      throw error;
    }
  }

  async function result({ browser, params, execute, signal }) {
    const scope = scopeOf(browser, params);
    const record = typeof params.operationId === 'string' ? operations.get(scope, params.operationId) : operations.latest(scope);
    const stored = record?.result ?? null;
    const summary = {
      action: 'result', browserId: browser.id, taskId: scope.taskId,
      operationId: record?.operationId ?? null,
      pageId: record?.pageId ?? null,
      documentKey: record?.documentKey ?? null,
      status: record?.status ?? 'none',
      ok: record?.status === 'completed',
      completedCount: stored?.completed?.length ?? record?.completedCount ?? 0,
      completed: (stored?.completed ?? []).map(sanitizeReceipt),
      ...(stored?.stopped && { stopped: stored.stopped }),
      ...(stored?.pending && { pending: stored.pending, confirmationRequired: true }),
      ...(stored?.summary && { summary: stored.summary }),
      safeToContinue: stored?.safeToContinue === true,
      next: record?.status === 'receipt_lost'
        ? '本机服务重启后原回执已丢失，禁止重放同一 operationId。请重新 observe 并使用新的 operationId。'
        : record?.status === 'confirmation_required'
          ? '计划停在待确认的点击前，尚未派发。取得用户同意后用同一 operationId、同一计划和 confirmId 重调 run。'
          : record?.status === 'running'
            ? '计划仍在执行，请稍后再查。'
            : 'result 只读；它不会执行任何动作。继续请用 run，任务结束时用 task_end。',
    };
    if (params.observation === false || typeof params.pageId !== 'string' || !params.pageId) return summary;
    return withObservation(summary, { browser, params, execute, signal });
  }

  async function withObservation(summary, context) {
    const { params } = context;
    try {
      const observation = await observe({ ...context, params: { ...params, baseline: params.baseline ?? 'last', limit: params.limit ?? 60 } });
      if (observation.settle?.pending) {
        return { ...summary, observation, safeToContinue: false, next: '页面仍在变化。请核对回执并查询结果，禁止重放。' };
      }
      return { ...summary, observation, next: `${summary.next} observation 是当前可观察的差量或全量。` };
    } catch (error) {
      return { ...summary, observation: null, observationError: String(error?.message ?? error).slice(0, 300),
        safeToContinue: false, next: '未能读取当前状态，请核对页面和已完成步骤，禁止重放。' };
    }
  }

  // Resolve before target inspection, confirmation and dispatch. The adapter
  // must still verify the document-scoped ref, visibility, focus and revision.
  function bindActionRefs(scope, args) {
    const isShort = target => typeof target?.ref === 'string' && /^e\d+$/.test(target.ref);
    const { guard, condition } = args;
    if (![args, condition, guard?.before, guard?.after].some(isShort)) return args;
    let revision = args.revision;
    function bind(target) {
      if (!isShort(target)) return target;
      const current = observations.currentTarget(scope, args.pageId, args.frameId ?? 0, target.ref);
      if (!current || args.frame || args.frameRef || !Number.isInteger(current.revision) ||
          revision !== undefined && revision !== current.revision ||
          args.observationId !== undefined && args.observationId !== current.observationId) {
        throw fail('短 ref 不属于当前任务页和框架的最新观察。请重新观察并确认目标。', 'STALE_REF');
      }
      revision = current.revision;
      return { ...target, ref: current.fullRef };
    }
    const bound = { ...bind(args) };
    if (condition) bound.condition = bind(condition);
    if (guard) bound.guard = { ...guard, ...(guard.before && { before: bind(guard.before) }), after: bind(guard.after) };
    return { ...bound, revision };
  }

  async function perform(context) {
    const action = context.action ?? context.params.action;
    if (!PROGRAM_ACTIONS.has(action)) throw fail(`未知程序动作 ${action}。`, 'UNSUPPORTED_ACTION');
    await ready;
    if (action === 'observe') return observe(context);
    if (action === 'run') return run(context);
    return result(context);
  }

  return {
    ready,
    perform,
    bindActionRefs,
    async cleanupScope(scope) {
      observations.cleanupScope(scope);
      await operations.cleanupScope(scope);
    },
    async close() { await operations.close(); },
    stats: () => ({ observations: observations.stats(), operations: operations.stats() }),
  };
}
