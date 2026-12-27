import { tr, watchLanguage } from './injected-i18n.js';
import { planMotion } from './overlay-motion.js';
import { normalizeSetting } from './settings.js';

const css = `
  ${MORI_SHADOW_TOKENS}
  :host {
    all: initial !important;
    position: fixed !important; inset: 0 !important; pointer-events: none !important;
    z-index: 2147483647 !important; contain: layout style !important;
  }
  [hidden] { display: none !important; }
  .layer, .trail { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  .layer {
    --accent: #3b5cf6;
    --presence-accent: #2947d3;
    --glass: color-mix(in srgb, var(--tone-bg-popover) 92%, var(--tone-border-strong) 5%);
    --ink: var(--tone-ink);
    --rim: rgb(255 255 255 / 85%);
    --outline: rgb(22 24 35 / 24%);
    --presence-shadow: var(--tone-shadow-popover);
    --button: var(--tone-bg-muted);
    --button-hover: var(--tone-bg-active);
    font: 12px/1.25 Inter, "Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    direction: ltr;
  }
  @media (prefers-color-scheme: dark) {
    .layer {
      --presence-accent: #98aaff;
      --rim: rgb(255 255 255 / 12%);
      --outline: rgb(219 227 255 / 28%);
    }
  }
  .pointer, .effect { position: absolute; top: 0; left: 0; }
  .pointer { transform-origin: 0 0; translate: 0px; rotate: 0deg; }
  .pointer svg, .trail g { filter: drop-shadow(0 1px 2px #16161680); }
  .pointer svg { display: block; transform-origin: 2px 2px; }
  .label { position: absolute; left: 15px; top: 18px; padding: 4px 8px; border-radius: 999px;
    color: #fff; white-space: nowrap; background: #2947d3; box-shadow: 0 1px 4px #16161640, 0 0 0 .5px #fff9; }
  .effect { box-sizing: border-box; border: 2px solid var(--accent); border-radius: 50%; background: #3b5cf617;
    box-shadow: 0 0 0 .75px #fffe, 0 1px 5px #16161650; }
  .box { border-radius: 6px; }
  .focus-ring { position: absolute; top: 0; left: 0; box-sizing: border-box;
    border: 1.5px solid var(--accent); border-radius: 7px; background: #3b5cf60a;
    box-shadow: 0 0 0 1px #fff9, 0 0 0 3px #3b5cf620; pointer-events: none; }
  .presence { position: absolute; bottom: 16px; left: 50%; display: flex; width: min(300px, calc(100% - 16px));
    align-items: center; gap: 8px; padding: 5px 6px 5px 12px; box-sizing: border-box; border-radius: 999px;
    color: var(--ink); background: var(--glass); backdrop-filter: blur(14px);
    box-shadow: inset 0 0 0 1px var(--rim), 0 0 0 1px var(--outline), var(--presence-shadow);
     translate: -50% 0; }
  .presence.top { bottom: auto; top: 8px; }
  .presence-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .indicator, .indicator::before { width: 6px; height: 6px; border-radius: 50%; background: var(--presence-accent); }
  .indicator { position: relative; flex: none; }
  .indicator::before { content: ''; position: absolute; inset: 0; animation: breathe 2.4s ease-in-out infinite; }
  .dots { display: none; flex: none; gap: 3px; align-items: center; }
  .presence.waiting .dots { display: inline-flex; }
  .presence.waiting .indicator { display: none; }
  .dots i { width: 5px; height: 5px; border-radius: 50%; background: var(--presence-accent); opacity: .28; }
  .dots i:nth-child(2) { animation-delay: .18s; }
  .dots i:nth-child(3) { animation-delay: .36s; }
  .dots i:nth-child(4) { animation-delay: .54s; }
  .dots i { animation: dot 1.1s ease-in-out infinite; }
  @keyframes dot { 0%, 100% { opacity: .25; } 40% { opacity: 1; } }
  @keyframes breathe { 0%, 100% { transform: scale(1); opacity: .32; } 50% { transform: scale(2); opacity: .10; } }
  button { appearance: none; pointer-events: auto; flex: none; min-height: 26px; border: 0; border-radius: 999px;
    background: var(--button); color: var(--ink); padding: 0 10px; cursor: pointer;
    font: inherit; font-weight: 600; box-shadow: inset 0 0 0 .5px var(--rim); transition: transform 90ms cubic-bezier(0.4, 0, 0.2, 1); }
  button:hover { background: var(--button-hover); }
  button.stop { background: #d1242f; color: #fff; box-shadow: inset 0 0 0 .5px rgb(255 255 255 / 35%); }
  button.stop:hover { background: #b91c1c; }
  button:active { transform: scale(.975); }
  button:focus-visible { outline: 2px solid var(--presence-accent); outline-offset: 2px; }
  [data-motion="reduced"] :is(.presence, button, .dots i), [data-motion="reduced"] .indicator::before { transition: none; animation: none; }
  .label.flip { left: auto; right: 6px; }
`;

