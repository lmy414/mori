import { BrowserCore } from '../../vendor/minimax-code/packages/browser-core/src/browser-core.ts';
import { programTabResult, programThrownResult } from '../../vendor/minimax-code/packages/browser-core/src/program/host-results.ts';
import { programPageExpression } from '../../vendor/minimax-code/packages/browser-core/src/program/page-script.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { parseProgramOp } from '../../vendor/minimax-code/packages/browser-core/src/program/types.ts';

const core = new BrowserCore({ provider: 'mori', version: 1, actions: [] });
const supported = new Set([
  'observe', 'read', 'readAll', 'rows', 'waitFor', 'url', 'title',
  'click', 'dblclick', 'hover', 'check', 'uncheck', 'fill', 'selectOption',
  'type', 'press', 'mouseWheel', 'goto', 'back', 'reload', 'handleDialog'
]);

// One binding per trusted task page. The provider owns page lifetime and must
// enforce identity, cancellation and permissions again at dispatch time.
export function bindBrowserPage({ tabId, transport, authorize, beforePointerAction, readLiveFormState, reviewTarget }) {
  if (!Number.isSafeInteger(tabId) || tabId < 0 || typeof authorize !== 'function') {
    throw new TypeError('Browser Core requires a task tab and an authorization callback');
  }
  const session = core.createSession(transport, { beforePointerAction, readLiveFormState, reviewTarget });
  const lifetime = new AbortController();

  async function runOp(raw, signal) {
    const startedAt = Date.now();
    const name = typeof raw?.op === 'string' ? raw.op : 'unknown';
    const reject = (code, error) => ({
      result: programTabResult(name, { success: false, code, error }, startedAt, raw)
    });
    const disabled = () => reject('BROWSER_CONTROL_DISABLED', 'The task page is unavailable or permission was denied.');
    const aborted = () => reject('ABORTED', 'The operation was cancelled.');
    if (lifetime.signal.aborted) return disabled();
    if (signal?.aborted) return aborted();
    const stop = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    if ((name !== 'tabs' && raw?.tabId !== tabId) || (raw?.tabId !== undefined && raw.tabId !== tabId) ||
        (raw?.target?.tabId !== undefined && raw.target.tabId !== tabId)) {
      return reject('TAB_NOT_CONTROLLED', 'The operation does not belong to this task page.');
    }
    if (name !== 'tabs' && !supported.has(name)) return reject('INVALID_OP', 'Unsupported page operation.');
    let op;
    try {
      op = name === 'tabs' ? { op: name, tabId } : parseProgramOp(raw);
    } catch (error) {
      return { result: programThrownResult(name, error, startedAt, raw) };
    }
    if ((name === 'type' || name === 'press') && !op.target) {
      return reject('INVALID_OP', 'Keyboard input needs a locator.');
    }
    if (name === 'goto' && !isWebAddress(op.url)) return reject('INVALID_OP', 'Expected an HTTP(S) URL without credentials.');

    // No guest-provided tab list, policy flags or approval tokens reach the provider.
    if (await authorize(structuredClone(op), stop) !== true || lifetime.signal.aborted) return disabled();
    if (stop.aborted) return aborted();
    if (name === 'tabs') {
      const tab = { tabId, current: true };
      return { result: programTabResult(name, { tabs: [tab], currentTabId: tabId }, startedAt) };
    }
    return { result: await session.executeOp(op, stop) };
  }

  return {
    runOp,
    // A final bounded, read-only sample never issues fresh refs or repeats a write.
    async readFeedback(signal) {
      const stop = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      const deadline = Date.now() + 1000;
      const sample = () => transport.evaluate(programPageExpression({ kind: 'feedback' }), {
        signal: stop, timeoutMs: 1200, userGesture: false
      });
      let result = await sample();
      let lastChange = Date.now();
      while (Date.now() < deadline) {
        await delay(70, undefined, { signal: stop });
        const next = await sample();
        if (JSON.stringify(result.feedback) !== JSON.stringify(next.feedback)) lastChange = Date.now();
        result = next;
        if (!result.feedback.busy && Date.now() - lastChange >= 280) return { ...result.feedback, settled: true };
      }
      return { ...result.feedback, settled: false };
    },
    dispose() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      session.dispose();
    }
  };
}

function isWebAddress(input) {
  const url = URL.parse(input);
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
}
