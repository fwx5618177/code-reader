import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  isWebsiteSiteId, parseSiteAccessPassword, parseSiteHostTarget, parseSitePublisherName, SITE_PUBLISHER_TOKEN_PREFIX, sitePublicUrl,
  WEBSITE_REVISION_CHANGED, type SiteAccessPassword, type SiteAccessStatus, type SiteHostTarget,
  type SitePublicationRevision, type SitePublisher, type SitePublisherGrant, type SiteRouteMode,
  type SiteHostCredentials, type SiteHostingAccount, type SiteHostingAccountReceipt, type SiteHostingAccountSites,
} from '../../shared/site-host-target';

const RESPONSE_LIMIT = 8 * 1024;
const CONTROL_TIMEOUT = 30_000;
const UPLOAD_TIMEOUT = 5 * 60_000;
const ABORT_TIMEOUT = 3_000;
const MIB = 1024 ** 2;
const MAX_FILES = 4096;
const MAX_FILE_SIZE = 256 * MIB;
const MAX_RELEASE_SIZE = 1024 * MIB;
const TOO_LARGE = '网站超出服务器允许的发布大小，请缩小发布范围后重试。';
const PASSWORD_PROTECTION_UNAVAILABLE = '服务器未确认密码保护。请升级网站服务后重新发布。';
const SITE_SCOPE_ERROR = '当前发布令牌无权执行此操作。请检查站点标识或使用所有者令牌。';
const PUBLISHER_REVISION_UNAVAILABLE = '协作者发布版本不可用，请确认站点已上线且服务器支持协作者。';
const MAX_PUBLISHERS = 32;
const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

export interface HostedWebsiteFile {
  path: string;
  size: number;
}

export interface HostedWebsiteStage {
  files: readonly HostedWebsiteFile[];
  signal: AbortSignal;
  verify(): Promise<void>;
  withFile(file: HostedWebsiteFile, send: (stream: Readable) => Promise<void>): Promise<void>;
}

interface RequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  status: number;
  timeout?: number;
  signal?: AbortSignal;
  body?: Buffer | Readable;
  size?: number;
  committing?: boolean;
  errors?: Partial<Record<number, string>>;
  responseLimit?: number;
}

class UserRequestError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

function statusError(status: number, errors?: RequestOptions['errors']): UserRequestError {
  const specific = errors?.[status];
  if (specific) return new UserRequestError(specific, status);
  if (status === 401) return new UserRequestError('网站发布令牌无效，请检查令牌后重试。', status);
  if (status === 403) return new UserRequestError(SITE_SCOPE_ERROR, status);
  if (status === 409) return new UserRequestError('发布与服务器状态冲突，请检查站点后重试。', status);
  if (status === 413) return new UserRequestError(TOO_LARGE, status);
  if (status >= 300 && status < 400) return new UserRequestError('网站服务返回了重定向，请检查服务源地址。', status);
  return new UserRequestError('网站服务没有接受本次请求，请检查服务地址和运行状态。', status);
}

async function readResponse(response: IncomingMessage, { status, errors, responseLimit = RESPONSE_LIMIT }: RequestOptions): Promise<Buffer> {
  if (response.statusCode !== status) throw statusError(response.statusCode ?? 0, errors);
  const buffers: Buffer[] = [];
  let length = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    length += chunk.byteLength;
    if (length > responseLimit) throw new UserRequestError('网站服务的回执过大。');
    buffers.push(chunk);
  }
  return Buffer.concat(buffers, length);
}

