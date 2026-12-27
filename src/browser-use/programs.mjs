import { Worker } from 'node:worker_threads';
import { readBrowserProgramInput } from '@mavis/agent-tools/desktop';
import { createBrowserProgramExecutor } from '../../vendor/minimax-code/packages/local-runtime-v2/src/service/browser-use/program/program-executor.ts';
import { BrowserProgramStateStore } from '../../vendor/minimax-code/packages/local-runtime-v2/src/service/browser-use/program/state-store.ts';

function disabled() {
  return { result: { ok: false, error: { code: 'BROWSER_CONTROL_DISABLED', message: 'No browser provider attached.' } } };
}

// The host supplies a trusted session key and a policy-enforcing provider. Only input is guest data.
export function createBrowserPrograms() {
  const stateStore = new BrowserProgramStateStore();
  const active = new Map();
  const executor = createBrowserProgramExecutor({
    stateStore,
    createWorker: () => new Worker(new URL('./browser-program-worker.js', import.meta.url), {
      env: {}, execArgv: []
    })
  });

  function clearSession(sessionId) {
    active.get(sessionId)?.abort();
    stateStore.clearSession(sessionId);
  }

  return {
    clearSession,
    clear() {
      for (const controller of active.values()) controller.abort();
      stateStore.clear();
    },
    async run({ sessionId, turnId, input, signal, runOp = disabled }) {
      if (typeof sessionId !== 'string' || !sessionId.trim()) throw new TypeError('Missing browser session');
      const parsed = readBrowserProgramInput(input);
      if (parsed.error) throw new TypeError(parsed.error);
      if (parsed.code.length > 200_000 || Object.keys(input).some(key => key !== 'code' && key !== 'timeout')) {
        throw new TypeError('Expected only code (up to 200000 characters) and optional timeout');
      }
      if (active.has(sessionId)) throw new Error('A Browser program is already running for this session');
      const controller = new AbortController();
      const stop = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      active.set(sessionId, controller);
      try {
        return await executor.run({ ctx: { sessionId, turnId }, ...parsed, runOp, signal: stop });
      } finally {
        active.delete(sessionId);
        // A completed Worker can still be settling an in-flight operation when the session ends.
        if (controller.signal.aborted) stateStore.clearSession(sessionId);
      }
    }
  };
}
