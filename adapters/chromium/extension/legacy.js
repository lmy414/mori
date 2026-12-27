import { waitForBrowser } from './browser-wait.js';
import { pageSnapshot, pageAct, pageSetFiles, pageDropFiles, pageRef } from './page.js';
const PAUSED_ERROR='网页操作已被用户暂停，请等待用户恢复。';
const debuggerController = globalThis.chrome && createDebuggerController(chrome, {
  onStateChanged: () => globalThis.emaoBrowserStateChanged?.(),
});
const { cdp, detachAll, getSignal, isPaused, setPaused, setSignal, watchDialog, raceDialog, dialogOpen } = debuggerController ?? {};
function tabFor(params){if(!params.tab)throw Error('EXPLICIT_TARGET_REQUIRED');return chrome.tabs.get(params.tab);}
// ---------- 截图 ----------
// The real pixel size of an encoded image, so a screenshot never claims a size
// it does not have. Only the header is decoded.
function imageSize(data, format) {
  try {
    const head = atob(data.slice(0, 96000));
    const bytes = new Uint8Array(head.length);
    for (let index = 0; index < head.length; index += 1) bytes[index] = head.charCodeAt(index);
    if (format === 'png') {
      if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null;
      const view = new DataView(bytes.buffer);
      return { width: view.getUint32(16), height: view.getUint32(20) };
    }
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    const view = new DataView(bytes.buffer);
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue; }
      const marker = bytes[offset + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      offset += 2 + view.getUint16(offset + 2);
    }
    return null;
  } catch { return null; }
}

// How many bytes a base64 payload decodes to, without decoding it.
function decodedLength(data) {
  const clean = /\s/.test(data) ? data.replace(/\s+/g, '') : data;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(clean.length / 4) * 3 - padding);
}

// One shape for every screenshot: the captured region in page coordinates, the
// visible area at capture time, the real image size and the pixel ratio that
// maps image pixels back to the page.
function describeShot({ data, format, quality, region, viewport, scale, dpr, url, restoredWindow, element = false, extra = {} }) {
  const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
  const measured = imageSize(data, format);
  const expected = { width: Math.round(region.width * scale * dpr), height: Math.round(region.height * scale * dpr) };
  const image = measured ?? expected;
  // A capture that came back with a different shape was cropped somewhere: the
  // requested region is not what the image shows, so it must not be published
  // as if it were.
  if (measured && (Math.abs(measured.width - expected.width) > 1 || Math.abs(measured.height - expected.height) > 1)) {
    const expectedRatio = expected.width / expected.height, measuredRatio = measured.width / measured.height;
    if (Math.abs(expectedRatio - measuredRatio) / expectedRatio > 0.01) {
      throw Error(`SCREENSHOT_REGION_MISMATCH：请求区域 ${expected.width}×${expected.height}，实际截到 ${measured.width}×${measured.height}（被截断）；请用 raw:true 或 saveTo 获取原图后核对。`);
    }
  }
  const pixelRatio = region.width ? image.width / region.width : scale * dpr;
  const limited = scale < 1 || format !== 'png';
  const base64Length = data.length;
  return {
    data, mimeType, format, ...(format === 'jpeg' && { quality }),
    // bytes keeps its old meaning, the length of the base64 payload. The real
    // size of the image is imageBytes; the two are not the same number.
    bytes: base64Length, base64Length, imageBytes: decodedLength(data),
    bytesNote: 'bytes 与 base64Length 是 base64 载荷长度；imageBytes 是解码后的实际图像字节数。',
    // The real pixel size. It is not called `image`: the host strips that key
    // because older adapters used it for the base64 payload.
    imageSize: image,
    // Page coordinates of what was captured, and the visible area when it was taken.
    page: { x: region.x, y: region.y, width: region.width, height: region.height },
    viewport,
    scale, devicePixelRatio: dpr, pixelRatio,
    // Kept for older callers: image size, region size and the region itself.
    width: image.width, height: image.height, pageWidth: region.width, pageHeight: region.height,
    clip: { x: region.x, y: region.y, width: region.width, height: region.height },
    coordinates: {
      pixelRatio, offsetX: region.x, offsetY: region.y,
      imageToPage: 'page.x = image.x / pixelRatio + page.x；page.y = image.y / pixelRatio + page.y',
      viewportToPage: 'page.x = viewport.x + viewportOrigin.x；page.y = viewport.y + viewportOrigin.y（viewportOrigin 就是返回的 viewport 字段：视口原点的页面坐标）',
    },
    ...(element && { element: true }),
    ...(limited && { truncated: true, next: '图像已限量（缩放或压缩）；需要原始像素用 raw:true，或用 saveTo 保存原图。' }),
    ...extra,
    url, ...(restoredWindow && { restoredWindow }),
  };
}

