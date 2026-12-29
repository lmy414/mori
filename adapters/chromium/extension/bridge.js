import { createPageTransport } from './browser-transport.js';
import { waitForBrowser } from './browser-wait.js';
import { run as legacy, cdp, mouseClick, pressKey, setSignal, setPaused, isPaused, watchDialog, raceDialog, dialogOpen, describeShot } from './legacy.js';
import { bridgeRevision, compatiblePeer, compatibilityWarning, tr, watchLanguage, createTabGroups, groupedActions, createOverlayController, createSettingsStore, settingsChanged, createTaskTabs, taskActions, installWorkspaceTabs, warmupPreferences, createHoverListenerCache } from './extension-tools.js';

const epoch = crypto.randomUUID(), revisions = new Map(), contexts = new Map(), running = new Map();
const navigating = new Set();
const pointerNeedsMove = new Set();
const hoverListenerCache = createHoverListenerCache();
// Available only to the isolated integration runner through the extension
// service-worker debugger. Requests and stored settings cannot enable it.
const legacyLatency = () => globalThis.__EMAO_LATENCY_ABLATION__ === 'legacy';
// The isolated browser regression can opt into timing through its private
// service-worker debugger. No request argument or stored setting enables this.
function traceLatency(stage, details = {}) {
  globalThis.__EMAO_LATENCY_DIAGNOSTICS__?.push({ stage, at: performance.now(), ...details });
}
const adapter = 'chromium', browserName = navigator.userAgent.includes('Edg/') ? 'Edge' : 'Chrome';
// Native Messaging hosts are registered per platform: HKCU on Windows, the
// user-level NativeMessagingHosts directory on Linux.
const installCommand = /Windows|Win32|Win64/.test(navigator.userAgent) ? 'scripts/install-native.ps1' : 'scripts/install-native.mjs';
const metadata = { bridgeRevision, extensionId: chrome.runtime.id, adapter, browserName, identitiesCount: 0, version: chrome.runtime.getManifest().version };
const groups = createTabGroups(chrome), overlay = createOverlayController(chrome, adapter, waitForBrowser);
const settingsStore = createSettingsStore(chrome, adapter);
// Chromium exposes a single identity, so every page belongs to the same scope.
const taskTabs = createTaskTabs(chrome, { close: tabId => groups.close(tabId) });
installWorkspaceTabs(chrome, groups, taskTabs);
const pageTransport = createPageTransport({
  api: chrome, lookup: target, attach: tabId => cdp(tabId, 'Page.enable'), isPaused, taskTabs, overlay, settingsStore
});
const features = { browserUse: 1, browserTransport: 1, tabGroups: groups.supported, overlay: true, taskTabs: true, batchFeedback: 1, localConditions: 1, sequences: 1, sharedObservation: 1, implicitTargets: 1, observeViewport: 1, planConditions: 1, planRead: 1, frameConditions: 1, modalGuard: 1, concurrentControls: 1 };
const menuIds = { settings: 'emao-settings', pause: 'emao-pause', reconnect: 'emao-reconnect' };
let socket, hostMismatch = false, connecting = false, lastError = '', actionError = '', actionErrorTimer, browserId, queue = Promise.resolve(), activeSignal;
// Stage reporting: the host must be able to tell a refusal that happened before
// anything reached the page from a failure that may already have happened.
let dispatchTrace = null;
const MUTATING_PAGE_ACTIONS = new Set(['fill','type','insert_text','clear','select','check','press','hover','upload','scroll','wheel','drag','select_text','click']);
const markDispatched = () => { if (dispatchTrace) dispatchTrace.dispatched = true; };
export const capabilities = ['status','list_pages','new_page','open','navigate','focus','close_page','reload','snapshot','find','screenshot','click','fill','type','insert_text','clear','clipboard_read','clipboard_write','select','check','upload','hover','press','scroll','wheel','drag','wait','evaluate','handle_dialog','download','download_url','task_end','task_keep','task_pause','task_touch','task_cleanup','select_text','check_state'];
const pageId = id => `${epoch}:t${id}`;
function describeTab(t) {
  const task = taskTabs.describe(t);
  return { id: pageId(t.id), tabId: t.id, windowId: t.windowId, title: t.title, url: t.url, revision: revisions.get(t.id) || 0, ...(task && { task }) };
}
function state(signal) {
  return waitForBrowser(readState, signal, '读取标签页', 5000);
}
async function readState() {
  await taskTabs.ready();
  const [tabs, focused] = await Promise.all([
    chrome.tabs.query({}), chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null),
  ]);
  const pages = tabs.filter(t => !t.url?.startsWith(chrome.runtime.getURL('')));
  const active = pages.find(t => t.active && (focused ? t.windowId === focused.id : true));
  return { ...metadata, online: true, paused: isPaused(), identity: 'default', settings: await settingsStore.read(), features,
    pages: pages.map(describeTab), activePageId: active ? pageId(active.id) : null };
}
function actionTitle() {
  const detail = actionError || lastError;
  if (detail) return `Mori：${Array.from(detail).slice(0, 160).join('')}`;
  if (isPaused()) return tr('Mori — 网页操作已暂停');
  return tr('Mori — 打开 Agent 侧栏');
}
function badge() {
  const online = socket?.readyState === 1;
  chrome.action.setBadgeText({ text: isPaused() ? tr('停') : online && !actionError ? '' : '!' });
  chrome.action.setBadgeBackgroundColor({ color: isPaused() ? '#6e7781' : actionError || !online ? '#cf222e' : '#6e7781' });
  chrome.action.setTitle({ title: actionTitle() });
}
function reportError(message) {
  actionError = String(message || tr('操作失败'));
  clearTimeout(actionErrorTimer);
  actionErrorTimer = setTimeout(() => { actionError = ''; badge(); }, 8000);
  console.warn('Mori：' + actionError);
  badge();
}
function syncMenus(value = isPaused()) {
  chrome.contextMenus.update(menuIds.pause, { title: value ? tr('恢复此浏览器的网页操作') : tr('暂停此浏览器的网页操作') }, () => void chrome.runtime.lastError);
}
function createMenus() {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    const items = [
      { id: menuIds.settings, title: tr('设置'), contexts: ['action'] },
      { id: 'emao-sep', type: 'separator', contexts: ['action'] },
      { id: menuIds.pause, title: isPaused() ? tr('恢复此浏览器的网页操作') : tr('暂停此浏览器的网页操作'), contexts: ['action'] },
      { id: menuIds.reconnect, title: tr('重新连接'), contexts: ['action'] },
    ];
    for (const item of items) chrome.contextMenus.create(item, () => void chrome.runtime.lastError);
    chrome.storage.local.get({ paused: false }).then(({ paused }) => syncMenus(paused), () => {});
  });
}
function openAgentSidebar(tab) {
  try {
    if (!chrome.sidePanel?.open) throw Error(tr('当前浏览器不支持原生侧栏，请更新到新版 Chrome 或 Edge。'));
    if (!Number.isInteger(tab?.windowId)) throw Error(tr('无法确定当前浏览器窗口。'));
    actionError = '';
    const opening = chrome.sidePanel.open({ windowId: tab.windowId });
    if (opening?.catch) opening.catch(error => reportError(tr('无法打开 Agent 侧栏：{0}', error.message)));
    badge();
  } catch (error) { reportError(tr('无法打开 Agent 侧栏：{0}', error.message)); }
}
async function openOptions() {
  try { await chrome.runtime.openOptionsPage(); actionError = ''; badge(); }
  catch (error) { reportError(tr('无法打开设置：{0}', error.message)); }
}
async function togglePaused() {
  try { await setPaused(!isPaused()); syncMenus(); badge(); }
  catch (error) { reportError(tr('切换暂停失败：{0}', error.message)); }
}
function reconnect() { socket?.close(); setTimeout(connect, 100); }
// Extension pages follow the browser connection by event, so a panel that
// opened before the browser registered does not keep a stale "not connected".
function broadcastConnection(connected) {
  try {
    const pending = chrome.runtime.sendMessage({ type: 'emao_connection', connected });
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch { /* no page is listening */ }
}
function reconnectFromMenu() {
  actionError = '';
  badge();
  reconnect();
}
globalThis.emaoBrowserStateChanged = () => {
  syncMenus();
  badge();
  if (isPaused()) {
    pageTransport.takeover();
    for (const c of running.values()) c.abort();
    void overlay.pauseAll().catch(() => {});
  }
  const ws = socket;
  if (ws?.readyState === 1) void state().then(s => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'state', state: s })); }).catch(() => {});
};
async function connect() {
  if (connecting || socket?.readyState <= 1) return;
  connecting = true;
  try {
    const stored = await chrome.storage.local.get(['endpoint', 'browserId']);
    browserId = stored.browserId || `chromium:${crypto.randomUUID()}`;
    await chrome.storage.local.set({ browserId });
    let endpoint;
    try { const r = await chrome.runtime.sendNativeMessage('com.emaostudio.browser', { action: 'endpoint' }); if (!r.ok) throw Error(r.error); endpoint = r; }
    catch (e) { if (!stored.endpoint) throw Error(tr('本地连接未安装：{0}。请运行 {1}。', e.message, installCommand)); endpoint = stored.endpoint; }
    if (!Number.isInteger(endpoint.port) || !/^[a-f0-9]{64}$/.test(endpoint.token)) throw Error(tr('无效连接配置'));
    const ws = new WebSocket(`ws://127.0.0.1:${endpoint.port}/ws/browser?token=${endpoint.token}`); socket = ws;
    const timeout = setTimeout(() => { if (ws.readyState === 0) ws.close(); }, 8000);
    ws.onopen = async () => {
      clearTimeout(timeout); connecting = false; lastError = ''; badge();
      try {
        const hello = { type: 'hello', browserId, name: browserName, state: await state(), capabilities,
          preheat: true, ...await warmupPreferences(chrome.storage.local) };
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify(hello));
        broadcastConnection(true);
      } catch (error) { lastError = error.message; ws.close(); }
    };
    let transportReady = false;
    ws.onmessage = event => {
      let m; try { m = JSON.parse(event.data); } catch { return; }
      if (m.type === 'ready') {
        if (socket === ws) {
          hostMismatch = !compatiblePeer(metadata.version, m);
          transportReady = !hostMismatch;
        }
        return;
      }
      if (m.type === 'core') {
        if (socket === ws && transportReady) void pageTransport.handle(ws, m);
        return;
      }
      if (m.type === 'cancel') { running.get(m.id)?.abort(); return; }
      if (m.type === 'visual_status' && m.pageId && !isPaused()) {
        const status = ['verifying', 'unknown', 'stopped', 'waiting', 'clear'].includes(m.status) ? m.status : 'confirmation';
        void target({ pageId: m.pageId }).then(async p => overlay.confirmation(p.tabId, await settingsStore.read(), status)).catch(() => {});
        return;
      }
      if (m.type !== 'request') return;
      const controller = new AbortController(); running.set(m.id, controller);
      if (m.args?.action === 'setPaused') {
        // A pause must never wait behind the queue it is meant to stop.
        if (m.args.paused !== false) for (const c of running.values()) c.abort();
        void (async () => {
          try {
            await setPaused(m.args.paused);
            if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true, result: { paused: isPaused() } }));
          } catch (e) {
            if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: false, error: e.message, stage: 'before_dispatch' }));
          } finally { running.delete(m.id); }
        })();
        return;
      }
      // Tab inventory and task takeover never use the active page script,
      // debugger signal or dispatch trace. Do not queue them behind those.
      if (['list_pages', 'tabs', 'task_pause'].includes(m.args?.action)) {
        if (m.args.action === 'task_pause' && m.args.paused === true) pageTransport.takeover(m.args);
        void (async () => {
          try {
            const result = m.args.action === 'task_pause'
              ? await taskTabs.pause(m.args, { identity: '', paused: m.args.paused === true })
              : await state(controller.signal);
            if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true, result }));
          } catch (error) {
            if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: false, error: error.message, stage: 'before_dispatch' }));
          } finally { running.delete(m.id); }
        })();
        return;
      }
      const task = queue.catch(() => {}).then(async () => {
        const trace = { dispatched: false };
        try {
          controller.signal.throwIfAborted(); activeSignal=controller.signal; setSignal(controller.signal);
          dispatchTrace = trace;
          traceLatency('request-start', { action: m.args.action });
          const result = await execute(m.args, controller.signal, m.batchFeedback);
          traceLatency('request-complete');
          if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true, result }));
          traceLatency('ws-send');
        } catch (e) {
          if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: false, error: e.message, stage: trace.dispatched ? 'after_dispatch' : 'before_dispatch' }));
          traceLatency('request-failed');
        }
        finally { dispatchTrace = undefined; running.delete(m.id); setSignal(undefined); activeSignal=undefined; }
      }); queue = task;
    };
    ws.onclose = () => { pageTransport.disconnect(ws); clearTimeout(timeout); connecting = false; if (socket === ws) socket = undefined; for (const c of running.values()) c.abort(); badge(); broadcastConnection(false); setTimeout(connect, 1500); };
    ws.onerror = () => { lastError = tr('浏览器服务连接中断'); };
  } catch (e) { connecting = false; socket = undefined; lastError = e.message; badge(); setTimeout(connect, 3000); }
}
chrome.alarms.create('emao-browser-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => { if (socket?.readyState === 1) socket.send(JSON.stringify({ type: 'ping' })); else connect(); });
chrome.runtime.onStartup.addListener(connect);
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !(changes.emaoDefaultAgent || changes.emaoDisabledAgents || changes.emaoAgentRevision || changes.emaoDefaults)) return;
  const prefs = await warmupPreferences(chrome.storage.local);
  if (socket?.readyState === 1) socket.send(JSON.stringify({ type: 'preheat', ...prefs }));
});
void watchLanguage(chrome, () => { createMenus(); badge(); });
chrome.action.onClicked.addListener(openAgentSidebar);
chrome.contextMenus.onClicked.addListener(info => {
  if (info.menuItemId === menuIds.settings) void openOptions();
  else if (info.menuItemId === menuIds.pause) void togglePaused();
  else if (info.menuItemId === menuIds.reconnect) reconnectFromMenu();
});
chrome.storage.local.get({ paused: false }).then(({ paused }) => syncMenus(paused), () => {});
// The sidebar asks which browser it runs in. Only extension pages may ask.
async function sidebarIdentity(m) {
  const stored = await chrome.storage.local.get('browserId');
  const id = browserId || stored.browserId;
  if (!id) return { error: tr('浏览器标识尚未就绪，请稍后重试。') };
  if (m.tabId !== undefined && !Number.isInteger(m.tabId)) return { error: tr('TAB_NOT_FOUND：无法确认侧栏所在的标签页。') };
  if (Number.isInteger(m.tabId) && !await chrome.tabs.get(m.tabId).catch(() => null)) return { error: tr('TAB_NOT_FOUND：无法确认侧栏所在的标签页。') };
  return { browserId: id };
}
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m?.type?.startsWith('emao_overlay_')) {
    const task = overlay.handleMessage(m, sender, setPaused);
    if (task) { task.then(result => reply(result ?? { ok: true }), error => reply({ error: error.message })); return true; }
    return;
  }
  if (m?.type === 'emao_sidebar_identity') {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return;
    sidebarIdentity(m).then(reply, error => reply({ error: error.message }));
    return true;
  }
  let task = settingsStore.handleMessage(m, sender);
  if (m?.type === 'status') task = settingsStore.read().then(settings => ({
    ...metadata, connected: socket?.readyState === 1, paused: isPaused(), browserId,
    lastError: lastError || (socket?.readyState === 1 && hostMismatch ? tr(compatibilityWarning) : ''), settings, features, capabilities,
  }));
  if (m?.type === 'setPaused') {
    if (m.paused !== false) for (const c of running.values()) c.abort();
    task = setPaused(m.paused).then(() => { syncMenus(); badge(); return { ok: true }; });
  }
  if (m?.type === 'reconnect') { reconnect(); reply({ ok: true }); }
  if (task) { task.then(reply, error => reply({ error: error.message })); return true; }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (settingsChanged(changes, area)) globalThis.emaoBrowserStateChanged();
});
chrome.webNavigation.onBeforeNavigate.addListener(d => { if (d.frameId === 0) navigating.add(d.tabId); });
chrome.webNavigation.onErrorOccurred.addListener(d => { if (d.frameId === 0) navigating.delete(d.tabId); });
chrome.webNavigation.onCommitted.addListener(d => { if (d.frameId === 0) pointerNeedsMove.delete(d.tabId); });
for (const e of [chrome.webNavigation.onCommitted, chrome.webNavigation.onHistoryStateUpdated, chrome.webNavigation.onReferenceFragmentUpdated]) e.addListener(d => { if (d.frameId === 0) { navigating.delete(d.tabId); revisions.set(d.tabId, (revisions.get(d.tabId) || 0) + 1); hoverListenerCache.invalidate(d.tabId); } });
chrome.tabs.onRemoved.addListener(id => { revisions.delete(id); contexts.delete(id); navigating.delete(id); pointerNeedsMove.delete(id); hoverListenerCache.invalidate(id); });
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.sessionId) return; // Child context IDs are scoped to the Browser Core session.
  if (method === 'Runtime.executionContextCreated') { const list = contexts.get(source.tabId) || new Map(); list.set(params.context.id, params.context); contexts.set(source.tabId, list); }
  if (method === 'Runtime.executionContextDestroyed') contexts.get(source.tabId)?.delete(params.executionContextId);
  if (method === 'Runtime.executionContextsCleared') contexts.delete(source.tabId);
});
chrome.debugger.onDetach.addListener(source => { contexts.delete(source.tabId); hoverListenerCache.invalidate(source.tabId); });
async function target(a) {
  let id = a.pageId;
  if (!id) {
    // The host pins the task's page before anything is sent. If a request still
    // arrives without one, only an unambiguous browser may stand in: this
    // task's own single page, or a single page in the whole browser. The active
    // tab is never a guess, and another task's page is never borrowed.
    const { pages } = await state();
    const mine = a.sessionId ? pages.filter(page => page.task?.sessionId === a.sessionId && page.task?.taskId === (a.taskId || 'default')) : [];
    const pool = mine.length ? mine : pages;
    if (pool.length !== 1) throw Error(pool.length
      ? `EXPLICIT_TARGET_REQUIRED：有 ${pool.length} 个标签页，请先 list_pages 并指定 pageId。`
      : 'EXPLICIT_TARGET_REQUIRED：没有可操作的标签页，请先 open。');
    id = pool[0].id;
  }
  if (!id) throw Error('EXPLICIT_TARGET_REQUIRED：没有可用的活动标签页，请先 list_pages 并指定 pageId。');
  let p;
  if (legacyLatency()) p = (await state()).pages.find(page => page.id === id);
  else {
    const matched = typeof id === 'string' && id.startsWith(`${epoch}:t`) && /^\d+$/.test(id.slice(epoch.length + 2));
    const tab = matched ? await waitForBrowser(() => chrome.tabs.get(Number(id.slice(epoch.length + 2))).catch(() => null), activeSignal, '读取目标标签页') : null;
    if (tab && pageId(tab.id) === id && !tab.url?.startsWith(chrome.runtime.getURL(''))) {
      await taskTabs.ready();
      p = describeTab(tab);
    }
  }
  if (!p) throw Error('STALE_TARGET：页面已关闭或浏览器已重启，请重新 list_pages。');
  if (a.revision !== undefined && a.revision !== p.revision) throw Error('STALE_TARGET：页面已跳转，请重新 snapshot。');
  if (navigating.has(p.tabId) && !['navigate','reload','close_page','focus','handle_dialog'].includes(a.action)) throw Error('STALE_TARGET：页面正在跳转，请重新 snapshot。');
  return p;
}
async function script(p, frameId, func, args = [], world = 'ISOLATED', cleanup = false) {
  if(!cleanup)activeSignal?.throwIfAborted();
  const signal = cleanup ? undefined : activeSignal;
  const ms = cleanup ? 1000 : args[0]?.action === 'wait_ready' ? 35000 : 12000;
  const results = await raceDialog(p.tabId, () => waitForBrowser(
    () => chrome.scripting.executeScript({ target: { tabId: p.tabId, frameIds: [frameId] }, world, func, args }),
    signal, '执行页面脚本', ms));
  if (!results.length || !results[0].result?.ok) {
    const failure = Error(results[0]?.result?.error || '页面脚本没有返回结果。');
    // Whether the page could already have changed anything before it refused.
    failure.mutated = results[0]?.result?.mutated;
    throw failure;
  }
  return results[0].result.value;
}
async function frame(p, a) {
  const parent = a.frameId ?? 0; if (!a.frameRef && !a.frame) return parent;
  const proof = await runPage(p, parent, { action: 'frame_prepare', ref: a.frameRef, selector: a.frame });
  try {
    const result = await waitForBrowser(() => chrome.scripting.executeScript({ target: { tabId: p.tabId, allFrames: true }, func: (attribute, token) => document.documentElement?.getAttribute(attribute) === token, args: [proof.attribute, proof.token] }), activeSignal, '定位框架');
    const matches = result.filter(r => r.result); if (matches.length !== 1) throw Error('FRAME_NOT_FOUND：请重新 snapshot 获取框架引用。'); return matches[0].frameId;
  } finally { await runPage(p, parent, { action: 'frame_release', operationId: proof.token }).catch(() => {}); }
}
async function runPage(p, frameId, args) {
  const cleanup = /_release$/.test(args.action);
  if (cleanup && dialogOpen(p.tabId)) return;
  const mutating = MUTATING_PAGE_ACTIONS.has(args.action);
  const invoke = () => script(p, frameId, async a => {
    const tools = globalThis.__EMAO_PAGE_TOOLS__;
    if (!tools) return { ok: true, value: { missing: true } };
    try { return { ok: true, value: { result: await tools.run(a), mutated: tools.mutated?.() === true } }; }
    catch (e) { return { ok: false, error: e.message, mutated: tools.mutated?.() === true }; }
  }, [args], 'ISOLATED', cleanup);
  // A refusal is only a non-dispatch when the page proves it changed nothing,
  // or when a dialog that was already open stopped the script before it ran.
  const invokeOnce = async () => {
    const alreadyDialog = dialogOpen(p.tabId);
    try { return await invoke(); }
    catch (error) {
      const refusedBefore = error?.mutated === false || (error?.mutated === undefined && alreadyDialog);
      if (mutating && !refusedBefore) markDispatched();
      throw error;
    }
  };
  let response = await invokeOnce();
  if (response.missing) {
    if (cleanup) return;
    activeSignal?.throwIfAborted();
    await waitForBrowser(() => chrome.scripting.executeScript({ target: { tabId: p.tabId, frameIds: [frameId] }, files: ['vendor/accessibility.js', 'page-tools.js'] }), activeSignal, '加载页面脚本');
    response = await invokeOnce();
    if (response.missing) throw Error('STALE_TARGET：页面脚本所在文档已变化。');
  }
  if (mutating && response.mutated !== false) markDispatched();
  return response.result;
}
async function observe(p, a = {}) {
  traceLatency('observe-start', { sharedContext: a.sharedContext === true });
  const revision = revisions.get(p.tabId) || 0;
  if (navigating.has(p.tabId)) throw Error('STALE_TARGET：页面正在跳转。');
  const frameId = await frame(p, a), documentId = await frameDocument(p, frameId);
  const value = await runPage(p, frameId, { ...a, action: 'snapshot', frameRef: undefined, frame: undefined, compact: a.compact ?? true });
  const frames = (await waitForBrowser(() => chrome.webNavigation.getAllFrames({ tabId: p.tabId }), activeSignal, '读取框架')).filter(f => f.frameId !== 0).map(f => ({ frameId: f.frameId, url: f.url }));
  if (navigating.has(p.tabId) || revision !== (revisions.get(p.tabId) || 0) || documentId !== await frameDocument(p, frameId)) throw Error('STALE_TARGET：观察期间页面已跳转。');
  return { ...value, pageId: p.id, frameId, revision, frames };
}
// The cheap half of an observation: the invalidation and document checks that
// guard a read, without reading the page at all.
async function checkStable(p, a = {}) {
  const revision = revisions.get(p.tabId) || 0;
  if (navigating.has(p.tabId)) throw Error('STALE_TARGET：页面正在跳转。');
  const frameId = await frame(p, a), documentId = await frameDocument(p, frameId);
  if (navigating.has(p.tabId) || revision !== (revisions.get(p.tabId) || 0) || documentId !== await frameDocument(p, frameId)) throw Error('STALE_TARGET：页面已跳转。');
  return { pageId: p.id, frameId, revision };
}
async function frameDocument(p, frameId) {
  const info = await waitForBrowser(() => chrome.webNavigation.getFrame({ tabId:p.tabId, frameId }).catch(() => null), activeSignal, '读取文档');
  if (!info) throw Error('STALE_TARGET：目标框架已失效。');
  return info.documentId;
}
// Actions whose attached read the host may switch off with observe:false.
const OPTIONAL_READ = new Set(['open', 'new_page', 'navigate']);
async function feedback(p, a, result) {
  traceLatency('feedback-start');
  try {
    if (a.settleObservation && legacyLatency()) {
      await runPage(p, a.frameId ?? 0, { action: 'settle_observation', ...a.settleObservation });
      a = { ...a, settleObservation: undefined };
    }
    // observe:false means the page is not read at all. The checks that guard a
    // read still run, and an open dialog is still reported, so the opt-out
    // never turns a blocked page into a clean success.
    if (a.observe === false && OPTIONAL_READ.has(a.action)) {
      await checkStable(p, a);
      if (dialogOpen(p.tabId)) throw Error('DIALOG_OPEN：页面对话框打开中，无法读取当前页面。');
      return { ...result, observation: null, observationSkipped: true };
    }
    return { ...result, observation: await observe(p, { ...a, ref: undefined, selector: undefined, role: undefined, name: undefined, limit: 80, maxText: 1600 }) };
  }
  catch (e) {
    if (dialogOpen(p.tabId)) throw e;
    return { ...result, observation: null, observationError: e.message, next: '动作可能已经发生，请重读页面，禁止盲目重试。' };
  }
  finally { traceLatency('feedback-end'); }
}
async function prepare(p, a, action = a.action) {
  traceLatency('prepare-start');
  const frameId = Number.isInteger(a.resolvedFrameId) ? a.resolvedFrameId : await frame(p, a), prepared = await runPage(p, frameId, { ...a, action: 'native_prepare', nativeAction: action, inlineFill: !legacyLatency() });
  traceLatency('prepare-end');
  return { frameId, ...prepared };
}
async function marked(p, frameId, proof, pointer = false, visual = {}) {
  traceLatency('marked-start');
  const value = await script(p, frameId, async (proof, pointer, visual) => {
    try {
      const started = visual.diagnose ? performance.now() : 0;
      const selector=`[${proof.attribute}="${proof.operationId}"]`;
      const find=root=>root.querySelector(selector)||[...root.querySelectorAll('*')].map(e=>e.shadowRoot&&find(e.shadowRoot)).find(Boolean);
      const el=find(document);
      if (!el || document.documentElement.getAttribute(proof.attribute) !== proof.documentId) throw Error('STALE_REF');
      const tools = globalThis.__EMAO_PAGE_TOOLS__;
      const visualElement = visual.selectionText ? tools.selectionTarget(el, visual.selectionText) : el;
      visualElement.scrollIntoView({ block: 'center', inline: 'nearest' });
      if (!visual.action) el.focus();
      function pointerPosition() {
        const r = el.getBoundingClientRect(); let x = r.x + r.width / 2, y = r.y + r.height / 2, w = window;
        const hit = tools.hit(x, y); if (hit !== el && !el.contains(hit) && el.getRootNode()?.host !== hit) throw Error('TARGET_OCCLUDED：目标被遮挡。');
        while (w !== w.top) {
          const owner = w.frameElement;
          if (!owner) throw Error('跨域框架的原生坐标操作尚不支持；请使用框架内语义动作。');
          const b = owner.getBoundingClientRect();
          x = b.x + (x + owner.clientLeft) * (b.width / (owner.offsetWidth || b.width || 1));
          y = b.y + (y + owner.clientTop) * (b.height / (owner.offsetHeight || b.height || 1));
          w = w.parent;
        }
        return { x, y, w };
      }
      const point = pointer && pointerPosition();
      const positioned = visual.diagnose ? performance.now() : 0;
      const approach = tools.notifyVisual(visual, visualElement);
      if (approach) {
        await approach;
        if (!el.isConnected || el.getAttribute(proof.attribute) !== proof.operationId || el.matches(':disabled,[aria-disabled="true"]')) throw Error('STALE_REF');
        if (pointer && visual.legacyLatency) {
          const landed = pointerPosition();
          if (Math.hypot(landed.x - point.x, landed.y - point.y) > 4) throw Error('STALE_TARGET：指针移动期间目标位置已变化，请重新观察。');
        }
      }
      const animated = visual.diagnose ? performance.now() : 0;
      if (!pointer) {
        // A native input has no pointer path to re-measure, so hold the target
        // still across one frame before anything is typed into it.
        const first = el.getBoundingClientRect();
        await new Promise(resolve => { let done = false; const finish = () => { if (!done) { done = true; resolve(); } }; requestAnimationFrame(finish); setTimeout(finish, 50); });
        const second = el.getBoundingClientRect();
        if (Math.hypot(second.x - first.x, second.y - first.y) > 3 || Math.abs(second.width - first.width) > 3 || Math.abs(second.height - first.height) > 3) throw Error('STALE_TARGET：目标在最后检查期间发生位移，请重新观察。');
      }
      if (visual.action) el.focus({ preventScroll: true });
      if (visual.action) await tools.run({ action: 'native_validate', operationId: proof.operationId, expectedModalState: visual.expectedModalState });
      if (!pointer) return { ok: true, value: true };
      if (visual.overlayToken) point.w.__EMAO_OVERLAY__?.avoid({ x: point.x, y: point.y });
      const landed = pointerPosition();
      if (Math.hypot(landed.x - point.x, landed.y - point.y) > 3) throw Error('STALE_TARGET：目标位置已变化，请重新观察。');
      const focused = visual.diagnose ? performance.now() : 0;
      const eligibility = visual.action === 'click'
        ? tools.backgroundClickReason?.(el) ?? (tools.ordinaryBackgroundClick(el) ? 'ordinary' : 'legacy-eligibility')
        : 'not-click';
      return { ok: true, value: { x: landed.x, y: landed.y, ordinary: eligibility === 'ordinary', eligibility,
        ...(visual.diagnose && { diagnostic: { age: performance.now(), hidden: document.hidden,
          positionMs: positioned - started, animationMs: animated - positioned, focusMs: focused - animated, eligibilityMs: performance.now() - focused } }) } };
    } catch (e) { return { ok: false, error: e.message }; }
  }, [proof, pointer, { ...visual, legacyLatency: legacyLatency(), diagnose: !!globalThis.__EMAO_LATENCY_DIAGNOSTICS__ }]);
  traceLatency('marked-end', { eligibility: value?.eligibility, ...value?.diagnostic });
  activeSignal?.throwIfAborted();
  return value;
}

