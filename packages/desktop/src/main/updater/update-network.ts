import { setTimeout as delay } from 'node:timers/promises';

const MAX_ATTEMPTS = 4;
const MAX_RETRY_DELAY_MS = 60_000;

export class UpdateNetworkError extends Error {
  constructor(message: string, readonly retryAfterMs = 0) {
    super(message);
    this.name = 'UpdateNetworkError';
  }
}

export function isTransientUpdateError(error: unknown): boolean {
  if (error instanceof UpdateNetworkError) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError') return true;
  const { statusCode, code } = error as Error & { statusCode?: number; code?: string };
  return statusCode === 408 || statusCode === 429 ||
    (typeof statusCode === 'number' && statusCode >= 500 && statusCode < 600) ||
    /ECONNRESET|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED|CONNECTION_(?:RESET|CLOSED|TIMED_OUT|REFUSED)|TIMED_OUT|NAME_NOT_RESOLVED|HTTP2_PROTOCOL_ERROR)|request has been aborted by the server|request timed out/i.test(
      `${code ?? ''} ${error.message}`,
    );
}

export async function retryUpdateRequest<T>(
  request: () => Promise<T>,
  signal?: AbortSignal,
  onRetry?: (waitMs: number) => void,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await request();
    } catch (error) {
      signal?.throwIfAborted();
      const retryAfter = error instanceof UpdateNetworkError ? error.retryAfterMs : 0;
      if (attempt >= MAX_ATTEMPTS || retryAfter > MAX_RETRY_DELAY_MS || !isTransientUpdateError(error)) throw error;
      const wait = Math.max(1000 * (2 ** (attempt - 1)), retryAfter);
      onRetry?.(wait);
      await delay(wait, undefined, { signal });
    }
  }
}

export function updateHttpError(response: Response): Error {
  const status = response.status;
  if (status === 408 || status === 429 || (status >= 500 && status < 600)) {
    const raw = response.headers.get('retry-after')?.trim() ?? '';
    const retryAfter = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
    return new UpdateNetworkError(
      `更新服务器暂不可用（HTTP ${status}）`,
      Number.isFinite(retryAfter) ? Math.max(0, retryAfter) : 0,
    );
  }
  return new Error(`更新请求失败（HTTP ${status}）`);
}
