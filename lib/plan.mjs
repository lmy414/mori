import { createHash } from 'node:crypto';

// Versioned, data-only automation plan validation and bounded interpretation.
// The extension never parses this: every node is lowered here into existing
// host-controlled atomic actions with explicit limits.

export const PLAN_LIMITS = Object.freeze({
  version: 1,
  maxAtomicSteps: 64,
  maxForeach: 20,
  maxNesting: 3,
  maxDurationMs: 60000,
  maxSummaryBytes: 16 * 1024,
  maxPlanBytes: 64 * 1024,
  maxNodes: 200,
  maxString: 20000,
  maxWaitMs: 30000,
  defaultWaitMs: 3000,
});

export const PLAN_ACTIONS = Object.freeze([
  'click', 'fill', 'type', 'insert_text', 'clear', 'select', 'check', 'hover', 'press', 'scroll',
]);

const READ_ACTIONS = new Set(['fill', 'type', 'insert_text', 'clear', 'select', 'check']);
const TARGET_FIELDS = ['ref', 'selector', 'role', 'name'];
const ACTION_FIELDS = new Set([
  ...TARGET_FIELDS, 'action', 'type', 'target', 'text', 'key', 'checked', 'timeout', 'x', 'y',
  'frameId', 'frameRef', 'frame', 'expect', 'skipIfSatisfied', 'spend', 'costSummary',
]);
const CONDITION_FIELDS = new Set([...TARGET_FIELDS, 'target', 'state', 'text', 'gone', 'checked', 'frameId',
  'var', 'equals', 'notEquals', 'contains', 'in', 'truthy', 'exists', 'present']);