async function sendRequest(target: SiteHostCredentials, path: string, options: RequestOptions): Promise<Buffer> {
  if (options.signal?.aborted) throw new Error('网站发布已中止。');
  const timeout = AbortSignal.timeout(options.timeout ?? CONTROL_TIMEOUT);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const endpoint = new URL(path, target.origin);
  const isHttps = endpoint.protocol === 'https:';
  // 固定本机 HTTP 的解析结果，避免 localhost 被系统 DNS 或 hosts 设为其他地址。
  const fixedLoopback = !isHttps && endpoint.hostname === 'localhost';
  const headers: Record<string, string | number> = { Authorization: `Bearer ${target.token}` };
  if (options.body instanceof Buffer) headers['Content-Type'] = 'application/json';
  if (options.body instanceof Readable) headers['Content-Type'] = 'application/octet-stream';
  if (options.size !== undefined) headers['Content-Length'] = options.size;
  if (fixedLoopback) headers.Host = endpoint.host;

  const request = (isHttps ? httpsRequest : httpRequest)(endpoint, {
    method: options.method, headers, signal, agent: false, maxHeaderSize: 8192,
    ...(isHttps && { rejectUnauthorized: true }),
    ...(fixedLoopback && { hostname: '127.0.0.1' }),
  });
  const response = new Promise<Buffer>((resolve, reject) => {
    request.once('error', reject);
    request.once('response', (incoming) => {
      void readResponse(incoming, options).then(resolve, (error) => {
        reject(error);
        incoming.destroy();
      });
    });
  });
  const idle = new UserRequestError('连接网站服务超时，请稍后重试。');
  request.setTimeout(CONTROL_TIMEOUT, () => request.destroy(idle));
  try {
    if (options.body instanceof Readable) {
      const [result] = await Promise.all([response, pipeline(options.body, request, { signal })]);
      return result;
    }
    request.end(options.body);
    return await response;
  } catch (error) {
    request.destroy();
    if (error instanceof UserRequestError && error !== idle) throw error;
    if (options.committing) throw new Error('服务器未确认发布结果，请打开站点核对后再试。');
    if (options.signal?.aborted) throw new Error('网站发布已中止。');
    if (timeout.aborted || error === idle) throw idle;
    throw new Error('无法连接网站服务，请检查连接和证书后重试。');
  }
}

function manifestFor(files: readonly HostedWebsiteFile[], initialPassword?: SiteAccessPassword,
                     expectedRevisionId?: string | null, routeMode?: SiteRouteMode): Buffer {
  if (files.length > MAX_FILES) throw new Error(TOO_LARGE);
  let total = 0;
  const declarations = files.map(({ path, size }) => {
    // 这里只构造路由，文件类型、范围和读入版本仍由暂存任务验证。
    if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)?$/u.test(path) || path.trim() !== path) {
      throw new Error('网站文件路径无效。');
    }
    total += size;
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_SIZE || total > MAX_RELEASE_SIZE) throw new Error(TOO_LARGE);
    return { path, size };
  });
  const manifest = Buffer.from(JSON.stringify({ files: declarations, initialPassword, expectedRevisionId, routeMode }));
  if (manifest.length > MIB) throw new Error(TOO_LARGE);
  return manifest;
}

function readRelease(receipt: Buffer): { id: string; passwordProtected: boolean } {
  try {
    const result = JSON.parse(receipt.toString('utf8')) as { releaseId?: unknown; access?: unknown } | null;
    const id = result?.releaseId;
    if (typeof id === 'string' && id.length === 36 && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id)) {
      return { id, passwordProtected: result?.access === 'password' };
    }
  } catch { /* 用固定错误报告无效回执。 */ }
  throw new Error('网站服务返回的发布回执无效。');
}

async function requirePasswordProtection(target: SiteHostTarget, signal: AbortSignal): Promise<void> {
  const result = await sendRequest(target, '/api/v1/capabilities', {
    method: 'GET', status: 200, signal,
    errors: { 404: PASSWORD_PROTECTION_UNAVAILABLE, 405: PASSWORD_PROTECTION_UNAVAILABLE, 501: PASSWORD_PROTECTION_UNAVAILABLE },
  });
  try {
    const capability = JSON.parse(result.toString('utf8')) as { passwordProtectedSites?: unknown } | null;
    if (capability?.passwordProtectedSites === 1) return;
  } catch { /* 老版本或代理的非 JSON 响应无法确认支持。 */ }
  throw new Error(PASSWORD_PROTECTION_UNAVAILABLE);
}

