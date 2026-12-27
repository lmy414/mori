// Private Browser Core page provider. Called only by the current authenticated
// host socket after its ready message. Never accept commands from a page or an action.
import { createBrowserApprovals } from './browser-approval-host.js';

const commands = new Set([
  'Accessibility.enable', 'Accessibility.getFullAXTree',
  'DOM.enable', 'DOM.describeNode', 'DOM.getAttributes', 'DOM.getBoxModel', 'DOM.getContentQuads',
  'DOM.getDocument', 'DOM.getFrameOwner', 'DOM.getNodeForLocation', 'DOM.getOuterHTML',
  'DOM.pushNodesByBackendIdsToFrontend', 'DOM.querySelector', 'DOM.querySelectorAll', 'DOM.resolveNode',
  'DOM.scrollIntoViewIfNeeded', 'DOMSnapshot.captureSnapshot', 'DOMSnapshot.enable',
  'Input.dispatchKeyEvent', 'Input.dispatchMouseEvent', 'Input.insertText',
  'Network.enable', 'Page.enable', 'Page.getFrameTree', 'Page.getLayoutMetrics', 'Page.getNavigationHistory',
  'Page.handleJavaScriptDialog', 'Page.navigate', 'Page.navigateToHistoryEntry', 'Page.reload', 'Page.stopLoading',
  'Runtime.enable', 'Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.getProperties',
  'Runtime.releaseObject', 'Runtime.releaseObjectGroup', 'Runtime.terminateExecution'
]);
const events = new Set([
  'Page.javascriptDialogOpening', 'Page.javascriptDialogClosed', 'Page.frameDetached', 'Page.frameNavigated',
  'Page.frameRequestedNavigation', 'Page.frameStartedLoading', 'Page.frameStoppedLoading',
  'Page.navigatedWithinDocument', 'Page.domContentEventFired', 'Page.loadEventFired',
  'DOM.documentUpdated', 'DOM.childNodeCountUpdated', 'DOM.childNodeRemoved',
  'Runtime.executionContextCreated', 'Runtime.executionContextDestroyed', 'Runtime.executionContextsCleared',
  'Network.loadingFailed', 'Network.loadingFinished'
]);
const error = code => Object.assign(Error(code), { code });
const web = value => {
  const url = URL.parse(value);
  return url && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
};

// The extension never forwards request bodies, cookies, authentication headers or console logs.
function eventParams(method, params) {
  if (method === 'Network.requestWillBeSent' || method === 'Network.responseReceived') {
    const { requestId, loaderId, frameId, type, timestamp, request, response } = params;
    return {
      requestId, loaderId, frameId, type, timestamp,
      ...(request && { request: { url: request.url, method: request.method } }),
      ...(response && { response: { url: response.url, status: response.status, mimeType: response.mimeType } })
    };
  }
  if (method === 'DOM.attributeModified' || method === 'DOM.attributeRemoved' ||
      method === 'DOM.characterDataModified' || method === 'DOM.childNodeInserted') {
    return { nodeId: params.nodeId, parentNodeId: params.parentNodeId, name: params.name };
  }
  return events.has(method) ? params : undefined;
}

