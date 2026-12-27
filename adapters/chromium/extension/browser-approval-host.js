// This page is bundled with Mori and is never a task tab. A token returned to
// an MCP client can only request the review, never answer it.
export function createBrowserApprovals(api) {
  const pending = new Map();
  api.runtime?.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== 'mori_browser_approval' || sender.id !== api.runtime.id) return;
    const item = pending.get(message.nonce);
    if (!item || !sender.tab || sender.url !== item.url || sender.frameId !== 0) return;
    item.window.then(win => {
      if (pending.get(message.nonce) !== item || sender.tab.windowId !== win.id ||
          sender.tab.id !== win.tabs?.[0]?.id) return reply(null);
      if (message.choice === undefined) {
        item.document = sender.documentId;
        return reply(item.display);
      }
      if (!item.document || item.document !== sender.documentId || typeof message.choice !== 'boolean') return reply(null);
      reply({ received: true });
      item.finish(message.choice);
    }).catch(() => reply(null));
    return true;
  });
  api.windows?.onRemoved.addListener(windowId => {
    for (const item of pending.values()) if (item.windowId === windowId) item.finish(false);
  });

  return async function request(port, id, page, label) {
    if (port.approval || typeof label !== 'string' || !label.trim()) return { approved: false };
    const nonce = crypto.randomUUID();
    const url = api.runtime.getURL('browser-approval.html#' + nonce);
    const choice = Promise.withResolvers();
    const item = {
      id, url, display: { origin: new URL(page.url).origin, label: label.slice(0, 300) },
      finish: value => { if (pending.delete(nonce)) choice.resolve(value); }
    };
    pending.set(nonce, item);
    port.approval = item;
    const timer = setTimeout(() => item.finish(false), 55000);
    try {
      item.window = api.windows.create({ type: 'popup', focused: true, width: 480, height: 460, url });
      const win = await item.window;
      item.windowId = win.id;
      return { approved: await choice.promise };
    } finally {
      clearTimeout(timer);
      pending.delete(nonce);
      port.approval = undefined;
      if (item.windowId !== undefined) await api.windows.remove(item.windowId).catch(() => {});
    }
  };
}
