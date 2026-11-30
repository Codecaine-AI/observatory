interface BoundedPollingOptions<Result, Context> {
  intervalMs: number;
  timeoutMs: number;
  timeoutMessage: string;
  beforeRead: () => Context;
  read: (signal: AbortSignal) => Promise<Result>;
  onSuccess: (result: Result) => void;
  onError: (cause: unknown, context: Context) => void;
}

/** Start a read now, then poll without overlapping reads. Returns effect cleanup. */
export function startBoundedPolling<Result, Context>({
  intervalMs,
  timeoutMs,
  timeoutMessage,
  beforeRead,
  read,
  onSuccess,
  onError,
}: BoundedPollingOptions<Result, Context>): () => void {
  let pending: AbortController | null = null;

  async function refresh() {
    if (pending) return;
    const controller = new AbortController();
    pending = controller;
    const timeout = setTimeout(() => controller.abort(new Error(timeoutMessage)), timeoutMs);
    const context = beforeRead();
    try {
      const result = await read(controller.signal);
      controller.signal.throwIfAborted();
      onSuccess(result);
    } catch (cause) {
      if (pending === controller) onError(controller.signal.reason ?? cause, context);
    } finally {
      clearTimeout(timeout);
      pending = null;
    }
  }

  void refresh();
  const interval = window.setInterval(refresh, intervalMs);
  return () => {
    window.clearInterval(interval);
    const controller = pending;
    // A deadline still owns its read. Effect cleanup gives up ownership before aborting.
    pending = null;
    controller?.abort();
  };
}
