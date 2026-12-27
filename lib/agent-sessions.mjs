import { randomUUID, createHash } from 'node:crypto';
import { createWarmup, sessionDefaults } from './agent-warmup.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from './paths.mjs';
import { listAgents } from './agent-registry.mjs';
import { connectAgent } from './acp-agent.mjs';

const scopeKey = (agentId, cwd, nativeId) => JSON.stringify([agentId, cwd, nativeId]);
const savedFields = ({ sessionId, nativeId, agentId, cwd, title, updatedAt, browserId, draft, preheated, alias, pinned, archived, removed }) =>
  ({ sessionId, nativeId, agentId, cwd, title, updatedAt, browserId, draft, preheated, alias, pinned, archived, removed });
const summary = s => ({ ...savedFields(s), title: s.alias || s.title, active: !!s.agent, running: !!s.running });
const now = () => new Date().toISOString();
const optionCategory = option => option?.category || (/^model(?:Id)?$/i.test(String(option?.id || '')) ? 'model'
  : /^(?:effort|reasoning[_-]?(?:effort|level)?|thought[_-]?level|variant)$/i.test(String(option?.id || '')) ? 'thought_level'
    : /^(?:session[_-]?)?mode$/i.test(String(option?.id || '')) ? 'mode' : option?.id);
const optionChoices = option => (Array.isArray(option?.options) ? option.options.flatMap(item =>
  Array.isArray(item?.options) ? item.options : [item]).map(item => item?.value) : []);
const required = (value, field) => {
  if (typeof value !== 'string' || !value.trim()) throw Error(`缺少 ${field}。`);
  return value;
};

async function applyDefaults(agent, initial, defaults, signal) {
  let result = initial;
  for (const [category, value] of Object.entries(sessionDefaults(defaults))) {
    const option = result.configOptions?.find(item => optionCategory(item) === category);
    if (option) {
      if (option.currentValue === value) continue;
      if (!optionChoices(option).includes(value)) throw Error(`配置 ${value} 已不可用。`);
      result = { ...result, ...(await agent.setConfigOption({ sessionId: initial.sessionId, configId: option.id, value, signal })) };
    } else if (category === 'mode' && result.modes?.availableModes?.some(mode => mode.id === value)) {
      if (result.modes.currentModeId !== value) {
        await agent.setMode({ sessionId: initial.sessionId, modeId: value, signal });
        result = { ...result, modes: { ...result.modes, currentModeId: value } };
      }
    } else throw Error(`配置 ${value} 已不可用。`);
  }
  return result;
}