export function createPageTransport({ api, lookup, attach, isPaused, taskTabs, overlay, settingsStore }) {
  const approve = createBrowserApprovals(api);
  const pages = new Map();
  const channels = new Map();
  const emit = (port, fields) => {
    if (port.socket.readyState === 1) port.socket.send(JSON.stringify({ type: 'core', channel: port.channel, ...fields }));
  };
  const debuggee = (port, sessionId) => ({ tabId: port.target.tabId, ...(sessionId && { sessionId }) });
  const attachFrames = (port, sessionId) => api.debugger.sendCommand(debuggee(port, sessionId), 'Target.setAutoAttach', {
    autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
    filter: [{ type: 'iframe' }, { exclude: true }]
  });

  function release(port, code) {
    if (channels.get(port.channel) !== port) return;
    channels.delete(port.channel);
    pages.delete(port.target.tabId);
    port.approval?.finish(false);
    port.visual?.controller.abort();
    port.visual?.end.resolve({ stateChangeVerified: false });
    port.pending.clear();
    port.frames.clear();
    if (code) emit(port, { kind: 'closed', code });
    if (port.attached) {
      // The shared debugger remains owned by Mori. Only stop this provider's child subscriptions.
      void api.debugger.sendCommand(debuggee(port), 'Target.setAutoAttach',
        { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
    }
  }

  function ensureLive(port, id) {
    if (channels.get(port.channel) !== port || !port.pending.has(id) || port.socket.readyState !== 1) throw error('ABORTED');
    if (isPaused()) throw error('BROWSER_USER_TAKEOVER');
    taskTabs.guard(port.target, { identity: '', tabId: port.target.tabId, observing: port.observing });
  }

  async function guard(port, id) {
    ensureLive(port, id);
    const page = await lookup(port.target);
    ensureLive(port, id);
    const { sessionId, taskId, tabId, pageId, revision } = port.target;
    if (!page || page.id !== pageId || page.tabId !== tabId || page.revision !== revision ||
        !web(page.url) || page.task?.sessionId !== sessionId || page.task?.taskId !== taskId) {
      throw error('TAB_NOT_CONTROLLED');
    }
    if (page.task.paused || page.task.takenOver || (page.task.reobserve && !port.observing)) throw error('BROWSER_USER_TAKEOVER');
    return page;
  }

  async function enable(port, id) {
    await guard(port, id);
    // Attach through Mori's existing controller so a user detach still pauses the browser.
    await attach(port.target.tabId);
    await guard(port, id);
    port.attached = true;
    await attachFrames(port);
    ensureLive(port, id);
    return { frames: [...port.frames.values()] };
  }

  async function present(port, id, visual) {
    if (visual.phase === 'end') {
      const current = port.visual;
      if (!current) return;
      current.end.resolve({ stateChangeVerified: visual.verified });
      return current.done;
    }
    if (port.visual) throw error('PRESENTATION_BUSY');
    const { action, x, y, dx, dy, double } = visual;
    if (!['click', 'fill', 'type', 'check', 'select', 'hover', 'press', 'wait', 'wheel'].includes(action)) {
      throw error('INVALID_VISUAL');
    }
    const point = Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined;
    const args = { action, x, y, dx, dy, double, sessionId: port.target.sessionId, taskId: port.target.taskId };
    const settings = await settingsStore.read();
    ensureLive(port, id);
    const current = { controller: new AbortController(), end: Promise.withResolvers() };
    port.visual = current;
    const started = Promise.withResolvers();
    const { tabId } = port.target;
    current.done = overlay.run(tabId, args, settings, () => taskTabs.duringAction(tabId, args, () => {
      started.resolve();
      return current.end.promise;
    }), current.controller.signal, true, point).catch(cause => started.reject(cause)).finally(() => {
      if (port.visual === current) port.visual = null;
    });
    return started.promise;
  }

  async function handle(socket, data) {
    const { channel, id, kind, method, params, sessionId } = data;
    if (typeof channel !== 'string' || !channel) return;
    let port = channels.get(channel);
    if (port && port.socket !== socket) return;
    if (kind === 'close') { if (port) release(port); return; }
    if (!id || typeof id !== 'string') return;
    if (kind === 'cancel') {
      if (port?.approval?.id === id) port.approval.finish(false);
      port?.pending.delete(id);
      return;
    }
    if (kind === 'open') {
      const target = data.target;
      if (port || !Number.isSafeInteger(target?.tabId) || pages.has(target.tabId) || !target.sessionId ||
          !target.taskId || !target.pageId || !Number.isSafeInteger(target.revision)) {
        emit({ socket, channel }, { id, error: { code: 'TAB_NOT_CONTROLLED', message: 'Invalid or busy task page.' } });
        return;
      }
      port = { socket, channel, target, observing: data.observing === true, frames: new Map(), pending: new Set() };
      pages.set(target.tabId, port);
      channels.set(channel, port);
    }
    if (!port || port.pending.has(id)) return;
    port.pending.add(id);
    let dispatched = false;
    try {
      let result;
      if (port.observing && (kind === 'approval' || kind === 'visual' ||
          (kind === 'command' && /^(?:Input\.|Page\.(?:navigate|reload|handleJavaScriptDialog))/.test(method)))) {
        throw error('BROWSER_USER_TAKEOVER');
      }
      if (kind === 'observed' && port.observing) {
        await guard(port, id);
        await taskTabs.observed(port.target.tabId);
        port.observing = false;
        await guard(port, id);
      } else if (kind === 'open' || kind === 'reset') {
        result = await enable(port, id);
      } else if (kind === 'approval') {
        const page = await guard(port, id);
        result = await approve(port, id, page, data.label);
        await guard(port, id);
      } else if (kind === 'visual') {
        if (data.visual?.phase !== 'end') await guard(port, id);
        result = await present(port, id, data.visual);
      } else {
        if (kind !== 'command' || !commands.has(method) || (method === 'Page.navigate' && !web(params?.url))) {
          throw error('UNSUPPORTED_COMMAND');
        }
        await guard(port, id);
        if (sessionId !== undefined && !port.frames.has(sessionId)) throw error('INVALID_FRAME');
        ensureLive(port, id);
        dispatched = true;
        // Send once. A lost response never authorizes a retry of input or navigation.
        result = await api.debugger.sendCommand(debuggee(port, sessionId), method, params ?? {});
      }
      if (port.pending.has(id)) emit(port, { id, result });
    } catch (cause) {
      const code = cause.code || (/TASK_PAUSED|PAGE_TAKEN_OVER|TASK_RESUMED/.test(cause.message)
        ? 'BROWSER_USER_TAKEOVER' : dispatched ? 'BROWSER_OP_FAILED' : 'BROWSER_CONTROL_DISABLED');
      if (port.pending.has(id)) emit(port, { id, error: {
        code, message: code, stage: dispatched ? 'after_dispatch' : 'before_dispatch'
      } });
      if (kind === 'open') release(port);
      else if (code === 'BROWSER_USER_TAKEOVER' || code === 'BROWSER_CONTROL_DISABLED' || code === 'TAB_NOT_CONTROLLED') {
        release(port, code);
      }
    } finally {
      port.pending.delete(id);
    }
  }

  api.debugger.onEvent.addListener((source, method, params = {}) => {
    const port = pages.get(source.tabId);
    if (!port?.attached || isPaused() || (source.sessionId && !port.frames.has(source.sessionId))) return;
    if (method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo } = params;
      if (targetInfo?.type !== 'iframe' || !sessionId || !targetInfo.targetId) return;
      port.frames.set(sessionId, {
        sessionId, frameId: targetInfo.targetId, parentSessionId: source.sessionId, url: targetInfo.url
      });
      void attachFrames(port, sessionId).catch(() => {
        if (port.frames.has(sessionId)) release(port, 'BROWSER_SESSION_POISONED');
      });
    } else if (method === 'Target.detachedFromTarget') {
      if (!port.frames.delete(params.sessionId)) return;
      for (const frame of port.frames.values()) {
        if (frame.parentSessionId && !port.frames.has(frame.parentSessionId)) port.frames.delete(frame.sessionId);
      }
    }
    const targetEvent = method === 'Target.attachedToTarget' || method === 'Target.detachedFromTarget';
    const scoped = targetEvent ? { sessionId: params.sessionId } : eventParams(method, params);
    if (!scoped) return;
    emit(port, {
      kind: 'event', event: { sessionId: source.sessionId, method, params: scoped },
      ...(targetEvent && { frames: [...port.frames.values()] })
    });
  });
  api.debugger.onDetach.addListener(({ tabId }) => {
    const port = pages.get(tabId);
    if (port) release(port, 'BROWSER_SESSION_POISONED');
  });
  api.tabs.onRemoved.addListener(tabId => {
    const port = pages.get(tabId);
    if (port) release(port, 'BROWSER_SESSION_POISONED');
  });

  return {
    handle,
    disconnect(socket) {
      for (const port of channels.values()) if (port.socket === socket) release(port);
    },
    takeover(scope) {
      for (const port of channels.values()) {
        if (!scope || (port.target.sessionId === scope.sessionId && port.target.taskId === (scope.taskId || 'default'))) {
          release(port, 'BROWSER_USER_TAKEOVER');
        }
      }
    }
  };
}
