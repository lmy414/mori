import { groupedActions } from './tab-groups.js';

const visualMessage = 'emao_overlay_action';
const pauseMessage = 'emao_overlay_pause';
const synchronizedActions = new Set(['click', 'hover', 'fill', 'type', 'insert_text', 'clear', 'select', 'check', 'download', 'upload', 'press', 'select_text']);

// Call from the isolated world at the point where the action resolves its target.
export function notifyVisual(a, element) {
  if (!a.overlayToken || document.hidden) return;
  const rect = element?.getBoundingClientRect();
  if (!rect?.width || !rect.height) return;
  let box = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, w = window;
  while (w !== w.top) {
    const owner = w.frameElement;
    if (!owner) break;
    const b = owner.getBoundingClientRect();
    const sx = b.width / (owner.offsetWidth || b.width || 1), sy = b.height / (owner.offsetHeight || b.height || 1);
    box = { x: b.x + (box.x + owner.clientLeft) * sx, y: b.y + (box.y + owner.clientTop) * sy,
      width: box.width * sx, height: box.height * sy };
    w = w.parent;
  }
  const top = w === w.top;
  if (!top) box = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const wait = synchronizedActions.has(a.action);
  const api = globalThis.browser ?? globalThis.chrome;
  const sent = api.runtime.sendMessage({ type: visualMessage, token: a.overlayToken, top, point, box, wait, target: a.visualTarget });
  if (!wait) { void sent.catch(() => {}); return; }
  return sent.catch(() => false).then(ready => {
    if (ready !== true) throw Error('操作已取消。');
    const current = element.getBoundingClientRect();
    if (!element.isConnected || Math.hypot(current.x + current.width / 2 - rect.x - rect.width / 2,
      current.y + current.height / 2 - rect.y - rect.height / 2) > 4) throw Error('STALE_TARGET：指针移动期间目标位置已变化，请重新观察。');
  });
}

export function visualTarget(element, name) {
  const text = String(name || '').trim();
  if (!text || text.length > 36 || /[\r\n\t]|password|secret|token|credential|密码|口令|令牌|密钥|\b[A-Za-z0-9_-]{20,}\b/i.test(text)) return '';
  if (element.matches('input,textarea,[contenteditable]') && (!element.getAttribute('aria-label') && !element.labels?.length || element.type === 'password')) return '';
  if (element.isContentEditable || element.value === text) return '';
  return text;
}

