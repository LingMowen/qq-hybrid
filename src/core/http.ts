/** 请求头和正文共用同一个截止时间；保持流式 Response。 */
export interface FetchOpts extends RequestInit {
  timeoutMs?: number;
  /** 只重试响应头返回前的网络失败；正文消费期间不重放请求。 */
  retries?: number;
}

class RetryableError extends Error {
  constructor(msg: string) { super(msg); this.name = 'RetryableError'; }
}

function isRetryable(e: unknown): boolean {
  return ['AbortError', 'TimeoutError', 'TypeError'].includes((e as Error)?.name);
}

export async function fetchWithTimeout(url: string, opts: FetchOpts = {}): Promise<Response> {
  const { timeoutMs = 15_000, retries = 0, signal: external, ...init } = opts;
  for (let attempt = 0; ; attempt++) {
    external?.throwIfAborted();
    if (attempt > 0) {
      await new Promise<void>((resolve, reject) => {
        const done = () => { external?.removeEventListener('abort', abort); resolve(); };
        const timer = setTimeout(done, Math.min(4000, 500 * 2 ** (attempt - 1)));
        const abort = () => { clearTimeout(timer); external?.removeEventListener('abort', abort); reject(external?.reason); };
        external?.addEventListener('abort', abort, { once: true });
      });
    }
    external?.throwIfAborted();
    const ctrl = new AbortController();
    const forwardAbort = () => ctrl.abort(external?.reason);
    external?.addEventListener('abort', forwardAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(new RetryableError(`${timeoutMs}ms 内无响应或正文未完成`)), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', forwardAbort);
    };
    try {
      const res = await fetch(url, { ...init, signal: ctrl.signal });
      if (!res.body) { cleanup(); return res; }
      const reader = res.body.getReader();
      let settled = false;
      let streamController!: ReadableStreamDefaultController<Uint8Array>;
      const finish = () => {
        if (settled) return;
        settled = true;
        ctrl.signal.removeEventListener('abort', abortBody);
        cleanup();
      };
      const abortBody = () => {
        if (settled) return;
        streamController.error(ctrl.signal.reason);
        finish();
        void reader.cancel(ctrl.signal.reason).catch(() => {});
      };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          ctrl.signal.addEventListener('abort', abortBody, { once: true });
          if (ctrl.signal.aborted) abortBody();
        },
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (settled) return;
            if (chunk.done) { finish(); controller.close(); }
            else controller.enqueue(chunk.value);
          } catch (e) {
            if (!settled) { finish(); controller.error(e); }
          }
        },
        cancel(reason) { finish(); return reader.cancel(reason); },
      });
      const response = new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
      // Response 构造器不接收这些只读元数据，显式保留 fetch 的结果。
      for (const key of ['url', 'redirected', 'type'] as const) {
        Object.defineProperty(response, key, { value: res[key], configurable: true });
      }
      return response;
    } catch (e) {
      cleanup();
      if (external?.aborted) throw external.reason;
      const timedOut = ctrl.signal.aborted;
      if (!timedOut && !isRetryable(e)) throw e;
      const err = timedOut ? ctrl.signal.reason : new RetryableError(`${(e as Error)?.name ?? '请求失败'}: ${(e as Error)?.message}`);
      if (attempt >= retries) throw err;
    }
  }
}
