// Host-side observation projection, safe diffing and short-reference scoping.
// No page code is ever generated here: this module only projects the existing
// semantic snapshot returned by the browser adapter and keeps small baselines.

const SENSITIVE_NAME = /(?:password|passwd|passcode|passphrase|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|credential|otp|one[-_ ]?time|captcha|verification[-_ ]?code|cvv|cvc|card[-_ ]?number|cardnumber|ssn|social[-_ ]?security|passport|密码|口令|密钥|令牌|凭证|验证码|校验码|动态码|银行卡|卡号|信用卡|安全码|身份证|护照|邮箱|手机号|联系电话)/i;
const SENSITIVE_TYPES = new Set(['password', 'file', 'hidden', 'email', 'tel']);
const SAFE_ACTIONS = new Set(['click', 'hover', 'fill', 'type', 'insert_text', 'clear', 'select', 'check', 'press']);
const SAFE_STATES = ['visible', 'disabled', 'readonly', 'readOnly', 'required', 'checked', 'selected', 'expanded', 'pressed', 'invalid', 'busy'];
const MAX_NAME = 160;
const MAX_VALUE = 120;
const MAX_TEXT = 1200;
const MAX_CONTROLS = 200;
const MAX_OBSERVATIONS = 12;
const OBSERVATION_TTL_MS = 30 * 60 * 1000;
const clean = (value, limit = MAX_NAME) => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\s]+/g, ' ').trim().slice(0, limit);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

export function safeUrl(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return url.href.slice(0, 300);
  } catch { return clean(text, 300); }
}

export function sanitizeText(value, limit = MAX_TEXT) {
  let text = String(value ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  // Never echo common credential shapes even if a site rendered them into text.
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+\/-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/g, '[redacted]')
    // A word boundary never matches before a CJK keyword, so the two families
    // are matched separately.
    .replace(/\b(password|passwd|token|secret|api[_-]?key)\s*([:=：])\s*\S+/gi, '$1$2[redacted]')
    .replace(/(授权码|密码|口令|令牌|凭证|密钥)\s*([:=：])\s*\S+/g, '$1$2[redacted]');
  const characters = Array.from(text);
  const cut = characters.length > limit;
  return { text: cut ? characters.slice(0, limit).join('') : text, truncated: cut };
}

export function isSensitiveControl(control) {
  if (!object(control)) return false;
  if (control.sensitive === true) return true;
  const type = String(control.type ?? '').toLowerCase();
  if (SENSITIVE_TYPES.has(type)) return true;
  const context = Array.isArray(control.context) ? control.context.map(item => item?.name ?? item?.role ?? '').join(' ') : '';
  const haystack = [control.name, control.placeholder, control.description, control.role, context].filter(Boolean).join(' ');
  return SENSITIVE_NAME.test(haystack);
}

function projectStates(states) {
  const projected = {};
  if (!object(states)) return projected;
  for (const key of SAFE_STATES) {
    if (states[key] === undefined) continue;
    const targetKey = key === 'readOnly' ? 'readOnly' : key.toLowerCase();
    const value = states[key];
    if (typeof value === 'boolean' || value === 'mixed') projected[targetKey] = value;
    else if (typeof value === 'string' && ['true', 'false', 'mixed'].includes(value)) projected[targetKey] = value === 'mixed' ? 'mixed' : value === 'true';
  }
  return projected;
}

function projectContext(context) {
  if (!Array.isArray(context)) return undefined;
  const items = context.slice(-3).map(item => {
    if (!object(item)) return null;
    const name = clean(item.name, 80);
    const role = clean(item.role, 40);
    return name ? `${role || 'group'}:${name}` : role;
  }).filter(Boolean);
  return items.length ? items : undefined;
}

