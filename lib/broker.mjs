import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { WebSocketServer, WebSocket } from 'ws';
import { stateDirectory } from './paths.mjs';
import { fileType } from './files.mjs';
import { createSpendGuard } from './spend-guard.mjs';
import { runBatch } from './batch.mjs';
import { sequenceSteps } from './sequence.mjs';
import { usesConditions, validateConditions } from './conditions.mjs';
import { createAgentSessions } from './agent-sessions.mjs';
import { createProgramHost } from './program.mjs';
import { bridgeRevision, compatiblePeer, compatibilityWarning } from './bridge-version.mjs';
import metadata from '../package.json' with { type: 'json' };

const equal = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const originAllowed = value => !value || /^(chrome-extension:\/\/[a-p]{32}|moz-extension:\/\/[a-f0-9-]+)$/.test(value);
const browserIdPattern = /^(chromium:[a-f0-9-]{36}|firefox:[a-f0-9-]{36}:[a-zA-Z0-9_-]{1,48}|camoufox:[a-zA-Z0-9_-]{1,48}:[a-zA-Z0-9_-]{1,48})$/;
const adapterNames = { chromium: 'Chromium', firefox: 'Firefox', camoufox: 'Camoufox' };
// Every rejection carries the stage that produced it, so a caller can tell a
// refusal before anything was sent from a failure that may already have
// happened. Errors without a stage stay "unknown" on purpose.
const staged = (error, stage) => { try { error.stage = stage; } catch { /* frozen error */ } return error; };
const PRE_DISPATCH_STAGE = 'host_before_dispatch';
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(body)); };
export const MANAGEMENT = new Set(['setPaused', 'reload_extension']);
const programActions = new Set(['observe', 'run', 'result']);
const pageActions = new Set(['snapshot', 'find', 'screenshot', 'click', 'fill', 'type', 'insert_text', 'clear', 'select', 'check', 'upload', 'hover', 'press', 'scroll', 'wheel', 'drag', 'wait', 'evaluate', 'eval', 'navigate', 'reload', 'focus', 'close_page', 'handle_dialog', 'download', 'download_url', 'select_text', 'check_state', 'clipboard_read', 'clipboard_write']);
const pageSummary = page => ({ id: page.id, title: page.title, url: page.url, revision: page.revision });

const SHOT_OPTIONS = ['raw', 'maxDimension', 'format', 'quality'];
const OBSERVE_ACTIONS = new Set(['open', 'new_page', 'navigate']);
function validateActionOptions(action, params) {
  const shot = action === 'screenshot';
  for (const key of SHOT_OPTIONS) {
    if (params[key] !== undefined && !shot) throw Error(`INVALID_SCREENSHOT_OPTION：${key} 只能用于 screenshot。`);
  }
  if (params.observe !== undefined) {
    if (!OBSERVE_ACTIONS.has(action)) throw Error('INVALID_OBSERVE_OPTION：observe 只能用于 open、new_page 或 navigate。');
    if (typeof params.observe !== 'boolean') throw Error('INVALID_OBSERVE_OPTION：observe 必须是布尔值。');
  }
  if (!shot) return;
  if (params.raw !== undefined && typeof params.raw !== 'boolean') throw Error('INVALID_SCREENSHOT_OPTION：raw 必须是布尔值。');
  if (params.maxDimension !== undefined && (!Number.isInteger(params.maxDimension) || params.maxDimension < 320 || params.maxDimension > 4096)) {
    throw Error('INVALID_SCREENSHOT_OPTION：maxDimension 必须是 320 到 4096 的整数。');
  }
  if (params.format !== undefined && !['png', 'jpeg'].includes(params.format)) throw Error('INVALID_SCREENSHOT_OPTION：format 只能是 png 或 jpeg。');
  if (params.quality !== undefined && (!Number.isInteger(params.quality) || params.quality < 20 || params.quality > 95)) {
    throw Error('INVALID_SCREENSHOT_OPTION：quality 必须是 20 到 95 的整数。');
  }
  if (params.raw === true && (params.format !== undefined || params.quality !== undefined || params.maxDimension !== undefined)) {
    throw Error('INVALID_SCREENSHOT_OPTION：raw:true 表示原始像素，不能同时指定 format、quality 或 maxDimension。');
  }
  if (params.format === 'png' && params.quality !== undefined) throw Error('INVALID_SCREENSHOT_OPTION：quality 只对 format:"jpeg" 有效。');
  if (params.fullPage === true && (params.format !== undefined || params.quality !== undefined || params.maxDimension !== undefined || params.raw !== undefined)) {
    throw Error('INVALID_SCREENSHOT_OPTION：fullPage 保持未限量的整页原图语义，不能同时指定 format、quality、maxDimension 或 raw。');
  }
  const destination = params.saveTo || params.saveAs;
  if (destination && (params.format !== undefined || params.quality !== undefined || params.maxDimension !== undefined || params.raw !== undefined)) {
    throw Error('INVALID_SCREENSHOT_OPTION：saveTo 保存原始无损 PNG，不能同时指定 format、quality、maxDimension 或 raw。');
  }
  if (destination && path.extname(String(destination)).toLowerCase() !== '.png') {
    throw Error('INVALID_SCREENSHOT_OPTION：saveTo 保存的是原始无损 PNG，文件名必须以 .png 结尾。');
  }
}