function isVersionId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && UUID_V4.test(value);
}

export function parseExpectedWebsiteRevision(input: unknown): string | null | undefined {
  if (input === undefined || input === null || isVersionId(input)) return input;
  throw new Error('预览的发布版本无效，请重新预览发布范围。');
}

function isWebsiteRouteMode(input: unknown): input is SiteRouteMode {
  return input === 'legacy' || input === 'portable';
}

export function parseWebsiteRouteMode(input: unknown): SiteRouteMode | undefined {
  if (input === undefined || isWebsiteRouteMode(input)) return input;
  throw new Error('网站路由模式无效，请重新预览发布范围。');
}

function publisherToken(token: string): boolean {
  return token.startsWith(SITE_PUBLISHER_TOKEN_PREFIX);
}

export async function publishHostedWebsite(input: SiteHostTarget, stage: HostedWebsiteStage, initialPassword?: SiteAccessPassword,
                                           expectedRevisionId?: string | null, routeMode?: SiteRouteMode): Promise<string> {
  const target = parseSiteHostTarget(input);
  const { signal } = stage;
  const credential = initialPassword === undefined ? undefined : parseSiteAccessPassword(initialPassword, target.token);
  const revision = parseExpectedWebsiteRevision(expectedRevisionId);
  if (publisherToken(target.token) && credential) throw new Error(SITE_SCOPE_ERROR);
  if (publisherToken(target.token) && !revision) throw new Error(PUBLISHER_REVISION_UNAVAILABLE);
  const manifest = manifestFor(stage.files, credential, revision, parseWebsiteRouteMode(routeMode));
  const errors = revision === undefined ? undefined : { 409: WEBSITE_REVISION_CHANGED };
  const releases = `/api/v1/sites/${target.site}/releases`;
  await stage.verify();
  if (credential) {
    // 老服务器忽略未知清单字段，必须先验证支持，再发送访客密码和站点文件。
    await requirePasswordProtection(target, signal);
    await stage.verify();
  }
  const receipt = await sendRequest(target, releases, { method: 'POST', status: 201, signal, body: manifest, size: manifest.length, errors });
  const accepted = readRelease(receipt);
  const release = `${releases}/${accepted.id}`;
  let committed = false;
  try {
    if (credential && !accepted.passwordProtected) throw new Error(PASSWORD_PROTECTION_UNAVAILABLE);
    for (const file of stage.files) {
      const path = `${release}/files/${file.path.split('/').map(encodeURIComponent).join('/')}`;
      await stage.withFile(file, async (body) => {
        await sendRequest(target, path, { method: 'PUT', status: 204, signal, body, size: file.size, timeout: UPLOAD_TIMEOUT });
      });
    }
    await stage.verify();
    await sendRequest(target, `${release}/commit`, { method: 'POST', status: 204, signal, committing: true, errors });
    committed = true;
    return sitePublicUrl(target);
  } finally {
    if (!committed) {
      await sendRequest(target, release, { method: 'DELETE', status: 204, timeout: ABORT_TIMEOUT }).catch(() => undefined);
    }
  }
}

export async function unpublishHostedWebsite(input: SiteHostTarget, signal?: AbortSignal): Promise<void> {
  const target = parseSiteHostTarget(input);
  await sendRequest(target, `/api/v1/sites/${target.site}`, {
    method: 'DELETE', status: 204, signal,
    errors: { 503: '服务器未确认下线结果，请检查站点后重试。' },
  });
}

function canonicalPasswordId(id: unknown): string | undefined {
  if (typeof id !== 'string' || id.length !== 36 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)) return undefined;
  return id.toLowerCase();
}

