// The public contract is deliberately data-only. Validate the CLI/HTTP path as
// well as MCP, and validate an entire checked batch before dispatching anything.
const states = new Set(['ready', 'value', 'selected', 'bold', 'italic', 'center', 'checked', 'selectedOption', 'hidden', 'text']);
const actions = new Set(['click', 'press', 'fill', 'select_text', 'check_state']);
const targetKeys = ['ref', 'selector', 'role'];
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.length > 0 && value.length <= 20000;
const invalid = message => Object.assign(Error(`INVALID_CONDITION：${message}`), { code: 'INVALID_CONDITION' });

function keys(value, allowed) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw invalid('条件含未知字段。');
}

function target(value) {
  if (targetKeys.filter(key => value[key] !== undefined).length !== 1 ||
      targetKeys.some(key => value[key] !== undefined && !nonempty(value[key])) ||
      (value.role !== undefined && !nonempty(value.name)) ||
      (value.name !== undefined && value.role === undefined)) throw invalid('需要唯一的 ref、selector 或精确 role/name。');
}

function condition(value) {
  keys(value, [...targetKeys, 'name', 'state', 'text', 'checked']);
  target(value);
  if (!states.has(value.state)) throw invalid('未知条件状态。');
  if (value.state === 'checked') {
    if (typeof value.checked !== 'boolean' || value.text !== undefined) throw invalid('checked 条件需要布尔 checked，且不接受 text。');
    return;
  }
  if (value.checked !== undefined) throw invalid('checked 仅用于 state:"checked"。');
  if (value.state === 'hidden') {
    if (value.text !== undefined) throw invalid('hidden 条件不接受 text。');
    return;
  }
  if (value.state === 'selectedOption') {
    if (typeof value.text !== 'string' || value.text.length > 20000) throw invalid('selectedOption 条件需要 text 字符串。');
    return;
  }
  if (value.state === 'value' ? typeof value.text !== 'string' || value.text.length > 20000 :
    value.state === 'ready' ? value.text !== undefined : !nonempty(value.text)) throw invalid('条件需要明确的文本或值。');
}

export function usesConditions(args) {
  return !!args && (args.guard !== undefined || args.condition !== undefined || ['select_text', 'check_state'].includes(args.action));
}

export function validateConditions(args, { inBatch = false, allowFrame = false } = {}) {
  if (!usesConditions(args)) return false;
  // Frame-scoped conditions are only accepted from a host request that
  // negotiated them; they are never silently lowered to the top document.
  if (!actions.has(args.action) || args.frameRef || args.frame || (!allowFrame && args.frameId !== undefined && args.frameId !== 0) ||
      args.index !== undefined || args.confirmId !== undefined || args.double || args.button || args.script !== undefined || args.x !== undefined || args.y !== undefined) {
    throw invalid('局部核验目前只支持主文档中的明确目标和单次动作。');
  }
  if (!inBatch && (!nonempty(args.pageId) || !Number.isInteger(args.revision))) throw invalid('需要明确 pageId 和 revision。');
  if (args.action === 'check_state') {
    condition(args.condition);
    if (args.guard !== undefined) throw invalid('check_state 只接受 condition。');
  } else {
    if (args.condition !== undefined) throw invalid('condition 只用于 check_state。');
    target(args);
    if (args.action === 'select_text' && !nonempty(args.text)) throw invalid('select_text 需要明确文本。');
    if (args.action === 'select_text' && args.guard !== undefined) throw invalid('select_text 已内置选区核验，无需 guard。');
    if (args.action === 'press' && (!['Control+B', 'Control+I'].includes(args.key) || args.guard?.before?.state !== 'selected' ||
      args.guard?.after?.state !== (args.key === 'Control+B' ? 'bold' : 'italic'))) throw invalid('核验按键仅支持已选文本的加粗与斜体。');
    if (args.action === 'press' && ([...targetKeys, 'name'].some(key => args[key] !== args.guard.before[key] || args[key] !== args.guard.after[key]) ||
      args.guard.before.text !== args.guard.after.text)) throw invalid('按键、选区和格式条件必须指向同一明确目标与文本。');
    if (args.action !== 'select_text' && !args.guard?.after) throw invalid('编辑动作需要明确的 guard.after。');
    if (args.action === 'fill' && (args.guard.after.state !== 'value' || args.guard.after.text !== (args.text ?? '') ||
      [...targetKeys, 'name'].some(key => args[key] !== args.guard.after[key]))) throw invalid('填写条件必须核对同一字段的完整值。');
  }
  if (args.guard !== undefined) {
    keys(args.guard, ['before', 'after', 'skipIfSatisfied', 'timeout']);
    if (args.guard.before !== undefined) condition(args.guard.before);
    if (args.guard.after !== undefined) condition(args.guard.after);
    if (args.guard.skipIfSatisfied !== undefined && (typeof args.guard.skipIfSatisfied !== 'boolean' || !args.guard.after)) throw invalid('跳过需要动作后条件。');
    if (args.guard.timeout !== undefined && (!Number.isInteger(args.guard.timeout) || args.guard.timeout < 0 || args.guard.timeout > 3000)) throw invalid('条件等待必须在 0 至 3000 ms。');
  }
  return true;
}
