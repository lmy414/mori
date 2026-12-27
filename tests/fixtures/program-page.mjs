// In-memory page used by the local program tests. It answers the same atomic
// requests a real adapter answers (snapshot, check_state, read_target, wait,
// inspect_target and the input actions) so the host, broker and receipts can be
// exercised end to end without touching a real browser.

export function createFakePage(options = {}) {
  const page = {
    id: 'page-1',
    url: 'http://127.0.0.1/form',
    title: '本地测试表单',
    revision: 1,
    documentId: 'doc-1',
    saveCount: 0,
    log: [],
    requests: [],
    statuses: [],
    menuOpen: false,
    saved: null,
    mode: options.mode ?? 'normal',
    delayMs: options.delayMs ?? 0,
  };

  const controls = new Map([
    ['title', { ref: 'doc-e1', role: 'textbox', name: '标题', type: 'text', value: '', actions: ['click', 'hover', 'fill', 'type', 'insert_text', 'clear', 'press'] }],
    ['category', { ref: 'doc-e2', role: 'combobox', name: '分类', type: 'select', value: '', selectedOption: '', options: ['科技', '生活', '游戏'], actions: ['click', 'hover', 'select', 'press'] }],
    ['menu', { ref: 'doc-e3', role: 'button', name: '打开菜单', type: 'button', actions: ['click', 'hover', 'press'] }],
    ['tag-a', { ref: 'doc-e4', role: 'checkbox', name: '标签 A', type: 'checkbox', checked: false, actions: ['click', 'hover', 'check', 'press'] }],
    ['tag-b', { ref: 'doc-e5', role: 'checkbox', name: '标签 B', type: 'checkbox', checked: false, actions: ['click', 'hover', 'check', 'press'] }],
    ['password', { ref: 'doc-e6', role: 'textbox', name: '密码', type: 'password', value: '[redacted]', sensitive: true, actions: ['click', 'hover', 'fill'] }],
    ['save', { ref: 'doc-e7', role: 'button', name: '保存草稿', type: 'button', actions: ['click', 'hover', 'press'] }],
    ['submit', { ref: 'doc-e8', role: 'button', name: '提交', type: 'button', actions: ['click', 'hover', 'press'] }],
    ['status', { ref: 'doc-e9', role: 'status', name: '保存状态', type: 'text', value: '未保存', actions: [] }],
    ['token', { ref: 'doc-e11', role: 'textbox', name: 'API 令牌', type: 'text', value: 'sk-abcdef1234567890', actions: ['click', 'hover', 'fill'] }],
  ]);
  page.controls = controls;
  const dynamic = [];

  const find = target => {
    if (target.ref) return [...controls.values(), ...dynamic].find(control => control.ref === target.ref);
    if (target.selector) return [...controls.values(), ...dynamic].find(control => control.selector === target.selector);
    const list = [...controls.values(), ...dynamic].filter(control => !target.role || control.role === target.role);
    const named = list.filter(control => target.name === undefined || control.name === target.name);
    if (named.length !== 1) throw Error(named.length ? `AMBIGUOUS_TARGET：匹配到 ${named.length} 个元素。` : 'TARGET_NOT_FOUND：没有找到目标元素。');
    return named[0];
  };
  const describe = control => ({
    ref: control.ref, role: control.role, name: control.name, type: control.type,
    states: { visible: control.visible !== false, disabled: control.disabled === true, ...(control.checked !== undefined && { checked: control.checked }) },
    inViewport: control.inViewport !== false,
    ...(control.value !== undefined && { value: control.value }),
    ...(control.selectedOption !== undefined && { selectedOption: control.selectedOption }),
    ...(control.sensitive && { sensitive: true }),
    actions: control.actions,
  });
  const snapshot = args => {
    const all = [...controls.values(), ...dynamic].filter(control => control.visible !== false);
    const scoped = args.ref || args.selector || args.role ? all.filter(control => control.container === (args.ref ?? args.selector ?? args.role)) : all;
    const viewport = args.viewport === true ? scoped.filter(control => control.inViewport !== false) : scoped;
    const offset = args.offset ?? 0, limit = args.limit ?? 60;
    const slice = viewport.slice(offset, offset + limit);
    const text = ['本地测试表单', ...viewport.map(control => control.name), page.saved ? `已保存 ${page.saved}` : '未保存'].join('\n');
    const maxText = args.maxText ?? 1200;
    return {
      schemaVersion: 2, source: 'fake', documentId: page.documentId, title: page.title, url: page.url, readyState: 'complete',
      outputMode: 'compact', text: text.slice(0, maxText),
      controls: slice.map(describe),
      pagination: { offset, limit, total: viewport.length, nextOffset: offset + limit < viewport.length ? offset + limit : null },
      truncated: { scan: false, controls: offset + limit < viewport.length, text: text.length > maxText },
      pageId: page.id, frameId: 0, revision: page.revision,
      ...(args.viewport === true && { viewportApplied: true }),
    };
  };
  const wait = async args => {
    const end = Date.now() + (args.timeout ?? 1000);
    for (;;) {
      if (args.text !== undefined) {
        const present = snapshot({ maxText: 4000 }).text.includes(args.text);
        if (present === (args.gone !== true)) return { found: present, pageId: page.id, revision: page.revision };
      } else if (args.ready === true) {
        try {
          const control = find(args);
          if (control.visible !== false && control.disabled !== true) return { found: true, readyRef: control.ref, pageId: page.id, revision: page.revision };
        } catch { /* not ready yet */ }
      } else return { waited: true, pageId: page.id, revision: page.revision };
      if (Date.now() >= end) return { found: undefined, waited: !args.text && args.ready !== true, timeout: true, pageId: page.id, revision: page.revision };
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const checkState = condition => {
    if (condition.state === 'hidden') {
      let matches = [];
      try { matches = [find(condition)]; } catch (error) { if (!/TARGET_NOT_FOUND/.test(error.message)) throw error; }
      const shown = matches.filter(control => control.visible !== false);
      return { satisfied: shown.length === 0, condition: { satisfied: shown.length === 0, reason: shown.length ? 'visible' : 'hidden' }, stateChangeVerified: shown.length === 0 };
    }
    const control = find(condition);
    let satisfied = false;
    if (condition.state === 'ready') satisfied = control.visible !== false && control.disabled !== true;
    else if (condition.state === 'value') satisfied = (control.value ?? '') === condition.text;
    else if (condition.state === 'checked') satisfied = control.checked === condition.checked;
    else if (condition.state === 'selectedOption') satisfied = control.selectedOption === condition.text;
    else if (condition.state === 'text') satisfied = String(control.value ?? control.name ?? '') === condition.text;
    else throw Error(`UNSUPPORTED_CONDITION：测试页不支持 ${condition.state}。`);
    return { satisfied, condition: { satisfied, ref: control.ref }, stateChangeVerified: satisfied, pageId: page.id, revision: page.revision };
  };
  const mutate = (action, args) => {
    const control = args.action === 'scroll' ? null : find(args);
    if (control?.disabled) throw Error('TARGET_DISABLED：目标处于禁用状态。');
    if (action === 'fill' || action === 'type' || action === 'insert_text') {
      if (control.sensitive) throw Error('TARGET_NOT_EDITABLE：敏感字段由测试页拒绝。');
      control.value = action === 'fill' ? args.text : `${control.value ?? ''}${args.text}`;
      return { ok: true, action, outcome: 'state_verified', stateChangeVerified: true, writeVerification: { matched: true }, pageId: page.id, revision: page.revision };
    }
    if (action === 'clear') { control.value = ''; return { ok: true, action, stateChangeVerified: true, pageId: page.id, revision: page.revision }; }
    if (action === 'select') {
      if (!control.options?.includes(args.text)) throw Error('未找到目标选项。');
      control.value = args.text; control.selectedOption = args.text;
      return { ok: true, action, outcome: 'state_verified', stateChangeVerified: true, pageId: page.id, revision: page.revision };
    }
    if (action === 'check') { control.checked = args.checked ?? true; return { ok: true, action, stateChangeVerified: true, pageId: page.id, revision: page.revision }; }
    if (action === 'press') return { ok: true, action, stateChangeVerified: null, pageId: page.id, revision: page.revision };
    if (action === 'hover') return { ok: true, action, hovered: true, pageId: page.id, revision: page.revision };
    if (action === 'scroll') return { ok: true, action, pageId: page.id, revision: page.revision };
    if (action === 'click') {
      if (control.ref === 'doc-e3') {
        page.menuOpen = true;
        setTimeout(() => dynamic.push({ ref: 'doc-e10', role: 'menuitem', name: '目标选项', type: 'button', actions: ['click', 'hover'], container: 'menu' }), page.delayMs);
        return { dispatched: true, pageId: page.id, revision: page.revision };
      }
      if (control.ref === 'doc-e7') {
        page.saveCount += 1;
        page.saved = `第 ${page.saveCount} 次`;
        controls.get('status').value = `已保存 ${page.saved}`;
        return { dispatched: true, pageId: page.id, revision: page.revision };
      }
      if (control.ref === 'doc-e8') return { dispatched: true, pageId: page.id, revision: page.revision };
      if (control.ref === 'doc-e10') { dynamic.length = 0; page.menuPicked = true; return { dispatched: true, pageId: page.id, revision: page.revision }; }
      return { dispatched: true, pageId: page.id, revision: page.revision };
    }
    throw Error(`不支持的页面操作：${action}`);
  };

  async function handle(args) {
    page.requests.push(args);
    if (page.mode === 'reject' && ['fill', 'click', 'select', 'check'].includes(args.action)) throw Error('STALE_TARGET：页面已跳转，请重新 snapshot。');
    if (page.mode === 'staged-pre' && ['fill', 'click', 'select', 'check'].includes(args.action)) {
      // The adapter refuses before anything reaches the page, with a message
      // that no allowlist could classify.
      page.mode = 'normal';
      throw Object.assign(Error('PAGE_BUSY：页面正忙，本次请求未被接受。'), { stage: 'before_dispatch' });
    }
    switch (args.action) {
      case 'task_end': case 'task_cleanup': case 'task_keep': case 'task_touch': case 'task_pause': return { ok: true };
      case 'list_pages': return { pages: [{ id: page.id, url: page.url, title: page.title, revision: page.revision }], activePageId: page.id };
      case 'snapshot': case 'find': return snapshot(args);
      case 'wait': return wait(args);
      case 'check_state': return checkState(args.condition);
      case 'inspect_target': { const control = find(args); return { name: control.name, url: page.url, ref: control.ref, frameId: 0 }; }
      case 'read_target': {
        const control = find(args);
        return { ref: control.ref, role: control.role, name: control.name, type: control.type, visible: control.visible !== false,
          sensitive: control.sensitive === true, value: control.sensitive ? undefined : control.value, text: control.name,
          checked: control.checked, selectedOption: control.selectedOption };
      }
      case 'click': case 'fill': case 'type': case 'insert_text': case 'clear': case 'select': case 'check':
      case 'press': case 'hover': case 'scroll': {
        if (page.mode === 'drop-before') {
          // The transport refuses before the page is touched, but reports the
          // failure as "may have happened".
          page.mode = 'normal';
          throw Error('浏览器连接中断；动作可能已发生，请重新读取状态。');
        }
        page.log.push({ action: args.action, ref: args.ref ?? null, name: args.name ?? null, text: args.text ?? null });
        const result = mutate(args.action, args);
        if (page.mode === 'drop-receipt' && args.action === 'click' && args.ref === 'doc-e7') {
          page.mode = 'normal';
          throw Error('浏览器连接中断；动作可能已发生，请重新读取状态。');
        }
        if (page.mode === 'staged-post' && args.action === 'click' && args.ref === 'doc-e7') {
          // The write landed and the adapter reports the failure as after dispatch.
          page.mode = 'normal';
          throw Object.assign(Error('PAGE_BUSY：动作已派发，但回执未能确认。'), { stage: 'after_dispatch' });
        }
        return result;
      }
      default: throw Error(`测试页不支持 ${args.action}。`);
    }
  }
  page.handle = handle;
  page.snapshot = snapshot;
  page.navigate = () => { page.revision += 1; page.documentId = `doc-${page.revision}`; };
  return page;
}
