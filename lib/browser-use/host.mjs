import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createOperationStore } from '../operations.mjs';
import { bindBrowserPage } from './core.js';
import { createBrowserPrograms } from './programs.js';
import { programWarnings, statusEvidence } from './evidence.mjs';

const changes = new Set(['click', 'dblclick', 'check', 'uncheck', 'fill', 'selectOption', 'press', 'type', 'handleDialog']);
const external = /发送|发帖|发布|删除|授权|转账|付款|订阅|确认订单|登录|注册|购买|\b(send|post|publish|share|delete|authorize|pay|purchase|checkout|order|subscribe|sign in|sign up|log in|transfer)\b/i;
const effect = /生成|提交|支付|充值|\b(create|submit|generate|buy)\b/i;
const readable = what => !['html', 'innerHTML', 'outerHTML'].includes(what) &&
  (!what?.attr || ['href', 'title', 'alt', 'role', 'aria-label'].includes(what.attr));
const lost = new Set(['unknown', 'receipt_lost', 'running']);
const scopeKey = scope => JSON.stringify([scope.browserId, scope.sessionId, scope.taskId]);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failed = (code, message) => ({ ok: false, code, message });
const validAddress = input => {
  const url = URL.parse(input);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('INVALID_URL');
  return url.href;
};

export async function createBrowserUseHost({ stateDir, persist, call, openBrowserTransport, spendGuard, notify }) {
  const directory = path.join(stateDir, 'browser-use');
  if (persist) await mkdir(directory, { recursive: true });
  const receipts = createOperationStore({ stateDir: directory, persist });
  await receipts.load();
  const programs = createBrowserPrograms();
  const pages = new Map();

  async function drop(key) {
    const page = pages.get(key);
    if (!page) return;
    pages.delete(key);
    clearTimeout(page.timer);
    page.core.dispose();
    programs.clearSession(key);
    await page.port.close().catch(() => {});
  }

  async function getPage(browser, scope, params, signal, execute) {
    const key = scopeKey(scope);
    const previous = pages.get(key);
    let id = params.pageId ?? previous?.id;
    if (params.url !== undefined) {
      const address = validAddress(params.url);
      if (params.pageId) throw Error('Choose a URL or a task page.');
      if (!previous || previous.url !== address) {
        const opened = await call(browser, { ...scope, action: 'new_page', url: address, front: true, observe: false }, signal);
        id = opened.pageId;
      }
    }
    const inventory = await call(browser, { action: 'list_pages' }, signal);
    const owned = inventory.pages.filter(p => p.task?.sessionId === scope.sessionId && p.task.taskId === scope.taskId);
    const info = id ? owned.find(p => p.id === id) : owned.length === 1 ? owned[0] : undefined;
    if (!info || info.task.paused || info.task.takenOver) {
      await drop(key);
      throw Error('TAB_NOT_CONTROLLED: Open a URL with observe or wait for the user to release this task page.');
    }
    const observing = info.task.reobserve === true;
    if (execute && (observing || (previous?.id === info.id &&
        (previous.revision !== info.revision || previous.browser !== browser || previous.port.isClosed())))) {
      throw Error('OBSERVATION_REQUIRED: Observe the live task page after takeover, navigation or reconnect.');
    }
    if (!observing && previous?.id === info.id && previous.revision === info.revision && previous.browser === browser && !previous.port.isClosed()) {
      clearTimeout(previous.timer);
      return previous;
    }
    await drop(key);
    const target = { ...scope, pageId: info.id, tabId: info.tabId, revision: info.revision };
    const port = await openBrowserTransport({ ...target, observing });
    const page = { ...info, browser, port, target, key, observing, newBinding: true };
    page.core = bindBrowserPage({
      tabId: info.tabId, transport: port, readLiveFormState: () => true,
      authorize: op => {
        if (!page.run || page.run.done || page.run.signal?.aborted || page.run.blocked || (page.observing && op.op !== 'observe')) return false;
        if (['goto', 'reload', 'back', 'handleDialog'].includes(op.op)) return false;
        if (op.op === 'read') return readable(op.what);
        if (op.op === 'readAll') return Object.values(op.fields).every(field => readable(field.what));
        if (op.op === 'rows') return Object.values(op.fields ?? {}).every(spec => {
          const attr = /@([\w.:-]+)$/.exec(spec.trim())?.[1];
          return !attr || readable({ attr });
        });
        return true;
      },
      reviewTarget: (op, facts, signal) => review(page, op, facts, signal),
      beforePointerAction: ({ action, point }, signal) =>
        present(page, { action: action === 'hover' ? 'hover' : 'click', ...point, double: action === 'double_click' }, signal)
    });
    pages.set(key, page);
    return page;
  }

  async function present(page, visual, signal) {
    page.run.visual = true;
    await page.port.present({ phase: 'start', ...visual }, signal);
  }

  async function review(page, op, facts, signal) {
    const run = page.run;
    run.beforeLastAction = facts.priorStatus?.status;
    run.priorStatusTruncated = facts.priorStatus?.statusTruncated;
    if (facts.sensitive || !Number.isInteger(facts.backendNodeId)) {
      run.blocked = failed('SENSITIVE_TARGET', 'Leave credentials and sensitive inputs to the user.');
      return false;
    }
    const click = op.op === 'click' || op.op === 'dblclick';
    const activate = click || ['check', 'uncheck'].includes(op.op) ||
      (op.op === 'press' && /Enter|Space|^ $/i.test(op.key));
    const submitting = (activate && facts.submits && facts.formMethod !== 'get') ||
      (op.op === 'press' && /Enter/i.test(op.key));
    const guarded = submitting || (activate && (external.test(facts.name) || effect.test(facts.name)));
    if (guarded && op.op === 'dblclick') {
      run.blocked = failed('SINGLE_ACTION_REQUIRED', 'A protected action must be reviewed one click at a time.');
      return false;
    }
    if (guarded || run.confirmId) {
      const ref = digest([facts.backendNodeId, facts.sessionId, facts.name, facts.href, facts.role,
        facts.type, facts.submits, facts.formAction, facts.formMethod, op]);
      if (run.confirmId && (!run.approved || run.expected !== ref)) {
        run.blocked = failed('TARGET_CHANGED', 'The approved target changed. Observe the page before continuing.');
        return false;
      }
      const { confirmation } = await spendGuard.check(page.browser, {
        ...page.target, action: 'click', ref, spend: true, confirmId: run.confirmId,
      }, async () => ({ name: facts.name || op.op, ref, url: page.url }));
      if (confirmation) {
        confirmation.message = 'Ask the user to review this action. Resume only this operation with confirmId. Mori will require their approval in the extension.';
        run.blocked = { ...failed('CONFIRMATION_REQUIRED', confirmation.message), confirmation };
        run.waiting = structuredClone(op);
        run.expected = ref;
        await call(page.browser, { ...page.target, action: 'task_touch', waiting: true, waitMs: confirmation.expiresInSeconds * 1000 }, signal);
        notify(page.browser, page.id, 'confirmation');
        return false;
      }
    }
    if (!click && !['check', 'uncheck'].includes(op.op)) {
      await present(page, { action: op.op === 'selectOption' ? 'select' : op.op, x: facts.x, y: facts.y }, signal);
    }
    return true;
  }

  async function perform(browser, action, params, signal) {
    const scope = { browserId: browser.id, sessionId: params.sessionId, taskId: params.taskId || 'default' };
    if (!scope.sessionId) throw Error('MISSING_SESSION');
    const execute = action === 'browser_use_execute';
    const { operationId, code, timeout, confirmId } = params;
    if ((execute || operationId !== undefined) && (typeof operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(operationId))) {
      throw Error('INVALID_OPERATION_ID');
    }
    const existing = operationId && receipts.get(scope, operationId);
    const hash = digest([code, timeout, params.url, params.pageId]);
    if (execute && existing && !confirmId) {
      if (existing.planHash !== hash) throw Error('OPERATION_SCOPE_CONFLICT');
      return existing.result ?? failed('RECEIPT_LOST', 'Observe the page. Do not repeat this request.');
    }
    if (confirmId && (!execute || code !== undefined || params.url !== undefined || timeout !== undefined ||
        existing?.status !== 'confirmation_required' ||
        existing.result?.confirmation?.confirmId !== confirmId || !existing.waiting)) throw Error('INVALID_CONFIRM_ID');
    if (execute && !confirmId && (typeof code !== 'string' || !code.trim() || code.length > 200000)) throw Error('CODE_REQUIRED');
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1000 || timeout > 600000)) throw Error('INVALID_TIMEOUT');
    if (!execute && params.url && operationId) throw Error('A receipt lookup cannot open a tab.');
    const latest = receipts.latest(scope);
    if (confirmId && (existing !== latest || existing.binding !== pages.get(scopeKey(scope))?.port)) throw Error('INVALID_CONFIRM_ID');
    if (execute && latest && lost.has(latest.status) && !latest.reviewed) {
      return failed('OUTCOME_UNKNOWN', 'Inspect the page and the last receipt before continuing.');
    }
    const page = await getPage(browser, scope, params, signal, execute);
    const context = { signal, confirmId, visual: false, done: false };
    page.run = context;
    try {
      await call(browser, { ...scope, action: 'task_touch' }, signal);
      if (!execute) {
        const { result } = await page.core.runOp({ tabId: page.tabId, op: 'observe', mode: params.mode }, signal);
        if (!result.ok) return failed(result.error.code, result.error.message);
        if (page.observing) {
          await page.port.observed(signal);
          page.observing = false;
        }
        const record = operationId ? existing : latest;
        if (record && (!record.pageId || record.pageId === page.id)) record.reviewed = true;
        return {
          ok: true, pageId: page.id, revision: page.revision,
          ...(page.newBinding && { programState: 'empty' }), observation: result.value,
          ...(record && { receipt: { operationId: record.operationId, status: record.status,
            completedCount: record.completedCount, writes: record.result?.writes } }),
          ...(operationId && !record && { receipt: { operationId, status: 'not_found' } })
        };
      }
      if (existing && (existing.pageId !== page.id || existing.documentKey !== String(page.revision) || existing.binding !== page.port)) {
        throw Error('OPERATION_SCOPE_CONFLICT');
      }
      const record = existing || receipts.create(scope, operationId, { planHash: hash, pageId: page.id, documentKey: String(page.revision) });
      if (existing) receipts.update(record, { status: 'running' });
      await receipts.flush();
      const writes = confirmId ? existing.result.writes.slice(0, -1) : [];
      let unknown = false, partialRead = false, pendingRowPages = 0;
      let steps = [];
      const emptyState = page.newBinding;
      page.newBinding = false;
      const runOp = async (op, opSignal) => {
        if (context.blocked || unknown) throw Error('Stopped before another page operation.');
        if (op.op === 'waitFor') await present(page, { action: 'wait' }, opSignal);
        if (op.op === 'mouseWheel') await present(page, {
          action: 'wheel', x: op.x, y: op.y, dx: op.deltaX, dy: op.deltaY
        }, opSignal);
        let outcome;
        try {
          outcome = await page.core.runOp(op, opSignal);
          if (context.done) return outcome;
          const { step, error, value } = outcome.result;
          if (value?.truncated && ['readAll', 'observe', 'rows'].includes(op.op)) partialRead = true;
          // rows() pages automatically. Only the guest loop requests offsets.
          // A limit can stop that loop before the next page is consumed.
          if (op.op === 'rows' && outcome.result.ok) {
            if (op.offset > 0) pendingRowPages--;
            if (value.nextOffset !== undefined) pendingRowPages++;
          }
          if (changes.has(op.op)) {
            // Core cannot see a reply lost between the extension and the broker.
            // A disconnect after dispatch does not prove the input failed.
            unknown ||= !!error?.writeOutcomeUnknown || step?.outcome === 'uncertain' ||
              (!context.blocked && !outcome.result.ok && (page.port.isClosed() || opSignal?.aborted ||
                ['BROWSER_OPERATION_TIMEOUT', 'BROWSER_SESSION_POISONED', 'ABORTED'].includes(error?.code)));
            const status = context.blocked ? 'not_sent' : unknown ? 'unknown' : outcome.result.ok ? 'completed' : 'failed';
            writes.push({ op: op.op, status });
            receipts.update(record, { completedCount: writes.filter(w => w.status === 'completed').length });
          }
          return outcome;
        } finally {
          if (context.visual && !context.done) {
            context.visual = false;
            await page.port.present({ phase: 'end', verified: outcome?.result.ok === true }).catch(() => {});
          }
        }
      };
      let data;
      try {
        if (confirmId) {
          // The public ID requests a prompt. Only the trusted extension can approve.
          const prompt = await page.port.approve(record.result.confirmation.targetName, signal);
          context.approved = prompt?.approved === true;
          context.expected = record.expected;
          if (!context.approved) {
            context.blocked = failed('USER_DECLINED', 'The user declined or closed the approval window.');
            writes.push({ op: record.waiting.op, status: 'not_sent' });
            data = { ok: false, ops: record.result.ops };
          } else {
            const { result } = await runOp(record.waiting, signal);
            data = { ok: result.ok, value: result.value, failure: result.error, ops: record.result.ops };
          }
        } else {
          const report = await programs.run({ sessionId: page.key, input: { code, timeout }, signal, runOp });
          data = report.programmatic.data;
          steps = report.details.browserProgram.steps;
          unknown ||= !!report.details.browserProgram.unfinishedOps?.some(op => changes.has(op));
        }
      } catch (error) {
        receipts.update(record, { status: 'unknown', result: null, waiting: undefined, binding: undefined });
        await receipts.flush();
        notify(browser, page.id, 'unknown');
        throw error;
      }
      const status = unknown ? 'unknown' : context.waiting ? 'confirmation_required' :
        data.ok && !context.blocked && !signal?.aborted ? 'completed' : 'stopped';
      const warnings = programWarnings(data, steps, partialRead || pendingRowPages > 0);
      const sample = status === 'completed' && writes.some(write => write.status === 'completed')
        ? await page.core.readFeedback(signal).catch(() => undefined) : undefined;
      const result = {
        ok: status === 'completed', status, ...(warnings.length && { warnings }),
        ...(sample && { feedback: statusEvidence(context.beforeLastAction, sample, context.priorStatusTruncated) }),
        ...(emptyState && { initialProgramState: 'empty' }), pageId: page.id, revision: page.revision, operationId,
        ops: data.ops, writes, ...(status === 'completed' && { value: data.value, valueCut: data.valueCut }),
        ...(data.failure && { failure: data.failure }), ...context.blocked,
        ...(unknown && failed('OUTCOME_UNKNOWN', 'The action may have reached the page. Observe it and inspect the receipt. Do not replay.'))
      };
      receipts.update(record, { status, result, waiting: context.waiting,
        binding: context.waiting ? page.port : undefined, expected: context.waiting ? context.expected : undefined });
      if (confirmId) {
        await call(browser, { ...scope, action: 'task_touch', waiting: false }, signal).catch(() => {});
        notify(browser, page.id, 'clear');
      }
      await receipts.flush();
      if (unknown) notify(browser, page.id, 'unknown');
      if (signal?.aborted) notify(browser, page.id, 'stopped');
      return result;
    } finally {
      context.done = true;
      page.run = null;
      page.timer = setTimeout(() => { if (pages.get(page.key) === page) void drop(page.key); }, 10 * 60_000);
      page.timer.unref();
    }
  }

  return {
    perform,
    async cleanupScope(scope) {
      await drop(scopeKey(scope));
      await receipts.cleanupScope(scope);
    },
    async close() {
      programs.clear();
      await Promise.all([...pages.keys()].map(drop));
      await receipts.close();
    }
  };
}