// One upstream connection per active conversation. Some agents share injected
// MCP servers across a whole process, even for sessions in the same directory.
export function createAgentSessions({ stateDir, emit, connect = connectAgent, registry = listAgents, warmSessions = true }) {
  const defaultCwd = path.join(stateDir, 'workspace');
  const indexFile = path.join(stateDir, 'conversations.json');
  const browserTool = (sessionId, browserId) => {
    const env = { EMAO_AGENT_SESSION_ID: sessionId, EMAO_BROWSER_STATE_DIR: stateDir };
    if (browserId) env.EMAO_BROWSER_DEFAULT_BROWSER = browserId;
    return { name: 'emao-browser', command: process.execPath,
      args: [path.join(ROOT, 'bin/mcp-server.mjs')], env: Object.entries(env).map(([name, value]) => ({ name, value })) };
  };
  const cancelledPermission = () => Promise.resolve({ outcome: { outcome: 'cancelled' } });
  const warm = createWarmup(async ({ config, cwd, options, sessionId, signal, onUpdate, onPermission, onExit }) => {
    const agent = await connect({ ...config, cwd, onUpdate, onPermission, onExit, signal });
    const cancel = () => void agent.close();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      const startup = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
      const result = await agent.newSession({ cwd, mcpServers: [browserTool(sessionId, options.browserId)], signal: startup });
      const nativeId = required(result.sessionId, 'Agent sessionId');
      // Keep unclaimed ACP conversations out of history, including after a
      // restart. Agents may persist their empty session in their own storage.
      if (sessions.has(sessionId)) {
        const reserved = sessions.get(sessionId);
        Object.assign(reserved, { nativeId, draft: true, preheated: true, stored: true });
      } else sessions.set(sessionId, { sessionId, nativeId, cwd, agentId: config.id,
        browserId: options.browserId, draft: true, preheated: true, stored: true });
      await save();
      const initialized = await applyDefaults(agent, result, options.defaults, startup);
      startup.throwIfAborted();
      return { agent, result: initialized };
    } catch (error) {
      await agent.close();
      throw error;
    } finally { signal.removeEventListener('abort', cancel); }
  });
  const historyFile = s => path.join(stateDir, `history-${createHash('sha256').update(s.sessionId).digest('hex')}.json`);
  async function cached(s) {
    if (s.history?.length) return s.history.map(h => h.entry);
    try { return JSON.parse(await fs.readFile(historyFile(s), 'utf8')); } catch { return []; }
  }
  async function saveHistory(s) {
    // Keep only visible text. Never persist tool payloads, attachments or shared page bodies.
    const entries = s.history.filter(({ entry: { update: u } }) =>
      ['user_message_chunk', 'agent_message_chunk'].includes(u.sessionUpdate) && u.content?.type === 'text')
      .map(({ entry: { sessionId, update: u } }) => ({ sessionId, update: { sessionUpdate: u.sessionUpdate,
        messageId: u.messageId, content: { type: 'text', text: u.content.text } } }));
    const file = historyFile(s);
    await fs.writeFile(file + '.tmp', JSON.stringify(entries), { mode: 0o600 });
    await fs.rename(file + '.tmp', file);
  }
  const sessions = new Map(), permissions = new Map(), discoveries = new Map(), warming = new Map();
  let stopped = false, saving = Promise.resolve(), catalog, catalogRead, catalogStamp;
  const ready = (async () => {
    await fs.mkdir(defaultCwd, { recursive: true });
    const saved = await fs.readFile(indexFile, 'utf8').catch(e => {
      if (e.code === 'ENOENT') return '[]';
      throw e;
    });
    for (const row of JSON.parse(saved)) sessions.set(row.sessionId, { ...savedFields(row), stored: true });
  })();
  ready.catch(() => {}); // Report index errors to the agent client, not to MCP-only users.

  function save() {
    saving = saving.catch(() => {}).then(async () => {
      const rows = [...sessions.values()].filter(s => s.stored).map(savedFields);
      const temp = `${indexFile}.${process.pid}.tmp`;
      await fs.writeFile(temp, JSON.stringify(rows), { mode: 0o600 });
      await fs.rename(temp, indexFile);
    });
    return saving;
  }

  async function agents(refresh = false) {
    const file = await fs.stat(path.join(stateDir, 'agents.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    const stamp = file ? `${file.mtimeMs}:${file.size}` : 'missing';
    if (catalogRead) return catalogRead;
    if (!refresh && catalog && stamp === catalogStamp) return catalog;
    const work = catalogRead = registry(stateDir).then(result => { catalog = result; catalogStamp = stamp; return result; });
    try { return await work; } finally { if (catalogRead === work) catalogRead = undefined; }
  }
  async function source(id) {
    const config = (await agents()).find(a => a.id === id);
    if (!config) throw Error('未找到此 Agent，请检查本机 agents list。');
    return config;
  }
  function directory(value) {
    const cwd = value || defaultCwd;
    if (!path.isAbsolute(cwd)) throw Error('工作目录必须是本机绝对路径。');
    return path.resolve(cwd);
  }
  function lookup(id) {
    const s = sessions.get(required(id, 'sessionId'));
    if (!s) throw Error('会话不存在，请重新获取会话列表。');
    return s;
  }
  function remember(agentId, cwd, row) {
    const nativeId = required(row.sessionId, 'Agent sessionId');
    const existing = [...sessions.values()].find(s => s.agentId === agentId && s.nativeId === nativeId && s.cwd === cwd);
    if (existing) return existing;
    const sessionId = sessions.has(nativeId) ? randomUUID() : nativeId;
    const s = { agentId, cwd, sessionId, nativeId, title: row.title, updatedAt: row.updatedAt };
    sessions.set(sessionId, s);
    return s;
  }

  async function discover(config, cwd, cursor, browserId) {
    const key = scopeKey(config.id, cwd, `${browserId || ''}:${cursor || ''}`);
    if (discoveries.has(key)) return discoveries.get(key);
    const work = (async () => {
      const reusable = warm.peek(config, cwd, browserId) ?? [...sessions.values()].find(s => s.agentId === config.id && s.cwd === cwd && s.agent && !s.running && !s.opening)?.agent;
      const agent = await (reusable ?? connect({ ...config, cwd, onUpdate() {}, onExit() {},
        onPermission: cancelledPermission }));
      try {
        if (!agent.capabilities.sessionCapabilities?.list) return {};
        const result = await agent.listSessions({ cwd, ...(cursor && { cursor }) });
        const rows = result.sessions.filter(row => directory(row.cwd || cwd) === cwd)
          .map(row => remember(config.id, cwd, row));
        return { rows, nextCursor: result.nextCursor };
      } finally { if (!reusable) await agent.close(); }
    })();
    discoveries.set(key, work);
    try { return await work; } finally { discoveries.delete(key); }
  }

  function respond(sessionId, requestId, outcome) {
    const p = permissions.get(requestId);
    if (!p || p.event.sessionId !== sessionId) throw Error('确认请求已处理或不属于当前会话。');
    if (outcome?.outcome !== 'cancelled' && (outcome?.outcome !== 'selected' ||
        !p.event.options.some(o => o.optionId === outcome.optionId))) throw Error('无效的权限选项。');
    permissions.delete(requestId);
    p.detach();
    p.resolve({ outcome });
    emit({ type: 'resolved', sessionId, requestId, choice: p.event.options.find(o => o.optionId === outcome.optionId) });
    return {};
  }
  function cancelPermissions(s) {
    for (const { event } of permissions.values()) {
      if (event.sessionId === s.sessionId) respond(s.sessionId, event.requestId, { outcome: 'cancelled' });
    }
  }
  function onPermission(s, { toolCall, options }, signal) {
    if (stopped || !s.agent || signal?.aborted) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    const requestId = randomUUID();
    const event = { type: 'permission', sessionId: s.sessionId, requestId, toolCall, options };
    return new Promise(resolve => {
      const cancel = () => respond(s.sessionId, requestId, { outcome: 'cancelled' });
      signal?.addEventListener('abort', cancel, { once: true });
      permissions.set(requestId, { resolve, event, detach: () => signal?.removeEventListener('abort', cancel) });
      emit(event);
    });
  }
  function update(s, value, live = true) {
    const { sessionId } = s;
    const kind = value.sessionUpdate;
    if (kind === 'user_message_chunk' && value.content?.annotations?.audience?.every(v => v === 'assistant')) return;
    if (kind === 'session_info_update' && value.title) {
      s.title = value.title;
      if (s.alias) value = { ...value, title: s.alias };
    }
    if (kind === 'config_option_update') s.settings.configOptions = value.configOptions;
    if (kind === 'current_mode_update' && s.settings.modes) s.settings.modes.currentModeId = value.currentModeId;
    // Bound the hot replay buffer. The agent keeps the authoritative transcript.
    const entry = { sessionId, update: value };
    const size = Buffer.byteLength(JSON.stringify(entry));
    s.history.push({ entry, size });
    s.bytes += size;
    while (s.bytes > 8 * 1024 * 1024 || s.history.length > 12000) s.bytes -= s.history.shift().size;
    if (live) emit({ type: 'update', ...entry });
  }

  async function activate(s, config, params, create, reservation) {
    if (s.opening) return s.opening;
    if (s.agent) return;
    s.history = []; s.bytes = 0; s.settings = {};
    const generation = s.generation = randomUUID();
    const openingController = s.openController = new AbortController();
    const signal = openingController.signal;
    let loading = true;
    const work = (async () => {
      const handlers = {
        onUpdate: ({ update: u, sessionId }) => {
          if (generation !== s.generation || (s.nativeId && sessionId !== s.nativeId)) return;
          update(s, u, !loading);
        },
        onPermission: (p, signal) => generation === s.generation && !loading && s.nativeId === p.sessionId
          ? onPermission(s, p, signal) : Promise.resolve({ outcome: { outcome: 'cancelled' } }),
        onExit: err => {
          if (s.generation !== generation || stopped) return;
          s.agent = undefined;
          cancelPermissions(s);
          emit({ type: 'state', sessionId: s.sessionId, running: false, disconnected: true, error: err?.message || 'Agent 已断开，请重新连接会话。' });
        },
      };
      let agent, result;
      try {
        if (reservation) {
          try { ({ agent, result } = await reservation.consume(handlers)); }
          catch (error) {
            if (stopped || generation !== s.generation) throw error;
            // A failed preheat may already have created an upstream empty
            // conversation. Retain its hidden index entry even if a fresh
            // connection is needed for the requested conversation.
            if (s.nativeId) {
              const hidden = { ...savedFields(s), sessionId: randomUUID(), preheated: true, draft: true, stored: true };
              sessions.set(hidden.sessionId, hidden);
              s.nativeId = undefined;
            }
          }
        }
        if (stopped || generation !== s.generation) throw Error('本机服务或浏览器已断开。');
        agent ??= await connect({ ...config, cwd: s.cwd, ...handlers, signal });
        s.agent = agent;
        if (stopped || generation !== s.generation) throw Error('本机服务或浏览器已断开。');
        const tool = browserTool(s.sessionId, s.browserId);
        const mcpServers = [...(params.mcpServers || []).filter(m => m.name !== tool.name), tool];
        const args = { cwd: s.cwd, mcpServers, signal };
        if (!result && create) {
          result = await agent.newSession(args);
          s.nativeId = required(result.sessionId, 'Agent sessionId');
          result = await applyDefaults(agent, result, params.defaults, signal);
        } else if (!result && agent.capabilities.loadSession) result = await agent.loadSession({ ...args, sessionId: s.nativeId });
        else if (!result && agent.capabilities.sessionCapabilities?.resume) result = await agent.resumeSession({ ...args, sessionId: s.nativeId });
        else if (!result) throw Error('此 Agent 不支持恢复会话。请在原客户端继续，或新建会话。');
        if (!create && !s.history.some(h => h.entry.update.content)) {
          for (const entry of await cached({ sessionId: s.sessionId })) update(s, entry.update, false);
        }
        if (create) s.nativeId = required(result.sessionId, 'Agent sessionId');
        if (!s.agent || stopped || generation !== s.generation) throw Error('Agent 在打开会话时断开。');
        s.settings = { ...s.settings, ...result };
        delete s.settings.sessionId;
        s.preheated = undefined;
        s.draft = create ? params.draft === true : s.draft;
        s.stored = true;
        s.updatedAt ||= now();
        await save();
        loading = false;
      } catch (e) {
        s.generation = null;
        s.agent = undefined;
        cancelPermissions(s);
        await agent?.close();
        throw e;
      }
    })();
    s.opening = work;
    try { await work; } finally { s.opening = undefined; s.openController = undefined; }
  }

  function snapshot(s, replay) {
    // pi-acp 0.0.36 stores mcpServers but omits them when starting Pi RPC.
    // Only flag that handshake. Do not create a second, unbound server.
    const info = s.agent.info;
    return { ...s.settings, ...summary(s), promptCapabilities: s.agent.capabilities?.promptCapabilities ?? {},
      ...(info?.name === 'pi-acp' && info.version === '0.0.36' && { browserMcpUnavailable: true }),
      pageIds: [...(s.pageIds ?? [])], history: replay ? s.history.map(h => h.entry) : [],
      permissions: [...permissions.values()].map(p => p.event).filter(e => e.sessionId === s.sessionId) };
  }

  function prompt(s, params) {
    if (!Array.isArray(params.prompt) || !params.prompt.length) throw Error('请输入消息。');
    const { sessionId } = s;
    const generation = s.generation;
    const cancelEpoch = s.cancelEpoch || 0;
    const run = async () => {
      if (generation !== s.generation || !s.agent || stopped) throw Error('Agent 已断开。');
      if (cancelEpoch !== (s.cancelEpoch || 0)) throw Error('排队的消息已取消。');
      if (Array.isArray(params.pageIds)) s.pageIds = new Set(params.pageIds);
      if (s.draft) s.draft = false;
      const first = params.prompt.find(b => b.type === 'text')?.text;
      if (!s.title && first) s.title = first.trim().slice(0, 72);
      s.running = true;
      emit({ type: 'state', sessionId, running: true });
      const messageId = randomUUID();
      for (const content of params.prompt) {
        if (content.annotations?.audience?.every(v => v === 'assistant')) continue;
        update(s, { sessionUpdate: 'user_message_chunk', messageId, content });
      }
      let error;
      try {
        return await s.agent.prompt({ sessionId: s.nativeId, prompt: params.prompt });
      } catch (e) { error = e.message; throw e; }
      finally {
        cancelPermissions(s);
        s.running = false;
        s.updatedAt = now();
        await saveHistory(s).catch(() => emit({ type: 'state', sessionId, running: false, error: '本地对话缓存写入失败。' }));
        emit({ type: 'state', sessionId, running: false, error });
        await save().catch(() => emit({ type: 'state', sessionId, running: false, error: '保存会话索引失败。' }));
      }
    };
    const result = (s.queue || Promise.resolve()).then(run);
    s.queue = result.catch(() => {});
    return result;
  }

  async function request(method, params = {}) {
    await ready;
    if (stopped) throw Error('本机服务正在关闭。');
    if (method === 'warm') {
      if (!warmSessions) return {};
      const owner = params.browserId;
      const token = {};
      warming.set(owner, token);
      const available = await agents(params.refresh === true);
      if (stopped || warming.get(owner) !== token) return {};
      const disabled = new Set(Array.isArray(params.disabledAgents) ? params.disabledAgents : []);
      const config = available.find(agent => agent.id === params.agentId && !disabled.has(agent.id)) ?? available.find(agent => !disabled.has(agent.id));
      const defaults = params.defaultsByAgent?.[config?.id] ?? params.defaults;
      warm.replace(owner, config, directory(params.cwd || config?.cwd), { browserId: owner, defaults });
      return {};
    }
    if (method === 'agents') {
      const available = await agents(true);
      return { defaultCwd, agents: available.map(({ id, name, description, cwd }) => ({ id, name, description, cwd: cwd || defaultCwd })) };
    }
    if (method === 'sessions') {
      const { agentId, cursor } = params;
      const config = agentId ? await source(agentId) : null;
      const cwd = directory(params.cwd || config?.cwd);
      const cached = [...sessions.values()].filter(s => s.stored && (!agentId || s.agentId === agentId) && (!params.cwd || s.cwd === cwd)
        && (!params.browserId || !s.browserId || s.browserId === params.browserId));
      const found = config && !params.localOnly ? await discover(config, cwd, cursor, params.browserId).catch(e => ({ error: e.message })) : {};
      const rows = new Set([...(found.rows || []).filter(s => !params.browserId || !s.browserId || s.browserId === params.browserId), ...(cursor ? [] : cached)]);
      const waiting = new Set([...permissions.values()].map(p => p.event.sessionId));
      return { sessions: [...rows].filter(s => !s.draft && !s.preheated && !s.removed).map(s => ({ ...summary(s), waiting: waiting.has(s.sessionId) })).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))),
        nextCursor: found.nextCursor, error: found.error };
    }
    if (method === 'new' || method === 'join') {
      const create = method === 'new';
      const known = !create && sessions.get(params.sessionId);
      const agentId = params.agentId || known?.agentId;
      const config = await source(agentId);
      const cwd = directory(params.cwd || known?.cwd || config.cwd);
      if (!(await fs.stat(cwd)).isDirectory()) throw Error('工作目录无效。');
      if (known?.preheated || known?.removed) throw Error('会话不存在。');
      const options = { browserId: params.browserId, defaults: params.defaults };
      const reservation = create && !params.mcpServers?.length ? warm.reserve(params.browserId, config, cwd, options) : null;
      const s = create ? { sessionId: reservation?.sessionId || randomUUID(), agentId, cwd,
        nativeId: reservation ? sessions.get(reservation.sessionId)?.nativeId : undefined,
        preheated: reservation ? true : undefined, draft: params.draft === true } : known || remember(agentId, cwd, params);
      if (s.cwd !== cwd || s.agentId !== agentId) throw Error('会话与所选 Agent 或工作目录不匹配。');
      if (s.browserId && params.browserId && params.browserId !== s.browserId) throw Error('会话已关联其他浏览器身份。');
      s.browserId ||= params.browserId;
      sessions.set(s.sessionId, s);
      try { await activate(s, config, params, create, reservation); }
      catch (e) {
        if (create) {
          if (s.nativeId) { s.draft = s.preheated = s.stored = true; await save(); }
          else sessions.delete(s.sessionId);
        }
        throw e;
      }
      return snapshot(s, params.replay !== false);
    }
    const s = lookup(params.sessionId);
    if (params.browserId && s.browserId && params.browserId !== s.browserId) throw Error('会话与当前浏览器身份不匹配。');
    if (method === 'preview') return { history: await cached(s) };
    if (method === 'organize') {
      if (params.remove === true) {
        if (s.running || s.opening) throw Error('请等待任务结束再删除。');
        s.removed = true;
        s.generation = null;
        const agent = s.agent;
        s.agent = undefined;
        await agent?.close();
        s.title = s.alias = undefined;
        s.history = []; s.bytes = 0;
        s.pageIds?.clear();
        await fs.rm(historyFile(s), { force: true });
        s.stored = true;
        await save();
        return { sessionId: s.sessionId, removed: true };
      }
      if (params.alias !== undefined) {
        if (typeof params.alias !== 'string' || params.alias.length > 120) throw Error('标题最多 120 个字符。');
        s.alias = params.alias.trim();
      }
      for (const key of ['pinned', 'archived']) if (typeof params[key] === 'boolean') s[key] = params[key];
      s.stored = true;
      await save();
      emit({ type: 'metadata', sessionId: s.sessionId, session: summary(s) });
      return summary(s);
    }
    if (!s.agent || s.opening) throw Error('请先连接此会话。');
    switch (method) {
      case 'prompt': return prompt(s, params);
      case 'permission': return respond(s.sessionId, params.requestId, params.outcome);
      case 'cancel':
        s.cancelEpoch = (s.cancelEpoch || 0) + 1;
        cancelPermissions(s);
        if (s.running) await s.agent.cancel({ sessionId: s.nativeId });
        return {};
      case 'config': {
        const result = await s.agent.setConfigOption({ sessionId: s.nativeId, configId: params.configId, value: params.value });
        if (result.configOptions) update(s, { sessionUpdate: 'config_option_update', configOptions: result.configOptions });
        return result;
      }
      case 'mode': {
        const result = await s.agent.setMode({ sessionId: s.nativeId, modeId: params.modeId });
        if (s.settings.modes && s.settings.modes.currentModeId !== params.modeId) {
          update(s, { sessionUpdate: 'current_mode_update', currentModeId: params.modeId });
        }
        return result;
      }
      default: throw Error('未知的会话操作。');
    }
  }

  async function deactivate(s) {
    s.generation = null;
    s.openController?.abort();
    cancelPermissions(s);
    const agent = s.agent;
    s.agent = undefined;
    await agent?.close().catch(() => {});
    await s.opening?.catch(() => {});
    await s.queue?.catch(() => {});
  }
  async function close() {
    stopped = true;
    warming.clear();
    await Promise.all([warm.close(), ...[...sessions.values()].map(deactivate)]);
    await saving.catch(() => {});
  }
  async function releaseIdle(attached) {
    for (const s of sessions.values()) {
      if (!s.agent || (!s.draft && !s.agent.capabilities.loadSession) || attached.has(s.sessionId) || s.running || s.opening) {
        s.detachedAt = null;
        continue;
      }
      s.detachedAt ??= Date.now();
      if (Date.now() - s.detachedAt < 15 * 60_000) continue;
      const agent = s.agent;
      s.generation = null;
      s.agent = undefined;
      s.history = [];
      s.detachedAt = null;
      await agent.close();
    }
  }
  function associated(browserId, page) {
    const matches = [];
    for (const s of sessions.values()) {
      if (!s.stored || s.removed || s.draft || (s.archived && !s.running) || (s.browserId && s.browserId !== browserId)) continue;
      if (s.pageIds?.has(page.id) || s.sessionId === page.task?.sessionId) matches.push(summary(s));
    }
    return matches;
  }
  async function forgetBrowser(browserId) {
    warming.delete(browserId);
    const spares = warm.forget(browserId);
    const active = [...sessions.values()].filter(s => s.browserId === browserId && (s.agent || s.opening));
    await Promise.all([spares, ...active.map(async s => {
      await deactivate(s);
      emit({ type: 'state', sessionId: s.sessionId, running: false, disconnected: true, error: '浏览器连接中断，请重新连接会话。' });
    })]);
  }
  async function releaseDraft(id) {
    const s = sessions.get(id);
    if (s?.draft && !s.running && !s.opening) await deactivate(s);
  }
  return { request, close, associated, releaseIdle, releaseDraft, forgetBrowser, get: id => sessions.get(id),
    isReserved: id => warm.isReserved(id) || sessions.get(id)?.preheated === true,
    busy: () => [...sessions.values()].some(s => s.running || s.opening),
    stats: () => ({ ...warm.stats(), activeSessions: [...sessions.values()].filter(s => s.agent).length,
      openingSessions: [...sessions.values()].filter(s => s.opening).length,
      activeAgentPids: [...sessions.values()].map(s => s.agent?.pid).filter(Number.isInteger) }) };
}
