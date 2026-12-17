import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isTransientUpdateError, retryUpdateRequest, updateHttpError, UpdateNetworkError } from './update-network';

const REQUEST_IDLE_MS = 30_000;
const MAX_REDIRECTS = 10;
const REDIRECT_CACHE_MS = 60_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const JOB_NAME = /^[a-f0-9]{64}$/;
const ACTIVE_NAME = /^\.active-([1-9]\d*)-[a-zA-Z0-9]{6}$/;

export type UpdateFetch = (url: string, options: RequestInit) => Promise<Response>;
export type DownloadActivity = { percent?: number; retryInMs?: number };

interface ByteRange {
  start: number;
  end: number;
}

interface TransferOptions {
  headers: Headers;
  range?: ByteRange;
  size?: number;
  onProgress?: (done: number, total: number) => void;
}

interface PartialState {
  total: number | null;
  etag?: string;
}

interface CachedRedirect {
  url: URL;
  expiresAt: number;
}

export interface DownloadChecksum {
  algorithm: 'sha512' | 'sha256';
  value: string;
}

function cacheKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function processIsActive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ESRCH') return false;
    if ((error as NodeJS.ErrnoException)?.code === 'EPERM') return true;
    throw error;
  }
}

function asByteCount(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const size = Number(value);
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}

function strongEtag(value: unknown): string | undefined {
  return typeof value === 'string' && /^"[^"\r\n]*"$/.test(value) ? value : undefined;
}

function contentRange(response: Response): (ByteRange & { total: number }) | undefined {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
  if (!match) return undefined;
  const start = asByteCount(match[1]);
  const end = asByteCount(match[2]);
  const total = asByteCount(match[3]);
  return start === undefined || end === undefined || total === undefined || start > end || end >= total
    ? undefined
    : { start, end, total };
}

async function partialState(path: string): Promise<PartialState | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!value || typeof value !== 'object') return null;
    const { total, etag } = value as Partial<PartialState>;
    if (total === null || (typeof total === 'number' && Number.isSafeInteger(total) && total > 0)) {
      return { total, etag: strongEtag(etag) };
    }
    return null;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

async function fileSize(path: string): Promise<number> {
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error('更新缓存路径无效');
    return info.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
    throw error;
  }
}

async function writeState(path: string, state: PartialState): Promise<void> {
  const temp = `${path}.tmp`;
  await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
  await rename(temp, path);
}

export async function verifiedFile(path: string, checksum: DownloadChecksum, signal: AbortSignal): Promise<boolean> {
  const digest = createHash(checksum.algorithm);
  for await (const chunk of createReadStream(path, { signal })) digest.update(chunk);
  return digest.digest(checksum.algorithm === 'sha512' ? 'base64' : 'hex') === checksum.value;
}

async function fetchUpdateResponse(fetch: UpdateFetch, url: URL, headers: Headers, signal: AbortSignal): Promise<Response> {
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('更新文件仅允许使用 HTTPS 下载');
  try {
    return await fetch(url.href, { headers, signal, redirect: 'manual', credentials: 'omit' });
  } catch (error) {
    signal.throwIfAborted();
    if (isTransientUpdateError(error)) throw new UpdateNetworkError('无法连接更新下载服务器');
    throw error;
  }
}

function withoutCredentials(headers: Headers): Headers {
  const next = new Headers(headers);
  next.delete('authorization');
  next.delete('proxy-authorization');
  next.delete('cookie');
  return next;
}

async function openUpdateResponse(
  fetch: UpdateFetch, redirects: Map<string, CachedRedirect>, from: URL, headers: Headers, signal: AbortSignal,
): Promise<Response> {
  // GitHub 附件会跳转到短期地址。仅本次下载复用，过期后重新请求发布地址。
  const cached = redirects.get(from.href);
  if (cached && cached.expiresAt > Date.now()) {
    const response = await fetchUpdateResponse(fetch, cached.url, withoutCredentials(headers), signal);
    if (![401, 403, 404, 410].includes(response.status) && !REDIRECTS.has(response.status)) return response;
    redirects.delete(from.href);
    await response.body?.cancel().catch(() => undefined);
  }
  let url = from;
  let nextHeaders = headers;
  for (let count = 0; count <= MAX_REDIRECTS; count++) {
    const response = await fetchUpdateResponse(fetch, url, nextHeaders, signal);
    if (count > 0 && response.ok) redirects.set(from.href, { url, expiresAt: Date.now() + REDIRECT_CACHE_MS });
    if (!REDIRECTS.has(response.status)) return response;
    await response.body?.cancel().catch(() => undefined);
    const location = response.headers.get('location');
    if (!location) throw new Error('更新服务器的跳转地址无效');
    const destination = new URL(location, url);
    if (destination.origin !== url.origin) nextHeaders = withoutCredentials(nextHeaders);
    url = destination;
  }
  throw new Error('更新文件跳转次数过多');
}