function readAccessStatus(receipt: Buffer): SiteAccessStatus {
  const invalid = '网站服务返回的访问设置无效。';
  let parsed: unknown;
  try { parsed = JSON.parse(receipt.toString('utf8')); } catch { throw new Error(invalid); }
  if (!parsed || typeof parsed !== 'object') throw new Error(invalid);
  const { mode, passwords } = parsed as Record<string, unknown>;
  if ((mode !== 'public' && mode !== 'password') || !Array.isArray(passwords) || passwords.length > 12 ||
      (mode === 'public' ? passwords.length !== 0 : passwords.length === 0)) throw new Error(invalid);
  const ids = new Set<string>();
  const safePasswords = passwords.map((item: unknown) => {
    if (!item || typeof item !== 'object') throw new Error(invalid);
    const { id, name } = item as Record<string, unknown>;
    const key = canonicalPasswordId(id);
    if (!key || ids.has(key) || typeof name !== 'string' || !name || name.trim() !== name || name.length > 64 ||
        /[\u0000-\u001f\u007f]/u.test(name)) throw new Error(invalid);
    ids.add(key);
    return { id: key, name };
  });
  return { mode, passwords: safePasswords };
}

async function requestAccess(input: SiteHostTarget, suffix: string, options: Omit<RequestOptions, 'status'>): Promise<SiteAccessStatus> {
  const target = parseSiteHostTarget(input);
  const path = `/api/v1/sites/${target.site}/access${suffix}`;
  const receipt = await sendRequest(target, path, {
    ...options, status: 200,
    errors: {
      404: '站点尚未发布，或服务器不支持访问设置。',
      503: '服务器未确认访问设置，请稍后重新读取。',
      ...options.errors,
    },
  });
  return readAccessStatus(receipt);
}

export function getHostedWebsiteAccess(target: SiteHostTarget, signal?: AbortSignal): Promise<SiteAccessStatus> {
  return requestAccess(target, '', { method: 'GET', signal });
}

export async function addHostedWebsitePassword(target: SiteHostTarget, input: unknown, signal?: AbortSignal): Promise<SiteAccessStatus> {
  const body = Buffer.from(JSON.stringify(parseSiteAccessPassword(input, target.token)));
  return requestAccess(target, '/passwords', { method: 'POST', signal, body, size: body.length });
}

export async function removeHostedWebsitePassword(target: SiteHostTarget, input: unknown, signal?: AbortSignal): Promise<SiteAccessStatus> {
  const id = canonicalPasswordId(input);
  if (!id) throw new Error('密码标识无效。');
  return requestAccess(target, `/passwords/${id}`, {
    method: 'DELETE', signal, errors: { 409: '至少保留一条访问密码。若要移除最后一条，请将网站改为公开。' },
  });
}

export function makeHostedWebsitePublic(target: SiteHostTarget, signal?: AbortSignal): Promise<SiteAccessStatus> {
  return requestAccess(target, '', { method: 'DELETE', signal });
}