export function createOverlayController(api, adapter, waitForBrowser = work => work()) {
  const chrome = typeof api.tabs.executeScript !== 'function';
  const states = new Map();
  const preferencesOf = settings => ({ trajectory: settings?.trajectory ?? 'full', trajectoryExplicit: settings?.trajectoryExplicit === true });

  async function command(tabId, frameId, message, inject = false, signal, generation) {
    const cancelled = () => signal?.aborted || generation !== undefined && states.get(tabId)?.generation !== generation;
    if (cancelled()) return false;
    const send = () => waitForBrowser(() => api.tabs.sendMessage(tabId, { emaoOverlay: message }, { frameId }), signal, '等待页面轨迹', 4000);
    try { return await send(); } catch { /* Receiver may not be installed. */ }
    if (!inject || cancelled()) return !cancelled();
    try {
      if (chrome) {
        await waitForBrowser(() => api.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['overlay.js'] }), signal, '加载页面轨迹', 4000);
      } else {
        await api.tabs.executeScript(tabId, { frameId, matchAboutBlank: true, file: 'overlay.js' });
      }
      if (!cancelled()) return await send();
    } catch { /* A tab may navigate, close, or reject extension scripts. */ }
    return !cancelled();
  }

  function forTab(tabId) {
    if (!states.has(tabId)) states.set(tabId, { queue: Promise.resolve(), frame: 0, generation: 0 });
    return states.get(tabId);
  }

  function enqueue(state, job) {
    const next = state.queue.then(job);
    state.queue = next.catch(() => {});
    return next;
  }

  async function allFrames(tabId, message) {
    const frames = await waitForBrowser(() => api.webNavigation.getAllFrames({ tabId }).catch(() => null), undefined, '读取轨迹框架', 4000);
    await Promise.all((frames || [{ frameId: 0 }]).map(({ frameId }) => command(tabId, frameId, message)));
  }

  function disable(tabId) {
    const state = forTab(tabId);
    state.current = undefined;
    state.generation++;
    state.frame = 0;
    return enqueue(state, () => allFrames(tabId, { type: 'destroy' }));
  }

  async function disableAll() {
    const tabs = await api.tabs.query({});
    await Promise.all(tabs.map(({ id }) => disable(id)));
  }

  async function pauseAll() {
    await Promise.all([...states].map(async ([tabId, state]) => {
      state.current = undefined;
      state.generation++;
      await command(tabId, state.frame, { type: 'pause' });
    }));
  }

  // Confirmation, verification and unconfirmed-outcome prompts are never
  // hidden by a trajectory tier.
  async function confirmation(tabId, settings, status = 'confirmation') {
    const state = forTab(tabId);
    const generation = state.generation;
    // Clearing a host-side wait never mounts an overlay just to hide it.
    await enqueue(state, () => command(tabId, state.frame, { type: 'status', status, preferences: preferencesOf(settings) }, status !== 'clear', undefined, generation));
  }
  api.tabs.onRemoved.addListener(tabId => states.delete(tabId));
  api.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
    const state = states.get(tabId);
    if (!state || frameId !== 0 && frameId !== state.frame) return;
    state.current = undefined;
    state.generation++;
    state.frame = 0;
  });

  function draw(tabId, state, current, frame, visual) {
    const { action, double, dx, dy, preferences, signal, token } = current;
    const generation = state.generation;
    const drawn = enqueue(state, async () => {
      if (state.generation !== generation || signal?.aborted) return false;
      if (state.frame !== frame) {
        await command(tabId, state.frame, { type: 'mute' });
        state.frame = frame;
      }
      current.frames.add(frame);
      return command(tabId, frame, { type: 'draw', ...visual, token, action, double, dx, dy, preferences, pointer: current.pointer, continuousClick: current.continuousClick }, true, signal, generation);
    });
    if (!visual.wait || !signal) return drawn.then(result => result !== false && !signal?.aborted);
    let cancel;
    const cancelled = new Promise(resolve => {
      cancel = () => { void command(tabId, frame, { type: 'cancel', token }); resolve(false); };
      signal.addEventListener('abort', cancel, { once: true });
    });
    if (signal.aborted) cancel();
    return Promise.race([drawn.then(result => result !== false && !signal.aborted), cancelled]).finally(() => signal.removeEventListener('abort', cancel));
  }

  function handleMessage(message, sender, pause) {
    if (sender.id !== api.runtime.id || !sender.tab) return;
    if (message?.type === pauseMessage) return pause(true);
    if (message?.type !== visualMessage) return;
    const tabId = sender.tab.id, state = states.get(tabId), current = state?.current;
    if (!current || current.token !== message.token || current.signal?.aborted) return Promise.resolve(false);
    const { point, box, top } = message;
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    const ready = draw(tabId, state, current, top ? 0 : sender.frameId ?? 0, { point, box, target: message.target, wait: message.wait === true });
    if (message.wait) return ready;
    void ready.catch(() => {});
  }

  async function run(tabId, args, settings, work, signal, continuousClick = false, providerPoint) {
    if (args.action === 'screenshot') {
      if (args.showOverlay ?? !settings.hideOverlayOnScreenshot) {
        await states.get(tabId)?.queue;
        return work(args);
      }
      const state = forTab(tabId), token = crypto.randomUUID();
      return enqueue(state, async () => {
        try {
          await allFrames(tabId, { type: 'conceal', token });
          return await work(args);
        } finally { await allFrames(tabId, { type: 'restore', token }); }
      });
    }
    // The pointer follows the trajectory tier and any single-call hide, while
    // the stop key stays for every mutating or waiting action in every tier.
    const tier = settings?.trajectory ?? 'full';
    const mutating = groupedActions.has(args.action) || args.action === 'wait' || args.action === 'select_text';
    const pointer = args.overlay !== false && tier !== 'off' && settings?.overlay !== false;
    const stop = mutating;
    if (!pointer && !stop) {
      if (args.overlay === false || states.get(tabId)?.current) await disable(tabId);
      return work(args);
    }

    const state = forTab(tabId), token = crypto.randomUUID();
    const { action, ref, selector, role, x, y, x2, y2, dx, dy, double } = args;
    const deferPresence = chrome && ['click', 'hover', 'download', 'wheel', 'drag'].includes(action);
    const preferences = { ...preferencesOf(settings), pointer };
    const current = { token, action, double, dx: action === 'scroll' ? x : dx, dy: action === 'scroll' ? y ?? 600 : dy, preferences, pointer, signal, continuousClick, frames: new Set() };
    const generation = state.generation;
    state.current = current;
    if (!deferPresence) enqueue(state, () => {
      if (state.generation !== generation || signal?.aborted) return;
      current.frames.add(state.frame);
      return command(tabId, state.frame, { type: 'begin', token, action, dx: current.dx, dy: current.dy, preferences, pointer }, true, signal, generation);
    });
    const drag = chrome && action === 'drag' && [x, y, x2, y2].every(Number.isFinite);
    const click = chrome && action === 'click' && !ref && !selector && !role && [x, y].every(Number.isFinite);
    let visual;
    if (drag || click) visual = { point: { x, y }, approach: drag };
    if (action === 'wheel') visual = { point: { x: x ?? 100, y: y ?? 100 } };
    if (action === 'scroll') visual = {};
    if (providerPoint) visual = { point: providerPoint };
    const end = outcome => {
      if (current.ended) return;
      current.ended = true;
      enqueue(state, () => Promise.all([...current.frames].map(frame => command(tabId, frame, { type: 'end', token, outcome }))));
    };
    const abort = () => end('cancelled');
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (visual) {
        if (providerPoint || drag || click || action === 'wheel') visual.wait = (await waitForBrowser(() => api.tabs.get(tabId), signal, '读取前台标签页')).active;
        const ready = draw(tabId, state, current, 0, visual);
        if (visual.wait && !await ready) throw Error('操作已取消。');
        else void ready.catch(() => {});
      }
      signal?.throwIfAborted();
      const result = await work({ ...args, overlayToken: token, overlayMotion: tier });
      const outcome = signal?.aborted ? 'cancelled'
        : result?.stateChangeVerified === false || result?.timeout || result?.unexpectedNavigation ? 'failed'
        : result?.stateChangeVerified === true ? 'verified'
        : action === 'wait' ? 'ready'
        : ['snapshot', 'find'].includes(action) ? 'observed' : 'dispatched';
      end(outcome);
      return result;
    }
    finally { signal?.removeEventListener('abort', abort); end(signal?.aborted ? 'cancelled' : 'failed'); if (state.current === current) state.current = undefined; }
  }

  return { run, handleMessage, disableAll, pauseAll, confirmation };
}