export async function createBroker({ stateDir = stateDirectory(), port = 0, persist = true, warmSessions = true } = {}) {
  await fs.mkdir(stateDir, { recursive: true });
  let lock;
  if (persist) {
    const lockFile = path.join(stateDir, 'broker.lock');
    try { lock = await fs.open(lockFile, 'wx'); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(await fs.readFile(lockFile, 'utf8'));
      let alive = false; try { process.kill(pid, 0); alive = true; } catch (err) { alive = err.code === 'EPERM'; }
      if (alive) throw Error('浏览器服务已在运行，或正在启动。');
      await fs.unlink(lockFile); lock = await fs.open(lockFile, 'wx');
    }
    await lock.writeFile(String(process.pid)); await lock.close();
  }
  const token = crypto.randomBytes(32).toString('hex');
  const browsers = new Map(), pending = new Map(), queues = new Map(), clients = new Set();
  const spendGuard = createSpendGuard();
  const program = createProgramHost({ stateDir, persist });
  let browserUse;
  let closing = false;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  const send = (ws, value) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value)); };
  const taskScopes = new Map(), activeActions = new Map();
  const abortBrowserWork = browserId => {
    for (const op of activeActions.values()) if (op.browserId === browserId) op.controller.abort();
  };
  const taskKey = (id, params) => JSON.stringify([id, params.sessionId, params.taskId || 'default']);
  // The task's current page, shared by every entry (external MCP and the
  // native sidebar reach the same host). An explicit target always wins.
  // Without one only this binding or a browser with a single page decides the
  // target, so an ambiguous browser never gets a silent pick, a closed page
  // never falls back to another one and another task's page is never borrowed.
  const pageBindings = new Map();
  const forgetBindings = (browserId, key) => {
    if (key !== undefined) { pageBindings.delete(key); return; }
    for (const [k, value] of pageBindings) if (value.browserId === browserId) pageBindings.delete(k);
  };
  const stopActions = (sessionId, key) => {
    for (const op of activeActions.values()) {
      if (op.sessionId === sessionId && (!key || op.key === key)) op.controller.abort();
    }
  };
  const sessions = createAgentSessions({ stateDir, warmSessions, emit(event) {
    for (const peer of wss.clients) {
      if (peer.subscriptions?.has(event.sessionId)) send(peer, { event });
    }
  } });
  function call(b, args, signal, feedback) {
    return new Promise((resolve, reject) => {
      if (b.ws.readyState !== WebSocket.OPEN) return reject(staged(Error('浏览器已断开，请重新 browsers/list_pages。'), PRE_DISPATCH_STAGE));
      const id = crypto.randomUUID();
      let sent = false;
      const clean = () => { clearTimeout(timer); pending.delete(id); signal?.removeEventListener('abort', abort); };
      const fail = e => { clean(); reject(e); };
      const abort = () => {
        if (sent) send(b.ws, { type: 'cancel', id });
        fail(staged(Error('操作已取消；已经发生的修改不会撤销，请核对页面后继续。'), sent ? 'after_dispatch' : PRE_DISPATCH_STAGE));
      };
      const budget = /download/.test(args.action) ? 315000 : ['new_page','open','navigate','reload'].includes(args.action) ? 60000 : 20000;
      const control = b.state?.features?.concurrentControls === 1 && ['list_pages', 'tabs', 'task_pause'].includes(args.action);
      const timer = setTimeout(() => {
        send(b.ws, { type: 'cancel', id });
        const message = control
          ? 'ADAPTER_UNRESPONSIVE：扩展没有响应。请检查浏览器是否暂停、冻结或有弹窗，在扩展中重新连接并核对任务状态，禁止自动重放。'
          : '浏览器操作超时；动作可能已发生，请重新读取页面，禁止盲目重放。';
        fail(staged(Error(message), 'after_dispatch'));
      }, control ? 6500 : Math.min(630000, Math.max(budget, Number(args.timeout || 0) + 15000)));
      pending.set(id, { ws: b.ws, browserId: b.id, resolve: v => { clean(); resolve(v); }, reject: fail });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) return abort();
      const wanted = feedback?.adaptiveFeedback || feedback?.sequence || feedback?.program;
      send(b.ws, { type: 'request', id, args, ...(wanted && { batchFeedback: {
        defer: feedback.deferFeedback === true,
        ...(feedback.sequence && { sequence: true }),
        ...(Array.isArray(feedback.expectedModalState) && { expectedModalState: feedback.expectedModalState }),
        ...(feedback.continuousClick && { continuousClick: true }),
        ...(feedback.program && { program: true }),
      } }) });
      sent = true;
    });
  }
  // Trusted host modules only. This is deliberately outside perform() and the HTTP protocol.
  async function openBrowserTransport(scope, signal) {
    const browser = browsers.get(scope.browserId);
    const bound = sessions.get(scope.sessionId)?.browserId;
    if (!browser || (bound && bound !== browser.id) || sessions.isReserved(scope.sessionId) ||
        browser.state?.paused || !compatiblePeer(metadata.version, browser.state)) {
      throw Error('BROWSER_CONTROL_DISABLED');
    }
    const { openChromiumTransport } = await import('./browser-use/chromium-transport.mjs');
    return openChromiumTransport(browser, scope, signal);
  }
  async function connected() { return [...browsers.values()].filter(b => b.ws.readyState === WebSocket.OPEN); }
  const versions = b => ({
    hostVersion: metadata.version, extensionVersion: b.state?.version,
    ...(!compatiblePeer(metadata.version, b.state) && { compatibilityWarning }),
  });
  const publicBrowser = b => ({ ...versions(b), id: b.id, adapter: b.adapter, name: b.name, identity: b.state?.identity || 'default', paused: Boolean(b.state?.paused), capabilities: b.capabilities || b.state?.capabilities,
    ...(b.state?.settings && { settings: b.state.settings }), ...(b.state?.features && { features: b.state.features }) });
  const inventory = () => ({ type: 'inventory', browsers: [...browsers.values()].filter(b => b.ws.readyState === WebSocket.OPEN).map(publicBrowser) });
  const publishInventory = () => { const state = inventory(); for (const ws of clients) send(ws, state); };
  async function serial(id, fn, signal) {
    const old = queues.get(id) || Promise.resolve();
    const next = old.catch(() => {}).then(() => { if (signal?.aborted) throw staged(Error('排队的操作已取消。'), PRE_DISPATCH_STAGE); return fn(); });
    queues.set(id, next);
    try { return await next; } finally { if (queues.get(id) === next) queues.delete(id); }
  }
  async function perform(body, signal) {
    const received = performance.now();
    const { action, browserId: requested, ...params } = body;
    validateActionOptions(action, params);
    const bound = sessions.get(params.sessionId)?.browserId;
    const browserId = requested || bound;
    if (!action || typeof action !== 'string') throw staged(Error('缺少 action。'), PRE_DISPATCH_STAGE);
    if (sessions.isReserved(params.sessionId) && action !== 'browsers' && action !== 'status') throw staged(Error('预热会话尚未启用。'), PRE_DISPATCH_STAGE);
    const all = await connected();
    if (action === 'browsers') return { browsers: all.map(publicBrowser) };
    if (bound && requested && bound !== requested) throw staged(Error('会话已关联其他浏览器身份。'), PRE_DISPATCH_STAGE);
    if (action === 'status' && !browserId) return { service: 'emao-browser', protocolVersion: 1, browsers: all.map(publicBrowser) };
    let b = browserId ? all.find(b => b.id === browserId) : all.length === 1 ? all[0] : undefined;
    if (!b && !browserId && action === 'browser_use_observe') {
      return {
        ok: false, code: all.length ? 'CHOOSE_BROWSER' : 'NO_BROWSER',
        browsers: all.map(browser => ({
          browserId: browser.id, adapter: browser.adapter, name: browser.name,
          available: browser.state?.features?.browserUse === 1 && !browser.state?.paused
        }))
      };
    }
    if (!b) throw staged(Error(browserId ? `浏览器 ${browserId} 未连接。请重新 browsers。` : all.length ? '有多个浏览器，请先 browsers 并指定 browserId。' : '没有浏览器连接。请加载独立浏览器扩展或启动新的 Camoufox。'), PRE_DISPATCH_STAGE);
    if (action === 'bind') return publicBrowser(b);
    const key = taskKey(b.id, params);
    if (action === 'task_pause') {
      if (typeof params.paused !== 'boolean') throw staged(Error('task_pause 需要明确指定 paused。'), PRE_DISPATCH_STAGE);
      if (params.paused) stopActions(params.sessionId, key);
    }
    // New Chromium adapters can inspect tabs and take over a task without
    // sharing mutable action state. Keep all writes and older adapters serial.
    if (b.adapter === 'chromium' && b.state?.features?.concurrentControls === 1 &&
        ['list_pages', 'tabs', 'task_pause'].includes(action)) {
      return { ...await call(b, { action, ...params }, signal), browserId: b.id };
    }
    if (action === 'setPaused') {
      // A pause must never queue behind the work it is meant to stop.
      if (params.paused !== false) abortBrowserWork(b.id);
      return { ...await execute(b, { action, ...params }, signal), browserId: b.id };
    }
    const controller = new AbortController();
    if (!action.startsWith('task_') && !MANAGEMENT.has(action)) {
      activeActions.set(controller, { key, sessionId: params.sessionId, browserId: b.id, controller });
      signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    }
    // Whether this action works on one page, computed before the target is
    // pinned so the task's current page can be remembered afterwards.
    const firstStep = action === 'batch' ? params.steps?.[0] : undefined;
    const pageScoped = pageActions.has(action) || programActions.has(action) || action === 'sequence' || action === 'open' && params.newTab === false ||
      firstStep && !firstStep.pageId && (pageActions.has(firstStep.action) || firstStep.action === 'open' && firstStep.newTab === false);
    const outcome = await serial(b.id, async () => {
      const queued = performance.now() - received;
      if (action === 'browser_use_observe' || action === 'browser_use_execute') {
        if (b.adapter !== 'chromium' || b.state?.features?.browserUse !== 1 || b.state.features.browserTransport !== 1) {
          throw Error('UNSUPPORTED_TRANSPORT: Browser Use needs a compatible Mori Chromium extension.');
        }
        if (!compatiblePeer(metadata.version, b.state) || b.state.paused) throw Error('BROWSER_CONTROL_DISABLED');
        browserUse ??= import('./browser-use/host.mjs').then(({ createBrowserUseHost }) => createBrowserUseHost({
          stateDir, persist, call, openBrowserTransport, spendGuard,
          notify: (browser, pageId, status) => send(browser.ws, { type: 'visual_status', pageId, status })
        }));
        const result = await (await browserUse).perform(b, action, params, signal);
        if (result.pageId) {
          const scope = { browserId: b.id, sessionId: params.sessionId, taskId: params.taskId || 'default' };
          taskScopes.set(JSON.stringify(scope), { ...scope, last: Date.now() });
          pageBindings.set(key, { browserId: b.id, pageId: result.pageId, at: Date.now() });
        }
        return { ...result, browserId: b.id };
      }
      const conditional = b.adapter === 'chromium' && b.state?.features?.localConditions === 1;
      let routing;
      const first = action === 'batch' ? params.steps?.[0] : undefined;
      const needsPage = pageActions.has(action) || programActions.has(action) || action === 'sequence' || action === 'open' && params.newTab === false ||
        first && !first.pageId && (pageActions.has(first.action) || first.action === 'open' && first.newTab === false);
      if (b.state?.features?.implicitTargets === 1 && ((!params.pageId && needsPage) || action === 'sequence' && params.revision === undefined)) {
        // Read the live tabs inside the same browser queue. The target is pinned
        // before spend inspection or any step can mutate it, even if focus changes.
        const live = await call(b, { action: 'list_pages' }, signal);
        if (!Array.isArray(live.pages)) throw Error('无法取得当前浏览器的标签页。');
        const bound = pageBindings.get(key)?.pageId;
        let page, pageSource;
        if (params.pageId) {
          page = live.pages.find(item => item.id === params.pageId);
          if (!page) throw staged(Error(`STALE_TARGET：页面 ${params.pageId} 已关闭或已失效，请重新 list_pages。`), PRE_DISPATCH_STAGE);
          pageSource = 'explicit';
        } else if (bound) {
          if (!pageBindings.get(key)?.closed) page = live.pages.find(item => item.id === bound);
          if (!page) {
            // Retain the stale binding. A retry must never slide to the last unrelated tab.
            throw staged(Error(`EXPLICIT_TARGET_REQUIRED：当前任务页 ${bound} 已关闭或已失效，请重新 list_pages 并指定 pageId，不要沿用旧页面。`), PRE_DISPATCH_STAGE);
          }
          pageSource = 'task';
        } else if (live.pages.length === 1) {
          page = live.pages[0];
          pageSource = 'single';
        } else if (action === 'result') {
          // A receipt lookup reads the journal and needs no page; it only adds
          // an observation when a page can be named without guessing.
          pageSource = 'none';
        } else {
          throw staged(Error(live.pages.length
            ? `EXPLICIT_TARGET_REQUIRED：有 ${live.pages.length} 个标签页且当前任务没有绑定页面，请先 open 或用 list_pages 选择并指定 pageId。`
            : 'EXPLICIT_TARGET_REQUIRED：当前浏览器没有可操作的标签页，请先 open。'), PRE_DISPATCH_STAGE);
        }
        if (page) {
          params.pageId = page.id;
          // A program binds to its own observation revision; only atomic actions
          // inherit the live navigation revision here.
          if (params.revision === undefined && Number.isInteger(page.revision) && !programActions.has(action)) params.revision = page.revision;
          routing = { currentPageId: page.id, pageSource, activePageId: live.activePageId, pages: live.pages.map(pageSummary) };
        }
      }
      const withRouting = result => routing ? { ...result, ...routing } : result;
      if (programActions.has(action)) {
        const scope = { browserId: b.id, sessionId: params.sessionId, taskId: params.taskId || 'default' };
        const notify = status => { if (params.pageId && typeof status === 'string') send(b.ws, { type: 'visual_status', pageId: params.pageId, status }); };
        const result = await program.perform({ action, browser: b, params, signal, execute, notify });
        return withRouting({ ...result, browserId: b.id });
      }
      if (action === 'batch' || action === 'sequence') {
        const sequence = action === 'sequence';
        if (sequence) {
          if (params.steps !== undefined || params.guard !== undefined || params.condition !== undefined) throw Error('INVALID_SEQUENCE：使用 operations 指定步骤。');
          if (b.state?.features?.sequences !== 1) throw Error('UNSUPPORTED_SEQUENCE：此浏览器请使用原 batch。');
          params.steps = sequenceSteps(params);
        }
        if (params.guard !== undefined || params.condition !== undefined) throw Error('INVALID_CONDITION：批次条件必须明确写在各个步骤中。');
        const checked = Array.isArray(params.steps) && params.steps.some(step => step?.guard !== undefined || step?.action === 'check_state');
        if (Array.isArray(params.steps)) for (const step of params.steps) {
          const sequenceVerify = sequence && step?.action === 'check_state' && b.state?.features?.sequenceVerify === 1;
          if (usesConditions(step) && !conditional && !sequenceVerify) throw Error('UNSUPPORTED_CONDITION：浏览器尚不支持局部核验。');
          if (step.action === 'upload' && b.adapter !== 'chromium' && step.mode !== undefined && step.mode !== 'input') throw Error(`${adapterNames[b.adapter]} 上传仅支持 input 模式。`);
          validateConditions(step, { inBatch: true });
          if (checked && !sequence && (!usesConditions(step) || step.pageId !== undefined || step.revision !== undefined || step.confirmId !== undefined)) throw Error('INVALID_CONDITION：核验批次仅支持同页的明确条件动作。');
        }
        if (checked && (!params.pageId || !Number.isInteger(params.revision))) throw Error('INVALID_CONDITION：核验批次需要明确 pageId 和 revision。');
        const adaptiveFeedback = b.state?.features?.batchFeedback === 1;
        const bounded = checked ? AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30000)]) : signal;
        try {
          const result = await runBatch({ ...params, action: 'batch' }, (step, stepSignal, feedback) => execute(b, step, stepSignal, feedback), bounded, { adaptiveFeedback, sequence });
          return withRouting({ ...result, browserId: b.id });
        } catch (error) {
          if (checked && error.partial) return withRouting({ ...error.partial, browserId: b.id, uncertain: { index: error.partial.completed.length, reason: 'cancelled_or_deadline' }, next: '请核对可能已派发的步骤，再决定是否继续。' });
          throw error;
        }
      }
      if (validateConditions({ action, ...params }) && !conditional) throw Error('UNSUPPORTED_CONDITION：浏览器尚不支持局部核验。');
      // The host records a plan-ready observation below. Avoid an additional
      // adapter snapshot even on the default navigation path.
      const navigation = OBSERVE_ACTIONS.has(action);
      let result = await execute(b, { action, ...params, ...(navigation && { observe: false }) }, signal);
      // observe:false means no read is published for this navigation. The
      // adapter skips the read itself; an older one that still attaches one
      // must not have it reach the caller either.
      if (navigation && params.observe === false && result && typeof result === 'object') {
        result = { ...result, observation: null, observationSkipped: true };
      }
      // Opening or navigating a page is where a model would otherwise spend a
      // whole turn on a first read. Attach the current observation and record
      // it for this task, so the next call can be a plan instead of a lookup.
      // This only applies to a top-level open; a batched step keeps its lean
      // result, and observe:false opts out.
      if (navigation && params.observe !== false && typeof result?.pageId === 'string' && result.pageId) {
        delete result.observationSkipped;
        if (result.observationError) return withRouting(result);
        try {
          const observation = await program.perform({ action: 'observe', browser: b, signal, execute,
            params: { sessionId: params.sessionId, taskId: params.taskId, clientName: params.clientName, pageId: result.pageId, baseline: 'none', viewport: true, limit: 60 } });
          result.observation = observation;
        } catch (error) {
          result.observation = null;
          result.observationError = String(error?.message ?? error).slice(0, 200);
        }
      }
      return withRouting(params.diagnostics === true ? { ...result, timing: { ...result.timing, queueMs: queued, brokerTotalMs: performance.now() - received } } : result);
    }, signal).finally(() => activeActions.delete(controller));
    // Only a finished action moves the task's current page.
    if (action === 'close_page') {
      const current = pageBindings.get(key);
      if (current && current.pageId === params.pageId) current.closed = true;
    }
    else if (action === 'task_end' || action === 'task_cleanup') pageBindings.delete(key);
    else if (pageScoped || action === 'open' || action === 'new_page') {
      const id = action === 'open' || action === 'new_page' ? outcome?.pageId : params.pageId ?? outcome?.pageId;
      if (typeof id === 'string' && id) pageBindings.set(key, { browserId: b.id, pageId: id, at: Date.now() });
    }
    // A page this task just opened is its current page from now on, so the next
    // call does not have to look for it again.
    if ((action === 'open' || action === 'new_page' || action === 'navigate') && typeof outcome?.pageId === 'string' && outcome.pageId) {
      const hint = outcome.observation
        ? '该页面已绑定为当前任务页，并附带当前观察；可以直接 run（同一 operationId 幂等），不必再 observe 或 list_pages。'
        : '该页面已绑定为当前任务页；后续 snapshot/observe/click 可省略 pageId。';
      return { ...outcome, currentPageId: outcome.pageId, next: outcome.next ?? hint };
    }
    return outcome;
  }
  async function execute(b, { action, ...params }, signal, feedback) {
      const started = performance.now();
      const scope = { browserId: b.id, sessionId: params.sessionId, taskId: params.taskId || 'default' };
      const key = JSON.stringify(scope);
      let args = { action, ...params };
      // Everything up to the adapter call is a refusal before dispatch.
      try {
        signal?.throwIfAborted();
        validateActionOptions(action, params);
        validateConditions({ action, ...params }, { allowFrame: feedback?.program === true && b.state?.features?.frameConditions === 1 });
        if (!feedback?.program && pageActions.has(action)) args = program.bindActionRefs(scope, args);
        if (params.sessionId && !['status', 'list_pages', 'tabs', 'task_touch', 'task_cleanup'].includes(action)) {
          taskScopes.set(key, { ...scope, last: Date.now() });
        }
        if (action === 'click') {
          const { click, confirmation } = await spendGuard.check(b, args, target => call(b, target, signal), { sequence: feedback?.sequence === true });
          if (confirmation) {
            if (params.overlay !== false) send(b.ws, { type: 'visual_status', pageId: params.pageId });
            if (params.sessionId && b.capabilities?.includes('task_touch')) {
              await call(b, { ...scope, action: 'task_touch', waiting: true, waitMs: confirmation.expiresInSeconds * 1000 }, signal);
            }
            return { ...confirmation, browserId: b.id };
          }
          args = click;
        }
        // An explicit destination means the caller wants the file: capture the
        // original lossless PNG for it and keep the image out of the answer.
        if (action === 'screenshot') {
          if (b.adapter !== 'chromium' && (params.ref || params.name || params.selector || params.role ||
              params.maxDimension !== undefined || params.format === 'jpeg' || params.quality !== undefined)) {
            throw Error('UNSUPPORTED_SCREENSHOT_OPTION：此浏览器支持视口或整页 PNG，不能指定元素或压缩参数。');
          }
          if (params.saveTo || params.saveAs) args = { ...args, raw: true };
        }
        if (action === 'upload') {
          const chromium = b.adapter === 'chromium';
          if (!chromium && params.mode !== undefined && params.mode !== 'input') {
            throw Error(`${adapterNames[b.adapter]} 上传仅支持 input 模式。cdp 和 drop 仅用于 Chromium。`);
          }
          const files = (params.files || []).map(f => path.resolve(f));
          let total = 0;
          for (const file of files) { const stat = await fs.stat(file); if (!stat.isFile()) throw Error('上传目标不是文件。'); total += stat.size; }
          if (params.mode !== 'cdp' && total > 16 * 1024 * 1024) throw Error(`单次内容上传超过 16 MiB，请分批${chromium ? '或使用 cdp' : ''}。`);
          if (chromium) {
            args.paths = files;
            args.files = params.mode === 'cdp' ? files : await Promise.all(files.map(async f => ({ name: path.basename(f), type: fileType(f), data: (await fs.readFile(f)).toString('base64') })));
          } else {
            args.filesData = await Promise.all(files.map(async f => ({ name: path.basename(f), localPath: f, mimeType: fileType(f), data: (await fs.readFile(f)).toString('base64') })));
            delete args.files;
          }
        }
      } catch (error) {
        if (!error?.stage) staged(error, PRE_DISPATCH_STAGE);
        throw error;
      }
      const beforeCall = performance.now();
      let result = await call(b, args, signal, feedback);
      if (params.diagnostics === true) result = { ...result, timing: { ...result.timing, preparationMs: beforeCall - started, adapterRoundTripMs: performance.now() - beforeCall } };
      // Only compact feedback attached to a write uses defaults. An explicit
      // snapshot, including compact snapshots, keeps its original schema.
      const feedbackPage = result?.observation;
      if (feedbackPage?.outputMode === 'compact' && Array.isArray(feedbackPage.controls)) {
        feedbackPage.visibleByDefault = true;
        for (const control of feedbackPage.controls) {
          if (control.states?.visible === true) {
            delete control.states.visible;
            if (!Object.keys(control.states).length) delete control.states;
          }
          for (const item of control.context ?? []) if (item.name === '') delete item.name;
        }
      }
      // From here on the adapter has already acted.
      try {
        if (action === 'task_end' || action === 'task_cleanup') {
          taskScopes.delete(key);
          await program.cleanupScope(scope);
          if (browserUse) await (await browserUse).cleanupScope(scope);
        }
        const destination = params.saveTo || params.saveAs;
        if (action === 'screenshot' && (result.data || result.image)) {
          const extension = result.mimeType === 'image/jpeg' ? '.jpg' : '.png';
          const file = destination ? path.resolve(destination) : path.join(stateDir, 'screenshots', `${Date.now()}-${crypto.randomUUID().slice(0, 8)}${extension}`);
          const { data, image, ...metadata } = result;
          const content = Buffer.from(data || image, 'base64');
          try {
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(file, content, { flag: 'wx' });
          } catch (error) {
            const hint = error.code === 'EEXIST' ? '文件已存在，请换用新文件名。'
              : ['EACCES', 'EPERM', 'ERR_ACCESS_DENIED', 'EROFS'].includes(error.code) ? '请改用有写入权限的目录。' : '请检查目标目录和剩余空间。';
            throw Error(`SCREENSHOT_SAVE_FAILED (${error.code || 'IO_ERROR'})：截图保存失败。${hint}`, { cause: error });
          }
          result = { ...metadata, file, imageBytes: content.length, base64Length: (data || image).length, ...(destination && { saved: true }) };
        }
        if (['download', 'download_url'].includes(action) && result.filename && destination) {
          const target = path.resolve(destination); await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.copyFile(result.filename, target, 1); result = { ...result, savedAs: target };
        }
      } catch (error) {
        if (!error?.stage) staged(error, 'after_dispatch');
        throw error;
      }
      return { ...result, ...(action === 'status' && versions(b)), browserId: b.id };
  }
  // Run cleanup inside the identity queue. A long upload or a batched action
  // must finish before the extension can reclaim any of its tabs.
  async function sweep(b) {
    if (!b.capabilities?.includes('task_cleanup') || b.state?.paused) return;
    await serial(b.id, async () => {
      for (const [key, scope] of taskScopes) {
        if (scope.browserId !== b.id) continue;
        if (sessions.get(scope.sessionId)?.running) {
          await call(b, { action: 'task_touch', sessionId: scope.sessionId, taskId: scope.taskId });
          scope.last = Date.now();
        } else if (Date.now() - scope.last > 900000) {
          taskScopes.delete(key);
          forgetBindings(b.id, taskKey(b.id, scope));
        }
      }
      await call(b, { action: 'task_cleanup', idleOnly: true });
    });
  }
  const cleanup = setInterval(() => {
    const attached = new Set([...wss.clients].flatMap(ws => [...(ws.subscriptions || [])]));
    void sessions.releaseIdle(attached).catch(() => {});
    for (const b of browsers.values()) if (!queues.has(b.id)) void sweep(b).catch(() => {});
  }, 60000);
  cleanup.unref();

  async function agentRequest(ws, method, params) {
    if (method === 'pages') {
      const result = await perform({ action: 'list_pages', browserId: params.browserId });
      for (const page of result.pages) page.sessions = sessions.associated(result.browserId, page);
      return { ...result, sharedObservation: result.features?.sharedObservation === 1,
        browserPrograms: result.features?.browserUse === 1 && process.env.MORI_BROWSER_TOOLS !== 'legacy' };
    }
    if (method === 'share_page') {
      const { browserId, pageId, revision } = params;
      const b = (await connected()).find(browser => browser.id === browserId);
      if (!b || b.state?.features?.sharedObservation !== 1) return null;
      if (typeof pageId !== 'string' || !Number.isInteger(revision)) throw Error('分享页面需要明确的 pageId 和 revision。');
      const result = await perform({ action: 'snapshot', browserId, pageId, revision,
        compact: true, maxText: 12000, limit: 100, sharedContext: true, overlay: false });
      const { title, url, text, controls, pagination, truncated } = result;
      return { pageId: result.pageId, revision: result.revision, title, url, text, controls, pagination, truncated };
    }
    if (method === 'task') {
      const { action, sessionId, taskId, pageId, paused, browserId } = params;
      if (!sessionId || !browserId || !['task_keep', 'task_pause', 'task_cleanup'].includes(action)) throw Error('无效任务操作。');
      return perform({ action, browserId, sessionId, taskId, pageId, paused });
    }
    if (ws.extension && params.mcpServers !== undefined) throw Error('扩展无法配置本机命令。');
    if (method === 'warm') {
      if (!ws.extension || typeof params.browserId !== 'string' || !browsers.has(params.browserId)) throw Error('浏览器身份尚未连接。');
      return sessions.request('warm', params);
    }
    if (method === 'detach') {
      ws.subscriptions.delete(params.sessionId);
      if (![...wss.clients].some(peer => peer.subscriptions?.has(params.sessionId))) await sessions.releaseDraft(params.sessionId);
      return {};
    }
    if (!['agents', 'sessions', 'new', 'join', 'organize', 'preview'].includes(method) && !ws.subscriptions.has(params.sessionId)) {
      throw Error('请先连接此会话。');
    }
    if (method === 'cancel') stopActions(params.sessionId);
    const result = await sessions.request(method, params);
    if (method === 'new' || method === 'join') {
      if (ws.extension) ws.subscriptions.clear();
      ws.subscriptions.add(result.sessionId);
    }
    return result;
  }
  const server = http.createServer(async (req, res) => {
    if (!equal(req.headers.authorization, `Bearer ${token}`) || !originAllowed(req.headers.origin)) return json(res, 403, { ok: false, error: '连接未授权。' });
    if (req.url === '/health' && req.method === 'GET') return json(res, 200, { service: 'emao-browser', protocolVersion: 1, version: metadata.version, bridgeRevision, pid: process.pid, agentProtocol: 1, features: ['client-autoconnect'], clients: clients.size, pendingRequests: pending.size, busy: sessions.busy() || queues.size > 0 });
    if (req.url === '/shutdown' && req.method === 'POST') { json(res, 200, { ok: true }); setTimeout(() => close(), 50); return; }
    if (req.url !== '/api/browser' || req.method !== 'POST') return json(res, 404, { ok: false, error: '未知接口。' });
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      const chunks = []; let bytes = 0;
      for await (const chunk of req) { bytes += chunk.length; if (bytes > 24 * 1024 * 1024) throw Error('请求超过 24 MiB。'); chunks.push(chunk); }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result = await perform(body, controller.signal); if (!res.destroyed) json(res, 200, { ok: true, result });
    } catch (e) { if (!res.destroyed) json(res, 400, { ok: false, error: e.message, code: e.code }); }
  });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!['/ws/browser','/ws/client','/ws/agent'].includes(url.pathname) || !equal(url.searchParams.get('token'), token) || !originAllowed(req.headers.origin)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, ws => { ws.role = url.pathname.slice(4); ws.extension = !!req.headers.origin; ws.origin = req.headers.origin; wss.emit('connection', ws); });
  });
  let browserRegistrations = 0, browserDisconnects = 0;
  wss.on('connection', ws => {
    if (ws.role === 'agent') {
      ws.subscriptions = new Set();
      ws.on('error', () => {});
      ws.on('message', raw => {
        let m;
        try { m = JSON.parse(raw.toString()); } catch { ws.close(1008, 'Invalid message'); return; }
        if (!m || typeof m.id !== 'string' || typeof m.method !== 'string') { ws.close(1008, 'Invalid request'); return; }
        agentRequest(ws, m.method, m.params ?? {}).then(
          result => send(ws, { id: m.id, result }),
          error => send(ws, { id: m.id, error: error.message }),
        );
      });
      return;
    }
    if (ws.role === 'client') {
      clients.add(ws); send(ws, inventory());
      ws.on('message', raw => {
        try { const m = JSON.parse(raw.toString()); if (m.type === 'ping') send(ws, { type: 'pong' }); }
        catch { ws.close(1008, 'Invalid message'); }
      });
      ws.on('close', () => clients.delete(ws)); ws.on('error', () => {}); return;
    }
    let browser;
    const helloTimer = setTimeout(() => ws.close(1008, 'Missing hello'), 5000);
    ws.on('message', raw => {
      try {
        const m = JSON.parse(raw.toString());
        if (m.type === 'hello' && !browser) {
          if (typeof m.browserId !== 'string' || !browserIdPattern.test(m.browserId) || browsers.has(m.browserId)) return ws.close(1008, 'Invalid or duplicate browser');
          const adapter = m.browserId.split(':', 1)[0];
          clearTimeout(helloTimer); browser = { id: m.browserId, adapter, name: String(m.name || adapterNames[adapter]).slice(0, 100), ws, state: m.state, capabilities: m.capabilities };
          browsers.set(browser.id, browser); browserRegistrations++; forgetBindings(browser.id); send(ws, { type: 'ready', version: metadata.version, bridgeRevision }); publishInventory();
          if (m.preheat) void sessions.request('warm', { browserId: browser.id, agentId: m.defaultAgent, disabledAgents: m.disabledAgents, defaultsByAgent: m.defaultsByAgent ?? m.defaults }).catch(() => {});
        } else if (m.type === 'preheat' && browser) {
          void sessions.request('warm', { browserId: browser.id, agentId: m.defaultAgent, disabledAgents: m.disabledAgents, defaultsByAgent: m.defaultsByAgent ?? m.defaults, refresh: true }).catch(() => {});
        } else if (m.type === 'result' && browser) {
          const p = pending.get(m.id);
          if (p?.ws !== ws) return;
          if (m.ok) p.resolve(m.result);
          else p.reject(staged(Error(m.error), m.stage === 'before_dispatch' || m.stage === 'after_dispatch' ? m.stage : undefined));
        }
        else if (m.type === 'state' && browser) { browser.state = m.state; if(typeof m.state?.displayName==='string')browser.name=m.state.displayName.slice(0,100); publishInventory(); }
        else if (m.type === 'ping') send(ws, { type: 'pong' });
      } catch { ws.close(1008, 'Invalid message'); }
    });
    ws.on('close', () => { clearTimeout(helloTimer); if (browser && browsers.get(browser.id) === browser) { browsers.delete(browser.id); browserDisconnects++; forgetBindings(browser.id); void sessions.forgetBrowser(browser.id).catch(() => {}); publishInventory(); } for (const p of [...pending.values()]) if (p.ws === ws) p.reject(staged(Error('浏览器连接中断；动作可能已发生，请重新读取状态。'), 'after_dispatch')); });
    ws.on('error', () => {});
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const connection = { port: server.address().port, token, pid: process.pid, protocolVersion: 1 };
  if (persist) {
    const temp = path.join(stateDir, `endpoint-${process.pid}.tmp`); await fs.writeFile(temp, JSON.stringify(connection), { mode: 0o600 }); await fs.rename(temp, path.join(stateDir, 'endpoint.json'));
  }
  async function close() {
    if (closing) return; closing = true;
    spendGuard.close();
    await program.close();
    if (browserUse) await (await browserUse).close();
    clearInterval(cleanup);
    for (const p of [...pending.values()]) p.reject(staged(Error('浏览器服务已关闭。'), 'after_dispatch'));
    for (const ws of wss.clients) ws.terminate();
    await sessions.close();
    await new Promise(resolve => server.close(resolve)); wss.close();
    if (persist) {
      const endpointFile = path.join(stateDir, 'endpoint.json');
      try { const own = JSON.parse(await fs.readFile(endpointFile, 'utf8')); if (own.token === token) await fs.unlink(endpointFile); } catch {}
      await fs.unlink(path.join(stateDir, 'broker.lock')).catch(() => {});
    }
  }
  return { ...connection, perform, openBrowserTransport, close, pending, server, stats: () => ({ ...sessions.stats(), websocketPeers: wss.clients.size,
    browserConnections: browsers.size, browserRegistrations, browserDisconnects, pendingRequests: pending.size, queues: queues.size, program: program.stats() }) };
}
