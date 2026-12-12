/**
 * 带超时的 fetch。
 *
 * 裸 fetch 没有超时：对端不响应又不关连接时，await 会一直挂着，
 * 既不报错也不走重连，进程看着正常实际卡死。
 * 长驻进程里所有对外请求都必须有上限。
 */

export interface FetchOpts extends RequestInit {
  /** 超时毫秒。默认 15 秒。 */
  timeoutMs?: number;
  /** 失败重试次数（不含首次）。只对网络层错误与超时重试，HTTP 4xx/5xx 不重试。 */
  retries?: number;
}

/** 允许重试的错误：超时、连接层失败。HTTP 错误码不算。 */
class RetryableError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'RetryableError';
  }
}

function isRetryable(e: unknown): boolean {
  if (e instanceof RetryableError) return true;
  const name = (e as Error)?.name;
  return name === 'AbortError' || name === 'TimeoutError' || name === 'TypeError';
}

/**
 * 发起带超时的请求。
 *
 * 超时会抛 `RetryableError`，调用方可据此决定是否走重连。
 */
export async function fetchWithTimeout(url: string, opts: FetchOpts = {}): Promise<Response> {
  const { timeoutMs = 15_000, retries = 0, ...init } = opts;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      // 指数退避，封顶 4 秒。这几次重试是为了吸掉瞬时抖动，
      // 真正的长时间断线由上层重连逻辑处理，不在这里死等。
      const wait = Math.min(4000, 500 * 2 ** (attempt - 1));
      await new Promise((r) => setTimeout(r, wait));
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: ctrl.signal });
      return res;
    } catch (e) {
      lastErr = e;
      const name = (e as Error)?.name;
      const timedOut = name === 'AbortError';
      const err = new RetryableError(
        timedOut ? `${timeoutMs}ms 内无响应` : `${name ?? '请求失败'}: ${(e as Error).message}`
      );
      lastErr = err;
      if (!isRetryable(err) || attempt === retries) throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
