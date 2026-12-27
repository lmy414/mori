import { randomUUID } from 'node:crypto';
import path from 'node:path';

const normalizedCwd = cwd => path.resolve(cwd);
const stableEnv = env => Object.fromEntries(Object.entries(env || {})
  .filter(([, value]) => value != null)
  .map(([key, value]) => [process.platform === 'win32' ? key.toUpperCase() : key, String(value)])
  .sort(([a], [b]) => a.localeCompare(b)));
export const sessionDefaults = defaults => Object.fromEntries(['model', 'thought_level', 'mode']
  .filter(key => typeof defaults?.[key] === 'string' && defaults[key] !== '').map(key => [key, defaults[key]]));
const configKey = ({ id, command, args, env }, cwd) => JSON.stringify([id, command, args || [], stableEnv(env), normalizedCwd(cwd)]);
const keyOf = (config, cwd, { browserId, defaults }) => JSON.stringify([configKey(config, cwd), browserId || '', sessionDefaults(defaults)]);

// The injected MCP uses the reserved conversation ID. A warm session may only
// be consumed once, by a new conversation with exactly the same browser and
// configuration. Retiring a spare must not close a conversation already in use.
export function createWarmup(prepare) {
  const slots = new Map(), retiring = new Set(), claimed = new Set();
  let closed = false;

  function refill(slot, delay = 0) {
    if (closed || slots.get(slot.owner) !== slot || slot.entry || slot.timer) return;
    if (delay) {
      slot.timer = setTimeout(() => { slot.timer = null; refill(slot); }, delay);
      slot.timer.unref?.();
      return;
    }
    const entry = { sessionId: randomUUID(), controller: new AbortController(), handlers: {}, slot, updates: [] };
    slot.entry = entry;
    const fail = error => {
      if (entry.dead) return;
      entry.dead = true;
      entry.handlers.onExit?.(error);
      if (slot.entry !== entry) return;
      slot.entry = null;
      void retire(entry);
      refill(slot, Math.min(60000, 1500 * 2 ** slot.failures++));
    };
    entry.promise = Promise.resolve().then(() => prepare({ ...slot,
      sessionId: entry.sessionId, signal: entry.controller.signal,
      onUpdate: event => {
        if (entry.handlers.onUpdate) entry.handlers.onUpdate(event);
        else if (entry.updates.length < 1000) entry.updates.push(event);
      },
      onPermission: (...args) => entry.handlers.onPermission?.(...args) ?? Promise.resolve({ outcome: { outcome: 'cancelled' } }),
      onExit: fail,
    })).then(value => {
      entry.value = value;
      if (entry.controller.signal.aborted || entry.dead) throw Error('预热会话已断开。');
      slot.failures = 0;
      return value;
    });
    entry.promise.catch(fail);
  }

  function retire(entry) {
    if (!entry) return Promise.resolve();
    entry.controller.abort();
    if (!entry.retiring) {
      entry.retiring = entry.promise.catch(() => null).then(() => entry.value?.agent.close()).catch(() => {});
      retiring.add(entry.retiring);
      void entry.retiring.finally(() => retiring.delete(entry.retiring));
    }
    return entry.retiring;
  }

  function replace(owner, config, cwd, options = {}) {
    const previous = slots.get(owner);
    if (closed || !config) return forget(owner);
    cwd = normalizedCwd(cwd);
    options = { browserId: options.browserId, defaults: sessionDefaults(options.defaults) };
    const key = keyOf(config, cwd, options);
    if (previous?.key === key) return;
    if (previous) {
      clearTimeout(previous.timer);
      void retire(previous.entry);
    }
    const slot = { owner, config, cwd, options, key, failures: 0 };
    slots.set(owner, slot);
    refill(slot);
  }

  function reserve(owner, config, cwd, options) {
    const slot = slots.get(owner);
    if (closed || !slot?.entry || slot.key !== keyOf(config, cwd, options)) return null;
    const entry = slot.entry;
    slot.entry = null;
    claimed.add(entry);
    // Reserve synchronously so concurrent new requests get different IDs.
    // Let the prompt dispatch before starting another child process.
    setImmediate(() => refill(slot));
    return {
      sessionId: entry.sessionId,
      async consume(handlers) {
        try {
          const value = await entry.promise;
          if (closed || entry.dead || entry.controller.signal.aborted) throw Error('预热会话已断开。');
          entry.handlers = handlers;
          for (const event of entry.updates) handlers.onUpdate?.(event);
          entry.updates = [];
          return value;
        } catch (error) {
          await retire(entry);
          throw error;
        } finally { claimed.delete(entry); }
      },
    };
  }

  function peek(config, cwd, browserId) {
    const entry = [...slots.values()].find(slot => slot.options.browserId === browserId &&
      configKey(slot.config, slot.cwd) === configKey(config, cwd))?.entry;
    return entry?.promise.then(value => value.agent);
  }

  async function forget(owner) {
    const slot = slots.get(owner);
    slots.delete(owner);
    clearTimeout(slot?.timer);
    await Promise.all([retire(slot?.entry), ...[...claimed].filter(entry => entry.slot.owner === owner).map(retire)]);
  }

  async function close() {
    closed = true;
    await Promise.all([...slots.keys()].map(forget));
    await Promise.all([...claimed].map(retire));
    await Promise.all([...retiring]);
  }

  function isReserved(sessionId) {
    return typeof sessionId === 'string' && ([...slots.values()].some(slot => slot.entry?.sessionId === sessionId) || [...claimed].some(entry => entry.sessionId === sessionId));
  }

  function stats() {
    const entries = [...slots.values()].map(slot => slot.entry).filter(Boolean);
    const ready = entries.filter(entry => entry.value && !entry.dead && !entry.controller.signal.aborted);
    return { warmSlots: slots.size, readyStandbys: ready.length, preparingStandbys: entries.length - ready.length,
      claimedStandbys: claimed.size, standbyPids: ready.map(entry => entry.value.agent.pid).filter(Number.isInteger) };
  }

  return { replace, reserve, peek, forget, close, isReserved, stats };
}
