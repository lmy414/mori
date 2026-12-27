import { randomUUID } from 'node:crypto';
import { CoreTransport } from './core-transport.js';

function failure(code, message, stage = 'before_dispatch') {
  return Object.assign(new Error(message), { code, stage });
}

const lost = () => failure('BROWSER_SESSION_POISONED', 'The page connection was lost. Verify before retrying.', 'after_dispatch');

// Internal host API only. The browser socket was authenticated at upgrade and hello.
// No public action accepts a CDP method, a channel ID or a WebSocket.
export async function openChromiumTransport(browser, scope, signal) {
  const ws = browser?.ws;
  if (browser?.adapter !== 'chromium' || browser.state?.features?.browserTransport !== 1 ||
      !/^[a-p]{32}$/.test(browser.state.extensionId) || ws?.origin !== 'chrome-extension://' + browser.state.extensionId) {
    throw failure('UNSUPPORTED_TRANSPORT', 'This browser does not provide the Mori Chromium transport.');
  }
  const { sessionId, taskId, tabId, pageId, revision } = scope;
  if (![sessionId, taskId, pageId].every(key => typeof key === 'string' && key.trim()) ||
      !Number.isSafeInteger(tabId) || tabId < 0 || !Number.isSafeInteger(revision) || revision < 0) {
    throw failure('INVALID_TARGET', 'A task, page, tab and revision are required.');
  }
  const channel = randomUUID();
  const pending = new Map();
  const frames = new Map();
  const listeners = new Set();
  let closed;
  let dialog;

  function post(fields) {
    if (closed) throw closed;
    if (ws.readyState !== 1) throw lost();
    ws.send(JSON.stringify({ type: 'core', channel, ...fields }));
  }

  function request(fields, options = {}) {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timeoutMs = Math.min(120000, Math.max(1, options.timeoutMs ?? 15000));
      const abort = () => cancel('ABORTED');
      const timer = setTimeout(() => cancel('BROWSER_OPERATION_TIMEOUT'), timeoutMs);
      const settle = (error, value) => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value);
      };
      function cancel(code) {
        try { post({ kind: 'cancel', id }); } catch { /* No retries on disconnect. */ }
        settle(failure(code, 'Page command interrupted. Verify its outcome.', 'after_dispatch'));
      }
      pending.set(id, settle);
      if (options.signal?.aborted) return settle(failure('ABORTED', 'Page command cancelled.'));
      options.signal?.addEventListener('abort', abort, { once: true });
      try { post({ id, ...fields }); } catch (error) { settle(error); }
    });
  }

  function updateFrames(list) {
    frames.clear();
    for (const frame of list) frames.set(frame.sessionId, frame);
  }

  function receive(raw) {
    let data;
    try { data = JSON.parse(raw.toString()); } catch { return; }
    if (data?.type !== 'core' || data.channel !== channel) return;
    if (data.kind === 'closed') return shutdown(failure(data.code, 'Page control ended.', 'after_dispatch'));
    if (data.kind === 'event' && typeof data.event?.method === 'string') {
      if (data.frames) updateFrames(data.frames);
      const event = data.event;
      if (event.sessionId && !frames.has(event.sessionId)) return;
      if (event.method === 'Page.javascriptDialogOpening') dialog = { ...event.params, sessionId: event.sessionId };
      if (event.method === 'Page.javascriptDialogClosed') dialog = undefined;
      for (const listener of listeners) listener(event);
      return;
    }
    const error = data.error && failure(data.error.code, data.error.message, data.error.stage);
    pending.get(data.id)?.(error, data.result);
  }

  function shutdown(error) {
    if (closed) return;
    closed = error;
    ws.off('message', receive);
    ws.off('close', disconnected);
    signal?.removeEventListener('abort', abort);
    for (const settle of pending.values()) settle(error);
    listeners.clear();
    frames.clear();
  }
  function disconnected() { shutdown(lost()); }
  function abort() {
    try { post({ kind: 'close' }); } catch { /* Socket already gone. */ }
    shutdown(failure('ABORTED', 'Task cancelled.', 'after_dispatch'));
  }
  async function close() {
    if (closed) return;
    try { post({ kind: 'close' }); } finally { shutdown(lost()); }
  }

  async function send(method, params = {}, sessionId, options) {
    if (closed) throw closed;
    if (sessionId !== undefined && !frames.has(sessionId)) {
      throw failure('INVALID_FRAME', 'Unknown or detached child session.');
    }
    return request({ kind: 'command', method, params, sessionId }, options);
  }
  async function evaluate(expression, options = {}, sessionId) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression, awaitPromise: options.awaitPromise ?? true, returnByValue: options.returnByValue ?? true,
      userGesture: options.userGesture ?? true
    }, sessionId, options);
    if (exceptionDetails) throw failure('PAGE_EVALUATION_FAILED', 'Browser Core page evaluation failed.', 'after_dispatch');
    if (result?.unserializableValue === 'undefined') return undefined;
    return result?.value;
  }
  const transport = {
    send, evaluate,
    evaluateInAllFrames: (expression, options) =>
      Promise.all([undefined, ...frames.keys()].map(id => evaluate(expression, options, id))),
    listAttachedFrames: () => structuredClone([...frames.values()]),
    stopLoading: () => send('Page.stopLoading'),
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
  ws.on('message', receive);
  ws.once('close', disconnected);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const initial = await request({ kind: 'open', target: { sessionId, taskId, tabId, pageId, revision },
      ...(scope.observing === true && { observing: true }) }, { signal });
    updateFrames(initial.frames);
  } catch (error) {
    abort();
    throw error;
  }
  const page = new CoreTransport({
    targetId: pageId, transport, close,
    pendingJavaScriptDialog: () => dialog,
    async resetConnection() {
      // Reset only this binding. The extension must recheck the task and page.
      const result = await request({ kind: 'reset' });
      updateFrames(result.frames);
    }
  });
  page.isClosed = () => !!closed;
  page.observed = signal => request({ kind: 'observed' }, { signal });
  page.approve = (label, signal) => request({ kind: 'approval', label }, { signal, timeoutMs: 60000 });
  page.present = (visual, signal) => request({ kind: 'visual', visual }, { signal });
  return page;
}