async function hoverListenerReason(p, proof) {
  const needsMove = pointerNeedsMove.has(p.tabId);
  const cached = !legacyLatency() && hoverListenerCache.get(p.tabId, p.revision, proof, needsMove);
  if (cached) { traceLatency('hover-listeners-cache-hit'); return cached; }
  // Inspect real listeners on both chains. A cached positive proof only
  // requires mouse movement. New listeners can never turn a negative cache
  // entry into an unsafe ordinary click, because negative results aren't kept.
  const objectGroup = 'mori-hover-' + crypto.randomUUID();
  traceLatency('hover-listeners-start');
  try {
    const selector = `[${proof.attribute}="${proof.operationId}"]`;
    const expression = `(() => {const target=document.querySelector(${JSON.stringify(selector)});if(!target)return null;const nodes=new Set(document.querySelectorAll(':hover'));for(let e=target;e;e=e.parentElement)nodes.add(e);return [...nodes,document,window];})()`;
    const { result } = await cdp(p.tabId, 'Runtime.evaluate', { expression, objectGroup, returnByValue: false });
    if (!result?.objectId) return 'hover-target-unavailable';
    const { result: properties } = await cdp(p.tabId, 'Runtime.getProperties', { objectId: result.objectId, ownProperties: true });
    const nodes = properties.filter(property => /^\d+$/.test(property.name));
    if (nodes.length < 3 || nodes.some(node => !node.value?.objectId)) return 'hover-chain-unavailable';
    const listeners = await Promise.all(nodes.map(node => cdp(p.tabId, 'DOMDebugger.getEventListeners', { objectId: node.value.objectId, depth: 1 })));
    const value = listeners.some(result => result.listeners.some(listener => /^(?:mouse|pointer)(?:enter|leave|over|out|move)$|^dragstart$/i.test(listener.type))) ? 'hover-listener' : 'ordinary';
    if (!legacyLatency()) hoverListenerCache.remember(p.tabId, p.revision, proof, needsMove, value);
    return value;
  } catch { return 'hover-inspection-unavailable'; }
  finally { await waitForBrowser(() => chrome.debugger.sendCommand({ tabId: p.tabId }, 'Runtime.releaseObjectGroup', { objectGroup }), undefined, '释放调试对象', 1000).catch(() => {}); traceLatency('hover-listeners-end'); }
}