// ---------- 动作 ----------

const STUCK = Symbol('stuck');
function withTimeout(promise, ms) {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(STUCK), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

async function stuckError(api, attached, tabId, what, ms) {
  const t = await api.tabs.get(tabId).catch(() => null);
  const w = t ? await api.windows.get(t.windowId).catch(() => null) : null;
  const facts = t
    ? [`status=${t.status}`, `active=${t.active}`, `discarded=${t.discarded}`, ...('frozen' in t ? [`frozen=${t.frozen}`] : []), `debugger=${attached.has(tabId)}`]
    : ['标签页已不存在'];
  if (w) facts.push(`window=${w.state}${w.focused ? '/focused' : ''}`);
  return new Error(`标签页 ${tabId} 在 ${ms / 1000} 秒内没有响应 ${what}（${facts.join('，')}）。可能被 Edge 冻结、页面卡住或开着弹窗。把 Edge 窗口切到前台，或 reload 这个标签页后重试。`);
}

async function exec(tabId, func, args = [], world = 'ISOLATED', ms = 10000) {
  getSignal()?.throwIfAborted(); if(isPaused())throw Error(PAUSED_ERROR);
  const out = await withTimeout(chrome.scripting.executeScript({ target: { tabId }, func, args, world }), ms);
  if (out === STUCK) throw await debuggerController.stuckError(tabId, '脚本注入', ms);
  const [res] = out;
  if (res?.result?.error) throw new Error(res.result.error);
  return res?.result;
}

export function createDebuggerController(api, { onStateChanged } = {}) {
  let paused = false, pauseSet = false, operationSignal;
  let transition, latestPause;
  const attached = new Set(), attaching = new Map(), watched = new Set(), dialogs = new Set(), dialogWaiters = new Map();
  const dialogError = () => Error('DIALOG_OPEN：页面出现原生对话框，动作可能已经派发，先核对并处理弹窗，禁止重放。');
  function raceDialog(tabId, work) {
    if (dialogs.has(tabId)) return Promise.reject(dialogError());
    if (!watched.has(tabId)) return work();
    let rejectDialog;
    const interrupted = new Promise((_, reject) => { rejectDialog = reject; });
    const waiters = dialogWaiters.get(tabId) ?? new Set();
    dialogWaiters.set(tabId, waiters); waiters.add(rejectDialog);
    return Promise.race([Promise.resolve().then(() => { if (dialogs.has(tabId)) throw dialogError(); return work(); }), interrupted]).finally(() => {
      waiters.delete(rejectDialog); if (!waiters.size) dialogWaiters.delete(tabId);
    });
  }
  api.debugger.onEvent?.addListener((src, method) => {
    if (method === 'Page.javascriptDialogOpening') {
      dialogs.add(src.tabId);
      for (const reject of dialogWaiters.get(src.tabId) ?? []) reject(dialogError());
    } else if (method === 'Page.javascriptDialogClosed') dialogs.delete(src.tabId);
  });
  async function watchDialog(tabId) {
    if (dialogs.has(tabId)) throw dialogError();
    if (watched.has(tabId)) return;
    await cdp(tabId, 'Page.enable');
    watched.add(tabId);
    if (dialogs.has(tabId)) throw dialogError();
  }
  let startup = api.storage.local.get({ paused: false }).then(state => {
    if (!pauseSet) paused = state.paused;
  }, () => {}).finally(() => { startup = undefined; });

  function enqueueTransition(run) {
    const task = (transition ?? Promise.resolve()).then(run);
    const clear = () => { if (transition === settled) transition = undefined; };
    const settled = task.then(clear, clear);
    transition = settled;
    return task;
  }

  async function detachTargets() {
    await Promise.allSettled(attaching.values());
    // 后台重启后 attached 会丢失，所以再查一遍浏览器里所有被调试的标签页。
    const targets = await api.debugger.getTargets().catch(() => []);
    const ids = new Set([...attached, ...targets.filter(t => t.attached && t.tabId).map(t => t.tabId)]);
    for (const tabId of ids) { try { await api.debugger.detach({ tabId }); } catch { /* 不是本扩展挂的，或已断开 */ } }
    attached.clear();
    watched.clear(); dialogs.clear();
  }

  async function setPaused(value) {
    const next = !!value;
    paused = next;
    pauseSet = true;
    const task = enqueueTransition(async () => {
      try { await api.storage.local.set({ paused: next }); }
      finally { if (next) await detachTargets(); }
    });
    if (next) latestPause = transition;
    onStateChanged?.();
    return task;
  }

  function attach(tabId) {
    let task = attaching.get(tabId);
    if (!task) {
      task = api.debugger.attach({ tabId }, '1.3').catch(error => {
        if (!/already attached/i.test(String(error))) throw error;
      }).then(() => { attached.add(tabId); }).finally(() => { attaching.delete(tabId); });
      attaching.set(tabId, task);
    }
    return task;
  }

  // chrome.debugger：用于真实鼠标点击、按键、截图和设置文件。第一次需要时挂上，之后一直保持。
  async function cdp(tabId, method, params = {}, ms = 10000) {
    const signal = operationSignal;
    if (startup && !pauseSet) await waitForBrowser(() => startup, signal, '读取暂停状态');
    let retry = true;
    for (;;) {
      signal?.throwIfAborted();
      if (paused) throw Error(PAUSED_ERROR);
      if (transition) { await waitForBrowser(() => transition, signal, '等待调试器暂停或恢复'); continue; }

      const cached = attached.has(tabId);
      if (!cached) {
        const pause = latestPause;
        await waitForBrowser(() => attach(tabId), signal, '连接浏览器调试器');
        if (latestPause !== pause) {
          await latestPause;
          throw Error(PAUSED_ERROR);
        }
        signal?.throwIfAborted();
        if (transition) continue;
      }

      let out;
      try {
        const send = () => withTimeout(api.debugger.sendCommand({ tabId }, method, params), ms);
        out = method === 'Page.handleJavaScriptDialog' || method === 'Page.enable' ? await send() : await raceDialog(tabId, send);
      }
      catch (error) {
        if (/detached while handling command/i.test(String(error))) {
          attached.delete(tabId);
          watched.delete(tabId); dialogs.delete(tabId);
          throw error;
        }
        if (!/not attached/i.test(String(error))) throw error;
        attached.delete(tabId);
        watched.delete(tabId); dialogs.delete(tabId);
        if (!cached || !retry) throw error;
        retry = false;
        continue;
      }
      if (out === STUCK) throw await stuckError(api, attached, tabId, method, ms);
      return out;
    }
  }

  // 用户点掉调试提示条，等同于暂停：不再自动挂回去。
  api.debugger.onDetach.addListener((src, reason) => {
    attached.delete(src.tabId);
    watched.delete(src.tabId); dialogs.delete(src.tabId);
    if (reason === 'canceled_by_user' && !paused) return setPaused(true).catch(() => {});
  });
  api.tabs.onRemoved.addListener(id => { attached.delete(id); watched.delete(id); dialogs.delete(id); });

  return {
    cdp, setPaused, watchDialog, raceDialog, dialogOpen: tabId => dialogs.has(tabId),
    detachAll: () => enqueueTransition(detachTargets),
    isPaused: () => paused,
    attachedTabs: () => [...attached],
    setSignal: signal => { operationSignal = signal; },
    getSignal: () => operationSignal,
    stuckError: (tabId, what, ms) => stuckError(api, attached, tabId, what, ms),
  };
}

async function mouseClick(tabId, x, y, { button = 'left', count = 1, move = true, beforePress } = {}) {
  if (move) await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await beforePress?.();
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: count });
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: count });
}