export function projectControl(control) {
  if (!object(control)) return null;
  const states = projectStates(control.states);
  if (states.visible === false) return null;
  // Hidden controls have already been filtered out. Retain all other
  // states, including false checked/selected values and viewport position.
  delete states.visible;
  const sensitive = isSensitiveControl(control);
  const role = clean(control.role, 40);
  const name = clean(control.name, MAX_NAME);
  const result = { ref: String(control.ref ?? ''), role, name };
  if (control.type) result.type = clean(control.type, 20);
  const context = projectContext(control.context);
  if (context) result.context = context;
  if (Object.keys(states).length) result.states = states;
  if (typeof control.inViewport === 'boolean') result.inViewport = control.inViewport;
  if (control.matchKind === 'visible_text' && typeof control.text === 'string') result.text = clean(control.text, MAX_NAME);
  if (control.placeholder && !sensitive) result.placeholder = clean(control.placeholder, 120);
  if (control.frameTarget) result.frameTarget = true;
  if (control.frameUrl) result.frameUrl = safeUrl(control.frameUrl);
  const actions = Array.isArray(control.actions) ? control.actions.filter(action => SAFE_ACTIONS.has(action)) : [];
  if (actions.length) result.actions = actions;
  if (sensitive) {
    result.sensitive = true;
    if (control.type && SENSITIVE_TYPES.has(String(control.type).toLowerCase()) && String(control.type).toLowerCase() !== 'password') {
      delete result.type;
    }
    if (control.type === 'password') result.type = 'password';
    const rawValue = control.value === undefined ? '' : String(control.value);
    if (rawValue && rawValue !== '[redacted]') result.filled = true;
    const primaryState = states.checked !== undefined ? states.checked : states.selected !== undefined ? states.selected : undefined;
    if (primaryState !== undefined) result.selected = primaryState;
  } else if (String(control.type || '').toLowerCase() === 'select') {
    const selected = control.selectedOption ?? (control.value === undefined ? '' : control.value);
    if (selected) result.selectedOption = clean(selected, MAX_VALUE);
    result.value = clean(control.value ?? '', MAX_VALUE);
  } else if (control.type === 'checkbox' || control.type === 'radio') {
    if (states.checked !== undefined) result.checked = states.checked;
  } else if (control.value !== undefined && !['button', 'submit', 'reset'].includes(String(control.type || '').toLowerCase())) {
    const raw = String(control.value);
    const valueTruncated = Array.from(raw).length > MAX_VALUE;
    if (raw) result.value = Array.from(raw).slice(0, MAX_VALUE).join('');
    if (valueTruncated) result.valueTruncated = true;
    result.filled = raw.length > 0;
  }
  return result;
}

function publicControl(control) {
  const { _fullRef, ...rest } = control;
  return rest;
}

export function normalizeSnapshot(snapshot, options = {}) {
  const rawControls = Array.isArray(snapshot?.controls) ? snapshot.controls : [];
  const controls = [];
  let omittedSensitive = 0;
  for (const raw of rawControls) {
    const projected = projectControl(raw);
    if (!projected) continue;
    if (projected.sensitive) omittedSensitive += 1;
    const fullRef = typeof raw?.ref === 'string' ? raw.ref : projected.ref;
    controls.push({ ...projected, _fullRef: fullRef });
  }
  const textResult = sanitizeText(snapshot?.text ?? '', options.maxText ?? MAX_TEXT);
  const rawPagination = object(snapshot?.pagination) ? snapshot.pagination : {};
  const offset = Number.isFinite(rawPagination.offset) ? rawPagination.offset : Math.max(0, Math.floor(options.offset ?? 0));
  const total = Number.isFinite(rawPagination.total) ? rawPagination.total : controls.length;
  const limit = Number.isFinite(rawPagination.limit) ? rawPagination.limit : Math.max(1, Math.floor(options.limit ?? 60));
  const nextOffset = rawPagination.nextOffset !== undefined ? rawPagination.nextOffset
    : (offset + controls.length < total ? offset + controls.length : null);
  const rawTruncated = snapshot?.truncated;
  const truncated = object(rawTruncated)
    ? rawTruncated
    : { scan: rawTruncated === true, controls: nextOffset !== null, text: textResult.truncated };
  return {
    title: clean(snapshot?.title, 160),
    url: safeUrl(snapshot?.url),
    readyState: typeof snapshot?.readyState === 'string' ? snapshot.readyState : undefined,
    documentId: typeof snapshot?.documentId === 'string' ? snapshot.documentId : undefined,
    frameId: Number.isInteger(snapshot?.frameId) ? snapshot.frameId : (Number.isInteger(options.frameId) ? options.frameId : 0),
    revision: Number.isFinite(snapshot?.revision) ? snapshot.revision : (Number.isFinite(options.revision) ? options.revision : undefined),
    controls,
    text: textResult.text,
    textTruncated: textResult.truncated,
    pagination: { offset, limit, total, nextOffset, hasMore: nextOffset !== null },
    truncated: { scan: truncated.scan === true, controls: truncated.controls === true || nextOffset !== null, text: truncated.text === true || textResult.truncated },
    omittedSensitive,
    outlineTruncated: snapshot?.outlineTruncated === true,
    // Landmarks and headings make a compact read locatable without a full one;
    // live alerts and status text must never be dropped from an observation.
    outline: Array.isArray(snapshot?.outline) ? snapshot.outline.slice(0, 24).map(item => ({
      role: clean(item?.role, 40), name: sanitizeText(item?.name ?? '', 120).text,
    })).filter(item => item.role) : undefined,
    alerts: Array.isArray(snapshot?.alerts) ? snapshot.alerts.slice(0, 10).map(item => ({
      role: clean(item?.role, 40), text: sanitizeText(item?.text ?? '', 200).text,
    })).filter(item => item.text) : undefined,
    frames: Array.isArray(snapshot?.frames) ? snapshot.frames.slice(0, 20).map(frame => ({
      frameId: frame.frameId, url: safeUrl(frame.url),
    })) : undefined,
  };
}