const STATES = new Set(['ready', 'value', 'text', 'checked', 'selectedOption', 'selected', 'bold', 'italic', 'center', 'hidden']);
const NODE_TYPES = new Set(['action', 'if', 'foreach', 'waitFor', 'assert', 'extract']);
const RESERVED_VARS = new Set(['true', 'false', 'null', 'undefined', 'if', 'else', 'foreach']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const fail = (message, code = 'INVALID_PLAN') => Object.assign(Error(`${code}：${message}`), { code });
const nonempty = value => typeof value === 'string' && value.length > 0 && value.length <= PLAN_LIMITS.maxString;
const scalar = value => value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
const identifier = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(value) && !RESERVED_VARS.has(value);

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (object(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

export function planHash(plan) {
  return createHash('sha256').update(canonicalJson(plan)).digest('hex');
}

function strictKeys(value, allowed, label) {
  if (!object(value)) throw fail(`${label} 必须是对象。`);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw fail(`${label} 含未知字段 ${key}。`);
}

function validateTarget(value, label, { required = true } = {}) {
  if (value === undefined && !required) return undefined;
  if (value === undefined) throw fail(`${label} 缺少明确目标。`);
  const target = {};
  let source = value;
  if (own(value, 'target') && value.target !== undefined) {
    if (!object(value.target)) throw fail(`${label} 的 target 必须是对象。`);
    for (const key of TARGET_FIELDS) if (own(value, key)) throw fail(`${label} 不能同时使用平铺目标和 target。`);
    strictKeys(value.target, new Set(TARGET_FIELDS), `${label}.target`);
    source = value.target;
  }
  for (const key of TARGET_FIELDS) {
    if (source[key] === undefined) continue;
    if (!nonempty(source[key])) throw fail(`${label} 的 ${key} 无效。`);
    target[key] = source[key];
  }
  const methods = Number(target.ref !== undefined) + Number(target.selector !== undefined) +
    Number(target.role !== undefined || target.name !== undefined);
  if (methods !== 1) throw fail(`${label} 需要唯一的 ref、selector 或精确 role/name。`);
  if (target.role !== undefined && target.name === undefined) throw fail(`${label} 的 role 需要同时提供精确 name。`);
  return target;
}

function validateCondition(value, label) {
  strictKeys(value, CONDITION_FIELDS, label);
  if (value.var !== undefined) {
    if (!identifier(value.var)) throw fail(`${label} 的变量名无效。`);
    const ops = ['equals', 'notEquals', 'contains', 'in', 'truthy', 'exists'].filter(key => value[key] !== undefined);
    const targetKeys = [...TARGET_FIELDS, 'target', 'state', 'text', 'gone', 'checked', 'frameId', 'present'].filter(key => value[key] !== undefined);
    if (targetKeys.length) throw fail(`${label} 不能同时比较变量和页面元素。`);
    if (ops.length !== 1) throw fail(`${label} 变量条件需要 equals/notEquals/contains/in/truthy/exists 之一。`);
    const op = ops[0];
    if (['truthy', 'exists'].includes(op) && typeof value[op] !== 'boolean') throw fail(`${label} 的 ${op} 必须是布尔值。`);
    if (op === 'in' && (!Array.isArray(value.in) || value.in.length > 50 || value.in.some(item => !scalar(item)))) throw fail(`${label} 的 in 必须是最多 50 项的标量数组。`);
    if (op === 'contains' && (typeof value.contains !== 'string' || value.contains.length > 2000)) throw fail(`${label} 的 contains 必须是字符串。`);
    if (['equals', 'notEquals'].includes(op) && !scalar(value[op])) throw fail(`${label} 的 ${op} 必须是标量。`);
    return { kind: 'variable', var: value.var, op, value: value[op] };
  }
  if (value.frameId !== undefined && (!Number.isInteger(value.frameId) || value.frameId < 0)) throw fail(`${label} 的 frameId 无效。`);
  const targetPresent = TARGET_FIELDS.some(key => value[key] !== undefined) || value.target !== undefined;
  if (!targetPresent) {
    if (typeof value.text === 'string' && value.text.length > 0 && value.text.length <= 2000 && value.state === undefined && value.checked === undefined) {
      if (value.gone !== undefined && typeof value.gone !== 'boolean') throw fail(`${label} 的 gone 必须是布尔值。`);
      return { kind: 'text', text: value.text, gone: value.gone === true, ...(value.frameId !== undefined && { frameId: value.frameId }) };
    }
    throw fail(`${label} 需要元素目标、变量比较或页面可见文本。`);
  }
  const target = validateTarget(value, label);
  const condition = { ...target, state: value.state ?? 'ready' };
  if (!STATES.has(condition.state)) throw fail(`${label} 的 state 无效。`);
  if (value.gone !== undefined) throw fail(`${label} 元素条件不支持 gone，请使用 state:"hidden"。`);
  if (value.checked !== undefined) {
    if (condition.state !== 'checked' || typeof value.checked !== 'boolean') throw fail(`${label} 的 checked 仅用于 state:"checked" 的布尔预期。`);
    condition.checked = value.checked;
  } else if (condition.state === 'checked') throw fail(`${label} 的 state:"checked" 需要 checked 布尔值。`);
  if (condition.state === 'value') {
    if (typeof value.text !== 'string' || value.text.length > PLAN_LIMITS.maxString) throw fail(`${label} 的 value 条件需要 text 字符串。`);
    condition.text = value.text;
  } else if (condition.state === 'selectedOption') {
    if (typeof value.text !== 'string' || value.text.length > 2000) throw fail(`${label} 的 selectedOption 条件需要 text 字符串。`);
    condition.text = value.text;
  } else if (['selected', 'bold', 'italic', 'center', 'text'].includes(condition.state)) {
    if (typeof value.text !== 'string' || !value.text || value.text.length > PLAN_LIMITS.maxString) throw fail(`${label} 的 ${condition.state} 条件需要 text。`);
    condition.text = value.text;
  } else if (value.text !== undefined) throw fail(`${label} 的 ${condition.state} 条件不接受 text。`);
  // A frame-scoped condition is only ever read inside that frame; it is never
  // lowered to the top document.
  if (value.frameId !== undefined) condition.frameId = value.frameId;
  return { kind: 'element', ...condition };
}

function normalizeActionNode(node, label, depth) {
  if (typeof node.action !== 'string') throw fail(`${label} 缺少 action 或 type。`);
  const action = node.action;
  if (!PLAN_ACTIONS.includes(action)) {
    throw fail(`${label} 不支持动作 ${action}；上传、下载、弹窗、脚本、剪贴板等敏感能力请使用原动作并由用户确认。`, 'UNSUPPORTED_PLAN_ACTION');
  }
  strictKeys(node, ACTION_FIELDS, label);
  const needsTarget = action !== 'scroll';
  const target = validateTarget(node, label, { required: needsTarget });
  const step = { action };
  if (target) Object.assign(step, target);
  for (const key of ['frameId', 'frameRef', 'frame']) {
    if (node[key] === undefined) continue;
    if (key === 'frameId' ? !Number.isInteger(node[key]) || node[key] < 0 : !nonempty(node[key])) throw fail(`${label} 的 ${key} 无效。`);
    step[key] = node[key];
  }
  if (['fill', 'type', 'insert_text', 'select'].includes(action)) {
    if (typeof node.text !== 'string' || !node.text || node.text.length > PLAN_LIMITS.maxString) throw fail(`${label} 的 ${action} 需要 1..${PLAN_LIMITS.maxString} 字符的 text。`);
    step.text = node.text;
  } else if (action === 'clear') {
    if (node.text !== undefined) throw fail(`${label} 的 clear 不接受 text。`);
  } else if (action === 'press') {
    if (typeof node.key !== 'string' || !node.key.trim() || node.key.length > 50) throw fail(`${label} 的 press 需要 key。`);
    step.key = node.key;
  } else if (action === 'check') {
    if (node.checked !== undefined && typeof node.checked !== 'boolean') throw fail(`${label} 的 checked 必须是布尔值。`);
    step.checked = node.checked ?? true;
  } else if (action === 'click') {
    if (node.spend !== undefined && typeof node.spend !== 'boolean') throw fail(`${label} 的 spend 必须是布尔值。`);
    if (node.costSummary !== undefined) {
      if (typeof node.costSummary !== 'string' || node.costSummary.length > 200) throw fail(`${label} 的 costSummary 无效。`);
      step.costSummary = node.costSummary;
    }
    if (node.spend !== undefined) step.spend = node.spend;
  } else if (action === 'hover') {
    // no extra fields
  } else if (action === 'scroll') {
    if (node.x !== undefined && !Number.isFinite(node.x)) throw fail(`${label} 的 x 必须是数字。`);
    if (node.y !== undefined && !Number.isFinite(node.y)) throw fail(`${label} 的 y 必须是数字。`);
    if (node.ref !== undefined || node.selector !== undefined || node.role !== undefined || node.name !== undefined || node.target !== undefined) {
      throw fail(`${label} 的 scroll 只支持 x/y；请先定位区域。`);
    }
    if (Math.abs(node.x ?? 0) > 20000 || Math.abs(node.y ?? 0) > 20000) throw fail(`${label} 的滚动距离过大。`);
    if (node.x !== undefined) step.x = node.x;
    if (node.y !== undefined) step.y = node.y;
  }
  if (node.text !== undefined && !['fill', 'type', 'insert_text', 'select'].includes(action)) throw fail(`${label} 不接受 text。`);
  if (node.key !== undefined && action !== 'press') throw fail(`${label} 不接受 key。`);
  if (node.checked !== undefined && action !== 'check') throw fail(`${label} 不接受 checked。`);
  if ((node.x !== undefined || node.y !== undefined) && action !== 'scroll') throw fail(`${label} 只有 scroll 接受坐标。`);
  if (node.expect !== undefined) {
    if (action === 'hover' || action === 'scroll') throw fail(`${label} 的 ${action} 不支持 expect。`);
    step.expect = validateCondition(node.expect, `${label}.expect`);
  }
  if (node.skipIfSatisfied !== undefined) {
    if (typeof node.skipIfSatisfied !== 'boolean' || !step.expect) throw fail(`${label} 的 skipIfSatisfied 需要 expect 条件。`);
    step.skipIfSatisfied = node.skipIfSatisfied;
  }
  if (node.timeout !== undefined) {
    if (!step.expect || !Number.isInteger(node.timeout) || node.timeout < 0 || node.timeout > PLAN_LIMITS.maxWaitMs) {
      throw fail(`${label} 的 timeout 仅用于 expect 等待，范围为 0..${PLAN_LIMITS.maxWaitMs} ms。`);
    }
    step.expectTimeoutMs = node.timeout;
  }
  if (node.expect && node.timeout === undefined) step.expectTimeoutMs = PLAN_LIMITS.defaultWaitMs;
  return { type: 'action', kind: 'write', ...step, _label: label, _depth: depth };
}

function normalizeNode(node, label, depth, stats) {
  stats.nodes += 1;
  if (stats.nodes > PLAN_LIMITS.maxNodes) throw fail(`计划节点超过 ${PLAN_LIMITS.maxNodes} 个。`, 'PLAN_LIMIT_EXCEEDED');
  if (!object(node)) throw fail(`${label} 必须是对象。`);
  if (node.type === undefined && node.action !== undefined) return normalizeActionNode(node, label, depth);
  if (!NODE_TYPES.has(node.type)) throw fail(`${label} 含未知节点类型 ${node.type}。`, node.type ? 'INVALID_PLAN' : 'UNSUPPORTED_PLAN_ACTION');
  if (node.type === 'action') {
    const copy = { ...node };
    delete copy.type;
    return normalizeActionNode(copy, label, depth);
  }
  if (depth >= PLAN_LIMITS.maxNesting) throw fail(`${label} 控制嵌套超过 ${PLAN_LIMITS.maxNesting} 层。`, 'PLAN_LIMIT_EXCEEDED');
  if (node.type === 'if') {
    strictKeys(node, new Set(['type', 'condition', 'then', 'else']), label);
    if (!Array.isArray(node.then) || !node.then.length) throw fail(`${label}.then 必须是非空数组。`);
    if (node.else !== undefined && (!Array.isArray(node.else) || !node.else.length)) throw fail(`${label}.else 必须是非空数组。`);
    const thenSteps = node.then.map((child, index) => normalizeNode(child, `${label}.then[${index}]`, depth + 1, stats));
    const elseSteps = (node.else || []).map((child, index) => normalizeNode(child, `${label}.else[${index}]`, depth + 1, stats));
    stats.worstCaseSteps += countSteps(thenSteps) + countSteps(elseSteps);
    return { type: 'if', condition: validateCondition(node.condition, `${label}.condition`), then: thenSteps, else: elseSteps, _label: label, _depth: depth };
  }
  if (node.type === 'foreach') {
    strictKeys(node, new Set(['type', 'list', 'item', 'index', 'steps', 'maxIterations']), label);
    if (!identifier(node.item)) throw fail(`${label}.item 必须是有效局部变量名。`);
    if (node.index !== undefined && !identifier(node.index)) throw fail(`${label}.index 必须是有效局部变量名。`);
    if (node.index === node.item) throw fail(`${label} 的 item 和 index 不能同名。`);
    if (!Array.isArray(node.steps) || !node.steps.length) throw fail(`${label}.steps 必须是非空数组。`);
    let length;
    if (Array.isArray(node.list)) {
      if (!node.list.length || node.list.length > PLAN_LIMITS.maxForeach || node.list.some(item => !scalar(item))) {
        throw fail(`${label}.list 必须是 1..${PLAN_LIMITS.maxForeach} 个标量。`, 'PLAN_LIMIT_EXCEEDED');
      }
      length = node.list.length;
    } else if (object(node.list) && Object.keys(node.list).length === 1 && identifier(node.list.var)) {
      length = PLAN_LIMITS.maxForeach;
      if (node.maxIterations !== undefined && (!Number.isInteger(node.maxIterations) || node.maxIterations < 1 || node.maxIterations > PLAN_LIMITS.maxForeach)) {
        throw fail(`${label}.maxIterations 范围为 1..${PLAN_LIMITS.maxForeach}。`, 'PLAN_LIMIT_EXCEEDED');
      }
      if (node.maxIterations !== undefined) length = node.maxIterations;
    } else throw fail(`${label}.list 只能是标量数组或 {var:"名称"}。`);
    if (node.maxIterations !== undefined && Array.isArray(node.list)) throw fail(`${label} 的数组字面量不需要 maxIterations。`);
    const steps = node.steps.map((child, index) => normalizeNode(child, `${label}.steps[${index}]`, depth + 1, stats));
    stats.worstCaseSteps += length * countSteps(steps);
    return { type: 'foreach', list: Array.isArray(node.list) ? node.list : { var: node.list.var }, maxIterations: length,
      item: node.item, ...(node.index && { index: node.index }), steps, _label: label, _depth: depth };
  }
  if (node.type === 'waitFor' || node.type === 'assert') {
    strictKeys(node, new Set(node.type === 'waitFor' ? ['type', 'condition', 'timeout'] : ['type', 'condition']), label);
    const condition = validateCondition(node.condition, `${label}.condition`);
    let timeoutMs = 0;
    if (node.type === 'waitFor') {
      timeoutMs = node.timeout ?? PLAN_LIMITS.defaultWaitMs;
      if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > PLAN_LIMITS.maxWaitMs) throw fail(`${label}.timeout 范围为 0..${PLAN_LIMITS.maxWaitMs} ms。`);
      stats.worstCaseWaitMs += timeoutMs;
    }
    return { type: node.type, condition, timeoutMs, _label: label, _depth: depth };
  }
  if (node.type === 'extract') {
    strictKeys(node, new Set(['type', 'name', 'from']), label);
    if (!identifier(node.name)) throw fail(`${label}.name 必须是有效变量名。`);
    if (!object(node.from)) throw fail(`${label}.from 必须是对象。`);
    if (own(node.from, 'var')) {
      strictKeys(node.from, new Set(['var']), `${label}.from`);
      if (!identifier(node.from.var)) throw fail(`${label}.from.var 无效。`);
      return { type: 'extract', name: node.name, from: { kind: 'variable', var: node.from.var }, _label: label, _depth: depth };
    }
    strictKeys(node.from, new Set([...TARGET_FIELDS, 'target', 'property', 'frameId']), `${label}.from`);
    if (node.from.frameId !== undefined && (!Number.isInteger(node.from.frameId) || node.from.frameId < 0)) throw fail(`${label}.from 的 frameId 无效。`);
    const property = node.from.property ?? 'value';
    if (!['value', 'name', 'text', 'checked', 'selectedOption', 'visible', 'role'].includes(property)) throw fail(`${label}.from.property 无效。`);
    const target = validateTarget(node.from, `${label}.from`);
    return { type: 'extract', name: node.name, from: { kind: 'element', property, ...target, ...(node.from.frameId !== undefined && { frameId: node.from.frameId }) }, _label: label, _depth: depth };
  }
  throw fail(`${label} 节点无效。`);
}

function countSteps(nodes) {
  let total = 0;
  for (const node of nodes) {
    if (node.type === 'action') total += 1;
    else if (node.type === 'if') total += countSteps(node.then) + countSteps(node.else || []);
    else if (node.type === 'foreach') total += node.maxIterations * countSteps(node.steps);
  }
  return total;
}


export function validatePlan(plan, { operationId } = {}) {
  if (operationId !== undefined && (typeof operationId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(operationId))) {
    throw fail('operationId 需要 1..128 位字母、数字或 _ . : -。');
  }
  strictKeys(plan, new Set(['version', 'steps', 'timeoutMs']), '计划');
  if (plan.version !== PLAN_LIMITS.version) throw fail(`仅支持 version:${PLAN_LIMITS.version} 的计划。`, 'UNSUPPORTED_PLAN_VERSION');
  if (!Array.isArray(plan.steps) || plan.steps.length < 1) throw fail('计划需要至少 1 个步骤。');
  if (plan.timeoutMs !== undefined && (!Number.isInteger(plan.timeoutMs) || plan.timeoutMs < 100 || plan.timeoutMs > PLAN_LIMITS.maxDurationMs)) {
    throw fail(`timeoutMs 范围为 100..${PLAN_LIMITS.maxDurationMs} ms。`);
  }
  const stats = { nodes: 0, worstCaseSteps: 0, worstCaseWaitMs: 0 };
  const steps = plan.steps.map((node, index) => normalizeNode(node, `steps[${index}]`, 0, stats));
  stats.worstCaseSteps = countSteps(steps);
  if (stats.worstCaseSteps > PLAN_LIMITS.maxAtomicSteps) {
    throw fail(`计划最坏展开 ${stats.worstCaseSteps} 个实际动作，超过上限 ${PLAN_LIMITS.maxAtomicSteps}。`, 'PLAN_LIMIT_EXCEEDED');
  }
  const timeoutMs = plan.timeoutMs ?? PLAN_LIMITS.maxDurationMs;
  if (stats.worstCaseWaitMs > timeoutMs) {
    throw fail(`计划最坏等待合计 ${stats.worstCaseWaitMs} ms，超过总时限 ${timeoutMs} ms。`, 'PLAN_LIMIT_EXCEEDED');
  }
  const normalized = { version: PLAN_LIMITS.version, ...(plan.timeoutMs !== undefined && { timeoutMs: plan.timeoutMs }), steps };
  const bytes = Buffer.byteLength(canonicalJson(normalized), 'utf8');
  if (bytes > PLAN_LIMITS.maxPlanBytes) throw fail(`计划大小超过 ${PLAN_LIMITS.maxPlanBytes} 字节。`, 'PLAN_LIMIT_EXCEEDED');
  return { plan: normalized, stats: { ...stats, timeoutMs, bytes } };
}

// Every frame-scoped read in a compiled plan, so a host can refuse the whole
// plan before execution when the adapter cannot scope conditions to a frame.
export function planFrameScopes(plan) {
  const scopes = [];
  const visitCondition = (condition, label) => {
    if (object(condition) && Number.isInteger(condition.frameId)) scopes.push({ label, frameId: condition.frameId });
  };
  const visit = (node, label) => {
    if (!object(node)) return;
    if (node.type === 'action') { if (node.expect) visitCondition(node.expect, `${label}.expect`); return; }
    if (node.type === 'extract') { if (node.from) visitCondition(node.from, `${label}.from`); return; }
    if (node.condition) visitCondition(node.condition, `${label}.condition`);
    for (const key of ['then', 'else', 'steps']) {
      if (Array.isArray(node[key])) node[key].forEach((child, index) => visit(child, `${label}.${key}[${index}]`));
    }
  };
  (plan?.steps ?? []).forEach((node, index) => visit(node, `steps[${index}]`));
  return scopes;
}

export function substituteString(value, vars, label = '字符串') {
  return value.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,31})\s*\}\}/g, (match, name) => {
    if (!own(vars, name)) throw fail(`${label} 引用了未定义变量 ${name}。`, 'PLAN_VARIABLE_MISSING');
    const replacement = vars[name];
    if (!scalar(replacement)) throw fail(`${label} 的变量 ${name} 不是标量。`, 'PLAN_VARIABLE_INVALID');
    return String(replacement);
  });
}