const labels = {
  click: '点击', fill: '输入', type: '输入', insert_text: '输入', clear: '清空', hover: '悬停',
  drag: '拖动', select: '选择', select_text: '选择文本', check: '勾选', upload: '上传', download: '下载', press: '按键',
  wait: '等待', find: '查找', snapshot: '观察', scroll: '滚动', wheel: '滚动',
};
// Short intent words for the bubble that follows the pointer. Long page text
// never reaches it: only the local action name is shown.
const bubbles = {
  click: '点击', fill: '输入', type: '输入', insert_text: '输入', clear: '清空', hover: '悬停', drag: '拖动',
  select: '选择', select_text: '选择文本', check: '勾选', upload: '上传', download: '下载', press: '按键',
  wait: '等待', find: '查找', snapshot: '观察', scroll: '滚动', wheel: '滚动',
};
const statusNotes = { confirmation: '等待确认', verifying: '正在核对', unknown: '未能确认', stopped: '已停止', waiting: '等待条件就绪' };
const svg = (name, attrs) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
};
const element = (name, className, text) => {
  const node = document.createElement(name);
  node.className = className;
  if (text) node.textContent = text;
  return node;
};
const translate = ({ x, y }) => `${x}px ${y}px`;
const inViewport = ({ x, y }) => ({ x: Math.max(0, Math.min(innerWidth - 3, x)), y: Math.max(0, Math.min(innerHeight - 3, y)) });

export function afterFrames(count) {
  if (document.hidden) return Promise.resolve();
  return new Promise(resolve => {
    let frame;
    const finish = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
      document.removeEventListener('visibilitychange', visibility);
      resolve();
    };
    const visibility = () => { if (document.hidden) finish(); };
    const next = () => { if (--count <= 0) finish(); else frame = requestAnimationFrame(next); };
    const timeout = setTimeout(finish, 250);
    document.addEventListener('visibilitychange', visibility);
    frame = requestAnimationFrame(next);
  });
}