const KEYS = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Space: 32, Home: 36, End: 35, PageUp: 33, PageDown: 34 };
async function pressKey(tabId, combo) {
  const parts = combo.split('+');
  const key = parts.pop();
  const mods = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
  const modifiers = parts.reduce((m, p) => m | (mods[p] || 0), 0);
  const code = KEYS[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const base = { modifiers, windowsVirtualKeyCode: code, key: key === 'Space' ? ' ' : key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key };
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
  if (key.length === 1 && !modifiers) await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'char', text: key, ...base });
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

async function run(action, params, { onDragStart, downloadPoint } = {}) {
  // 这三个不是网页操作，暂停时也可用
  if (action === 'status') return { paused: isPaused(), attachedTabs: debuggerController.attachedTabs(), version: chrome.runtime.getManifest().version };
  if (action === 'setPaused') { await setPaused(params.paused); return { paused: isPaused() }; }
  if (action === 'reload_extension') { setTimeout(() => chrome.runtime.reload(), 100); return { reloading: true }; }
  if (isPaused()) throw new Error(PAUSED_ERROR);
  // selector：用 CSS 选择器代替 ref（脚本用它定位，不必先 snapshot）。index 选第几个，负数从后数。
  if (params.selector && !params.ref && action !== 'snapshot') {
    const t = await tabFor(params);
    const r = await exec(t.id, pageRef, [params.selector, params.index ?? 0]);
    params = { ...params, tab: t.id, ref: r.ref };
  }
  switch (action) {
    case 'tabs': {
      const tabs = await chrome.tabs.query({});
      return tabs.map((t) => ({ tab: t.id, active: t.active, title: t.title, url: t.url }));
    }
    case 'open': {
      if (params.newTab === false) { const t = await tabFor(params); await chrome.tabs.update(t.id, { url: params.url, active: true }); return { tab: t.id }; }
      const t = await chrome.tabs.create({ url: params.url, active: true });
      return { tab: t.id };
    }
    case 'focus': { const t = await tabFor(params); await chrome.tabs.update(t.id, { active: true }); await chrome.windows.update(t.windowId, { focused: true }); return { tab: t.id }; }
    case 'reload': { const t = await tabFor(params); await chrome.tabs.reload(t.id); return { tab: t.id }; }
    case 'snapshot': {
      const t = await tabFor(params);
      const r = await exec(t.id, pageSnapshot, [{ limit: params.limit, maxText: params.maxText, ref: params.ref, query: params.query }]);
      return { tab: t.id, ...r };
    }
    case 'click': {
      const t = await tabFor(params);
      let x = params.x, y = params.y, name = '';
      if (params.ref) { const p = await exec(t.id, pageAct, ['locate', { ref: params.ref }]); ({ x, y, name } = p); await new Promise((r) => setTimeout(r, 120)); }
      if (typeof x !== 'number' || typeof y !== 'number') throw new Error('click 需要 ref，或 x 和 y（视口 CSS 像素）');
      await mouseClick(t.id, x, y, { count: params.double ? 2 : 1, button: params.button || 'left' });
      return { clicked: true, name, x: Math.round(x), y: Math.round(y) };
    }
    case 'fill': {
      const t = await tabFor(params);
      return exec(t.id, pageAct, ['fill', { ref: params.ref, text: params.text }]);
    }
    case 'type': {
      const t = await tabFor(params);
      if (params.ref) { const p = await exec(t.id, pageAct, ['locate', { ref: params.ref }]); await mouseClick(t.id, p.x, p.y); }
      await cdp(t.id, 'Input.insertText', { text: params.text ?? '' });
      return { typed: (params.text ?? '').length };
    }
    case 'press': {
      const t = await tabFor(params);
      await pressKey(t.id, params.key || 'Enter');
      return { pressed: params.key || 'Enter' };
    }
    case 'select': { const t = await tabFor(params); return exec(t.id, pageAct, ['select', { ref: params.ref, text: params.text }]); }
    case 'scroll': { const t = await tabFor(params); return exec(t.id, pageAct, ['scroll', params]); }
    case 'hover': {
      const t = await tabFor(params);
      const p = await exec(t.id, pageAct, ['locate', { ref: params.ref }]);
      await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
      return { hovered: true, name: p.name };
    }
    case 'wheel': {
      // 真实的滚轮事件，用于画布类页面的平移或缩放。dx/dy 为像素，正数向右/向下
      const t = await tabFor(params);
      const x = params.x ?? 100, y = params.y ?? 100;
      await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      // mouseWheel 会等页面画完下一帧才返回。窗口最小化或在后台时一直不返回，这里给它 3 秒，超时也当作已发出。
      const sent = await withTimeout(cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: params.dx || 0, deltaY: params.dy || 0, modifiers: params.ctrl ? 2 : 0 }, 30000), 3000);
      return { wheeled: true, x, y, dx: params.dx || 0, dy: params.dy || 0, ...(sent === STUCK ? { note: '页面没有确认收到（窗口可能在后台），用截图核对' } : {}) };
    }
    case 'drag': {
      // 按住左键从 (x,y) 拖到 (x2,y2)，中间分 10 步
      const t = await tabFor(params);
      const { x, y, x2, y2 } = params;
      if ([x, y, x2, y2].some((v) => typeof v !== 'number')) throw new Error('drag 需要 x、y、x2、y2');
      await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      const steps = 10, stepDuration = 16;
      onDragStart?.(steps * stepDuration);
      for (let i = 1; i <= steps; i++) {
        await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + ((x2 - x) * i) / steps, y: y + ((y2 - y) * i) / steps, button: 'left', buttons: 1 });
        await new Promise((r) => setTimeout(r, stepDuration));
      }
      await cdp(t.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', buttons: 0, clickCount: 1 });
      return { dragged: true, from: [x, y], to: [x2, y2] };
    }
    case 'upload': {
      // files: [{ name, type, data(base64) }]，由服务端从本地路径读出后传入
      const t = await tabFor(params);
      if (params.mode === 'drop') return exec(t.id, pageDropFiles, [params.ref, params.files]);
      if (params.mode === 'cdp') {
        // 给目标打一个临时属性，用 DOM.querySelector 找到节点；隐藏的文件框也能设置。
        const mark = `emao${Date.now()}`;
        await exec(t.id, (ref, m) => { const el = window.__emaoLegacyPage?.refs.get(ref)?.deref(); if (!el) return { error: `ref ${ref} 已失效` }; el.setAttribute('data-emao-upload', m); return { ok: true }; }, [params.ref, mark]);
        const doc = await cdp(t.id, 'DOM.getDocument', { depth: -1, pierce: true });
        const found = await cdp(t.id, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector: `[data-emao-upload="${mark}"]` });
        if (!found.nodeId) throw new Error('没找到上传框（可能在 iframe 或封闭 Shadow DOM 中）');
        await cdp(t.id, 'DOM.setFileInputFiles', { files: params.paths, nodeId: found.nodeId });
        await exec(t.id, (m) => document.querySelector(`[data-emao-upload="${m}"]`)?.removeAttribute('data-emao-upload'), [mark]);
        return { uploaded: params.paths.length, via: 'cdp' };
      }
      return exec(t.id, pageSetFiles, [params.ref, params.files]);
    }
    case 'screenshot': {
      const t = await tabFor(params);
      await chrome.tabs.update(t.id, { active: true });
      // 窗口最小化时 Edge 不渲染页面，截图会一直等。先还原窗口：聚焦会恢复到最小化前的大小，不行再设成 normal。
      let restoredWindow = false;
      const win = await chrome.windows.get(t.windowId);
      if (win.state === 'minimized') {
        await chrome.windows.update(t.windowId, { focused: true });
        if ((await chrome.windows.get(t.windowId)).state === 'minimized') await chrome.windows.update(t.windowId, { state: 'normal' });
        restoredWindow = true;
        await new Promise((r) => setTimeout(r, 500));
      }
      await new Promise((r) => setTimeout(r, 150));
      let elementBox;
      // The element is read where it is; a screenshot never scrolls the page.
      if (params.ref) { elementBox = await exec(t.id, (ref) => { const el = window.__emaoLegacyPage?.refs.get(ref)?.deref(); if (!el) return { error: 'STALE_REF：截图目标已变化。' }; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }, [params.ref]); }
      // A screenshot is a look, not an archive: bound it by default and say how
      // the image maps back to page coordinates. raw:true keeps the original.
      const raw = params.raw === true;
      const format = raw || params.format === 'png' ? 'png' : 'jpeg';
      const quality = Number.isInteger(params.quality) ? Math.max(20, Math.min(95, params.quality)) : 72;
      const maxDimension = Number.isInteger(params.maxDimension) ? Math.max(320, Math.min(4096, params.maxDimension)) : 1280;
      // Read after any scroll the caller asked for, so the region below is in
      // page coordinates of the document as it is now.
      const metrics = await exec(t.id, () => ({ w: innerWidth, h: innerHeight, sx: scrollX, sy: scrollY, dpr: devicePixelRatio || 1, url: location.href }));
      const viewport = { x: metrics.sx, y: metrics.sy, width: metrics.w, height: metrics.h };
      // A viewport screenshot captures exactly the visible area: no scrolling, no
      // viewport change and no extension past what is on screen. An element
      // region is captured in page coordinates and painted even when it lies
      // outside the visible area.
      if (elementBox?.error) throw Error(elementBox.error);
      const region = elementBox
        ? { x: elementBox.x + metrics.sx, y: elementBox.y + metrics.sy, width: elementBox.width, height: elementBox.height }
        : { ...viewport };
      const scale = raw ? 1 : Math.min(1, maxDimension / (Math.max(region.width, region.height, 1) * metrics.dpr));
      // The region is always named explicitly, so what comes back can be checked
      // against it. A viewport capture never extends past the visible area.
      const r = await cdp(t.id, 'Page.captureScreenshot', { format, ...(format === 'jpeg' && { quality }),
        clip: { x: region.x, y: region.y, width: region.width, height: region.height, scale },
        ...(elementBox && { captureBeyondViewport: true }) });
      return describeShot({ data: r.data, format, quality, region, viewport, scale, dpr: metrics.dpr, url: metrics.url, restoredWindow, element: Boolean(elementBox) });
    }
    case 'eval': {
      const t = await tabFor(params);
      return exec(t.id, (script) => { try { const v = (0, eval)(script); return { result: v instanceof Promise ? '（返回 Promise；改用同步表达式）' : JSON.parse(JSON.stringify(v ?? null)) }; } catch (e) { return { error: String(e) }; } }, [params.script], 'MAIN');
    }
    case 'wait': {
      const t = await tabFor(params);
      const until = Date.now() + Math.min(params.timeout || 1000, 600000);
      if (!params.text) { await new Promise((r) => setTimeout(r, Math.min(params.timeout || 1000, 600000))); return { waited: true }; }
      while (Date.now() < until) {
        const found = await exec(t.id, (text) => (document.body.innerText || '').includes(text), [params.text]).catch(() => false);
        if (found === !params.gone) return { found: !params.gone, text: params.text };
        await new Promise((r) => setTimeout(r, 1000));
      }
      return { found: Boolean(params.gone), timeout: true, text: params.text };
    }
    case 'download_url': {
      // 用浏览器下载一个地址（带登录 Cookie），等待完成后返回本地文件路径
      const id = await chrome.downloads.download({ url: params.src, conflictAction: 'uniquify', saveAs: false, ...(params.filename ? { filename: params.filename } : {}) });
      return waitDownload(id, params.timeout || 300000);
    }
    case 'download': {
      // 点击页面上的下载按钮，等待浏览器产生的下一个下载完成
      const t = await tabFor(params);
      const created = new Promise((resolve) => {
        const fn = (item) => { chrome.downloads.onCreated.removeListener(fn); resolve(item.id); };
        chrome.downloads.onCreated.addListener(fn);
        setTimeout(() => { chrome.downloads.onCreated.removeListener(fn); resolve(null); }, 20000);
      });
      const p = downloadPoint ?? await exec(t.id, pageAct, ['locate', { ref: params.ref }]);
      await mouseClick(t.id, p.x, p.y);
      const id = await created;
      if (id === null) throw new Error('点击后 20 秒内没有出现下载；可能需要先在弹出的菜单中选择');
      return waitDownload(id, params.timeout || 300000);
    }
    default: throw new Error(`未知动作 ${action}`);
  }
}

function waitDownload(id, timeout) {
  return new Promise((resolve, reject) => {
    const signal=getSignal();
    const clean=()=>{clearTimeout(timer);chrome.downloads.onChanged.removeListener(fn);signal?.removeEventListener('abort',abort);};
    const abort=()=>{clean();reject(new Error('下载等待已取消；浏览器可能继续下载，请先核对下载记录。'));};
    const timer = setTimeout(() => { clean(); reject(new Error('下载超时')); }, timeout);
    const check = async () => {
      const [item] = await chrome.downloads.search({ id });
      if (item?.state === 'complete') { clean(); resolve({ downloadId: id, filename: item.filename, bytes: item.fileSize, url: item.finalUrl || item.url, mime: item.mime }); }
      else if (item?.state === 'interrupted') { clean(); reject(new Error(`下载中断：${item.error}`)); }
    };
    const fn = (delta) => { if (delta.id === id) check(); };
    chrome.downloads.onChanged.addListener(fn);
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)return abort();
    check();
  });
}

export { run, exec, cdp, mouseClick, pressKey, detachAll, setSignal, setPaused, isPaused, watchDialog, raceDialog, dialogOpen, describeShot, imageSize };