const SUBSTITUTE_FIELDS = new Set(['text', 'key', 'name', 'selector', 'role']);

function substituteNode(node, vars) {
  if (!object(node)) return node;
  if (node.type === 'action') {
    const copy = { ...node };
    for (const key of SUBSTITUTE_FIELDS) {
      if (typeof copy[key] === 'string') copy[key] = substituteString(copy[key], vars, `${node._label}.${key}`);
    }
    if (copy.expect) copy.expect = substituteCondition(copy.expect, vars);
    return copy;
  }
  if (node.condition) return { ...node, condition: substituteCondition(node.condition, vars) };
  return node;
}

function substituteCondition(condition, vars) {
  const copy = { ...condition };
  for (const key of ['text', 'equals', 'notEquals', 'contains']) {
    if (typeof copy[key] === 'string') copy[key] = substituteString(copy[key], vars, `条件.${key}`);
  }
  if (Array.isArray(copy.in)) copy.in = copy.in.map(item => typeof item === 'string' ? substituteString(item, vars, '条件.in') : item);
  for (const key of ['name', 'selector', 'role']) if (typeof copy[key] === 'string') copy[key] = substituteString(copy[key], vars, `条件.${key}`);
  return copy;
}

function substituteFrom(from, vars) {
  if (!from || from.kind !== 'element') return from;
  const copy = { ...from };
  for (const key of ['name', 'selector', 'role']) if (typeof copy[key] === 'string') copy[key] = substituteString(copy[key], vars, `提取.${key}`);
  return copy;
}