function controlComparable(control) {
  const { ref, _fullRef, ...rest } = control;
  return JSON.stringify(rest);
}

export function diffControls(baselineControls, currentControls) {
  const previous = new Map((baselineControls || []).map(control => [control._fullRef || control.ref, control]));
  const current = new Map((currentControls || []).map(control => [control._fullRef || control.ref, control]));
  const added = [], removed = [], changed = [];
  let unchangedCount = 0;
  for (const [key, control] of current) {
    const old = previous.get(key);
    if (!old) {
      added.push({ ref: control.ref, role: control.role, name: control.name,
        ...(control.value !== undefined && { value: control.value }),
        ...(control.selectedOption !== undefined && { selectedOption: control.selectedOption }),
        ...(control.states && { states: control.states }) });
      continue;
    }
    if (controlComparable(old) === controlComparable(control)) { unchangedCount += 1; continue; }
    const changes = {};
    const keys = new Set([...Object.keys(old), ...Object.keys(control)]);
    for (const field of keys) {
      if (field === 'ref' || field === '_fullRef') continue;
      const before = old[field], after = control[field];
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      changes[field] = { from: before === undefined ? null : before, to: after === undefined ? null : after };
    }
    changed.push({ ref: control.ref, role: control.role, name: control.name, changes });
  }
  for (const [key, control] of previous) {
    if (!current.has(key)) removed.push({ ref: control.ref, role: control.role, name: control.name });
  }
  return { added, removed, changed, unchangedCount };
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function createObservationStore() {
  const scopes = new Map();
  const sequence = { value: 0 };
  // Keep short IDs distinct even when two live tasks see different controls
  // first, or when a task is closed and recreated in this broker.
  let refCounter = 0;

  function scopeKey(scope) {
    return JSON.stringify([scope.browserId ?? '', scope.sessionId ?? '', scope.taskId ?? 'default']);
  }

  function ensureScope(scope) {
    const key = scopeKey(scope);
    let state = scopes.get(key);
    if (!state) {
      state = { key, scope: { ...scope }, sequence: 0, shortToFull: new Map(),
        fullToShort: new Map(), observations: new Map(), order: [], last: new Map(), updatedAt: Date.now() };
      scopes.set(key, state);
    }
    state.updatedAt = Date.now();
    prune(state);
    return state;
  }

  function prune(state) {
    const cutoff = Date.now() - OBSERVATION_TTL_MS;
    while (state.order.length > MAX_OBSERVATIONS) {
      const id = state.order.shift();
      state.observations.delete(id);
    }
    for (const [id, record] of state.observations) {
      if (record.createdAt < cutoff) {
        state.observations.delete(id);
        state.order = state.order.filter(item => item !== id);
      }
    }
    for (const [target, id] of state.last) if (!state.observations.has(id)) state.last.delete(target);
  }

  function targetKey(pageId, frameId) {
    return `${pageId ?? ''}|${Number.isInteger(frameId) ? frameId : 0}`;
  }

  function resetRefsForNavigation(state, pageId, frameId, revision, documentId) {
    // Short refs are scoped to one observed document. The counter never resets,
    // so a new element can never inherit an old short reference.
    const previous = state.last.get(targetKey(pageId, frameId));
    if (!previous) return;
    const record = state.observations.get(previous);
    if (!record) return;
    if (record.revision !== revision || (record.documentId && documentId && record.documentId !== documentId)) {
      state.shortToFull.clear();
      state.fullToShort.clear();
    }
  }

  function registerRefs(state, controls) {
    const result = [];
    for (const control of controls) {
      const fullRef = control._fullRef || control.ref;
      let short = state.fullToShort.get(fullRef);
      if (!short) {
        short = `e${++refCounter}`;
        state.fullToShort.set(fullRef, short);
        state.shortToFull.set(short, fullRef);
      }
      result.push({ ...control, _fullRef: fullRef, ref: short });
    }
    return result;
  }

  function get(state, id) {
    if (typeof id !== 'string' || !id) return undefined;
    prune(state);
    return state.observations.get(id);
  }

  function record(state, normalized, options = {}) {
    resetRefsForNavigation(state, options.pageId, normalized.frameId, normalized.revision, normalized.documentId);
    state.sequence += 1;
    sequence.value += 1;
    const id = `obs_${state.sequence.toString(36)}_${sequence.value.toString(36)}`;
    const controls = registerRefs(state, normalized.controls);
    const entry = {
      id,
      sequence: state.sequence,
      scope: state.scope,
      pageId: options.pageId ?? null,
      frameId: normalized.frameId ?? 0,
      revision: normalized.revision,
      documentId: normalized.documentId,
      title: normalized.title,
      url: normalized.url,
      readyState: normalized.readyState,
      viewport: options.viewport === true,
      viewportApplied: options.viewportApplied === true,
      viewportReason: options.viewportReason,
      withinKey: options.withinKey ?? null,
      offset: normalized.pagination.offset,
      limit: normalized.pagination.limit,
      maxText: options.maxText ?? MAX_TEXT,
      controls,
      text: normalized.text,
      textTruncated: normalized.textTruncated,
      pagination: normalized.pagination,
      truncated: normalized.truncated,
      omittedSensitive: normalized.omittedSensitive,
      frames: normalized.frames,
      outline: normalized.outline,
      outlineTruncated: normalized.outlineTruncated,
      alerts: normalized.alerts,
      createdAt: Date.now(),
    };
    state.observations.set(id, entry);
    state.order.push(id);
    state.last.set(targetKey(entry.pageId, entry.frameId), id);
    prune(state);
    return entry;
  }

  function resolveRef(state, ref) {
    if (typeof ref !== 'string' || !ref) return null;
    if (state.shortToFull.has(ref)) return state.shortToFull.get(ref);
    // Accept an already-full reference only when this task has observed it.
    if (state.fullToShort.has(ref)) return ref;
    return null;
  }

  function latest(state, pageId, frameId) {
    prune(state);
    const id = state.last.get(targetKey(pageId, frameId));
    return id ? state.observations.get(id) : undefined;
  }

  // Atomic actions may use only a control in the latest observation of
  // this exact page and frame. An older plan can still use its own binding.
  function currentTarget(scope, pageId, frameId, ref) {
    const state = scopes.get(scopeKey(scope));
    if (!state) return null;
    const entry = latest(state, pageId, frameId);
    const fullRef = state.shortToFull.get(ref);
    if (!fullRef || !entry?.controls.some(control => control.ref === ref && control._fullRef === fullRef)) return null;
    return { fullRef, revision: entry.revision, observationId: entry.id };
  }

  function cleanupScope(scope) {
    scopes.delete(scopeKey(scope));
  }

  function clear() { scopes.clear(); }

  function shortRef(state, fullRef) {
    if (typeof fullRef !== 'string' || !fullRef) return null;
    return state.fullToShort.get(fullRef) ?? null;
  }

  return { scopeKey, ensureScope, get, record, resolveRef, shortRef, latest, currentTarget, cleanupScope, clear,
    stats: () => ({ scopes: scopes.size, observations: [...scopes.values()].reduce((sum, state) => sum + state.observations.size, 0) }) };
}

export function buildObservationResult({ entry, baseline, options = {} }) {
  const base = {
    action: 'observe',
    observationId: entry.id,
    sequence: entry.sequence,
    observationVersion: entry.sequence,
    version: { sequence: entry.sequence, navigationRevision: entry.revision ?? null, documentId: entry.documentId ?? null,
      pageId: entry.pageId, frameId: entry.frameId },
    pageId: entry.pageId,
    frameId: entry.frameId,
    revision: entry.revision ?? null,
    documentId: entry.documentId ?? null,
    title: entry.title,
    url: entry.url,
    ...(entry.readyState && { readyState: entry.readyState }),
    pagination: { ...entry.pagination },
    truncated: { ...entry.truncated },
    ...(entry.viewport || entry.viewportReason ? { viewport: { requested: entry.viewport, applied: entry.viewportApplied, ...(entry.viewportReason && { reason: entry.viewportReason }) } } : {}),
    ...(entry.omittedSensitive ? { omitted: { sensitiveValues: entry.omittedSensitive } } : {}),
    ...(entry.frames ? { frames: entry.frames } : {}),
    ...(entry.outlineTruncated && { outlineTruncated: true }),
    ...(entry.alerts?.length ? { alerts: entry.alerts } : {}),
    // Say how to see more instead of letting a capped read look complete.
    ...(entry.pagination.hasMore || entry.truncated.scan || entry.truncated.text ? { more: {
      controls: '用 offset/limit 翻页', region: '用 within 限定到某个容器', full: '用 baseline:"none" 取完整观察',
      ...(entry.truncated.scan ? { scan: '页面过大，扫描被截断；请用 within 或视口缩小范围' } : {}),
    } } : {}),
  };
  const full = reason => ({
    ...base,
    ...(entry.outline?.length && { outline: entry.outline }),
    controls: entry.controls.map(publicControl),
    text: entry.text,
    ...(entry.textTruncated && { textTruncated: true }),
    diff: { mode: 'full', baseline: baseline?.id ?? null, ...(reason && { reason }) },
  });
  if (!baseline) {
    let reason = options.reason;
    if (!reason && entry.viewport && !entry.viewportApplied) reason = entry.viewportReason || 'viewport_unavailable';
    return full(reason);
  }
  let reason = options.reason;
  if (!reason) {
    if (baseline.pageId !== entry.pageId || baseline.frameId !== entry.frameId) reason = 'baseline_scope_mismatch';
    else if (baseline.revision !== entry.revision || (baseline.documentId && entry.documentId && baseline.documentId !== entry.documentId)) reason = 'navigation_changed';
    else if (baseline.viewport !== entry.viewport) reason = 'viewport_changed';
    else if (baseline.withinKey !== entry.withinKey || baseline.offset !== entry.offset || baseline.limit !== entry.limit) reason = 'scope_changed';
  }
  // If viewport was requested but the adapter could not apply it, never present
  // a filtered result: fall back to the full observation with a reason.
  if (!reason && entry.viewport && !entry.viewportApplied) reason = entry.viewportReason || 'viewport_unavailable';
  if (reason) return full(reason);
  const controls = diffControls(baseline.controls, entry.controls);
  const titleChanged = baseline.title !== entry.title;
  const urlChanged = baseline.url !== entry.url;
  const textChanged = baseline.text !== entry.text;
  // The real number of changed controls; an unchanged observation always
  // returns its delta.
  const changed = controls.added.length + controls.removed.length + controls.changed.length;
  const outlineChanged = baseline.outlineTruncated !== entry.outlineTruncated ||
    JSON.stringify(baseline.outline) !== JSON.stringify(entry.outline);
  const alertsChanged = JSON.stringify(baseline.alerts) !== JSON.stringify(entry.alerts);
  const unchanged = changed === 0 && !titleChanged && !urlChanged && !textChanged && !outlineChanged && !alertsChanged;
  const delta = {
    ...base,
    ...(outlineChanged && { outline: entry.outline ?? [] }),
    ...(alertsChanged && !entry.alerts?.length && { alerts: [] }),
    diff: {
      mode: 'delta',
      baseline: baseline.id,
      unchanged,
      added: controls.added,
      removed: controls.removed,
      changed: controls.changed,
      unchangedCount: controls.unchangedCount,
      ...(titleChanged && { title: { from: baseline.title, to: entry.title } }),
      ...(urlChanged && { url: { from: baseline.url, to: entry.url } }),
      ...(textChanged && { text: { changed: true, fromLength: baseline.text.length, toLength: entry.text.length, sample: entry.text.slice(0, 300) } }),
    },
  };
  if (unchanged) return delta;
  const fullValue = full();
  // A large or equal-sized delta is never worth sending; safely return full.
  if (jsonBytes(delta) >= jsonBytes(fullValue)) return fullValue;
  return delta;
}

export const OBSERVATION_DEFAULTS = Object.freeze({ limit: 60, maxControls: MAX_CONTROLS, maxText: MAX_TEXT });
