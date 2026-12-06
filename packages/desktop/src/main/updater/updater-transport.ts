import { EventEmitter } from 'node:events';
import { createReadStream } from 'node:fs';
import type { OutgoingHttpHeaders, RequestOptions } from 'node:http';
import { Readable } from 'node:stream';
import { net, session } from 'electron';
import type { AppUpdater, CancellationToken, ProgressInfo, UpdateInfo } from 'electron-updater';
import type { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor';
import { retryUpdateRequest } from './update-network';
import { UpdateTransfer, type DownloadActivity, type DownloadChecksum, type UpdateFetch } from './update-transfer';

interface ResumableUpdateOptions {
  updater: AppUpdater;
  update: UpdateInfo;
  token: CancellationToken;
  cacheDir: string;
  fetch: UpdateFetch;
  signal: AbortSignal;
  onActivity: (activity: DownloadActivity) => void;
}

// Electron 28 的 fetch 不会把手动重定向交给调用者。用原生请求获取
// Location，让下载器逐跳校验协议并清理跨域凭据。
export function createUpdateAssetFetch(updater?: AppUpdater): UpdateFetch {
  const updaterSession = session.fromPartition('electron-updater', { cache: false });
  return (url, options) => new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();
    const request = net.request({
      url,
      session: updaterSession,
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers: Object.fromEntries(new Headers(options.headers)),
    });
    const abort = () => {
      reject(options.signal?.reason);
      request.abort();
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    request.once('close', () => options.signal?.removeEventListener('abort', abort));
    request.on('error', reject);
    if (updater) request.on('login', (authInfo, callback) => updater.emit('login', authInfo, callback));
    request.once('redirect', (status, _method, location) => {
      resolve(new Response(null, { status, headers: { location } }));
      request.abort();
    });
    request.once('response', response => {
      try {
        const body = response.statusCode === 204 || response.statusCode === 304
          ? null
          : Readable.toWeb(response as unknown as Readable) as ReadableStream<Uint8Array>;
        resolve(new Response(body, { status: response.statusCode, headers: toHeaders(response.headers) }));
      } catch (error) {
        reject(error);
        request.abort();
      }
    });
    request.end();
  });
}

function toHeaders(raw: OutgoingHttpHeaders | readonly string[] | null | undefined): Headers {
  const headers = new Headers();
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) headers.append(raw[i], raw[i + 1]);
    return headers;
  }
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value !== undefined) {
      headers.set(key, String(value));
    }
  }
  return headers;
}

function checksumFor(sha512?: string | null, sha256?: string | null): DownloadChecksum | undefined {
  if (sha512) return { algorithm: 'sha512', value: sha512 };
  if (sha256) return { algorithm: 'sha256', value: sha256.toLowerCase() };
  return undefined;
}

function getSingleRange(options: RequestOptions): { url: URL; headers: Headers; start: number; end: number } | null {
  if (options.method && options.method !== 'GET') return null;
  const headers = toHeaders(options.headers);
  const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range') ?? '');
  if (!range || !options.hostname || !options.path?.startsWith('/')) return null;
  const start = Number(range[1]);
  const end = Number(range[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return null;
  const url = new URL(`${options.protocol ?? 'https:'}//${options.hostname}${options.port ? `:${options.port}` : ''}${options.path}`);
  return { url, headers, start, end };
}

// GitHub 更新源使用单区间请求。下载器只从这里读取已写完整的区段，
// 断线时继续写缓存，避免把同一段字节重复写入上游差分输出流。
class CachedRangeRequest extends EventEmitter {
  constructor(private readonly serve: () => Promise<void>) {
    super();
  }

  end(): void {
    void this.serve().catch((error: unknown) => this.emit('error', error));
  }
}

export async function downloadUpdateWithResume({
  updater, update, token, cacheDir, fetch, signal, onActivity,
}: ResumableUpdateOptions): Promise<unknown> {
  // electron-updater 6.8.9 会将这个实例传给平台安装器和差分下载器。
  // 只在下载期间替换传输方法，版本检查、完整性检查及签名验证仍由原安装器完成。
  const executor = (updater as AppUpdater & { httpExecutor?: ElectronHttpExecutor }).httpExecutor;
  if (!executor?.download || !executor.createRequest || !executor.downloadToBuffer) {
    throw new Error('当前更新器不支持可续传的下载接口');
  }
  const files = update.files ?? [];
  const identity = JSON.stringify({
    version: update.version,
    platform: process.platform,
    arch: process.arch,
    files: files.map(({ url, size, sha512 }) => ({ url, size, sha512 })),
    legacyHash: update.sha512,
  });
  const transfer = new UpdateTransfer(cacheDir, identity, fetch, signal, onActivity);
  const originalDownload = executor.download;
  const originalRequest = executor.createRequest;
  const originalBuffer = executor.downloadToBuffer;
  const originalDifferential = updater.disableDifferentialDownload;
  const handleProgress = (progress: ProgressInfo) => {
    if (Number.isFinite(progress.percent)) {
      onActivity({ percent: Math.max(0, Math.min(100, progress.percent)), retryInMs: undefined });
    }
  };

  try {
    const resumeInstaller = await transfer.prepare();
    signal.throwIfAborted();
    updater.disableDifferentialDownload = originalDifferential || resumeInstaller;
    updater.on('download-progress', handleProgress);
    executor.download = (url, destination, options) => {
      const checksum = checksumFor(options.sha512, options.sha2);
      if (!checksum) return originalDownload.call(executor, url, destination, options);
      const size = files.find(file => file.sha512 === options.sha512)?.size;
      return transfer.installer(url, destination, checksum, {
        headers: toHeaders(options.headers),
        size,
        onProgress: (done, total) => onActivity({ percent: (done / total) * 100, retryInMs: undefined }),
      });
    };
    executor.downloadToBuffer = (url, options) => retryUpdateRequest(
      () => originalBuffer.call(executor, url, options),
      signal,
      retryInMs => onActivity({ retryInMs }),
    );
    executor.createRequest = (options: RequestOptions, callback) => {
      const range = getSingleRange(options);
      if (!range) return originalRequest.call(executor, options, callback);
      const request = new CachedRangeRequest(async () => {
        const file = await transfer.range(range.url, range.headers, range);
        signal.throwIfAborted();
        const size = range.end - range.start + 1;
        const stream = createReadStream(file, { signal });
        // 补齐差分下载器使用的响应字段，保持 Node 流的背压和错误传播。
        callback(Object.assign(stream, {
          statusCode: 206,
          headers: { 'accept-ranges': 'bytes', 'content-length': String(size) },
        }));
      });
      return request as unknown as ReturnType<ElectronHttpExecutor['createRequest']>;
    };

    const result = await updater.downloadUpdate(token);
    await transfer.clear().catch((error: unknown) => console.warn('[Updater] 清理已完成的下载缓存失败:', error));
    return result;
  } finally {
    executor.download = originalDownload;
    executor.createRequest = originalRequest;
    executor.downloadToBuffer = originalBuffer;
    updater.disableDifferentialDownload = originalDifferential;
    updater.removeListener('download-progress', handleProgress);
    await transfer.release().catch((error: unknown) => console.warn('[Updater] 释放下载缓存失败:', error));
  }
}