function compactStep(step) {
  const { _label, _depth, ...rest } = step;
  return rest;
}

function safeError(error) {
  const message = String(error?.message ?? error ?? '未知错误');
  return message.length > 300 ? `${message.slice(0, 297)}...` : message;
}

function outcomeReceipt({ index, node, outcome, extra = {} }) {
  const receipt = { index, kind: node.type === 'action' ? 'write' : 'read', outcome };
  if (node.type === 'action') receipt.action = node.action;
  else receipt.type = node.type;
  if (node._label) receipt.path = node._label;
  if (node.ref) receipt.ref = node.ref;
  if (node.role) receipt.role = node.role;
  if (node.name) receipt.name = node.name;
  return { ...receipt, ...extra };
}

function capSummary(output, maxBytes) {
  let value = output;
  let encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) return { output: value, truncated: false };
  const keys = Object.keys(value);
  const reduced = {};
  for (const key of keys) {
    const item = value[key];
    if (typeof item === 'string' && item.length > 120) reduced[key] = `${item.slice(0, 117)}...`;
    else if (Array.isArray(item)) reduced[key] = item.slice(0, 20);
    else reduced[key] = item;
  }
  encoded = JSON.stringify(reduced);
  if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) return { output: reduced, truncated: true };
  const minimal = Object.fromEntries(Object.entries(reduced).slice(0, 8).map(([key, item]) => [key, typeof item === 'string' ? item.slice(0, 60) : item]));
  return { output: minimal, truncated: true };
}

function sanitizePendingStep(step) {
  const copy = { ...step };
  delete copy._label; delete copy._depth; delete copy.expect;
  return copy;
}




/**
 * Bounded interpreter for one validated plan.
 *
 * The returned async generator yields at most one suspension per confirmation:
 * `{ type: 'confirmation_required', pending }`. The caller either resumes it
 * with `next({ confirmId })` for that same pending action, or leaves it
 * suspended and reads `generator.result()` — a suspended generator never
 * dispatches anything on its own and no completed prefix is ever replayed.
 *
 * Hooks (all host-side; nothing here talks to a browser):
 *   now()                              monotonic milliseconds
 *   resolveRef(ref)                    short ref -> adapter ref, or null
 *   canWrite(step, ctx)                { ok, code?, reason? } re-checked before every write
 *   registerIntent(step, ctx)           persists a minimal intent before dispatch
 *   executeAction(step, ctx)            one atomic action (may return confirmationRequired)
 *   classifyError(error, step)          { code, preDispatch, knownFailure?, stage? }
 *   evaluateCondition(cond, ctx)       { satisfied, detail? }
 *   extractValue(from, ctx)             scalar or array of scalars
 *   persistReceipt(receipt)             optional journal update
 *   notify(status)                      optional local prompt ('verifying')
 *   shortRef(adapterRef)                optional short ref for receipts
 */
