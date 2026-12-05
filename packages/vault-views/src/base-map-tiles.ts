export interface BaseMapResource {
  url: string;
  data: ArrayBuffer;
  cacheControl?: string;
  expires?: string;
}

export type BaseMapFetch = (url: string, signal: AbortSignal) => Promise<BaseMapResource>;

export function mapResourceUrl(value: string, base?: string): string {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('底图地址必须使用 HTTPS');
  return url.href.replace(/%7B/giu, '{').replace(/%7D/giu, '}');
}

export function mapSources(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).flatMap((entry) => {
    if (typeof entry !== 'string' || !entry.trim()) return [];
    try { return [mapResourceUrl(entry.trim())]; }
    catch { return []; }
  });
}

export const isTileTemplate = (value: string): boolean =>
  value.includes('{x}') && value.includes('{z}') && /\{(?:-)?y\}/u.test(value);

export function mapRequestLifetime(signals: readonly AbortSignal[], timeout?: number) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  for (const signal of signals) {
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  }
  const timer = timeout === undefined ? undefined : window.setTimeout(cancel, timeout);
  return {
    signal: controller.signal,
    release() {
      window.clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener('abort', cancel);
    },
  };
}

export const fetchBaseMapResource: BaseMapFetch = async (url, signal) => {
  const request = mapRequestLifetime([signal], 15_000);
  try { return await readBaseMapResource(url, request.signal); }
  finally { request.release(); }
};

async function readBaseMapResource(url: string, signal: AbortSignal): Promise<BaseMapResource> {
  const response = await fetch(url, {
    signal, credentials: 'omit', referrerPolicy: 'no-referrer',
  });
  if (!response.ok || !response.body) throw new Error('无法读取在线底图资源');
  const maximum = 8 * 1024 * 1024;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maximum) throw new Error('地图资源超过大小限制');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const data = new ArrayBuffer(length);
  const bytes = new Uint8Array(data);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return { url: response.url, data, cacheControl: response.headers.get('cache-control') ?? undefined,
    expires: response.headers.get('expires') ?? undefined };
}
