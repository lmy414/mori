// Bound individual browser APIs, never the whole action. Racing a whole
// action would let its continuation issue writes after the queue moved on.
// Chrome cannot revoke an already-issued API call. Its late reply is ignored.
export function waitForBrowser(work, signal, label, ms = 12000) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(ms);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return new Promise((resolve, reject) => {
    const abort = () => reject(timeout.aborted
      ? Error(`ADAPTER_UNRESPONSIVE：${label} 等待超时。请检查页面弹窗或冻结状态，必要时在扩展中重新连接。已有操作可能已执行，请核对结果，禁止重放。`)
      : stop.reason);
    const settle = callback => value => {
      stop.removeEventListener('abort', abort);
      callback(value);
    };
    stop.addEventListener('abort', abort, { once: true });
    try { Promise.resolve(work()).then(settle(resolve), settle(reject)); }
    catch (error) { settle(reject)(error); }
  });
}