export function planExecution({ compiled, hooks, signal }) {
  if (!compiled?.plan?.steps || !compiled?.stats) throw fail('需要 validatePlan 的编译结果。', 'INVALID_PLAN');
  const root = compiled.plan;
  const now = hooks.now ?? (() => Number(process.hrtime.bigint() / 1000000n));
  const started = now();
  const timeoutMs = root.timeoutMs ?? PLAN_LIMITS.maxDurationMs;
  const deadline = started + timeoutMs;
  const receipts = [];
  const output = {};
  const vars = {};
  const maxWrites = compiled.stats.worstCaseSteps;
  let writeCount = 0;
  let readCount = 0;
  let expanded = 0;
  let suspended = null;
  let finalStatus = 'completed';
  let stopped = null;
  let cancelled = false;
  // A write whose outcome is not yet attributable. Only that action's own
  // postcondition, checked before dispatch, may resolve it; no later read and
  // no already-satisfied condition can.
  let pendingWrite = null;
  let unknownMode = false;
  // Where the time went: writes, single verification reads and real waits.
  const timing = { dispatchMs: 0, readMs: 0, waitMs: 0 };
  const isTakeover = error => error?.code === 'BROWSER_PAUSED' || error?.takeover === true;
  const stopForError = (error, reason, code, index) => {
    if (isTakeover(error)) return stop('takeover_paused', 'BROWSER_PAUSED', error, { index });
    if (error?.code === 'UNEXPECTED_DIALOG') return stop('unexpected_dialog', 'UNEXPECTED_DIALOG', error, { index });
    if (error?.code === 'MODAL_OPEN') return stop('modal_open', 'MODAL_OPEN', error, { index });
    return stop(reason, error?.code ?? code, error, { index });
  };

  const remaining = () => Math.max(0, deadline - now());
  const checkSignal = () => {
    if (signal?.aborted) { cancelled = true; return false; }
    if (remaining() <= 0) throw Object.assign(Error('计划总时限已到；后续写入未执行。'), { code: 'PLAN_TIMEOUT' });
    return true;
  };
  const nextIndex = () => { expanded += 1; return expanded - 1; };
  function stop(reason, code, error, extra = {}) {
    finalStatus = reason === 'confirmation_required' ? 'confirmation_required' : 'stopped';
    stopped = { index: extra.index ?? Math.max(0, expanded - 1), reason,
      ...(code && { code }), ...(error && { error: safeError(error) }), ...extra };
    return false;
  }
  function baseResult() {
    const summary = capSummary(output, PLAN_LIMITS.maxSummaryBytes);
    const status = suspended ? 'confirmation_required' : finalStatus;
    const next = suspended
      ? '计划在需要用户确认的点击前停止，尚未派发。向用户展示目标与费用并取得同意后，用同一 operationId、同一计划和 confirmId 重调 run；只继续待确认步骤。'
      : status === 'completed'
        ? '计划已完成；根据最终 observation 的差量和 summary 继续。任务结束时用 task_end。'
        : status === 'cancelled'
          ? '计划已取消；completed 中的前缀不会重放。请先重新观察，再提交新计划。'
          : stopped?.reason === 'unknown_outcome'
            ? '有写入结果未知；后续写入未执行，也不重放。请先只读核对页面，再决定是否用新的 operationId 继续。'
            : stopped?.beforeDispatch
              ? '本次目标写入未派发；准备阶段（滚动、聚焦、指针靠近）或此前的步骤可能已经改变页面，请重新 observe 确认当前状态，按变化调整剩余计划后用新的 operationId 继续，不要重放旧计划；若计划会再次触发同样的页面变化，需要先改计划。'
              : '计划已停止，后续写入未执行。请先查看 observation 和 stopped，不要重放已派发的步骤。';
    return {
      action: 'run', status, ok: status === 'completed',
      completed: receipts.map(receipt => ({ ...receipt })),
      ...(stopped && { stopped }),
      ...(suspended && { pending: suspended, confirmationRequired: true, confirmation: suspended.confirmation }),
      summary: summary.output,
      ...(summary.truncated && { summaryTruncated: true }),
      variables: Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, 200)
        : Array.isArray(value) ? value.slice(0, 20) : value])),
      limits: { atomicSteps: writeCount, maxAtomicSteps: PLAN_LIMITS.maxAtomicSteps, readSteps: readCount,
        durationMs: Math.round(now() - started), timeoutMs,
        timing: { dispatchMs: Math.round(timing.dispatchMs), readMs: Math.round(timing.readMs), waitMs: Math.round(timing.waitMs),
          otherMs: Math.max(0, Math.round(now() - started) - Math.round(timing.dispatchMs + timing.readMs + timing.waitMs)) } },
      safeToContinue: status === 'completed',
      next,
    };
  }

  async function evalCondition(condition, timeoutMsValue, phase) {
    if (signal?.aborted) throw Object.assign(Error('操作已取消。'), { code: 'CANCELLED' });
    const budget = Math.max(0, Math.min(timeoutMsValue, remaining()));
    const startedAt = now();
    try { return await hooks.evaluateCondition(condition, { timeoutMs: budget, signal, phase, vars }); }
    finally {
      const spent = now() - startedAt;
      if (phase === 'pre' || phase === 'assert') timing.readMs += spent;
      else timing.waitMs += spent;
    }
  }

  async function* runReadNode(node) {
    const index = nextIndex();
    readCount += 1;
    if (node.type === 'extract') {
      try {
        const extractStarted = now();
        let value;
        try { value = await hooks.extractValue(substituteFrom(node.from, vars), { signal, vars }); }
        finally { timing.readMs += now() - extractStarted; }
        if (!scalar(value) && !(Array.isArray(value) && value.every(scalar))) {
          throw Object.assign(Error('提取结果不是有限标量。'), { code: 'EXTRACT_INVALID' });
        }
        const bounded = typeof value === 'string' ? value.slice(0, 500)
          : Array.isArray(value) ? value.slice(0, 20).map(item => typeof item === 'string' ? item.slice(0, 200) : item) : value;
        vars[node.name] = bounded;
        output[node.name] = bounded;
        receipts.push(outcomeReceipt({ index, node, outcome: 'verified', extra: { read: true, name: node.name } }));
        return true;
      } catch (error) {
        if (signal?.aborted || error?.code === 'CANCELLED') { cancelled = true; return false; }
        receipts.push(outcomeReceipt({ index, node, outcome: 'failed', extra: { error: safeError(error), code: error?.code ?? 'EXTRACT_FAILED' } }));
        return stopForError(error, 'extract_failed', 'EXTRACT_FAILED', index);
      }
    }
    const isWait = node.type === 'waitFor';
    let conditionResult;
    try {
      conditionResult = await evalCondition(substituteCondition(node.condition, vars), isWait ? Math.min(node.timeoutMs, remaining()) : 0, isWait ? 'wait' : 'assert');
    } catch (error) {
      if (signal?.aborted || error?.code === 'CANCELLED') { cancelled = true; return false; }
      const code = error?.code ?? (isWait ? 'WAIT_TIMEOUT' : 'ASSERT_FAILED');
      receipts.push(outcomeReceipt({ index, node, outcome: 'failed', extra: { error: safeError(error), code } }));
      if (pendingWrite?.outcome === 'unknown' && !isTakeover(error) && error?.code !== 'UNEXPECTED_DIALOG' && error?.code !== 'MODAL_OPEN') {
        pendingWrite.readbackError = { code, error: safeError(error) };
        return stop('unknown_outcome', 'UNKNOWN_OUTCOME', Error('写入结果未知，只读核验也未满足；禁止重放。'), { index: pendingWrite.index });
      }
      return stopForError(error, isWait ? 'wait_timeout' : 'assert_failed', code, index);
    }
    if (!conditionResult?.satisfied) {
      const code = isWait ? 'WAIT_TIMEOUT' : 'ASSERT_FAILED';
      const reason = isWait ? 'wait_timeout' : 'assert_failed';
      const error = Object.assign(Error(isWait ? '等待条件超时；后续动作未执行。' : '断言未满足；后续动作未执行。'), { code });
      receipts.push(outcomeReceipt({ index, node, outcome: 'failed', extra: { code, error: error.message } }));
      if (pendingWrite?.outcome === 'unknown') {
        pendingWrite.readbackError = { code, error: error.message };
        return stop('unknown_outcome', 'UNKNOWN_OUTCOME', Error('写入结果未知，只读核验未满足；禁止重放。'), { index: pendingWrite.index });
      }
      return stop(reason, code, error, { index });
    }
    const extra = { read: true };
    if (conditionResult?.detail) extra.detail = conditionResult.detail;
    // A later read never verifies a write: it may observe an unrelated or
    // already-satisfied state. It only notes that a write is still unconfirmed.
    if (pendingWrite) extra.unverifiedWriteIndex = pendingWrite.index;
    receipts.push(outcomeReceipt({ index, node, outcome: 'verified', extra }));
    return true;
  }

  async function* runActionNode(node) {
    if (writeCount >= maxWrites) return stop('plan_limit', 'PLAN_LIMIT_EXCEEDED', Error('实际动作数超过预检上限。'), { index: expanded });
    writeCount += 1;
    const index = nextIndex();
    const step = compactStep(substituteNode(node, vars));
    if (step.ref) {
      const resolved = hooks.resolveRef(step.ref);
      if (!resolved) {
        receipts.push(outcomeReceipt({ index, node: step, outcome: 'not_sent', extra: { sent: false, code: 'STALE_REF', error: '引用不属于当前任务的观察，请先 observe。' } }));
        return stop('stale_ref', 'STALE_REF', Error('STALE_REF：引用不属于当前任务的观察或已失效。'), { index });
      }
      step.ref = resolved;
    }
    let preSatisfied = false;
    if (step.expect) {
      try {
        const pre = await evalCondition(step.expect, 0, 'pre');
        preSatisfied = pre?.satisfied === true;
      } catch (error) {
        if (signal?.aborted) { cancelled = true; return false; }
        preSatisfied = false;
      }
    }
    if (step.skipIfSatisfied && preSatisfied) {
      const skippedReceipt = outcomeReceipt({ index, node: step, outcome: 'not_sent', extra: { skipped: true, preconditionSatisfied: true, sent: false } });
      receipts.push(skippedReceipt);
      if (hooks.persistReceipt) await hooks.persistReceipt(skippedReceipt);
      pendingWrite = null;
      return true;
    }
    // Re-check takeover/pause and task binding immediately before every
    // mutating dispatch, then register intent before sending anything.
    try {
      const allowed = await hooks.canWrite(step, { index, signal });
      if (!allowed?.ok) {
        const code = allowed?.code ?? 'TASK_PAUSED';
        const error = Error(allowed?.reason ?? '任务已暂停或被用户接管，未派发写入。');
        receipts.push(outcomeReceipt({ index, node: step, outcome: 'not_sent', extra: { sent: false, code, error: error.message } }));
        return stop('takeover_paused', code, error, { index });
      }
      await hooks.registerIntent(step, { index, timeoutMs, path: node._label });
    } catch (error) {
      if (signal?.aborted) { cancelled = true; return false; }
      const code = error?.code ?? 'INTENT_FAILED';
      receipts.push(outcomeReceipt({ index, node: step, outcome: 'not_sent', extra: { sent: false, code, error: safeError(error) } }));
      return stop('intent_failed', code, error, { index });
    }
    const receipt = outcomeReceipt({ index, node: step, outcome: 'not_sent', extra: { sent: false } });
    receipts.push(receipt);
    let result;
    let confirmId;
    for (;;) {
      let thrown = null;
      const startedAt = now();
      try {
        result = await hooks.executeAction(step, { index, signal,
          timeoutMs: Math.min(remaining(), (step.expectTimeoutMs ?? 0) + 15000), confirmId, phase: confirmId ? 'confirmed' : 'dispatch' });
      } catch (error) { thrown = error; }
      receipt.actionMs = Math.round(now() - startedAt);
      timing.dispatchMs += now() - startedAt;
      if (!thrown) break;
      const wasCancelled = signal?.aborted || thrown?.code === 'CANCELLED' || thrown?.code === 'ABORT_ERR' || thrown?.name === 'AbortError';
      const classified = hooks.classifyError ? hooks.classifyError(thrown, step) : { code: thrown?.code ?? null, preDispatch: false };
      if (wasCancelled && classified.preDispatch !== true) {
        receipt.outcome = 'unknown'; receipt.sent = true;
        receipt.note = '请求被取消；动作可能已派发，请先只读核对。';
        cancelled = true;
        return false;
      }
      receipt.code = classified.code ?? thrown?.code ?? null;
      receipt.error = safeError(thrown);
      if (classified.preDispatch === true) {
        receipt.outcome = classified.knownFailure ? 'failed' : 'not_sent';
        receipt.sent = false;
        receipt.stage = classified.stage ?? 'validated_before_dispatch';
        if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
        // A cancelled request that never reached the page is simply not sent.
        if (wasCancelled) { cancelled = true; return false; }
        if (isTakeover(thrown)) return stop('takeover_paused', 'BROWSER_PAUSED', thrown, { index });
        if (thrown?.code === 'UNEXPECTED_DIALOG') return stop('unexpected_dialog', 'UNEXPECTED_DIALOG', thrown, { index });
        if (thrown?.code === 'MODAL_OPEN') return stop('modal_open', 'MODAL_OPEN', thrown, { index });
        // Only this write is known not to have been dispatched. Preparation
        // (scrolling, focusing, the pointer approach) and earlier steps may
        // already have changed the page, so the next step is to look again and
        // adjust, never to replay the old plan.
        return stop('step_failed', receipt.code ?? 'ACTION_FAILED', thrown,
          { index, beforeDispatch: true, reobserve: true, pageMayHaveChanged: true });
      }
      receipt.outcome = 'unknown'; receipt.sent = true; receipt.sentUnknown = true;
      receipt.stage = classified.stage ?? 'transport';
      pendingWrite = receipt;
      if (isTakeover(thrown)) {
        // The user took over while this action was in flight. Its outcome is
        // unknown and nothing else may run.
        hooks.notify?.('unknown');
        if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
        return stop('takeover_paused', 'BROWSER_PAUSED', thrown, { index });
      }
      if (step.expect) {
        try {
          const check = await evalCondition(step.expect, step.expectTimeoutMs ?? PLAN_LIMITS.defaultWaitMs, 'resolve');
          if (check?.satisfied && !preSatisfied) {
            receipt.outcome = 'verified'; receipt.verifiedBy = 'postcondition_after_unknown';
            pendingWrite = null;
            if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
            return true;
          }
          receipt.postconditionSatisfied = !!check?.satisfied;
          if (check?.satisfied && preSatisfied) receipt.postconditionAlreadySatisfied = true;
        } catch { /* the read-back itself failed; the outcome stays unknown */ }
      }
      unknownMode = true;
      hooks.notify?.('verifying');
      if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
      return true; // trailing read-only nodes may still run; they verify nothing
    }
    receipt.sent = true;
    if (result?.confirmationRequired) {
      receipt.outcome = 'not_sent'; receipt.sent = false;
      receipt.reason = 'confirmation_required'; receipt.code = 'CONFIRMATION_REQUIRED';
      const pending = { index, action: step.action, step: sanitizePendingStep(step), confirmation: result };
      suspended = pending;
      const resumeInput = yield { type: 'confirmation_required', pending };
      suspended = null;
      if (!resumeInput?.confirmId) return stop('confirmation_required', 'CONFIRMATION_REQUIRED', undefined, { index });
      if (resumeInput.cancelled || signal?.aborted) { cancelled = true; return false; }
      // Re-check takeover before the confirmed write. Expired or mismatched
      // confirmations are rejected by the existing single-use spend guard.
      try {
        const allowed = await hooks.canWrite(step, { index, signal, confirmed: true });
        if (!allowed?.ok) {
          receipt.code = allowed?.code ?? 'TASK_PAUSED';
          receipt.error = allowed?.reason ?? '任务已暂停或被用户接管，确认后的写入未派发。';
          return stop('takeover_paused', receipt.code, Error(receipt.error), { index });
        }
      } catch (error) {
        receipt.code = error?.code ?? 'TASK_PAUSED';
        receipt.error = safeError(error);
        return stop('takeover_paused', receipt.code, error, { index });
      }
      confirmId = resumeInput.confirmId;
      receipt.outcome = 'not_sent'; receipt.sent = false; receipt.code = undefined; receipt.reason = undefined;
      let retryError = null;
      const retryStart = now();
      try {
        result = await hooks.executeAction(step, { index, signal,
          timeoutMs: Math.min(remaining(), (step.expectTimeoutMs ?? 0) + 15000), confirmId, phase: 'confirmed' });
      } catch (error) { retryError = error; }
      receipt.actionMs = Math.round(now() - retryStart);
      timing.dispatchMs += now() - retryStart;
      if (retryError) {
        const classified = hooks.classifyError ? hooks.classifyError(retryError, step) : { code: retryError?.code ?? null, preDispatch: true, knownFailure: true };
        receipt.code = classified.code ?? retryError?.code ?? null;
        receipt.error = safeError(retryError);
        receipt.outcome = classified.preDispatch === true ? 'failed' : 'unknown';
        receipt.sent = classified.preDispatch !== true;
        pendingWrite = receipt.outcome === 'unknown' ? receipt : null;
        if (receipt.outcome === 'unknown') unknownMode = true;
        if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
        return receipt.outcome === 'unknown' ? true : stop('step_failed', receipt.code ?? 'ACTION_FAILED', retryError, { index });
      }
      receipt.sent = true;
    }
    if (result?.ok === false || result?.timeout === true || result?.verificationFailure ||
        result?.writeVerification?.matched === false || result?.stateChangeVerified === false) {
      const code = result?.verificationFailure?.code ?? result?.code ?? (result?.timeout ? 'WAIT_TIMEOUT' : 'ACTION_FAILED');
      const message = result?.verificationFailure?.reason || result?.error || result?.navigationError || '动作未得到预期结果。';
      receipt.outcome = 'failed'; receipt.code = code; receipt.error = safeError(message);
      if (result?.stateChangeVerified === false) receipt.stateChangeVerified = false;
      pendingWrite = null;
      if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
      return stop('step_failed', code, Error(message), { index });
    }
    receipt.delivery = result?.outcome ?? (result?.stateChangeVerified === true || result?.writeVerification?.matched === true ? 'state_verified' : 'dispatched');
    if (result?.stateChangeVerified !== undefined) receipt.stateChangeVerified = result.stateChangeVerified;
    if (result?.writeVerification?.matched !== undefined) receipt.writeMatched = result.writeVerification.matched === true;
    if (result?.readyRef && hooks.shortRef) receipt.readyRef = hooks.shortRef(result.readyRef);
    receipt.outcome = 'dispatched_unconfirmed';
    if (result?.unexpectedDialog === true) {
      // A new modal appeared during this action. The write stays as delivered
      // and nothing else may run; the dialog is never accepted automatically.
      receipt.unexpectedDialog = true;
      pendingWrite = null;
      if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
      return stop('unexpected_dialog', 'UNEXPECTED_DIALOG', Error('操作期间出现新的模态弹窗，请核对后继续。'), { index });
    }
    if (step.expect) {
      try {
        const check = await evalCondition(step.expect, step.expectTimeoutMs ?? PLAN_LIMITS.defaultWaitMs, 'post');
        if (check?.satisfied) {
          if (preSatisfied) receipt.postconditionAlreadySatisfied = true;
          else { receipt.outcome = 'verified'; receipt.verifiedBy = 'postcondition'; }
        } else if (preSatisfied) {
          // The condition already held before dispatch, so its later state
          // proves nothing about this action: neither success nor failure.
          receipt.postconditionAlreadySatisfied = true;
          receipt.postconditionSatisfied = false;
          receipt.postconditionUnattributable = true;
          receipt.error = '动作前的条件已满足，事后状态无法归因于本次动作；后续动作未执行，请核对，禁止重放。';
          pendingWrite = null;
          if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
          return stop('postcondition_unattributable', 'POSTCONDITION_UNATTRIBUTABLE', Error(receipt.error), { index });
        } else {
          receipt.outcome = 'failed'; receipt.code = 'POSTCONDITION_FAILED';
          receipt.error = '动作已派发，但明确的后置条件未满足；后续动作未执行，请核对，禁止重放。';
          receipt.postconditionSatisfied = false;
          pendingWrite = null;
          if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
          return stop('postcondition_failed', 'POSTCONDITION_FAILED', Error(receipt.error), { index });
        }
      } catch (error) {
        if (signal?.aborted) { cancelled = true; return false; }
        if (isTakeover(error) || error?.code === 'UNEXPECTED_DIALOG' || error?.code === 'MODAL_OPEN') {
          pendingWrite = null;
          if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
          return stopForError(error, 'postcondition_failed', 'POSTCONDITION_FAILED', index);
        }
        if (/^(INVALID_|UNSUPPORTED_)/.test(String(error?.code ?? ''))) {
          // The read itself was rejected before touching the page. The write's
          // own delivery stays known; the plan stops without further writes.
          receipt.postconditionError = { code: error.code, error: safeError(error) };
          pendingWrite = null;
          if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
          return stop('postcondition_failed', error.code, error, { index });
        }
        receipt.outcome = 'unknown'; receipt.code = error?.code ?? 'POSTCONDITION_UNKNOWN';
        receipt.error = safeError(error); receipt.sentUnknown = true;
        pendingWrite = receipt;
        unknownMode = true;
        if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
        return true;
      }
    }
    if (hooks.persistReceipt) await hooks.persistReceipt(receipt);
    if (receipt.outcome === 'dispatched_unconfirmed') pendingWrite = receipt;
    else pendingWrite = null;
    return true;
  }

  async function* runNodes(nodes) {
    for (let position = 0; position < nodes.length; position += 1) {
      if (!checkSignal()) return false;
      const node = nodes[position];
      if (unknownMode && !['waitFor', 'assert', 'extract'].includes(node.type)) {
        return stop('unknown_outcome', 'UNKNOWN_OUTCOME', Error('写入结果未知，后续写入或分支未执行；禁止重放。'), { index: Math.max(0, expanded - 1) });
      }
      if (node.type === 'foreach') {
        const listValue = Array.isArray(node.list) ? node.list.map(item => typeof item === 'string' ? substituteString(item, vars, '遍历项') : item) : vars[node.list.var];
        if (!Array.isArray(listValue)) return stop('variable_invalid', 'PLAN_VARIABLE_INVALID', Error(`遍历变量 ${node.list.var} 不是数组。`), { index: expanded });
        if (listValue.length > PLAN_LIMITS.maxForeach) return stop('plan_limit', 'PLAN_LIMIT_EXCEEDED', Error(`遍历超过 ${PLAN_LIMITS.maxForeach} 项。`), { index: expanded });
        const limit = node.maxIterations ?? PLAN_LIMITS.maxForeach;
        for (let itemIndex = 0; itemIndex < listValue.length && itemIndex < limit; itemIndex += 1) {
          if (!checkSignal()) return false;
          const hadItem = own(vars, node.item), oldItem = vars[node.item];
          const hadIndex = node.index && own(vars, node.index), oldIndex = node.index ? vars[node.index] : undefined;
          vars[node.item] = listValue[itemIndex];
          if (node.index) vars[node.index] = itemIndex;
          const ok = yield* runNodes(node.steps);
          if (node.index) { if (hadIndex) vars[node.index] = oldIndex; else delete vars[node.index]; }
          if (hadItem) vars[node.item] = oldItem; else delete vars[node.item];
          if (!ok) return false;
        }
        continue;
      }
      if (node.type === 'if') {
        let branch;
        try {
          branch = await evalCondition(substituteCondition(node.condition, vars), 0, 'if');
        } catch (error) {
          if (signal?.aborted) { cancelled = true; return false; }
          return stop('condition_failed', error?.code ?? 'CONDITION_FAILED', error, { index: expanded });
        }
        const ok = yield* runNodes(branch?.satisfied ? node.then : node.else);
        if (!ok) return false;
        continue;
      }
      if (node.type === 'action') {
        const ok = yield* runActionNode(node);
        if (!ok) return false;
        continue;
      }
      const ok = yield* runReadNode(node);
      if (!ok) return false;
    }
    return true;
  }

  async function* run() {
    let ok = false;
    try {
      ok = yield* runNodes(root.steps);
    } catch (error) {
      if (error?.code === 'PLAN_TIMEOUT' || signal?.aborted) {
        cancelled = !!signal?.aborted;
        if (!cancelled) stop('plan_timeout', 'PLAN_TIMEOUT', error, { index: Math.max(0, expanded - 1) });
      } else {
        stop('internal_error', error?.code ?? 'INTERNAL_ERROR', error, { index: Math.max(0, expanded - 1) });
      }
      ok = false;
    }
    if (cancelled) {
      finalStatus = 'cancelled';
      stopped = { index: Math.max(0, expanded - 1), reason: 'cancelled', code: 'CANCELLED', error: '计划已取消；已完成前缀不会重放。' };
    } else if (ok && pendingWrite?.outcome === 'unknown') {
      finalStatus = 'stopped';
      stopped = { index: pendingWrite.index, reason: 'unknown_outcome', code: 'UNKNOWN_OUTCOME', error: '写入结果未知；请先只读核对，禁止重放。' };
    }
    const unresolved = receipts.find(receipt => receipt.outcome === 'unknown' && !receipt.verifiedBy);
    if (unresolved && finalStatus === 'completed') {
      finalStatus = 'stopped';
      stopped = { index: unresolved.index, reason: 'unknown_outcome', code: 'UNKNOWN_OUTCOME', error: '写入结果未知；请先只读核对，禁止重放。' };
    }
    return baseResult();
  }

  const generator = run();
  generator.result = baseResult;
  generator.receipts = receipts;
  return generator;
}

/** Drive a plan without ever resuming a confirmation; used by tests and tools. */
export async function interpretPlan({ plan, compiled, hooks, signal }) {
  const generator = planExecution({ compiled: compiled ?? validatePlan(plan), hooks, signal });
  let step = await generator.next();
  while (!step.done) {
    if (step.value?.type === 'confirmation_required') {
      await generator.return(undefined);
      return generator.result();
    }
    step = await generator.next();
  }
  return step.value;
}