function mount(preferences) {
  const host = document.createElement('emao-overlay');
  host.setAttribute('data-emao-overlay', '1');
  const shadow = host.attachShadow({ mode: 'closed' });
  try {
    if (!('adoptedStyleSheets' in shadow)) throw Error('Constructed stylesheets unavailable');
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    shadow.adoptedStyleSheets = [sheet];
  } catch {
    const style = document.createElement('style');
    style.textContent = css;
    shadow.append(style);
  }

  const layer = element('div', 'layer'), pointer = element('div', 'pointer'), focusRing = element('div', 'focus-ring');
  focusRing.hidden = true;
  const trail = svg('svg', { class: 'trail', 'aria-hidden': 'true' });
  const arrow = svg('svg', { width: 24, height: 28, viewBox: '0 0 24 28', 'aria-hidden': 'true' });
  arrow.append(svg('path', { d: 'M2 2L22 15L13 16L9 25Z', fill: '#3b5cf6', stroke: '#fff', 'stroke-width': 1.6, 'stroke-linejoin': 'round' }));
  const label = element('span', 'label');
  pointer.append(arrow, label);
  pointer.setAttribute('aria-hidden', 'true');
  pointer.hidden = true;

  const presence = element('div', 'presence');
  const pause = element('button', 'stop', tr('停止'));
  pause.type = 'button';
  pause.addEventListener('pointerdown', event => event.preventDefault());
  pause.addEventListener('click', event => {
    if (!event.isTrusted) return;
    event.stopPropagation();
    const api = globalThis.browser ?? globalThis.chrome;
    void api.runtime.sendMessage({ type: 'emao_overlay_pause' }).catch(() => {});
  });
  const indicator = element('span', 'indicator');
  indicator.setAttribute('aria-hidden', 'true');
  const dots = element('span', 'dots');
  dots.setAttribute('aria-hidden', 'true');
  dots.append(element('i'), element('i'), element('i'), element('i'));
  const presenceText = element('span', 'presence-text', tr('Mori 正在操作'));
  presence.append(indicator, dots, presenceText, pause);
  presence.hidden = true;
  layer.append(trail, focusRing, pointer, presence);
  shadow.append(layer);
  document.documentElement.append(host);

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let { trajectory = 'full', trajectoryExplicit = false, pointer: pointerEnabled = true } = preferences, present = false;
  // Without an explicit user choice the system reduced-motion preference is
  // honoured at runtime only; the stored setting is never rewritten.
  const tier = () => (trajectoryExplicit || !reduced.matches || trajectory === 'off' ? trajectory : 'reduced');
  const showsPointer = () => pointerEnabled && tier() !== 'off';
  const skipsMotion = () => document.hidden || tier() !== 'full';
  const syncTier = () => { layer.dataset.motion = tier() === 'full' ? 'full' : 'reduced'; };
  syncTier();
  let bubble = '';
  const concealments = new Map();
  let position, motion, opacity, fadeTimer, statusTimer, focusTimer, guardTimer, active, pressAnimation;
  let status = 'Mori 正在操作', statusTarget = '';

  function setStatus(message, target = '') {
    status = message;
    statusTarget = target;
    presenceText.textContent = `${tr(message)}${target ? ` · ${target}` : ''}`;
  }
  function setMode(mode) {
    presence.classList.toggle('waiting', mode === 'wait');
  }
  function actionStatus(action, target, dx, dy) {
    const direction = Math.abs(dx ?? 0) > Math.abs(dy ?? 0) ? (dx < 0 ? '←' : '→') : (dy < 0 ? '↑' : '↓');
    bubble = tr(bubbles[action] ?? '操作');
    setMode(action === 'wait' ? 'wait' : 'act');
    if (['scroll', 'wheel'].includes(action)) {
      status = '滚动 {0}'; statusTarget = '';
      presenceText.textContent = tr(status, direction);
    } else if (action === 'wait') setStatus('等待条件就绪', target);
    else if (action === 'find') setStatus('正在查找', target);
    else if (action === 'snapshot') setStatus('正在观察');
    else if (labels[action]) {
      status = '正在{0}'; statusTarget = target;
      presenceText.textContent = `${tr(status, tr(labels[action]))}${target ? ` · ${target}` : ''}`;
    } else setStatus('Mori 正在操作');
  }

  function effect(node, frames, duration) {
    if (!skipsMotion()) node.animate(frames, { duration, fill: 'forwards' });
    setTimeout(() => node.remove(), duration);
  }

  function path(points, drag, duration) {
    const node = svg('g', { fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    const width = drag ? 3.5 : 2;
    if (!duration) {
      const [from, to] = points, fraction = Math.min(1, 24 / Math.hypot(to.x - from.x, to.y - from.y));
      points = [{ x: to.x + (from.x - to.x) * fraction, y: to.y + (from.y - to.y) * fraction }, to];
    }
    const coords = points.map(p => `${p.x},${p.y}`).join(' ');
    const outline = svg('polyline', { points: coords, stroke: '#fff', 'stroke-width': width + 1.5 });
    const ink = svg('polyline', { points: coords, stroke: '#3b5cf6', 'stroke-width': width });
    node.append(outline, ink);
    trail.append(node);
    const fade = drag ? 320 : 160;
    if (!duration) { node.style.opacity = '.58'; setTimeout(() => node.remove(), 480); return; }
    let length = 0;
    const distances = points.map((point, index) => {
      const previous = points[index - 1];
      if (previous) length += Math.hypot(point.x - previous.x, point.y - previous.y);
      return length;
    });
    node.style.strokeDasharray = `${length}px ${length}px`;
    node.style.strokeDashoffset = `${length}px`;
    const total = duration + fade;
    const frames = points.map((point, index) => ({
      strokeDashoffset: `${length - distances[index]}px`, opacity: 0.85, offset: point.offset * duration / total,
    }));
    frames.push({ strokeDashoffset: '0px', opacity: 0, offset: 1 });
    effect(node, frames, total);
    return node;
  }

  function flash(point, size, box = null, delay = 0) {
    const node = element('span', box ? 'effect box' : 'effect');
    node.style.width = `${box?.width ?? size}px`;
    node.style.height = `${box?.height ?? size}px`;
    node.style.translate = translate(box ?? { x: point.x - size / 2, y: point.y - size / 2 });
    layer.insertBefore(node, pointer);
    const frames = [{ opacity: 0.95, scale: box ? 1 : 0.5 }, { opacity: 0, scale: box ? 1 : 1.7 }];
    if (delay && !skipsMotion()) {
      node.style.opacity = '0';
      node.animate(frames, { delay, duration: 480, fill: 'forwards' });
      setTimeout(() => node.remove(), 480 + delay);
    } else effect(node, frames, 480);
  }

  function move(to, { width, trace = false, drag = false, from, token, duration: dragDuration, continuousClick = false, clickApproach = false } = {}) {
    to = inViewport(to);
    let origin = from ?? position ?? inViewport({ x: to.x + (to.x > innerWidth - 42 ? -22 : 22), y: to.y + (to.y > innerHeight - 42 ? -18 : 18) });
    if (motion) {
      motion.finish(false);
      if (!from) origin = position;
    }
    origin = inViewport(origin);
    position = to;
    pointer.style.translate = translate(to);
    const planned = planMotion(origin, to, width, skipsMotion() ? 'off' : 'smooth', continuousClick, clickApproach);
    planned.points = planned.points.map(point => ({ ...point, ...inViewport(point) }));
    const { points } = planned, duration = planned.duration && (dragDuration ?? planned.duration);
    const tail = trace && Math.hypot(to.x - origin.x, to.y - origin.y) > 2 ? path(points, drag, duration) : null;
    if (!duration) return Promise.resolve(true);
    const animation = pointer.animate(points.map(p => ({ translate: translate(p), rotate: `${p.tilt}deg`, offset: p.offset })), duration);
    return new Promise(resolve => {
      const finish = landed => {
        if (motion?.animation !== animation) return;
        clearTimeout(timer);
        motion = undefined;
        if (!landed) tail?.remove();
        position = to;
        if (!landed) {
          const [x, y] = getComputedStyle(pointer).translate.split(' ').map(parseFloat);
          const progress = animation.effect.getComputedTiming().progress ?? 0;
          position = inViewport(Number.isFinite(x) && Number.isFinite(y) ? { x, y } : points[Math.round(progress * (points.length - 1))]);
        }
        pointer.style.translate = translate(position);
        animation.cancel();
        resolve(landed);
      };
      const timer = setTimeout(() => finish(true), duration + 80);
      motion = { animation, points, finish, token };
      animation.onfinish = () => finish(true);
    });
  }

  function stopMotion() {
    if (!skipsMotion()) return;
    motion?.finish(!document.hidden);
    opacity?.cancel();
    for (const animation of arrow.getAnimations()) animation.cancel();
    for (const node of layer.querySelectorAll('.effect, .trail g')) {
      node.remove();
    }
    if (document.hidden) {
      document.removeEventListener('pointermove', onDragMove, true);
      pointer.hidden = true;
      focusRing.hidden = true;
      active = undefined;
      present = false;
      updatePresence();
    }
  }

  reduced.addEventListener('change', stopMotion);
  document.addEventListener('visibilitychange', stopMotion);
  function resize() {
    if (motion) {
      const target = motion.points.at(-1);
      const bounded = inViewport(target);
      if (bounded.x !== target.x || bounded.y !== target.y) motion.finish(false);
    }
    if (position) { position = inViewport(position); pointer.style.translate = translate(position); }
    focusRing.hidden = true;
  }
  window.addEventListener('resize', resize);

  function updatePresence() {
    presence.hidden = !present;
  }

  function avoid(point) {
    if (!point) return;
    if (presence.hidden) return;
    const badge = presence.getBoundingClientRect();
    // Keep the status area in one place. Move it only when the current target
    // is actually under it; the pointer and target outline remain independent.
    if (point.x >= badge.left && point.x <= badge.right && point.y >= badge.top && point.y <= badge.bottom) {
      presence.classList.toggle('top', point.y > innerHeight / 2);
    }
    const { left, right, top, bottom } = pause.getBoundingClientRect();
    if (point.x >= left && point.x <= right && point.y >= top && point.y <= bottom) {
      pause.style.pointerEvents = 'none';
      clearTimeout(guardTimer);
      guardTimer = setTimeout(() => { pause.style.pointerEvents = ''; }, 400);
    }
  }

  function clearIdle() {
    clearTimeout(fadeTimer);
    clearTimeout(statusTimer);
    clearTimeout(focusTimer);
    opacity?.cancel();
  }
  function rest(delay = 1500) {
    clearIdle();
    focusTimer = setTimeout(() => { focusRing.hidden = true; }, 210);
    statusTimer = setTimeout(() => { present = false; updatePresence(); }, delay);
    fadeTimer = setTimeout(() => {
      label.hidden = true;
      pointer.style.opacity = '0';
      if (!skipsMotion() && !pointer.hidden) opacity = pointer.animate([{ opacity: 1 }, { opacity: 0 }], 220);
      setMode('act');
    }, delay);
  }

  function begin({ action, token, target = '', dx, dy }) {
    clearIdle();
    if (active?.token !== token) {
      document.removeEventListener('pointermove', onDragMove, true);
      clearTimeout(guardTimer);
      pause.style.pointerEvents = '';
      if (motion) motion.finish(false);
      pressAnimation?.cancel();
      arrow.style.scale = '1';
      active = { token, action, target };
      focusRing.hidden = true;
    }
    present = true;
    updatePresence();
    actionStatus(action, target, dx, dy);
  }
  function cancelVisual(token, message = '已取消') {
    if (token && active?.token !== token) return;
    motion?.finish(false);
    document.removeEventListener('pointermove', onDragMove, true);
    pressAnimation?.cancel();
    arrow.style.scale = '1';
    trail.replaceChildren();
    focusRing.hidden = true;
    layer.querySelectorAll('.effect').forEach(node => node.remove());
    active = undefined;
    label.hidden = true;
    if (!document.hidden) { present = true; updatePresence(); setStatus(message); }
    rest(700);
  }
  function pointMatches(event) {
    return active?.landed && active.point && event.isTrusted && !document.hidden &&
      Math.hypot(event.clientX - active.point.x, event.clientY - active.point.y) < 5;
  }
  // Actual trusted down/up/click events drive the press and pulse. During a
  // drag only, follow the actual delivered pointer positions.
  function onDown(event) {
    if (!pointMatches(event) || !['click', 'drag', 'download'].includes(active.action)) return;
    active.pressed = true;
    if (active.action === 'drag') document.addEventListener('pointermove', onDragMove, true);
    if (!skipsMotion()) {
      pressAnimation?.cancel();
      arrow.style.scale = '.82';
      pressAnimation = arrow.animate([{ scale: 1 }, { scale: .82 }], { duration: 55, fill: 'forwards' });
    }
  }
  function onDragMove(event) {
    if (!event.isTrusted || !active?.pressed || active.action !== 'drag') return;
    const next = inViewport({ x: event.clientX, y: event.clientY });
    if (position && !skipsMotion()) path([position, next], true, 0);
    position = next;
    pointer.style.translate = translate(position);
  }
  function onUp(event) {
    if (!event.isTrusted || !active?.pressed) return;
    active.pressed = false;
    document.removeEventListener('pointermove', onDragMove, true);
    pressAnimation?.cancel();
    arrow.style.scale = '1';
    if (!skipsMotion()) pressAnimation = arrow.animate([{ scale: .82 }, { scale: 1 }], { duration: 80, easing: 'ease-out' });
  }
  function onClick(event) {
    if (!pointMatches(event) || active.action !== 'click') return;
    active.clicked = true;
    // The off tier draws no ripple at all, not even a static one.
    if (showsPointer()) flash({ x: event.clientX, y: event.clientY }, 28);
    setStatus('已点击', active.target);
  }
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('pointerup', onUp, true);
  document.addEventListener('click', onClick, true);

  async function draw({ action, point, box, from, dx, dy, token, approach, duration, continuousClick, target = '', begin: start }) {
    if (document.hidden) return true;
    if (start || active?.token !== token) begin({ action, token, target, dx, dy });
    else actionStatus(action, target, dx, dy);
    if (!point) return true;
    active.target = target;
    active.point = point;
    active.landed = false;
    avoid(point);
    clearIdle();
    if (!showsPointer()) {
      // Off tier or a single-call hide: no pointer, bubble, ring or ripple. The
      // stop key and required prompts stay.
      pointer.hidden = true;
      focusRing.hidden = true;
      label.hidden = true;
      active.landed = true;
      return true;
    }
    pointer.hidden = false;
    pointer.style.opacity = '1';
    label.textContent = bubble;
    label.classList.toggle('flip', point.x > innerWidth - 140);
    label.hidden = !bubble;
    if (box?.width && box.height) {
      focusRing.style.width = `${box.width + 4}px`;
      focusRing.style.height = `${box.height + 4}px`;
      focusRing.style.translate = translate({ x: box.x - 2, y: box.y - 2 });
      focusRing.hidden = false;
    } else focusRing.hidden = true;
    if (!await move(point, { width: box?.width, trace: true, drag: action === 'drag' && !approach, from, token, duration, continuousClick: action === 'click' && continuousClick, clickApproach: action === 'click' })) return document.hidden;
    if (active?.token !== token) return false;
    active.landed = true;
    avoid(point);
    return true;
  }

  function restore(token) {
    clearTimeout(concealments.get(token));
    concealments.delete(token);
    layer.hidden = concealments.size > 0;
  }

  return {
    host, avoid,
    refreshLanguage() {
      pause.textContent = tr('停止');
      if (active && status === '正在{0}') actionStatus(active.action, active.target);
      else setStatus(status, statusTarget);
      bubble = tr(bubble || '操作');
    },
    configure(changes) {
      if (changes.trajectory && changes.trajectory.oldValue !== changes.trajectory.newValue) {
        trajectory = normalizeSetting('trajectory', changes.trajectory.newValue, trajectory);
        trajectoryExplicit = true;
        syncTier();
        stopMotion();
        if (!showsPointer()) {
          pointer.hidden = true;
          focusRing.hidden = true;
          label.hidden = true;
          trail.replaceChildren();
          layer.querySelectorAll('.effect').forEach(node => node.remove());
        }
      }
    },
    async command({ type, token, ...visual }) {
      if (typeof visual.pointer === 'boolean') pointerEnabled = visual.pointer;
      if (visual.preferences) {
        const next = visual.preferences;
        if (next.trajectory !== undefined && next.trajectory !== trajectory) { trajectory = normalizeSetting('trajectory', next.trajectory, trajectory); syncTier(); }
        if (typeof next.trajectoryExplicit === 'boolean') trajectoryExplicit = next.trajectoryExplicit;
      }
      if (type === 'begin') { if (!document.hidden) begin({ ...visual, token }); }
      else if (type === 'end') {
        if (active?.token !== token) return true;
        if (visual.outcome === 'cancelled' || visual.outcome === 'failed') { cancelVisual(token, visual.outcome === 'failed' ? '操作未完成' : '已取消'); return true; }
        if (visual.outcome === 'verified') setStatus('已核验', active.target);
        else if (active.clicked) setStatus('已点击', active.target);
        else if (visual.outcome === 'dispatched') setStatus('输入已派发', active.target);
        else if (visual.outcome === 'ready') setStatus('条件已就绪', active.target);
        else if (visual.outcome === 'observed') setStatus('观察完成');
        active = undefined;
        document.removeEventListener('pointermove', onDragMove, true);
        rest();
      } else if (type === 'draw') {
        const flight = draw({ ...visual, token });
        if (visual.wait) return await flight;
        else void flight.catch(() => {});
      } else if (type === 'cancel') {
        cancelVisual(token);
      } else if (type === 'pause') {
        cancelVisual(undefined, '已暂停');
      } else if (type === 'status' && visual.status === 'clear') {
        // A host-side wait ended. Drop the waiting state without claiming
        // anything about the result.
        clearIdle();
        setMode('act');
        if (!document.hidden) { present = false; updatePresence(); }
        return true;
      } else if (type === 'status') {
        // Host-driven prompts: a host-side wait, waiting for the user, verifying
        // a result, or an outcome that could not be confirmed. Nothing here
        // implies success.
        const note = statusNotes[visual.status] ?? statusNotes.confirmation;
        motion?.finish(false);
        pressAnimation?.cancel();
        arrow.style.scale = '1';
        trail.replaceChildren();
        layer.querySelectorAll('.effect').forEach(node => node.remove());
        focusRing.hidden = true;
        label.hidden = true;
        active = undefined;
        document.removeEventListener('pointermove', onDragMove, true);
        if (!document.hidden) { present = true; updatePresence(); bubble = tr(note); setStatus(note); setMode(visual.status === 'verifying' || visual.status === 'waiting' ? 'wait' : 'note'); }
        clearTimeout(statusTimer);
        // A host-side wait is cleared by the host; the timeout is only a
        // safety net so a lost clear cannot leave dots on screen forever.
        statusTimer = setTimeout(() => { present = false; updatePresence(); }, visual.status === 'confirmation' ? 60000 : visual.status === 'waiting' ? 30000 : 8000);
      } else if (type === 'mute') {
        clearIdle();
        motion?.finish(false);
        pointer.hidden = true;
        focusRing.hidden = true;
        active = undefined;
        document.removeEventListener('pointermove', onDragMove, true);
        present = false;
        updatePresence();
        trail.replaceChildren();
        layer.querySelectorAll('.effect').forEach(node => node.remove());
      } else if (type === 'conceal') {
        clearTimeout(concealments.get(token));
        concealments.set(token, setTimeout(() => restore(token), 15000));
        layer.hidden = true;
        await afterFrames(2);
      } else if (type === 'restore') restore(token);
    },
    destroy() {
      host.remove();
      reduced.removeEventListener('change', stopMotion);
      document.removeEventListener('visibilitychange', stopMotion);
      window.removeEventListener('resize', resize);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointermove', onDragMove, true);
      document.removeEventListener('click', onClick, true);
      motion?.finish(false);
      for (const timer of [fadeTimer, statusTimer, focusTimer, guardTimer, ...concealments.values()]) clearTimeout(timer);
    },
  };
}

if (typeof document !== 'undefined' && !globalThis.__EMAO_OVERLAY__) {
  let overlay;
  globalThis.__EMAO_OVERLAY__ = { avoid: point => overlay?.avoid(point) };
  const api = globalThis.browser ?? globalThis.chrome;
  void watchLanguage(api, () => overlay?.refreshLanguage());
  api.storage.onChanged.addListener((changes, area) => { if (area === 'local') overlay?.configure(changes); });
  api.runtime.onMessage.addListener((message, sender, reply) => {
    const command = message?.emaoOverlay;
    if (sender.id !== api.runtime.id || !command) return;
    if (command.type === 'destroy') { overlay?.destroy(); overlay = undefined; }
    // Clearing a wait must never mount an overlay just to hide it.
    if (command.type === 'status' && command.status === 'clear' && !overlay?.host.isConnected) { reply(true); return true; }
    if (['begin', 'draw', 'status'].includes(command.type) && !overlay?.host.isConnected && !document.hidden) {
      overlay?.destroy();
      if (document.documentElement) overlay = mount(command.preferences);
    }
    Promise.resolve(overlay?.command(command)).then(result => reply(result !== false), () => reply(false));
    return true;
  });
}
