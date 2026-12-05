import { SyncFileMissing, type ExchangeEntry, type ExchangeIO, type ExchangeReader, type WriteAt } from './exchange-io.js';
import { VaultFileChanged, VaultPathOccupied } from './protocol.js';

const CHUNK_SIZE = 256 * 1024;
const REQUEST_TIMEOUT = 45_000;
const CLEANUP_TIMEOUT = 3_000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const UPLOAD_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function normalizeRelayEndpoint(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); }
  catch { throw new Error('请输入有效的网络同步地址'); }
  if (url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
    throw new Error('网络同步地址应只包含协议、主机和路径');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))) {
    throw new Error('网络同步需要 HTTPS 地址');
  }
  return url.href.replace(/\/+$/, '');
}

function isEntry(value: unknown): value is ExchangeEntry {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<ExchangeEntry>;
  return typeof item.name === 'string' && item.name.length > 0 && !/[\\/\u0000]/.test(item.name)
    && (item.kind === 'file' || item.kind === 'directory') && typeof item.stamp === 'string'
    && item.stamp.length > 0 && item.stamp.length <= 256 && typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size >= 0;
}

function inBounds(offset: number, length: number, size: number): boolean {
  return Number.isSafeInteger(offset) && Number.isSafeInteger(length) && offset >= 0 && length >= 0 && offset <= size && length <= size - offset;
}

async function readChunk(response: Response, length: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new VaultFileChanged();
  const bytes = new Uint8Array(length);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > length - offset) {
        await reader.cancel();
        throw new VaultFileChanged();
      }
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== length) throw new VaultFileChanged();
  return bytes;
}

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  params?: Record<string, string>;
  expected?: string | null;
  bytes?: Uint8Array;
  timeout?: number;
  ignoreCancellation?: boolean;
};

/** 每个请求只读写定长数据块，以兼容不支持流式请求体的 WebView。 */
export class HttpExchangeIO implements ExchangeIO {
  private readonly endpoint: string;
  private readonly token: string;
  private readonly signal?: AbortSignal;

  constructor(endpoint: string, token: string, { signal }: { signal?: AbortSignal } = {}) {
    this.endpoint = normalizeRelayEndpoint(endpoint);
    this.token = token.trim();
    this.signal = signal;
    if (!/^[!-~]{32,4096}$/.test(this.token)) throw new Error('网络同步访问令牌无效');
  }

  async list(path: string): Promise<ExchangeEntry[]> {
    const { entries } = await this.readJson('list', { params: { path } });
    if (!Array.isArray(entries) || !entries.every(isEntry)) throw new Error('同步服务返回的目录列表无效');
    return entries;
  }

  async stat(path: string): Promise<ExchangeEntry | null> {
    const { entry } = await this.readJson('stat', { params: { path } });
    if (entry !== null && !isEntry(entry)) throw new Error('同步服务返回的文件信息无效');
    return entry;
  }

  async open(path: string, expected?: string): Promise<ExchangeReader> {
    const entry = await this.stat(path);
    if (!entry) throw new SyncFileMissing('同步文件不存在');
    if (entry.kind !== 'file') throw new VaultPathOccupied('同步文件位置已有目录');
    if (expected !== undefined && expected !== entry.stamp) throw new VaultFileChanged();
    const { size, stamp } = entry;
    const read = async (offset: number, length: number): Promise<Uint8Array> => {
      if (!inBounds(offset, length, size) || length > CHUNK_SIZE) throw new Error('同步读取范围无效');
      if (length === 0) return new Uint8Array();
      const params = { path, stamp, offset: String(offset), length: String(length) };
      return this.request('read', { params }, (response) => readChunk(response, length));
    };
    return { size, read, close: async () => {}, async *stream(start = 0) {
      if (!inBounds(start, 0, size)) throw new Error('同步读取范围无效');
      for (let offset = start; offset < size; offset += CHUNK_SIZE) yield await read(offset, Math.min(size - offset, CHUNK_SIZE));
    } };
  }

  async write(path: string, fill: (write: WriteAt) => Promise<void>, expected?: string | null): Promise<void> {
    const { uploadId } = await this.readJson('upload', { method: 'POST', params: { path }, expected });
    if (typeof uploadId !== 'string' || !UPLOAD_ID.test(uploadId)) throw new Error('同步服务返回的上传编号无效');
    const target = `upload/${uploadId}`;
    let size = 0;
    const write: WriteAt = async (bytes, offset) => {
      if (!inBounds(offset, bytes.length, Number.MAX_SAFE_INTEGER) || offset > size) throw new Error('同步写入范围无效');
      for (let start = 0; start < bytes.length; start += CHUNK_SIZE) {
        await this.request(target, { method: 'PUT', params: { offset: String(offset + start) }, bytes: bytes.subarray(start, start + CHUNK_SIZE) });
      }
      size = Math.max(size, offset + bytes.length);
    };
    try {
      await fill(write);
      await this.request(target, { method: 'POST', params: { length: String(size) } });
    } catch (failure) {
      await this.request(target, { method: 'DELETE', timeout: CLEANUP_TIMEOUT, ignoreCancellation: true }).catch(() => undefined);
      throw failure;
    }
  }

  remove(path: string, expected?: string): Promise<void> {
    return this.request('object', { method: 'DELETE', params: { path }, expected });
  }

  private async readJson(action: string, options: RequestOptions): Promise<Record<string, unknown>> {
    return this.request(action, options, async (response) => {
      const value: unknown = await response.json();
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('同步服务返回了无效数据');
      return value as Record<string, unknown>;
    });
  }

  private request(action: string, options: RequestOptions): Promise<void>;
  private request<T>(action: string, options: RequestOptions, receive: (response: Response) => Promise<T>): Promise<T>;
  private async request<T>(action: string, options: RequestOptions, receive?: (response: Response) => Promise<T>): Promise<T | void> {
    const signal = options.ignoreCancellation ? undefined : this.signal;
    if (signal?.aborted) throw new Error('网络同步已中止');
    const url = new URL(`${this.endpoint}/v1/${action}`);
    for (const [key, value] of Object.entries(options.params ?? {})) url.searchParams.set(key, value);
    const headers = new Headers({ Authorization: `Bearer ${this.token}` });
    if (options.expected !== undefined) headers.set('X-Code-Reader-Expected', options.expected ?? 'missing');
    if (options.bytes) headers.set('Content-Type', 'application/octet-stream');
    const abort = new AbortController();
    const cancel = () => abort.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(() => abort.abort(), options.timeout ?? REQUEST_TIMEOUT);
    try {
      let response: Response;
      try {
        response = await fetch(url, { method: options.method ?? 'GET', headers, credentials: 'omit', cache: 'no-store',
          redirect: 'error', signal: abort.signal, body: options.bytes && new Uint8Array(options.bytes).buffer });
      } catch {
        throw new Error('无法连接同步服务');
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 401 || response.status === 403) throw new Error('同步服务访问令牌无效或已失效');
        if (response.status === 404) throw new SyncFileMissing('同步文件不存在');
        if (response.status === 409) throw new VaultPathOccupied('同步位置已有同名内容');
        if (response.status === 412) throw new VaultFileChanged();
        throw new Error(`同步服务暂时无法完成请求（HTTP ${response.status}）`);
      }
      if (receive) return await receive(response);
      void response.body?.cancel().catch(() => undefined);
    } catch (failure) {
      if (signal?.aborted) throw new Error('网络同步已中止');
      if (abort.signal.aborted) throw new Error('连接同步服务超时');
      throw failure;
    } finally {
      signal?.removeEventListener('abort', cancel);
      clearTimeout(timeout);
    }
  }
}
