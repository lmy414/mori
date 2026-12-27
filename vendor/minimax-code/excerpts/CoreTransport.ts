class CoreTransport implements BrowserTransport {
  readonly sessionId: string;
  readonly downloadDirectory?: string;

  constructor(
    private readonly page: HeadlessChromePage,
    downloadDirectory?: string,
  ) {
    this.sessionId = page.targetId;
    this.downloadDirectory = downloadDirectory;
  }

  start(): Promise<void> {
    return Promise.resolve();
  }

  send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    options?: BrowserTransportCommandOptions,
  ): Promise<T> {
    return this.page.transport.send<T>(method, params, sessionId, options);
  }

  evaluate<T = unknown>(expression: string, options?: BrowserEvaluateOptions): Promise<T> {
    return this.page.transport.evaluate<T>(expression, options);
  }

  evaluateInAllFrames<T = unknown>(
    expression: string,
    options?: BrowserEvaluateOptions,
  ): Promise<readonly T[]> {
    return this.page.transport.evaluateInAllFrames
      ? this.page.transport.evaluateInAllFrames<T>(expression, options)
      : this.page.transport.evaluate<T>(expression, options).then((value) => [value]);
  }

  listAttachedFrames(): readonly BrowserAttachedFrame[] {
    return this.page.transport.listAttachedFrames?.() ?? [];
  }

  pendingJavaScriptDialog(): Record<string, unknown> | undefined {
    return this.page.pendingJavaScriptDialog();
  }

  onEvent(listener: BrowserTransportEventListener): () => void {
    return this.page.transport.onEvent(listener);
  }

  waitForEvent(
    method: string,
    timeoutMs = 5_000,
    options?: Pick<BrowserTransportCommandOptions, 'signal'>,
  ): Promise<unknown> {
    return new Promise((resolve) => {
      let done = false;
      const unsubscribe = this.onEvent((event: BrowserTransportEvent) => {
        if (event.method !== method) return;
        finish(event.params);
      });
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      const finish = (value: unknown): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
        unsubscribe();
        resolve(value);
      };
      const onAbort = (): void => finish(undefined);
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      if (options?.signal?.aborted) onAbort();
    });
  }

  stopLoading(): Promise<void> {
    return this.page.transport.stopLoading();
  }

  resetConnection(): Promise<void> {
    return this.page.resetConnection();
  }

  close(): Promise<void> {
    return this.page.close();
  }
}