async function verifyClick(p, frameId, proof, point, requireOrdinary, expectedModalState) {
  if (navigating.has(p.tabId) || (revisions.get(p.tabId) || 0) !== p.revision) throw Error('STALE_TARGET：点击前页面已跳转。');
  // Validate the original reference and then test the hit at the exact point
  // without scrolling/focusing again. The mouse move itself may open a menu.
  await script(p, frameId, async (proof, point, requireOrdinary, expectedModalState) => {
    try { await globalThis.__EMAO_PAGE_TOOLS__.run({action:'native_validate',operationId:proof.operationId,expectedModalState}); }
    catch(error){return {ok:false,error:error.message};}
    const selector = `[${proof.attribute}="${proof.operationId}"]`;
    const find = root => root.querySelector(selector) || [...root.querySelectorAll('*')].map(el => el.shadowRoot && find(el.shadowRoot)).find(Boolean);
    const el = find(document);
    if (!el || document.documentElement.getAttribute(proof.attribute) !== proof.documentId || el.matches(':disabled,[aria-disabled="true"]')) return { ok: false, error: 'STALE_REF：点击前目标已变化。' };
    if (requireOrdinary && !globalThis.__EMAO_PAGE_TOOLS__.ordinaryBackgroundClick(el)) return { ok: false, error: 'STALE_TARGET：点击前目标交互状态已变化。' };
    const chain = []; let w = window;
    while (w !== w.top) {
      const owner = w.frameElement;
      if (!owner) return { ok: false, error: 'STALE_TARGET：点击框架已变化。' };
      chain.push(owner);
      w = w.parent;
    }
    let {x,y}=point;
    for (const owner of chain.reverse()) {
      const b = owner.getBoundingClientRect();
      const parentWindow = owner.ownerDocument.defaultView;
      const parentHit = parentWindow.__EMAO_PAGE_TOOLS__?.hit(x,y) ?? owner.ownerDocument.elementFromPoint(x,y);
      if (parentHit !== owner && !owner.contains(parentHit)) return { ok:false,error:'TARGET_OCCLUDED：目标框架被遮挡。' };
      if (!b.width || !b.height) return { ok:false,error:'TARGET_HIDDEN：目标框架已隐藏。' };
      x = (x-b.x) / (b.width/(owner.offsetWidth||b.width)) - owner.clientLeft;
      y = (y-b.y) / (b.height/(owner.offsetHeight||b.height)) - owner.clientTop;
    }
    const hit = globalThis.__EMAO_PAGE_TOOLS__.hit(x,y);
    if (hit !== el && !el.contains(hit) && el.getRootNode()?.host !== hit) return { ok:false,error:'TARGET_OCCLUDED：点击前目标被遮挡。' };
    const r=el.getBoundingClientRect();
    return Math.hypot(x-r.x-r.width/2,y-r.y-r.height/2) <= 3 ? { ok:true,value:true } : { ok:false,error:'STALE_TARGET：点击前目标位置已变化。' };
  }, [proof, point, requireOrdinary, expectedModalState ?? null]);
  if (navigating.has(p.tabId) || (revisions.get(p.tabId) || 0) !== p.revision) throw Error('STALE_TARGET：点击前页面已跳转。');
}
async function native(p, a) {
  const prep = await prepare(p, a);
  if (!prep.needsNative) return prep.result ?? runPage(p, prep.frameId, a);
  try {
    await marked(p, prep.frameId, prep.proof, false, { action: a.action, overlayToken: a.overlayToken, overlayMotion: a.overlayMotion, visualTarget: prep.visualTarget, expectedModalState: a.expectedModalState,
      ...(a.action === 'press' && a.guard?.before?.state === 'selected' && { selectionText: a.guard.before.text }) });
    if (a.guard?.before) await requireCondition(p, prep.frameId, a.guard.before, a.action === 'press');
    if (a.action === 'press' && a.guard?.after) {
      const current = await localCondition(p, prep.frameId, a.guard.after);
      if (current.satisfied || current.mixed) throw Error('CONDITION_FORMAT_AMBIGUOUS：派发前格式状态已变化。');
    }
    activeSignal?.throwIfAborted();
    // The last check before any key or text goes in: the target must still be
    // the same live node, visible, enabled, reachable and focused.
    await runPage(p, prep.frameId, { action: 'native_validate', operationId: prep.proof.operationId, expectedModalState: a.expectedModalState });
    markDispatched();
    if (['clear', 'fill'].includes(a.action)) { await pressKey(p.tabId, 'Control+A'); if (a.action === 'clear' || !a.text) await pressKey(p.tabId, 'Backspace'); }
    if (['fill','type','insert_text'].includes(a.action)&&a.text) await cdp(p.tabId, 'Input.insertText', { text: a.text });
    if (a.action === 'press') await pressKey(p.tabId, a.key || 'Enter');
    const receipt = await runPage(p, prep.frameId, { action: 'native_finish', operationId: prep.proof.operationId, text: a.text });
    return { ...receipt, inputSource: 'chromium-cdp' };
  } finally { await runPage(p, prep.frameId, { action: 'native_release', operationId: prep.proof.operationId }).catch(() => {}); }
}
async function evaluate(p, a) {
  const frameId = await frame(p, a), attribute = 'data-emao-context-' + crypto.randomUUID(), nonce = crypto.randomUUID();
  await script(p, frameId, (attr, nonce) => { document.documentElement.setAttribute(attr, nonce); return { ok: true, value: true }; }, [attribute, nonce]);
  try {
    await cdp(p.tabId, 'Runtime.enable');
    let context;
    for (const c of contexts.get(p.tabId)?.values() || []) {
      if (!c.auxData?.isDefault) continue;
      const r = await cdp(p.tabId, 'Runtime.evaluate', { contextId: c.id, expression: `document.documentElement?.getAttribute(${JSON.stringify(attribute)})`, returnByValue: true });
      if (r.result?.value === nonce) { context = c; break; }
    }
    if (!context) throw Error('FRAME_NOT_FOUND：无法证明脚本目标框架，请重新 snapshot。');
    const world = a.world || 'isolated';
    if (!['isolated','main'].includes(world)) throw Error('INVALID_WORLD');
    const id = world === 'main' ? context.id : (await cdp(p.tabId, 'Page.createIsolatedWorld', { frameId: context.auxData.frameId, worldName: 'Mori automation' })).executionContextId;
    const r = await cdp(p.tabId, 'Runtime.evaluate', { contextId: id, expression: `(async()=>{const v=(${a.script});return typeof v==='function'?await v():await v;})()`, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw Error(`EVALUATION_FAILED：${r.exceptionDetails.exception?.description || r.exceptionDetails.text}；脚本可能已有副作用，禁止自动重放。`);
    return { result: r.result?.value ?? null, world, frameId };
  } finally { await script(p, frameId, attr => { document.documentElement.removeAttribute(attr); return { ok: true, value: true }; }, [attribute], 'ISOLATED', true).catch(() => {}); }
}
async function navigate(p, url, signal) {
  // A parser-blocking native dialog can prevent both the commit event and
  // status=complete. Stop just the listeners/polling, never repeat navigation.
  await watchDialog(p.tabId);
  const waiting = new AbortController();
  try {
    await raceDialog(p.tabId, () => waitForNavigation(p, url, AbortSignal.any([signal, waiting.signal])));
  } finally { waiting.abort(); }
}
async function waitForNavigation(p, url, signal) {
  signal.throwIfAborted();
  await new Promise((resolve, reject) => {
    const events = [chrome.webNavigation.onCommitted, chrome.webNavigation.onReferenceFragmentUpdated];
    const done = d => { if (d.tabId === p.tabId && d.frameId === 0) finish(); };
    const abort = () => finish(Error('操作已取消。'));
    const timer = setTimeout(() => finish(Error('页面跳转超时，请重新读取页面。')), 25000);
    function finish(e) { clearTimeout(timer); for (const event of events) event.removeListener(done); signal.removeEventListener('abort', abort); e ? reject(e) : resolve(); }
    for (const event of events) event.addListener(done); signal.addEventListener('abort', abort, { once: true });
    (url === undefined ? chrome.tabs.reload(p.tabId) : chrome.tabs.update(p.tabId, { url })).catch(finish);
  });
  const until = Date.now() + 25000;
  while (Date.now() < until) { signal.throwIfAborted(); if ((await waitForBrowser(() => chrome.tabs.get(p.tabId), signal, '检查导航状态')).status === 'complete') return; await new Promise(r => setTimeout(r, 100)); }
  throw Error('页面仍在加载，请重新读取。');
}
async function settle(tabId, signal, url) {
  // A freshly created tab can still report the initial blank document.
  const until = Date.now() + 25000;
  while (Date.now() < until) {
    signal?.throwIfAborted?.();
    if (dialogOpen(tabId)) throw Error('DIALOG_OPEN：新页面正在等待确认，请用 list_pages 核对目标并处理弹窗，禁止重放。');
    const tab = await waitForBrowser(() => chrome.tabs.get(tabId).catch(() => null), signal, '等待标签页加载');
    if (!tab) throw Error('STALE_TARGET：页面已关闭，请重新 list_pages。');
    if (tab.status === 'complete' && (!/^https?:/i.test(url) || /^https?:/i.test(tab.url))) return tab;
    await new Promise(r => setTimeout(r, 100));
  }
  return null;
}
async function taskAction(a) {
  const identity = '';
  if (a.action === 'task_touch') return taskTabs.touch(a, { identity });
  if (a.action === 'task_pause') return taskTabs.pause(a, { identity, paused: a.paused === true });
  if (a.action === 'task_cleanup') return taskTabs.cleanup(a, { identity, idleOnly: a.idleOnly === true });
  const pages = (await state(activeSignal)).pages;
  const resolve = ids => (Array.isArray(ids) ? ids : []).map(id => pages.find(page => page.id === id)?.tabId);
  if (a.action === 'task_keep') {
    const [tabId] = resolve([a.pageId]);
    if (!Number.isInteger(tabId)) throw Error('STALE_TARGET：页面不存在或浏览器已重启，请重新 list_pages。');
    return taskTabs.keep(a, { identity, tabId, pageId: a.pageId });
  }
  const requested = resolve(a.keepPageIds), keepTabIds = requested.filter(Number.isInteger);
  if (requested.length !== keepTabIds.length) throw Error('STALE_TARGET：保留列表已失效，请重新 list_pages 后再结束任务。');
  return { ...await taskTabs.end(a, { identity, keepTabIds }), unresolved: requested.length - keepTabIds.length };
}
async function reusePage(plan, a, settings, autoGroup, signal) {
  const tabId = plan.tabId, p = { id: pageId(tabId), tabId };
  signal?.throwIfAborted?.();
  taskTabs.guard(a, { identity: '', tabId });
  if (autoGroup) await taskTabs.grouping(tabId, () => groups.join(tabId, a, settings));
  // Reuse never moves the user's focus unless the call explicitly asks for it.
  if (a.front === true) await chrome.tabs.update(tabId, { active: true });
  let navigated = false, navigationError;
  if (a.url) {
    try { await navigate(p, a.url, signal); navigated = true; }
    catch (e) { if (signal?.aborted || /^DIALOG_OPEN/.test(e.message)) throw e; navigationError = e.message; }
  }
  const tab = await waitForBrowser(() => chrome.tabs.get(tabId).catch(() => null), signal, '读取任务标签页');
  if (!tab) throw Error('STALE_TARGET：任务工作页已关闭，请重新 list_pages。');
  return { pageId: p.id, url: tab.url || a.url || '', revision: revisions.get(tabId) || 0, reused: true, navigated,
    loaded: tab.status === 'complete', ...(navigationError && { navigationError, next: '导航未完成，请重新 snapshot 确认页面状态，不要直接重复操作。' }) };
}
async function execute(input, signal, batchFeedback) {
  const started = performance.now();
  const a = { ...input };
  delete a.resolvedFrameId;
  delete a.expectedModalState;
  if (a.action === 'status') return { ...await state(), capabilities };
  if (a.action === 'setPaused') { await setPaused(a.paused); return { paused: isPaused() }; }
  if (a.action === 'reload_extension') return legacy('reload_extension', {});
  if (taskActions.has(a.action) && (!isPaused() || !['task_end', 'task_cleanup'].includes(a.action))) return taskAction(a);
  if (isPaused()) throw Error('网页操作已被用户暂停，请等待用户恢复。');
  if (['list_pages','tabs','open_browser'].includes(a.action)) return state();
  if (a.action === 'eval') { a.action = 'evaluate'; a.world = 'main'; }
  const settings = await waitForBrowser(() => settingsStore.read(), signal, '读取扩展设置');
  const autoGroup = a.autoGroup ?? settings.autoGroup;
  const managed = Boolean(a.sessionId);
  if (managed) await taskTabs.touch(a, { identity: '' });
  if (a.action === 'open' || a.action === 'new_page') {
    const plan = await taskTabs.plan(a, { identity: '' });
    if (plan.mode === 'blocked') throw Error(plan.reason);
    if (plan.mode === 'reuse') return reusePage(plan, a, settings, autoGroup, signal);
    a.action = plan.mode === 'navigate' ? 'navigate' : plan.mode === 'legacy' && a.action === 'open' && a.newTab === false ? 'navigate' : 'new_page';
  }
  if (a.action === 'new_page') {
    signal.throwIfAborted();
    markDispatched();
    // A page can call alert() from its very first script. Page.enable
    // itself can hang if attached after that script is already blocked.
    const monitor = managed && /^https?:/i.test(a.url);
    const t = await waitForBrowser(() => chrome.tabs.create({ url: monitor ? 'about:blank' : a.url || 'about:blank', active: a.front ?? settings.defaultNewTabFront }), signal, '新建标签页');
    signal.throwIfAborted();
    if (managed) await taskTabs.claim(t.id, a, { identity: '' });
    if (autoGroup) await taskTabs.grouping(t.id, () => groups.join(t.id, a, settings));
    if (!managed) return { pageId: pageId(t.id), url: a.url };
    if (monitor) {
      await watchDialog(t.id);
      await raceDialog(t.id, () => waitForBrowser(() => chrome.tabs.update(t.id, { url: a.url }), signal, '打开新页面'));
    }
    const loaded = await settle(t.id, signal, a.url);
    return { pageId: pageId(t.id), url: loaded?.url || a.url || '', revision: revisions.get(t.id) || 0, reused: false,
      loaded: Boolean(loaded), ...(!loaded && { next: '页面仍在加载，请稍后 snapshot 确认内容。' }) };
  }
  const p = await target(a);
  taskTabs.guard(a, { identity: '', tabId: p.tabId });
  if (a.action !== 'click' && !['snapshot', 'find', 'inspect_target', 'wait', 'check_state', 'screenshot'].includes(a.action)) hoverListenerCache.invalidate(p.tabId);
  if (a.action === 'handle_dialog' && typeof a.accept !== 'boolean') {
    throw Error('DIALOG_DECISION_REQUIRED：请明确指定 accept 为 true 或 false。');
  }
  if ((MUTATING_PAGE_ACTIONS.has(a.action) || a.action === 'evaluate' || batchFeedback?.sequence || batchFeedback?.program)
      && !['snapshot', 'find', 'handle_dialog'].includes(a.action)) await watchDialog(p.tabId);
  if (a.action === 'close_page') { await groups.close(p.tabId); return { pageId: p.id, closed: true }; }
  if (autoGroup && groupedActions.has(a.action)) await taskTabs.grouping(p.tabId, () => groups.join(p.tabId, a, settings));
  signal.throwIfAborted();
  const result = await overlay.run(p.tabId, a, settings, (args, onDragStart) => taskTabs.duringAction(p.tabId, a, () => executeCheckedPage(p, args, signal, onDragStart, batchFeedback)), signal, batchFeedback?.continuousClick === true);
  if (['snapshot', 'find'].includes(a.action)) await taskTabs.observed(p.tabId);
  return a.diagnostics === true ? { ...result, timing: { ...result.timing, extensionMs: performance.now() - started } } : result;
}

async function localCondition(p, frameId, condition) {
  activeSignal?.throwIfAborted();
  if (isPaused() || navigating.has(p.tabId) || (revisions.get(p.tabId) || 0) !== p.revision) throw Error('STALE_TARGET：局部核验期间页面已跳转或暂停。');
  const result = await runPage(p, frameId, { action: 'check_state', condition });
  if (navigating.has(p.tabId) || (revisions.get(p.tabId) || 0) !== p.revision) throw Error('STALE_TARGET：局部核验期间页面已跳转。');
  return result;
}

const boundCondition = (condition, ref) => ref ? { state: condition.state, text: condition.text, ref } : condition;
async function requireCondition(p, frameId, condition, requireFocus = false) {
  const result = await localCondition(p, frameId, condition);
  if (!result.satisfied || (requireFocus && !result.focused)) throw Error('CONDITION_BEFORE_FAILED：动作前状态或选区不匹配。');
  return result;
}

async function executeCheckedPage(p, a, signal, onDragStart, batchFeedback) {
  const start = performance.now();
  if (!a.guard && !['select_text', 'check_state'].includes(a.action)) {
    // A host plan re-checks the modal state before every write and after every
    // wait; a sequence keeps its own expected state. Neither may write behind a
    // dialog, and neither ever accepts one.
    const checkModal = (batchFeedback?.sequence || batchFeedback?.program) && !['snapshot', 'find', 'inspect_target', 'read_target', 'check_state', 'wait', 'modal_state'].includes(a.action);
    const before = checkModal ? await runPage(p, 0, { action: 'modal_state' }) : [];
    const expected = batchFeedback?.sequence ? batchFeedback.expectedModalState : (Array.isArray(batchFeedback?.expectedModalState) ? batchFeedback.expectedModalState : []);
    if (checkModal && expected && before.some(ref=>!expected.includes(ref))) throw Error('UNEXPECTED_DIALOG：步骤之间出现新的模态弹窗，请核对后继续。');
    let result = await executePage(p, checkModal ? { ...a, expectedModalState: before } : a, signal, onDragStart, batchFeedback);
    if (checkModal && !result.unexpectedNavigation && (revisions.get(p.tabId)||0)===p.revision && !navigating.has(p.tabId)) {
      const after = await runPage(p, 0, { action: 'modal_state' });
      result = { ...result, modalState: after, ...(after.some(ref=>!before.includes(ref)) && { unexpectedDialog:true }) };
    }
    return a.diagnostics === true ? { ...result, timing: { pageActionMs: performance.now() - start } } : result;
  }
  const page = { pageId: p.id, revision: p.revision };
  const frameId = await frame(p, a);
  if (frameId !== 0 && a.action !== 'check_state') throw Error('INVALID_CONDITION：仅支持主文档。');
  if (a.action === 'check_state') {
    const condition = await localCondition(p, frameId, a.condition);
    return { ...page, condition, stateChangeVerified: condition.satisfied };
  }
  if (a.action === 'select_text' && !a.guard) {
    const result = await runPage(p, frameId, a);
    if (navigating.has(p.tabId) || (revisions.get(p.tabId) || 0) !== p.revision) return { ...page, ...result, unexpectedNavigation: true, stateChangeVerified: false };
    return { ...page, ...result };
  }

  const guard = { ...a.guard };
  const before = guard.before && await localCondition(p, frameId, guard.before);
  if (before && (!before.satisfied || (a.action === 'press' && !before.focused))) return { ...page, dispatched: false, stateChangeVerified: false,
    condition: before, verificationFailure: { code: 'CONDITION_BEFORE_FAILED', reason: '动作前状态或选区不匹配。' } };
  if (before) guard.before = boundCondition(guard.before, before.ref);
  let after = guard.after;
  if (before && ['selected','bold','italic','center'].includes(after?.state) &&
      ['ref','selector','role','name'].every(key => a.guard.before[key] === after[key])) after = boundCondition(after, before.ref);
  if (a.action === 'fill') {
    const target = await requireCondition(p, frameId, { ref: a.ref, selector: a.selector, role: a.role, name: a.name, state: 'ready' });
    a = { ...a, ref: target.ref };
    after = boundCondition(after, target.ref);
  }
  guard.after = after;
  if (guard.skipIfSatisfied || a.action === 'press' || a.action === 'fill') {
    const current = await localCondition(p, frameId, after);
    if (current.satisfied && guard.skipIfSatisfied) return { ...page, skipped: true, stateChangeVerified: true, condition: current };
    if (a.action === 'press' && (current.satisfied || current.mixed)) throw Error('CONDITION_FORMAT_AMBIGUOUS：目标格式已存在或混合，禁止自动切换。');
  }
  const actionStarted = performance.now();
  const result = await executePage(p, { ...a, guard, resolvedFrameId: frameId }, signal, onDragStart, { ...batchFeedback, defer: true });
  const actionMs = performance.now() - actionStarted;
  if (result.writeVerification?.targetReplaced) return { ...result, stateChangeVerified: false, verificationFailure: { code: 'TARGET_REPLACED_DURING_INPUT', reason: '目标已替换，请核对现有值，禁止重放。' } };
  if (result.unexpectedNavigation || result.verificationFailure || result.stateChangeVerified === false || !after) return result;
  const waitStarted = performance.now();
  const deadline = waitStarted + (guard.timeout ?? 1000);
  let condition;
  try {
    do {
      signal.throwIfAborted();
      condition = await localCondition(p, frameId, after);
      if (condition.satisfied) break;
      if (performance.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(80, Math.max(0, deadline - performance.now()))));
    } while (performance.now() <= deadline);
  } catch (error) {
    if (signal.aborted) throw error;
    return { ...result, stateChangeVerified: false, verificationFailure: { code: 'CONDITION_AFTER_FAILED', reason: error.message }, condition, next: '动作可能已派发，请核对当前状态，禁止重放。' };
  }
  const verified = condition?.satisfied === true;
  return { ...result, stateChangeVerified: verified, condition, ...(verified ? { next: '指定局部条件已核验，可继续明确的下一步。' } : { verificationFailure: { code: 'CONDITION_AFTER_FAILED', reason: '动作已派发，局部状态未满足；请核对，禁止重放。' }, next: '动作可能已派发，请核对当前状态，禁止重放。' }),
    ...(a.diagnostics === true && { timing: { beforeMs: actionStarted - start, pageActionMs: actionMs, conditionWaitMs: performance.now() - waitStarted } }) };
}

async function executePage(p, a, signal, onDragStart, batchFeedback) {
  signal.throwIfAborted();
  const f = Number.isInteger(a.resolvedFrameId) ? a.resolvedFrameId : await frame(p, a);
  Object.assign(a, { resolvedFrameId: f });
  const documentId = f !== 0 ? await frameDocument(p, f) : undefined;
  let result;
  if (a.action === 'snapshot') return observe(p, a);
  if (a.action === 'find') {
    const found = await runPage(p, f, a);
    if (navigating.has(p.tabId) || (revisions.get(p.tabId) || 0) !== p.revision || (f !== 0 && documentId !== await frameDocument(p, f))) throw Error('STALE_TARGET：查找期间页面已跳转。');
    return { ...found, pageId: p.id, frameId: f, revision: p.revision };
  }
  if (a.action === 'inspect_target') return { ...await runPage(p, f, a), frameId: f };
  if (a.action === 'read_target') return { ...await runPage(p, f, a), pageId: p.id, frameId: f, revision: p.revision };
  if (a.action === 'evaluate') { markDispatched(); result = await evaluate(p, a); }
  else if (['fill','type','insert_text','clear','press'].includes(a.action)) result = await native(p, a);
  else if (['select','check'].includes(a.action)) result = await runPage(p, f, a);
  else if (a.action === 'navigate' || a.action === 'reload') { markDispatched(); await navigate(p, a.action === 'reload' ? undefined : a.url, signal); result = { navigated: true }; }
  else if (a.action === 'handle_dialog') { markDispatched(); await cdp(p.tabId, 'Page.handleJavaScriptDialog', { accept: a.accept, promptText: a.text }); return { handled: true, pageId: p.id }; }
  else if (['clipboard_read','clipboard_write'].includes(a.action)) {
    if (a.action === 'clipboard_write') markDispatched();
    const r = await waitForBrowser(() => chrome.runtime.sendNativeMessage('com.emaostudio.browser', { action: a.action, text: a.text }), signal, '等待本机服务'); if (!r.ok) throw Error(r.error); return { ...r, clipboardScope: 'system', pageId: p.id };
  } else if (a.action === 'wait') {
    if (a.ready === true) {
      const condition = await runPage(p, f, { ...a, action: 'wait_ready' });
      signal.throwIfAborted();
      if (navigating.has(p.tabId) || (revisions.get(p.tabId) || 0) !== p.revision || (f !== 0 && documentId !== await frameDocument(p, f))) throw Error('STALE_TARGET：等待期间页面已跳转。');
      return { found: condition.satisfied, ...(condition.satisfied ? { readyRef: condition.ref } : { timeout: true }), pageId: p.id, revision: p.revision };
    }
    const end = Date.now() + Math.min(a.timeout ?? 1000, 600000), targeted=a.ref||a.selector||a.role||a.name||a.text; let found;
    while (Date.now() < end) {
      signal.throwIfAborted();
      if(navigating.has(p.tabId)||(revisions.get(p.tabId)||0)!==p.revision||(f!==0&&documentId!==await frameDocument(p,f)))throw Error('STALE_TARGET：等待期间页面已跳转。');
      if(targeted){found=a.text?await script(p,f,text=>({ok:true,value:(document.body.innerText||'').includes(text)}),[a.text]):await runPage(p, f, { ...a, action: 'exists' });if(found===!a.gone)return {found,pageId:p.id,revision:p.revision};}
      await new Promise(r=>setTimeout(r,100));
    }
    signal.throwIfAborted();return {found,waited:!targeted,timeout:!!targeted,pageId:p.id};
  } else if (['click','hover','upload','download','screenshot'].includes(a.action) && (a.ref || a.selector || a.role || a.name)) {
    const prep = await prepare(p, a, a.action === 'upload' && a.mode !== 'drop' ? 'upload' : 'click');
    try {
      if (a.action === 'click' || a.action === 'hover' || a.action === 'download') {
        if (a.action === 'download' && f !== 0) throw Error('框架内下载请使用 download_url。');
        const point = await marked(p, f, prep.proof, true, { action: a.action, overlayToken: a.overlayToken, overlayMotion: a.overlayMotion, visualTarget: prep.visualTarget, expectedModalState: a.expectedModalState });
        if (a.action === 'download') {
          markDispatched();
          pointerNeedsMove.add(p.tabId);
          result = await legacy('download', { tab: p.tabId, timeout: a.timeout }, { downloadPoint: point });
        } else if (a.action === 'click') {
          const reason = a.double ? 'double-click' : point.ordinary ? await hoverListenerReason(p, prep.proof) : point.eligibility;
          const ordinary = reason === 'ordinary';
          const previousPointerNeedsMove = pointerNeedsMove.has(p.tabId);
          const move = !ordinary || previousPointerNeedsMove;
          traceLatency('click-decision', { move, reason: ordinary && previousPointerNeedsMove ? 'previous-pointer-state' : reason, previousPointerNeedsMove, revision: p.revision });
          pointerNeedsMove.add(p.tabId);
          await mouseClick(p.tabId, point.x, point.y, { count: a.double ? 2 : 1, move, beforePress: async () => {
            if (a.guard?.before) await requireCondition(p, f, a.guard.before);
            await verifyClick(p, f, prep.proof, point, !move, a.expectedModalState);
            // Only a press that passed its last pre-dispatch check is a dispatch.
            markDispatched();
          } });
          // A completed main-document native button click has a known pointer
          // position and released button, even when hover required a real move.
          // The next click rechecks both hover chains. Keep uncertainty after
          // failed input, complex controls, frames, shadows or other actions.
          if (!a.double && ['ordinary', 'visible', 'css-hover', 'unreadable-stylesheet'].includes(point.eligibility)) pointerNeedsMove.delete(p.tabId);
          if (reason !== 'hover-listener' || pointerNeedsMove.has(p.tabId) !== previousPointerNeedsMove) hoverListenerCache.invalidate(p.tabId);
          traceLatency('pointer-state', { needsMove: pointerNeedsMove.has(p.tabId) });
          result = { dispatched: true };
        } else { pointerNeedsMove.add(p.tabId); markDispatched(); await cdp(p.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x:point.x,y:point.y }); result = { hovered: true }; }
      } else if (a.action === 'upload') {
        if (a.overlayToken) await script(p, f, async (proof, visual) => {
          const el = document.querySelector(`[${proof.attribute}="${proof.operationId}"]`);
          if (el) await globalThis.__EMAO_PAGE_TOOLS__.notifyVisual(visual, el);
          return { ok: true, value: true };
        }, [prep.proof, { action: 'upload', overlayToken: a.overlayToken, visualTarget: prep.visualTarget }]);
        if (a.mode === 'cdp') {
          const d = await cdp(p.tabId, 'DOM.getDocument', { depth: -1, pierce: true });
          const n = await cdp(p.tabId, 'DOM.querySelector', { nodeId: d.root.nodeId, selector: `[${prep.proof.attribute}="${prep.proof.operationId}"]` });
          if (!n.nodeId) throw Error('未找到 CDP 上传框，请使用 input 模式。');
          markDispatched();
          await cdp(p.tabId, 'DOM.setFileInputFiles', { nodeId: n.nodeId, files: a.paths }); result = { uploaded: a.paths.length, via: 'cdp' };
        } else if (a.mode === 'drop') {
          markDispatched();
          result = await script(p, f, (proof, files) => { const el = document.querySelector(`[${proof.attribute}="${proof.operationId}"]`); const dt = new DataTransfer(); for (const file of files) dt.items.add(new File([Uint8Array.from(atob(file.data), c => c.charCodeAt(0))], file.name, { type: file.type })); for (const type of ['dragenter','dragover','drop']) el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt })); return { ok: true, value: { uploaded: files.length, via: 'drop' } }; }, [prep.proof, a.files]);
        } else result = await runPage(p, f, { ...a, action: 'upload', filesData: a.files.map(v => ({ ...v, mimeType: v.type })) });
      } else {
        // A screenshot reads the target where it already is: it does not scroll,
        // focus, move the pointer or otherwise change the page. A viewport
        // offset is never published as a page offset.
        const box = await script(p, f, proof => {
          const find = root => root.querySelector(`[${proof.attribute}="${proof.operationId}"]`)
            || [...root.querySelectorAll('*')].map(e => e.shadowRoot && find(e.shadowRoot)).find(Boolean);
          const el = find(document);
          if (!el || document.documentElement.getAttribute(proof.attribute) !== proof.documentId) return { ok: false, error: 'STALE_REF：截图目标已变化。' };
          const r = el.getBoundingClientRect();
          return { ok: true, value: { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height,
            viewport: { x: scrollX, y: scrollY, width: innerWidth, height: innerHeight }, dpr: devicePixelRatio || 1 } };
        }, [prep.proof]);
        // The same bound as a plain screenshot: a look, not an archive.
        const raw = a.raw === true;
        const format = raw || a.format === 'png' ? 'png' : 'jpeg';
        const quality = Number.isInteger(a.quality) ? Math.max(20, Math.min(95, a.quality)) : 72;
        const maxDimension = Number.isInteger(a.maxDimension) ? Math.max(320, Math.min(4096, a.maxDimension)) : 1280;
        const region = { x: box.x, y: box.y, width: box.width, height: box.height };
        const scale = raw ? 1 : Math.min(1, maxDimension / (Math.max(region.width, region.height, 1) * box.dpr));
        // An element outside the visible area still has to be painted, so this
        // capture extends past the viewport on purpose. The page is not
        // resized, scrolled or otherwise changed by it.
        const r = await cdp(p.tabId, 'Page.captureScreenshot', { format, ...(format === 'jpeg' && { quality }),
          clip: { ...region, scale }, captureBeyondViewport: true });
        result = describeShot({ data: r.data, format, quality, region, viewport: box.viewport, scale, dpr: box.dpr, url: p.url, element: true });
      }
    } finally {
      const released = await runPage(p, f, { action: 'native_release', operationId: prep.proof.operationId }).catch(() => null);
      if (a.action === 'click' && result && released?.outputChanged) result.outputChanged = true;
    }
  } else if (a.action === 'screenshot' && a.fullPage) {
    // fullPage keeps its original meaning: the whole document as an unlimited
    // PNG. It is the archive path, so it takes no limiting option.
    const m = await cdp(p.tabId, 'Page.getLayoutMetrics'); const box = m.cssContentSize;
    const dpr = await script(p, 0, () => ({ ok: true, value: devicePixelRatio || 1 })).catch(() => 1);
    const r = await cdp(p.tabId, 'Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { ...box, scale: 1 } });
    result = describeShot({ data: r.data, format: 'png', region: { x: 0, y: 0, width: box.width, height: box.height },
      viewport: { x: 0, y: 0, width: box.width, height: box.height }, scale: 1, dpr, url: p.url,
      extra: { fullPage: true, truncated: false, next: 'fullPage 是未限量的整页原图（PNG）；需要限量图请不要使用 fullPage。' } });
  } else {
    if (['click','hover','wheel','drag','download'].includes(a.action)) pointerNeedsMove.add(p.tabId);
    if (a.overlayToken && ['click', 'wheel', 'drag'].includes(a.action)) {
      await script(p, 0, ({ action, x, y, x2, y2 }) => {
        const overlay = globalThis.__EMAO_OVERLAY__;
        if (action === 'wheel') overlay?.avoid({ x: x ?? 100, y: y ?? 100 });
        else if (Number.isFinite(x) && Number.isFinite(y)) overlay?.avoid({ x, y });
        if (action === 'drag' && Number.isFinite(x2) && Number.isFinite(y2)) overlay?.avoid({ x: x2, y: y2 });
        return { ok: true, value: true };
      }, [a]).catch(() => {});
    }
    markDispatched();
    result = await legacy(a.action, { ...a, tab: p.tabId }, { onDragStart });
  }
  signal.throwIfAborted();
  const value = { ...result, pageId: p.id, revision: revisions.get(p.tabId) || 0 };
  if (batchFeedback && !['navigate','reload'].includes(a.action) && (navigating.has(p.tabId) || value.revision !== p.revision || (f !== 0 && documentId !== await frameDocument(p, f).catch(() => null)))) return { ...value, unexpectedNavigation:true };
  if (batchFeedback?.defer === true) return value;
  if (['evaluate','screenshot','download','download_url'].includes(a.action)) return value;
  const settleObservation = (a.action === 'click' || a.action === 'press' && a.key === 'Enter') && !navigating.has(p.tabId) && value.revision === p.revision
    ? { timeout: batchFeedback?.sequence ? 360 : 180, outputChanged: value.outputChanged } : undefined;
  delete value.outputChanged;
  const observed = await feedback(p, { ...a, settleObservation, frameId: f, frame: undefined, frameRef: undefined }, value);
  if (batchFeedback && !['navigate','reload'].includes(a.action) && observed.observation && observed.observation.revision !== value.revision) return { ...observed, unexpectedNavigation:true };
  return observed;
}
connect();