export class UpdateTransfer {
  private readonly directory: string;
  private readonly redirects = new Map<string, CachedRedirect>();
  private activeDirectory: string | null = null;

  constructor(
    private readonly root: string,
    identity: string,
    private readonly fetch: UpdateFetch,
    private readonly signal: AbortSignal,
    private readonly onActivity: (activity: DownloadActivity) => void,
  ) {
    this.directory = join(root, cacheKey(identity));
  }

  async prepare(): Promise<boolean> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    this.activeDirectory = await mkdtemp(join(this.root, `.active-${process.pid}-`));
    try {
      const entries = await readdir(this.root, { withFileTypes: true });
      // 先声明占用再检查其它进程。异常退出留下的记录按 PID 回收。
      for (const entry of entries) {
        const path = join(this.root, entry.name);
        const owner = ACTIVE_NAME.exec(entry.name);
        if (!entry.isDirectory() || !owner || path === this.activeDirectory) continue;
        if (processIsActive(Number(owner[1]))) throw new Error('另一个应用实例正在下载更新');
        await rm(path, { recursive: true, force: true });
      }
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      // 只保留当前更新的数据，避免版本切换后不断积累旧包。
      for (const entry of entries) {
        const path = join(this.root, entry.name);
        if (entry.isDirectory() && JOB_NAME.test(entry.name) && path !== this.directory) {
          await rm(path, { recursive: true, force: true });
        }
      }
      for (const name of await readdir(this.directory)) {
        if (name.startsWith('installer-') && name.endsWith('.part') && await fileSize(join(this.directory, name)) > 0) {
          return true;
        }
      }
      return false;
    } catch (error) {
      await this.release().catch(() => undefined);
      throw error;
    }
  }

  async release(): Promise<void> {
    if (this.activeDirectory === null) return;
    await rm(this.activeDirectory, { recursive: true, force: true });
    this.activeDirectory = null;
  }

  clear(): Promise<void> {
    return rm(this.directory, { recursive: true, force: true });
  }

  async installer(url: URL, destination: string, checksum: DownloadChecksum, options: TransferOptions): Promise<string> {
    const path = await this.download(url, options, `installer-${cacheKey(checksum.value)}`);
    this.signal.throwIfAborted();
    await copyFile(path, destination, constants.COPYFILE_FICLONE);
    if (!(await verifiedFile(destination, checksum, this.signal))) {
      await this.discard(path);
      throw new Error('更新包校验失败，请重新下载');
    }
    this.signal.throwIfAborted();
    return destination;
  }

  range(url: URL, headers: Headers, range: ByteRange): Promise<string> {
    return this.download(url, { headers, range }, `range-${cacheKey(`${url.href}\n${range.start}-${range.end}`)}`);
  }

  private async discard(path: string): Promise<void> {
    await rm(path, { force: true });
    await rm(`${path}.json`, { force: true });
  }

  private async download(url: URL, options: TransferOptions, name: string): Promise<string> {
    const path = join(this.directory, `${name}.part`);
    await retryUpdateRequest(
      () => this.transfer(url, path, options),
      this.signal,
      retryInMs => this.onActivity({ retryInMs }),
    );
    return path;
  }

  private async transfer(url: URL, path: string, options: TransferOptions): Promise<void> {
    this.onActivity({ retryInMs: undefined });
    const { range, size, onProgress } = options;
    const metadata = `${path}.json`;
    let saved = await partialState(metadata);
    let offset = saved ? await fileSize(path) : 0;
    const length = range ? range.end - range.start + 1 : size ?? saved?.total ?? undefined;
    if ((length !== undefined && offset > length) || (size !== undefined && saved?.total != null && size !== saved.total)) {
      await this.discard(path);
      saved = null;
      offset = 0;
    }
    if (offset > 0 && offset === length) {
      onProgress?.(offset, length);
      return;
    }
    const start = (range?.start ?? 0) + offset;
    const headers = new Headers(options.headers);
    headers.set('accept-encoding', 'identity');
    if (range || offset > 0) {
      headers.set('range', `bytes=${start}-${range?.end ?? ''}`);
      if (offset > 0 && saved?.etag) headers.set('if-range', saved.etag);
    } else {
      headers.delete('range');
      headers.delete('if-range');
    }

    const request = new AbortController();
    const abort = () => request.abort(this.signal.reason);
    this.signal.addEventListener('abort', abort, { once: true });
    if (this.signal.aborted) abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resetTimeout = () => {
      clearTimeout(timer);
      timer = setTimeout(() => request.abort(new UpdateNetworkError('更新下载长时间未收到数据')), REQUEST_IDLE_MS);
    };
    resetTimeout();
    let response: Response | undefined;
    try {
      response = await openUpdateResponse(this.fetch, this.redirects, url, headers, request.signal);
      if (response.status === 416 && offset > 0) {
        await this.discard(path);
        throw new UpdateNetworkError('更新分段已变化，重新获取');
      }
      if (response.status !== 200 && response.status !== 206) throw updateHttpError(response);
      const encoding = response.headers.get('content-encoding');
      if (encoding && encoding.toLowerCase() !== 'identity') throw new Error('更新文件返回了不支持的内容编码');
      const etag = strongEtag(response.headers.get('etag'));
      let total: number | undefined;
      let expectedLength: number | undefined;
      if (response.status === 206) {
        const extent = contentRange(response);
        if (!extent || extent.start !== start || extent.end !== (range?.end ?? extent.total - 1)) {
          throw new Error('服务器返回了无效的更新字节范围');
        }
        if (size !== undefined && extent.total !== size) throw new Error('更新包大小与发布清单不一致');
        if (offset > 0 && ((saved?.total != null && saved.total !== extent.total) || (saved?.etag && etag && saved.etag !== etag))) {
          await this.discard(path);
          throw new UpdateNetworkError('更新文件已变化，重新获取');
        }
        total = extent.total;
        expectedLength = range ? range.end - range.start + 1 : total;
      } else {
        if (range) {
          if (offset > 0) await this.discard(path);
          throw new Error('更新服务器没有返回所需的更新区段');
        }
        // If-Range 不匹配或服务器忽略 Range 时，按完整响应覆盖旧分段。
        offset = 0;
        const contentLength = asByteCount(response.headers.get('content-length'));
        if (size !== undefined && contentLength !== undefined && contentLength !== size) {
          throw new Error('更新包大小与发布清单不一致');
        }
        total = size ?? contentLength;
        expectedLength = total;
      }
      if (!response.body) throw new UpdateNetworkError('更新服务器没有返回文件内容');

      const file = await open(path, offset > 0 ? 'a' : 'w', 0o600);
      try {
        await writeState(metadata, { total: total ?? null, etag: etag ?? (offset > 0 ? saved?.etag : undefined) });
        const reader = response.body.getReader();
        let received = offset;
        try {
          if (expectedLength && onProgress) onProgress(received, expectedLength);
          for (;;) {
            resetTimeout();
            const { value, done } = await reader.read().catch(error => {
              request.signal.throwIfAborted();
              throw new UpdateNetworkError(error instanceof Error ? `更新连接已中断（${error.name}）` : '更新连接已中断');
            });
            if (done) break;
            received += value.length;
            if (expectedLength !== undefined && received > expectedLength) {
              throw new Error('下载内容超出更新清单中的文件范围');
            }
            await file.writeFile(value);
            if (expectedLength && onProgress) onProgress(received, expectedLength);
          }
          if (received === 0 || (expectedLength !== undefined && received !== expectedLength)) {
            throw new UpdateNetworkError('更新文件没有下载完整');
          }
          if (total === undefined) await writeState(metadata, { total: received, etag });
        } finally {
          reader.releaseLock();
        }
      } finally {
        await file.close();
      }
    } finally {
      clearTimeout(timer);
      request.abort();
      this.signal.removeEventListener('abort', abort);
      await response?.body?.cancel().catch(() => undefined);
    }
  }
}
