import { MAX_BATCH_STEPS } from './batch.mjs';

const actions = new Set(['fill', 'click', 'press', 'select', 'check', 'hover', 'scroll', 'wait', 'upload', 'verify', 'snapshot']);
const targetKeys = ['ref', 'selector', 'role', 'name'];
const fields = new Set(['action', ...targetKeys, 'text', 'key', 'checked', 'timeout', 'files', 'mode', 'x', 'y']);
const invalid = message => Object.assign(Error(`INVALID_SEQUENCE：${message}`), { code: 'INVALID_SEQUENCE' });

// A compact same-document sequence is lowered to the existing serial batch.
// Keep the page/revision contract here for direct callers. Broker can fill the
// active page from its connection state before calling this function.
export function sequenceSteps({ pageId, revision, operations }) {
  if (typeof pageId !== 'string' || !pageId || !Number.isInteger(revision)) throw invalid('需要已观察到的 pageId 和 revision。');
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > MAX_BATCH_STEPS) throw invalid(`需要 1 至 ${MAX_BATCH_STEPS} 个动作。`);
  return operations.map((step, index) => {
    if (!step || typeof step !== 'object' || Array.isArray(step) || Object.keys(step).some(key => !fields.has(key)) || !actions.has(step.action)) throw invalid(`步骤 ${index} 含未知动作或参数。`);
    const { action, ref, selector, role, name, text, key, checked, timeout, files, mode, x, y } = step;
    if (targetKeys.some(key => step[key] !== undefined && (typeof step[key] !== 'string' || !step[key].trim()))) throw invalid(`步骤 ${index} 的目标无效。`);
    if (action === 'snapshot') {
      if (Object.keys(step).length !== 1 || index !== operations.length - 1) throw invalid('snapshot 只能作为最后一步。');
      return { action };
    }
    const targetCount = Number(ref !== undefined) + Number(selector !== undefined) + Number(role !== undefined || name !== undefined);
    if (action === 'wait' && targetCount === 0) throw invalid(`步骤 ${index} 的 wait 只等待指定控件就绪，需要 ref、selector 或精确名称。末次点击会自动等待并返回观察，无需空等。`);
    if (action === 'scroll' ? targetCount !== 0 : targetCount !== 1 || role !== undefined && name === undefined) throw invalid(`步骤 ${index} 需要唯一 ref、selector、精确 role/name 或 name；scroll 使用 x/y。`);
    if (['fill', 'select', 'verify'].includes(action) ? typeof text !== 'string' : text !== undefined) throw invalid(`步骤 ${index} 的 text 无效。`);
    if (action === 'press' ? typeof key !== 'string' || !key.trim() : key !== undefined) throw invalid(`步骤 ${index} 的 key 无效。`);
    if (action === 'check' ? typeof checked !== 'boolean' : checked !== undefined) throw invalid(`步骤 ${index} 的 checked 无效。`);
    if (action === 'upload' && (!Array.isArray(files) || files.length < 1 || files.some(file => typeof file !== 'string' || !file.trim()))) throw invalid(`步骤 ${index} 的 files 无效。`);
    if (action !== 'upload' && (files !== undefined || mode !== undefined)) throw invalid(`步骤 ${index} 不支持上传参数。`);
    if (mode !== undefined && !['input', 'cdp', 'drop'].includes(mode)) throw invalid(`步骤 ${index} 的 mode 无效。`);
    if (action === 'scroll' ? [x, y].some(value => value !== undefined && !Number.isFinite(value)) : x !== undefined || y !== undefined) throw invalid(`步骤 ${index} 的滚动坐标无效。`);
    if (timeout !== undefined && (action !== 'wait' || !Number.isInteger(timeout) || timeout < 0 || timeout > 3000)) throw invalid('精确就绪等待须为 0 至 3000 ms。');
    if (action === 'verify') {
      if (name && !role) throw invalid('verify 需 ref、selector 或精确 role/name。');
      return { action: 'check_state', condition: { ref, selector, role, name, state: 'value', text } };
    }
    return { ...step, ...(action === 'wait' && { timeout: timeout ?? 1000, ready: true }) };
  });
}