function readJsonRecord(bytes: Buffer, invalid: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { throw new Error(invalid); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(invalid);
  return value as Record<string, unknown>;
}

const INVALID_PUBLISHERS = '网站协作者回执无效。';

function readPublisher(value: unknown): SitePublisher {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(INVALID_PUBLISHERS);
  const { id, name } = value as Record<string, unknown>;
  if (!isVersionId(id) || typeof name !== 'string' || name.trim() !== name || !name.length || name.length > 64 ||
      /[\u0000-\u001f\u007f]/u.test(name)) throw new Error(INVALID_PUBLISHERS);
  return { id, name };
}

function readPublishers(bytes: Buffer): SitePublisher[] {
  const { publishers } = readJsonRecord(bytes, INVALID_PUBLISHERS);
  if (!Array.isArray(publishers) || publishers.length > MAX_PUBLISHERS) throw new Error(INVALID_PUBLISHERS);
  const entries = publishers.map(readPublisher);
  if (new Set(entries.map(({ id }) => id)).size !== entries.length) throw new Error(INVALID_PUBLISHERS);
  return entries;
}

async function requestPublishers(input: SiteHostTarget, suffix: string, options: RequestOptions): Promise<Buffer> {
  const target = parseSiteHostTarget(input);
  if (publisherToken(target.token)) throw new Error(SITE_SCOPE_ERROR);
  return sendRequest(target, `/api/v1/sites/${target.site}/publishers${suffix}`, {
    ...options, responseLimit: 16 * 1024,
    errors: {
      404: '站点尚未发布，或服务器不支持发布协作者。',
      503: '服务器未确认协作者设置，请稍后重新读取。',
      ...options.errors,
    },
  });
}

export async function getHostedWebsitePublishers(target: SiteHostTarget, signal?: AbortSignal): Promise<SitePublisher[]> {
  return readPublishers(await requestPublishers(target, '', { method: 'GET', status: 200, signal }));
}

export async function addHostedWebsitePublisher(target: SiteHostTarget, input: unknown, signal?: AbortSignal): Promise<SitePublisherGrant> {
  const body = Buffer.from(JSON.stringify({ name: parseSitePublisherName(input) }));
  const bytes = await requestPublishers(target, '', {
    method: 'POST', status: 201, signal, body, size: body.length,
    errors: { 409: '发布协作者名称已被使用，或协作者数量已达到上限。' },
  });
  const { publisher, token } = readJsonRecord(bytes, INVALID_PUBLISHERS);
  if (typeof token !== 'string' || token.length !== SITE_PUBLISHER_TOKEN_PREFIX.length + 43 || !/^crpub_[A-Za-z0-9_-]{43}$/u.test(token)) {
    throw new Error(INVALID_PUBLISHERS);
  }
  return { publisher: readPublisher(publisher), token };
}

export async function removeHostedWebsitePublisher(target: SiteHostTarget, id: unknown, signal?: AbortSignal): Promise<SitePublisher[]> {
  if (!isVersionId(id)) throw new Error('发布协作者标识无效。');
  return readPublishers(await requestPublishers(target, `/${id}`, { method: 'DELETE', status: 200, signal }));
}

const HOST_ACCOUNTS_PATH = '/api/v1/hosting/accounts';
const ACCOUNT_REPLY_INVALID = '网站托管账号回执无效。';
const HOST_ACCOUNT_ERRORS = { 403: '当前令牌没有此托管账号操作权限。', 404: '托管服务器不支持此账号操作，或账号已不存在。',
  409: '已有同名托管账号。' };

function readHostingAccount(value: unknown): SiteHostingAccount {
  if (!value || typeof value !== 'object' || !('enabled' in value) || typeof value.enabled !== 'boolean') throw new Error(ACCOUNT_REPLY_INVALID);
  return { ...readPublisher(value), enabled: value.enabled };
}

export async function getHostedWebsiteAccountSites(credentials: SiteHostCredentials, signal?: AbortSignal): Promise<SiteHostingAccountSites> {
  const response = await sendRequest(credentials, '/api/v1/hosting/sites', {
    method: 'GET', status: 200, signal, errors: HOST_ACCOUNT_ERRORS,
  });
  const { account, sites } = readJsonRecord(response, ACCOUNT_REPLY_INVALID);
  if (!Array.isArray(sites) || sites.length > 64 || !sites.every(isWebsiteSiteId) || new Set(sites).size !== sites.length) {
    throw new Error(ACCOUNT_REPLY_INVALID);
  }
  return { account: readHostingAccount(account), sites };
}

export async function getHostedWebsiteAccounts(credentials: SiteHostCredentials, signal?: AbortSignal): Promise<SiteHostingAccount[]> {
  const response = await sendRequest(credentials, HOST_ACCOUNTS_PATH, {
    method: 'GET', status: 200, signal, errors: HOST_ACCOUNT_ERRORS, responseLimit: 32 * 1024,
  });
  const { accounts } = readJsonRecord(response, ACCOUNT_REPLY_INVALID);
  if (!Array.isArray(accounts) || accounts.length > 64) throw new Error(ACCOUNT_REPLY_INVALID);
  const entries = accounts.map(readHostingAccount);
  if (new Set(entries.map(({ id }) => id)).size !== entries.length) throw new Error(ACCOUNT_REPLY_INVALID);
  return entries;
}

export async function changeHostedWebsiteAccount(credentials: SiteHostCredentials, input: unknown,
  signal?: AbortSignal): Promise<SiteHostingAccountReceipt> {
  if (!input || typeof input !== 'object') throw new Error('托管账号操作无效。');
  const { type, name, id } = input as Record<string, unknown>;
  let response: Buffer;
  if (type === 'create') {
    const body = Buffer.from(JSON.stringify({ name: parseSitePublisherName(name) }));
    response = await sendRequest(credentials, HOST_ACCOUNTS_PATH, { method: 'POST', status: 201, signal, body, size: body.length, errors: HOST_ACCOUNT_ERRORS });
  } else {
    if ((type !== 'rotate' && type !== 'revoke') || !isVersionId(id)) throw new Error('托管账号操作无效。');
    response = await sendRequest(credentials, `${HOST_ACCOUNTS_PATH}/${id}/token`, {
      method: type === 'rotate' ? 'POST' : 'DELETE', status: 200, signal, errors: HOST_ACCOUNT_ERRORS,
    });
  }
  const { account, token } = readJsonRecord(response, ACCOUNT_REPLY_INVALID);
  const entry = readHostingAccount(account);
  if (type !== 'create' && entry.id !== id) throw new Error(ACCOUNT_REPLY_INVALID);
  if (type === 'revoke') {
    if (entry.enabled || token !== undefined) throw new Error(ACCOUNT_REPLY_INVALID);
    return { account: entry };
  }
  if (!entry.enabled || typeof token !== 'string' || !/^cracct_[A-Za-z0-9_-]{43}$/u.test(token)) throw new Error(ACCOUNT_REPLY_INVALID);
  return { account: entry, token };
}

export async function getHostedWebsiteRevision(input: SiteHostTarget, signal?: AbortSignal): Promise<SitePublicationRevision | null> {
  const target = parseSiteHostTarget(input);
  const role = publisherToken(target.token) ? 'publisher' : 'owner';
  let bytes: Buffer;
  try {
    bytes = await sendRequest(target, `/api/v1/sites/${target.site}/revision`, {
      method: 'GET', status: 200, signal, responseLimit: MIB, errors: { 404: PUBLISHER_REVISION_UNAVAILABLE },
    });
  } catch (error) {
    if (role === 'owner' && error instanceof UserRequestError && error.status === 404) return null;
    throw error;
  }
  const invalid = '网站发布版本回执无效。';
  const values = readJsonRecord(bytes, invalid);
  const { pages, revisionId, routeMode } = values;
  if (values.role !== role || !Array.isArray(pages) || pages.length > MAX_FILES ||
      (!isVersionId(revisionId) && (revisionId !== null || role !== 'owner' || pages.length !== 0)) ||
      (routeMode !== undefined && !isWebsiteRouteMode(routeMode))) throw new Error(invalid);
  const paths = new Set<string>();
  const safePages = pages.map((path: unknown) => {
    if (typeof path !== 'string' || path.trim() !== path) throw new Error(invalid);
    const stem = /^pages\/([A-Za-z0-9_-]{1,128})\.html$/u.exec(path)?.[1];
    const folded = path.toLowerCase();
    if (!stem || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(stem) || paths.has(folded)) throw new Error(invalid);
    paths.add(folded);
    return path;
  });
  return { role, revisionId, pages: safePages, ...(routeMode === undefined ? {} : { routeMode }) };
}
