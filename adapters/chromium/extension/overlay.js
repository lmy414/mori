(() => {
  // adapters/shared/injected-en.js
  var injected_en_default = {
    "\u70B9\u51FB": "Click",
    "\u8F93\u5165": "Type",
    "\u6E05\u7A7A": "Clear",
    "\u60AC\u505C": "Hover",
    "\u62D6\u52A8": "Drag",
    "\u9009\u62E9": "Select",
    "\u9009\u62E9\u6587\u672C": "Select text",
    "\u52FE\u9009": "Check",
    "\u4E0A\u4F20": "Upload",
    "\u4E0B\u8F7D": "Download",
    "\u6309\u952E": "Key",
    "\u6682\u505C": "Pause",
    "\u505C\u6B62": "Stop",
    "\u7B49\u5F85": "Waiting",
    "\u67E5\u627E": "Find",
    "\u89C2\u5BDF": "Observe",
    "\u6EDA\u52A8": "Scroll",
    "\u64CD\u4F5C": "Acting",
    "\u6B63\u5728\u6838\u5BF9": "Verifying result",
    "\u672A\u80FD\u786E\u8BA4": "Could not confirm",
    "\u5DF2\u505C\u6B62": "Stopped",
    "Mori \u6B63\u5728\u64CD\u4F5C": "Mori is working",
    "\u6B63\u5728{0}": "{0} in progress",
    "\u6B63\u5728\u67E5\u627E": "Finding target",
    "\u6B63\u5728\u89C2\u5BDF": "Observing page",
    "\u89C2\u5BDF\u5B8C\u6210": "Page observed",
    "\u7B49\u5F85\u6761\u4EF6\u5C31\u7EEA": "Waiting for condition",
    "\u5DF2\u6838\u9A8C": "Verified",
    "\u5DF2\u70B9\u51FB": "Clicked",
    "\u8F93\u5165\u5DF2\u6D3E\u53D1": "Input dispatched",
    "\u6761\u4EF6\u5DF2\u5C31\u7EEA": "Condition ready",
    "\u64CD\u4F5C\u672A\u5B8C\u6210": "Action incomplete",
    "\u5DF2\u53D6\u6D88": "Cancelled",
    "\u5DF2\u6682\u505C": "Paused",
    "\u7B49\u5F85\u786E\u8BA4": "Waiting for confirmation",
    "\u6EDA\u52A8 {0}": "Scroll {0}",
    "{0}  \xB7  Shift \u591A\u9009  \xB7  Esc \u9000\u51FA": "{0}  \xB7  Shift to select more  \xB7  Esc to exit"
  };

  // adapters/shared/locale.js
  var languageKey = "emaoLanguage";
  function resolveLanguage(choice, browserLanguage) {
    if (choice === "zh-CN" || choice === "en") return choice;
    return !browserLanguage || /^zh(?:[-_]|$)/i.test(browserLanguage) ? "zh-CN" : "en";
  }
  function translator(messages) {
    let language = "zh-CN";
    function tr2(source, ...values) {
      if (!source) return source;
      const text = language === "en" && Object.hasOwn(messages, source) ? messages[source] : source.split("|", 1)[0];
      return values.length ? text.replace(/\{(\d+)\}/g, (_, i) => String(values[i])) : text;
    }
    async function watchLanguage2(api, render = () => {
    }) {
      let initialized = false, lastChoice;
      function apply(value) {
        const choice = ["auto", "en", "zh-CN"].includes(value) ? value : void 0;
        const next = resolveLanguage(choice, api?.i18n?.getUILanguage?.() || globalThis.navigator?.language);
        if (initialized && lastChoice === choice && language === next) return;
        lastChoice = choice;
        language = next;
        initialized = true;
        render(language, choice);
      }
      api?.storage?.onChanged?.addListener((changes, area) => {
        if (area === "local" && changes[languageKey]) apply(changes[languageKey].newValue);
      });
      let saved;
      try {
        saved = await api?.storage?.local?.get(languageKey);
      } catch {
      }
      if (!initialized) apply(saved?.[languageKey]);
    }
    return { tr: tr2, watchLanguage: watchLanguage2 };
  }

  // adapters/shared/injected-i18n.js
  var { tr, watchLanguage } = translator(injected_en_default);

  // adapters/shared/overlay-motion.js
  var clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  function minimumJerk(t) {
    const u = clamp(t, 0, 1);
    return u ** 3 * (10 - 15 * u + 6 * u ** 2);
  }
  function planMotion(from, to, width = 24, style = "smooth", continuousClick = false, clickApproach = false) {
    const dx = to.x - from.x, dy = to.y - from.y, distance = Math.hypot(dx, dy);
    const start = { ...from, tilt: 0, offset: 0 }, end = { ...to, tilt: 0, offset: 1 };
    if (style !== "smooth" || !distance) return { duration: 0, points: [start, end] };
    const relativeDistance = Math.log2(1 + distance / Math.max(1, width));
    const normalDuration = clamp(280 + 47 * relativeDistance, 280, 520);
    const duration = continuousClick ? clamp(18 + 12 * relativeDistance, 28, 58) : clickApproach ? clamp(28 + 14 * relativeDistance, 34, 78) : normalDuration;
    const bend = Math.min(46, distance * 0.15);
    const normalX = -dy / distance, normalY = dx / distance;
    const control1 = { x: dx * 0.28 + normalX * bend, y: dy * 0.28 + normalY * bend };
    const control2 = { x: dx * 0.72 + normalX * bend * 0.7, y: dy * 0.72 + normalY * bend * 0.7 };
    const intervals = continuousClick || clickApproach ? 14 : 56;
    const points = Array.from({ length: intervals + 1 }, (_, i) => {
      if (i === 0) return start;
      if (i === intervals) return end;
      const offset = i / intervals;
      const time = offset + 0.24 * offset * (1 - offset);
      const progress = minimumJerk(time), remaining = 1 - progress;
      const first = 3 * remaining ** 2 * progress, second = 3 * remaining * progress ** 2, third = progress ** 3;
      const velocity = 30 * time ** 2 * (1 - time) ** 2 * (1 + 0.24 * (1 - 2 * offset)) / duration;
      const tangentX = 3 * (remaining ** 2 * control1.x + 2 * remaining * progress * (control2.x - control1.x) + progress ** 2 * (dx - control2.x));
      return {
        x: from.x + first * control1.x + second * control2.x + third * dx,
        y: from.y + first * control1.y + second * control2.y + third * dy,
        tilt: clamp(tangentX * velocity * 7, -15, 15),
        offset
      };
    });
    return { duration, points };
  }

  // adapters/shared/settings.js
  var groupColors = ["cyan", "blue", "purple", "orange", "green", "pink", "yellow", "red", "grey"];
  var trajectoryValues = ["full", "reduced", "off"];
  var defaults = {
    autoGroup: true,
    defaultNewTabFront: false,
    hideOverlayOnScreenshot: true,
    groupPrefix: "AI",
    groupColor: "auto",
    trajectory: "full",
    reuseTaskPage: true,
    taskIdleMinutes: 15
  };
  function normalizeSetting(key, value, fallback = defaults[key]) {
    switch (key) {
      case "groupPrefix":
        return typeof value === "string" ? Array.from(value.trim()).slice(0, 12).join("").trimEnd() || fallback : fallback;
      case "groupColor":
        return value === "auto" || groupColors.includes(value) ? value : fallback;
      case "trajectory":
        return trajectoryValues.includes(value) ? value : fallback;
      case "taskIdleMinutes":
        return [5, 15, 30, 60].includes(value) ? value : fallback;
      default:
        return typeof value === "boolean" ? value : fallback;
    }
  }

  // adapters/shared/overlay.js
  var css = `
  ${".layer{--tone-bg-popover:#ffffff;--tone-ink:#1a1a17;--tone-bg-muted:rgba(26, 26, 23, 0.05);--tone-bg-active:rgba(26, 26, 23, 0.08);--tone-border-strong:#d2d1cb;--tone-shadow-popover:0 10px 28px -6px rgba(26, 26, 23, 0.11), 0 2px 6px -1px rgba(26, 26, 23, 0.04);--tone-radius-md:10px;--tone-ease-out:cubic-bezier(0.23, 1, 0.32, 1);}@media(prefers-color-scheme: dark){.layer{--tone-bg-popover:#1e1e1c;--tone-ink:#f0f0ec;--tone-bg-muted:rgba(240, 240, 236, 0.08);--tone-bg-active:rgba(240, 240, 236, 0.11);--tone-border-strong:#43423d;--tone-shadow-popover:0 16px 38px -10px rgba(0, 0, 0, 0.62);--tone-radius-md:10px;--tone-ease-out:cubic-bezier(0.23, 1, 0.32, 1);}}"}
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
  var labels = {
    click: "\u70B9\u51FB",
    fill: "\u8F93\u5165",
    type: "\u8F93\u5165",
    insert_text: "\u8F93\u5165",
    clear: "\u6E05\u7A7A",
    hover: "\u60AC\u505C",
    drag: "\u62D6\u52A8",
    select: "\u9009\u62E9",
    select_text: "\u9009\u62E9\u6587\u672C",
    check: "\u52FE\u9009",
    upload: "\u4E0A\u4F20",
    download: "\u4E0B\u8F7D",
    press: "\u6309\u952E",
    wait: "\u7B49\u5F85",
    find: "\u67E5\u627E",
    snapshot: "\u89C2\u5BDF",
    scroll: "\u6EDA\u52A8",
    wheel: "\u6EDA\u52A8"
  };
  var bubbles = {
    click: "\u70B9\u51FB",
    fill: "\u8F93\u5165",
    type: "\u8F93\u5165",
    insert_text: "\u8F93\u5165",
    clear: "\u6E05\u7A7A",
    hover: "\u60AC\u505C",
    drag: "\u62D6\u52A8",
    select: "\u9009\u62E9",
    select_text: "\u9009\u62E9\u6587\u672C",
    check: "\u52FE\u9009",
    upload: "\u4E0A\u4F20",
    download: "\u4E0B\u8F7D",
    press: "\u6309\u952E",
    wait: "\u7B49\u5F85",
    find: "\u67E5\u627E",
    snapshot: "\u89C2\u5BDF",
    scroll: "\u6EDA\u52A8",
    wheel: "\u6EDA\u52A8"
  };
  var statusNotes = { confirmation: "\u7B49\u5F85\u786E\u8BA4", verifying: "\u6B63\u5728\u6838\u5BF9", unknown: "\u672A\u80FD\u786E\u8BA4", stopped: "\u5DF2\u505C\u6B62", waiting: "\u7B49\u5F85\u6761\u4EF6\u5C31\u7EEA" };
  var svg = (name, attrs) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  };
  var element = (name, className, text) => {
    const node = document.createElement(name);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  var translate = ({ x, y }) => `${x}px ${y}px`;
  var inViewport = ({ x, y }) => ({ x: Math.max(0, Math.min(innerWidth - 3, x)), y: Math.max(0, Math.min(innerHeight - 3, y)) });
  function afterFrames(count) {
    if (document.hidden) return Promise.resolve();
    return new Promise((resolve) => {
      let frame;
      const finish = () => {
        cancelAnimationFrame(frame);
        clearTimeout(timeout);
        document.removeEventListener("visibilitychange", visibility);
        resolve();
      };
      const visibility = () => {
        if (document.hidden) finish();
      };
      const next = () => {
        if (--count <= 0) finish();
        else frame = requestAnimationFrame(next);
      };
      const timeout = setTimeout(finish, 250);
      document.addEventListener("visibilitychange", visibility);
      frame = requestAnimationFrame(next);
    });
  }
  function mount(preferences) {
    const host = document.createElement("emao-overlay");
    host.setAttribute("data-emao-overlay", "1");
    const shadow = host.attachShadow({ mode: "closed" });
    try {
      if (!("adoptedStyleSheets" in shadow)) throw Error("Constructed stylesheets unavailable");
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      const style = document.createElement("style");
      style.textContent = css;
      shadow.append(style);
    }
    const layer = element("div", "layer"), pointer = element("div", "pointer"), focusRing = element("div", "focus-ring");
    focusRing.hidden = true;
    const trail = svg("svg", { class: "trail", "aria-hidden": "true" });
    const arrow = svg("svg", { width: 24, height: 28, viewBox: "0 0 24 28", "aria-hidden": "true" });
    arrow.append(svg("path", { d: "M2 2L22 15L13 16L9 25Z", fill: "#3b5cf6", stroke: "#fff", "stroke-width": 1.6, "stroke-linejoin": "round" }));
    const label = element("span", "label");
    pointer.append(arrow, label);
    pointer.setAttribute("aria-hidden", "true");
    pointer.hidden = true;
    const presence = element("div", "presence");
    const pause = element("button", "stop", tr("\u505C\u6B62"));
    pause.type = "button";
    pause.addEventListener("pointerdown", (event) => event.preventDefault());
    pause.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      event.stopPropagation();
      const api = globalThis.browser ?? globalThis.chrome;
      void api.runtime.sendMessage({ type: "emao_overlay_pause" }).catch(() => {
      });
    });
    const indicator = element("span", "indicator");
    indicator.setAttribute("aria-hidden", "true");
    const dots = element("span", "dots");
    dots.setAttribute("aria-hidden", "true");
    dots.append(element("i"), element("i"), element("i"), element("i"));
    const presenceText = element("span", "presence-text", tr("Mori \u6B63\u5728\u64CD\u4F5C"));
    presence.append(indicator, dots, presenceText, pause);
    presence.hidden = true;
    layer.append(trail, focusRing, pointer, presence);
    shadow.append(layer);
    document.documentElement.append(host);
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let { trajectory = "full", trajectoryExplicit = false, pointer: pointerEnabled = true } = preferences, present = false;
    const tier = () => trajectoryExplicit || !reduced.matches || trajectory === "off" ? trajectory : "reduced";
    const showsPointer = () => pointerEnabled && tier() !== "off";
    const skipsMotion = () => document.hidden || tier() !== "full";
    const syncTier = () => {
      layer.dataset.motion = tier() === "full" ? "full" : "reduced";
    };
    syncTier();
    let bubble = "";
    const concealments = /* @__PURE__ */ new Map();
    let position, motion, opacity, fadeTimer, statusTimer, focusTimer, guardTimer, active, pressAnimation;
    let status = "Mori \u6B63\u5728\u64CD\u4F5C", statusTarget = "";
    function setStatus(message, target = "") {
      status = message;
      statusTarget = target;
      presenceText.textContent = `${tr(message)}${target ? ` \xB7 ${target}` : ""}`;
    }
    function setMode(mode) {
      presence.classList.toggle("waiting", mode === "wait");
    }
    function actionStatus(action, target, dx, dy) {
      const direction = Math.abs(dx ?? 0) > Math.abs(dy ?? 0) ? dx < 0 ? "\u2190" : "\u2192" : dy < 0 ? "\u2191" : "\u2193";
      bubble = tr(bubbles[action] ?? "\u64CD\u4F5C");
      setMode(action === "wait" ? "wait" : "act");
      if (["scroll", "wheel"].includes(action)) {
        status = "\u6EDA\u52A8 {0}";
        statusTarget = "";
        presenceText.textContent = tr(status, direction);
      } else if (action === "wait") setStatus("\u7B49\u5F85\u6761\u4EF6\u5C31\u7EEA", target);
      else if (action === "find") setStatus("\u6B63\u5728\u67E5\u627E", target);
      else if (action === "snapshot") setStatus("\u6B63\u5728\u89C2\u5BDF");
      else if (labels[action]) {
        status = "\u6B63\u5728{0}";
        statusTarget = target;
        presenceText.textContent = `${tr(status, tr(labels[action]))}${target ? ` \xB7 ${target}` : ""}`;
      } else setStatus("Mori \u6B63\u5728\u64CD\u4F5C");
    }
    function effect(node, frames, duration) {
      if (!skipsMotion()) node.animate(frames, { duration, fill: "forwards" });
      setTimeout(() => node.remove(), duration);
    }
    function path(points, drag, duration) {
      const node = svg("g", { fill: "none", "stroke-linecap": "round", "stroke-linejoin": "round" });
      const width = drag ? 3.5 : 2;
      if (!duration) {
        const [from, to] = points, fraction = Math.min(1, 24 / Math.hypot(to.x - from.x, to.y - from.y));
        points = [{ x: to.x + (from.x - to.x) * fraction, y: to.y + (from.y - to.y) * fraction }, to];
      }
      const coords = points.map((p) => `${p.x},${p.y}`).join(" ");
      const outline = svg("polyline", { points: coords, stroke: "#fff", "stroke-width": width + 1.5 });
      const ink = svg("polyline", { points: coords, stroke: "#3b5cf6", "stroke-width": width });
      node.append(outline, ink);
      trail.append(node);
      const fade = drag ? 320 : 160;
      if (!duration) {
        node.style.opacity = ".58";
        setTimeout(() => node.remove(), 480);
        return;
      }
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
        strokeDashoffset: `${length - distances[index]}px`,
        opacity: 0.85,
        offset: point.offset * duration / total
      }));
      frames.push({ strokeDashoffset: "0px", opacity: 0, offset: 1 });
      effect(node, frames, total);
      return node;
    }
    function flash(point, size, box = null, delay = 0) {
      const node = element("span", box ? "effect box" : "effect");
      node.style.width = `${box?.width ?? size}px`;
      node.style.height = `${box?.height ?? size}px`;
      node.style.translate = translate(box ?? { x: point.x - size / 2, y: point.y - size / 2 });
      layer.insertBefore(node, pointer);
      const frames = [{ opacity: 0.95, scale: box ? 1 : 0.5 }, { opacity: 0, scale: box ? 1 : 1.7 }];
      if (delay && !skipsMotion()) {
        node.style.opacity = "0";
        node.animate(frames, { delay, duration: 480, fill: "forwards" });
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
      const planned = planMotion(origin, to, width, skipsMotion() ? "off" : "smooth", continuousClick, clickApproach);
      planned.points = planned.points.map((point) => ({ ...point, ...inViewport(point) }));
      const { points } = planned, duration = planned.duration && (dragDuration ?? planned.duration);
      const tail = trace && Math.hypot(to.x - origin.x, to.y - origin.y) > 2 ? path(points, drag, duration) : null;
      if (!duration) return Promise.resolve(true);
      const animation = pointer.animate(points.map((p) => ({ translate: translate(p), rotate: `${p.tilt}deg`, offset: p.offset })), duration);
      return new Promise((resolve) => {
        const finish = (landed) => {
          if (motion?.animation !== animation) return;
          clearTimeout(timer);
          motion = void 0;
          if (!landed) tail?.remove();
          position = to;
          if (!landed) {
            const [x, y] = getComputedStyle(pointer).translate.split(" ").map(parseFloat);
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
      for (const node of layer.querySelectorAll(".effect, .trail g")) {
        node.remove();
      }
      if (document.hidden) {
        document.removeEventListener("pointermove", onDragMove, true);
        pointer.hidden = true;
        focusRing.hidden = true;
        active = void 0;
        present = false;
        updatePresence();
      }
    }
    reduced.addEventListener("change", stopMotion);
    document.addEventListener("visibilitychange", stopMotion);
    function resize() {
      if (motion) {
        const target = motion.points.at(-1);
        const bounded = inViewport(target);
        if (bounded.x !== target.x || bounded.y !== target.y) motion.finish(false);
      }
      if (position) {
        position = inViewport(position);
        pointer.style.translate = translate(position);
      }
      focusRing.hidden = true;
    }
    window.addEventListener("resize", resize);
    function updatePresence() {
      presence.hidden = !present;
    }
    function avoid(point) {
      if (!point) return;
      if (presence.hidden) return;
      const badge = presence.getBoundingClientRect();
      if (point.x >= badge.left && point.x <= badge.right && point.y >= badge.top && point.y <= badge.bottom) {
        presence.classList.toggle("top", point.y > innerHeight / 2);
      }
      const { left, right, top, bottom } = pause.getBoundingClientRect();
      if (point.x >= left && point.x <= right && point.y >= top && point.y <= bottom) {
        pause.style.pointerEvents = "none";
        clearTimeout(guardTimer);
        guardTimer = setTimeout(() => {
          pause.style.pointerEvents = "";
        }, 400);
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
      focusTimer = setTimeout(() => {
        focusRing.hidden = true;
      }, 210);
      statusTimer = setTimeout(() => {
        present = false;
        updatePresence();
      }, delay);
      fadeTimer = setTimeout(() => {
        label.hidden = true;
        pointer.style.opacity = "0";
        if (!skipsMotion() && !pointer.hidden) opacity = pointer.animate([{ opacity: 1 }, { opacity: 0 }], 220);
        setMode("act");
      }, delay);
    }
    function begin({ action, token, target = "", dx, dy }) {
      clearIdle();
      if (active?.token !== token) {
        document.removeEventListener("pointermove", onDragMove, true);
        clearTimeout(guardTimer);
        pause.style.pointerEvents = "";
        if (motion) motion.finish(false);
        pressAnimation?.cancel();
        arrow.style.scale = "1";
        active = { token, action, target };
        focusRing.hidden = true;
      }
      present = true;
      updatePresence();
      actionStatus(action, target, dx, dy);
    }
    function cancelVisual(token, message = "\u5DF2\u53D6\u6D88") {
      if (token && active?.token !== token) return;
      motion?.finish(false);
      document.removeEventListener("pointermove", onDragMove, true);
      pressAnimation?.cancel();
      arrow.style.scale = "1";
      trail.replaceChildren();
      focusRing.hidden = true;
      layer.querySelectorAll(".effect").forEach((node) => node.remove());
      active = void 0;
      label.hidden = true;
      if (!document.hidden) {
        present = true;
        updatePresence();
        setStatus(message);
      }
      rest(700);
    }
    function pointMatches(event) {
      return active?.landed && active.point && event.isTrusted && !document.hidden && Math.hypot(event.clientX - active.point.x, event.clientY - active.point.y) < 5;
    }
    function onDown(event) {
      if (!pointMatches(event) || !["click", "drag", "download"].includes(active.action)) return;
      active.pressed = true;
      if (active.action === "drag") document.addEventListener("pointermove", onDragMove, true);
      if (!skipsMotion()) {
        pressAnimation?.cancel();
        arrow.style.scale = ".82";
        pressAnimation = arrow.animate([{ scale: 1 }, { scale: 0.82 }], { duration: 55, fill: "forwards" });
      }
    }
    function onDragMove(event) {
      if (!event.isTrusted || !active?.pressed || active.action !== "drag") return;
      const next = inViewport({ x: event.clientX, y: event.clientY });
      if (position && !skipsMotion()) path([position, next], true, 0);
      position = next;
      pointer.style.translate = translate(position);
    }
    function onUp(event) {
      if (!event.isTrusted || !active?.pressed) return;
      active.pressed = false;
      document.removeEventListener("pointermove", onDragMove, true);
      pressAnimation?.cancel();
      arrow.style.scale = "1";
      if (!skipsMotion()) pressAnimation = arrow.animate([{ scale: 0.82 }, { scale: 1 }], { duration: 80, easing: "ease-out" });
    }
    function onClick(event) {
      if (!pointMatches(event) || active.action !== "click") return;
      active.clicked = true;
      if (showsPointer()) flash({ x: event.clientX, y: event.clientY }, 28);
      setStatus("\u5DF2\u70B9\u51FB", active.target);
    }
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("click", onClick, true);
    async function draw({ action, point, box, from, dx, dy, token, approach, duration, continuousClick, target = "", begin: start }) {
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
        pointer.hidden = true;
        focusRing.hidden = true;
        label.hidden = true;
        active.landed = true;
        return true;
      }
      pointer.hidden = false;
      pointer.style.opacity = "1";
      label.textContent = bubble;
      label.classList.toggle("flip", point.x > innerWidth - 140);
      label.hidden = !bubble;
      if (box?.width && box.height) {
        focusRing.style.width = `${box.width + 4}px`;
        focusRing.style.height = `${box.height + 4}px`;
        focusRing.style.translate = translate({ x: box.x - 2, y: box.y - 2 });
        focusRing.hidden = false;
      } else focusRing.hidden = true;
      if (!await move(point, { width: box?.width, trace: true, drag: action === "drag" && !approach, from, token, duration, continuousClick: action === "click" && continuousClick, clickApproach: action === "click" })) return document.hidden;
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
      host,
      avoid,
      refreshLanguage() {
        pause.textContent = tr("\u505C\u6B62");
        if (active && status === "\u6B63\u5728{0}") actionStatus(active.action, active.target);
        else setStatus(status, statusTarget);
        bubble = tr(bubble || "\u64CD\u4F5C");
      },
      configure(changes) {
        if (changes.trajectory && changes.trajectory.oldValue !== changes.trajectory.newValue) {
          trajectory = normalizeSetting("trajectory", changes.trajectory.newValue, trajectory);
          trajectoryExplicit = true;
          syncTier();
          stopMotion();
          if (!showsPointer()) {
            pointer.hidden = true;
            focusRing.hidden = true;
            label.hidden = true;
            trail.replaceChildren();
            layer.querySelectorAll(".effect").forEach((node) => node.remove());
          }
        }
      },
      async command({ type, token, ...visual }) {
        if (typeof visual.pointer === "boolean") pointerEnabled = visual.pointer;
        if (visual.preferences) {
          const next = visual.preferences;
          if (next.trajectory !== void 0 && next.trajectory !== trajectory) {
            trajectory = normalizeSetting("trajectory", next.trajectory, trajectory);
            syncTier();
          }
          if (typeof next.trajectoryExplicit === "boolean") trajectoryExplicit = next.trajectoryExplicit;
        }
        if (type === "begin") {
          if (!document.hidden) begin({ ...visual, token });
        } else if (type === "end") {
          if (active?.token !== token) return true;
          if (visual.outcome === "cancelled" || visual.outcome === "failed") {
            cancelVisual(token, visual.outcome === "failed" ? "\u64CD\u4F5C\u672A\u5B8C\u6210" : "\u5DF2\u53D6\u6D88");
            return true;
          }
          if (visual.outcome === "verified") setStatus("\u5DF2\u6838\u9A8C", active.target);
          else if (active.clicked) setStatus("\u5DF2\u70B9\u51FB", active.target);
          else if (visual.outcome === "dispatched") setStatus("\u8F93\u5165\u5DF2\u6D3E\u53D1", active.target);
          else if (visual.outcome === "ready") setStatus("\u6761\u4EF6\u5DF2\u5C31\u7EEA", active.target);
          else if (visual.outcome === "observed") setStatus("\u89C2\u5BDF\u5B8C\u6210");
          active = void 0;
          document.removeEventListener("pointermove", onDragMove, true);
          rest();
        } else if (type === "draw") {
          const flight = draw({ ...visual, token });
          if (visual.wait) return await flight;
          else void flight.catch(() => {
          });
        } else if (type === "cancel") {
          cancelVisual(token);
        } else if (type === "pause") {
          cancelVisual(void 0, "\u5DF2\u6682\u505C");
        } else if (type === "status" && visual.status === "clear") {
          clearIdle();
          setMode("act");
          if (!document.hidden) {
            present = false;
            updatePresence();
          }
          return true;
        } else if (type === "status") {
          const note = statusNotes[visual.status] ?? statusNotes.confirmation;
          motion?.finish(false);
          pressAnimation?.cancel();
          arrow.style.scale = "1";
          trail.replaceChildren();
          layer.querySelectorAll(".effect").forEach((node) => node.remove());
          focusRing.hidden = true;
          label.hidden = true;
          active = void 0;
          document.removeEventListener("pointermove", onDragMove, true);
          if (!document.hidden) {
            present = true;
            updatePresence();
            bubble = tr(note);
            setStatus(note);
            setMode(visual.status === "verifying" || visual.status === "waiting" ? "wait" : "note");
          }
          clearTimeout(statusTimer);
          statusTimer = setTimeout(() => {
            present = false;
            updatePresence();
          }, visual.status === "confirmation" ? 6e4 : visual.status === "waiting" ? 3e4 : 8e3);
        } else if (type === "mute") {
          clearIdle();
          motion?.finish(false);
          pointer.hidden = true;
          focusRing.hidden = true;
          active = void 0;
          document.removeEventListener("pointermove", onDragMove, true);
          present = false;
          updatePresence();
          trail.replaceChildren();
          layer.querySelectorAll(".effect").forEach((node) => node.remove());
        } else if (type === "conceal") {
          clearTimeout(concealments.get(token));
          concealments.set(token, setTimeout(() => restore(token), 15e3));
          layer.hidden = true;
          await afterFrames(2);
        } else if (type === "restore") restore(token);
      },
      destroy() {
        host.remove();
        reduced.removeEventListener("change", stopMotion);
        document.removeEventListener("visibilitychange", stopMotion);
        window.removeEventListener("resize", resize);
        document.removeEventListener("pointerdown", onDown, true);
        document.removeEventListener("pointerup", onUp, true);
        document.removeEventListener("pointermove", onDragMove, true);
        document.removeEventListener("click", onClick, true);
        motion?.finish(false);
        for (const timer of [fadeTimer, statusTimer, focusTimer, guardTimer, ...concealments.values()]) clearTimeout(timer);
      }
    };
  }
  if (typeof document !== "undefined" && !globalThis.__EMAO_OVERLAY__) {
    let overlay;
    globalThis.__EMAO_OVERLAY__ = { avoid: (point) => overlay?.avoid(point) };
    const api = globalThis.browser ?? globalThis.chrome;
    void watchLanguage(api, () => overlay?.refreshLanguage());
    api.storage.onChanged.addListener((changes, area) => {
      if (area === "local") overlay?.configure(changes);
    });
    api.runtime.onMessage.addListener((message, sender, reply) => {
      const command = message?.emaoOverlay;
      if (sender.id !== api.runtime.id || !command) return;
      if (command.type === "destroy") {
        overlay?.destroy();
        overlay = void 0;
      }
      if (command.type === "status" && command.status === "clear" && !overlay?.host.isConnected) {
        reply(true);
        return true;
      }
      if (["begin", "draw", "status"].includes(command.type) && !overlay?.host.isConnected && !document.hidden) {
        overlay?.destroy();
        if (document.documentElement) overlay = mount(command.preferences);
      }
      Promise.resolve(overlay?.command(command)).then((result) => reply(result !== false), () => reply(false));
      return true;
    });
  }
})();
