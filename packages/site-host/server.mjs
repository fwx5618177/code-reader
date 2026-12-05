import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { LoginChecks, MAX_ACCESS_BODY, passwordInput, signInPage, validPassword, VisitorSessions } from './access.mjs';
import { isPublisherToken, publisherName } from './publishers.mjs';
import { isAccountActor, isAccountToken } from './accounts.mjs';
import { contentType, HostError, isReleaseId, isRouteMode, isSite, isSiteFile, MAX_MANIFEST_BYTES, parseManifest, SiteStorage } from './storage.mjs';

const TOKEN = /^[A-Za-z0-9_-]{32,256}$/u;
const CSP = "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self'; media-src 'self'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";
const SIGN_IN_CSP = CSP.replace("form-action 'none'", "form-action 'self'");
const API = '/api/v1/sites/';
const CAPABILITIES = '/api/v1/capabilities';
const ACCOUNTS = '/api/v1/hosting/accounts';
const ACCOUNT_SITES = '/api/v1/hosting/sites';
const PUBLIC = '/sites/';
const SITE_CAPABILITIES = { passwordProtectedSites: 1 };

function tokenIsValid(token) {
  return typeof token === 'string' && TOKEN.test(token) && token.trim() === token;
}

function digest(token) {
  return createHash('sha256').update(token).digest();
}

function send(response, status, value) {
  response.statusCode = status;
  if (value === undefined) {
    response.end();
    return;
  }
  const body = JSON.stringify(value);
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Content-Length', Buffer.byteLength(body));
  response.end(body);
}

function decimal(value) {
  if (typeof value !== 'string' || !/^\d{1,16}$/u.test(value) || value.trim() !== value) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

function requestLength(request) {
  const size = decimal(request.headers['content-length']);
  if (request.headers['transfer-encoding'] || size === undefined) throw new HostError(411, 'Content-Length is required');
  return size;
}

function requireEmptyBody(request) {
  if (request.headers['transfer-encoding'] || (request.headers['content-length'] !== undefined && requestLength(request) !== 0)) {
    throw new HostError(400, 'Unexpected request body');
  }
}

function expectContentType(request, type) {
  if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== type) throw new HostError(415, 'Unexpected content type');
}

async function readText(request, limit) {
  if ((decimal(request.headers['content-length']) ?? 0) > limit) throw new HostError(413, 'Request body too large');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) throw new HostError(413, 'Request body too large');
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
  } catch {
    throw new HostError(400, 'Invalid request body');
  }
}

async function readJson(request, limit) {
  expectContentType(request, 'application/json');
  const text = await readText(request, limit);
  try {
    return JSON.parse(text);
  } catch {
    throw new HostError(400, 'Invalid JSON');
  }
}

function adminPassword(value, tokenHash) {
  const input = passwordInput(value);
  if (!input || isPublisherToken(input.password) || isAccountToken(input.password) || timingSafeEqual(tokenHash, digest(input.password))) {
    throw new HostError(400, 'Invalid site password input');
  }
  return input;
}

async function manageAccess(request, response, store, [site, , action, id, ...extra], tokenHash, actor) {
  if (action === undefined) {
    if (request.method === 'GET') return send(response, 200, await store.siteAccess(site, actor));
    if (request.method === 'DELETE') {
      requireEmptyBody(request);
      return send(response, 200, await store.makePublic(site, actor));
    }
  }
  if (action === 'passwords' && extra.length === 0) {
    if (request.method === 'POST' && id === undefined) {
      const input = adminPassword(await readJson(request, MAX_ACCESS_BODY), tokenHash);
      return send(response, 200, await store.addPassword(site, input, actor));
    }
    if (request.method === 'DELETE' && isReleaseId(id)) {
      requireEmptyBody(request);
      return send(response, 200, await store.removePassword(site, id, actor));
    }
  }
  throw new HostError(404, 'Not found');
}

async function managePublishers(request, response, store, [site, , id, ...extra], actor) {
  if (id === undefined) {
    if (request.method === 'GET') return send(response, 200, await store.listPublishers(site, actor));
    if (request.method === 'POST') {
      const name = publisherName((await readJson(request, MAX_ACCESS_BODY))?.name);
      if (!name) throw new HostError(400, 'Invalid publisher name');
      return send(response, 201, await store.addPublisher(site, name, actor));
    }
  }
  if (extra.length === 0 && request.method === 'DELETE' && isReleaseId(id)) {
    requireEmptyBody(request);
    return send(response, 200, await store.removePublisher(site, id, actor));
  }
  throw new HostError(404, 'Not found');
}

async function manageHosting(request, response, store, path, actor) {
  if (path === ACCOUNT_SITES && request.method === 'GET') {
    if (!isAccountActor(actor)) throw new HostError(403, 'Site hosting account required');
    return send(response, 200, await store.accountSites(actor));
  }
  if (actor !== null) throw new HostError(403, 'Site host administrator required');
  if (path === ACCOUNTS) {
    if (request.method === 'GET') return send(response, 200, await store.listAccounts());
    if (request.method === 'POST') {
      const name = publisherName((await readJson(request, MAX_ACCESS_BODY))?.name);
      if (!name) throw new HostError(400, 'Invalid account name');
      return send(response, 201, await store.addAccount(name));
    }
  }
  const [id, action, ...extra] = path.slice(ACCOUNTS.length + 1).split('/');
  if (isReleaseId(id) && action === 'token' && extra.length === 0 && ['POST', 'DELETE'].includes(request.method)) {
    requireEmptyBody(request);
    return send(response, 200, await store.changeAccountToken(id, request.method === 'POST'));
  }
  throw new HostError(404, 'Not found');
}

async function manage(request, response, store, parts, tokenHash, actor) {
  const [site, releases, id, operation] = parts;
  if (!isSite(site)) throw new HostError(404, 'Not found');
  if (request.method === 'GET' && releases === 'revision' && parts.length === 2) {
    return send(response, 200, await store.siteRevision(site, actor));
  }
  const scopedPublisher = actor !== null && !isAccountActor(actor);
  if (scopedPublisher && releases !== 'releases') throw new HostError(403, 'Publisher cannot manage this resource');
  if (releases === 'access') return manageAccess(request, response, store, parts, tokenHash, actor);
  if (releases === 'publishers') return managePublishers(request, response, store, parts, actor);
  if (request.method === 'DELETE' && parts.length === 1) {
    requireEmptyBody(request);
    await store.unpublish(site, actor);
    return send(response, 204);
  }
  if (releases !== 'releases') throw new HostError(404, 'Not found');
  if (request.method === 'POST' && parts.length === 2) {
    // 先检查站点授权，再读取清单。存储层仍会在创建版本时核对授权。
    store.authorizeActor(site, actor);
    const value = await readJson(request, MAX_MANIFEST_BYTES);
    const manifest = parseManifest(value);
    const { expectedRevisionId, routeMode } = value;
    if (expectedRevisionId !== undefined && expectedRevisionId !== null && !isReleaseId(expectedRevisionId)) {
      throw new HostError(400, 'Invalid reviewed site revision');
    }
    if (routeMode !== undefined && !isRouteMode(routeMode)) throw new HostError(400, 'Invalid site route mode');
    if (scopedPublisher && value.initialPassword !== undefined) throw new HostError(403, 'Publisher cannot change site access');
    const initialPassword = value.initialPassword === undefined ? undefined : adminPassword(value.initialPassword, tokenHash);
    const releaseId = await store.begin(site, manifest, { actor, initialPassword, expectedRevisionId, routeMode });
    return send(response, 201, initialPassword ? { releaseId, access: 'password' } : { releaseId });
  }
  if (!isReleaseId(id)) throw new HostError(404, 'Not found');
  if (request.method === 'DELETE' && parts.length === 3) {
    requireEmptyBody(request);
    await store.abort(site, id, actor);
    return send(response, 204);
  }
  if (request.method === 'POST' && operation === 'commit' && parts.length === 4) {
    requireEmptyBody(request);
    await store.commit(site, id, actor);
    return send(response, 204);
  }
  const file = parts.slice(4).join('/');
  if (request.method === 'PUT' && operation === 'files' && isSiteFile(file)) {
    await store.upload(site, id, file, requestLength(request), request, actor);
    return send(response, 204);
  }
  throw new HostError(404, 'Not found');
}

function byteRange(header, size) {
  if (!header || !header.startsWith('bytes=') || header.includes(',')) return undefined;
  const pair = /^bytes=(\d*)-(\d*)$/u.exec(header);
  if (!pair || size === 0) return null;
  if (!pair[1]) {
    const suffix = decimal(pair[2]);
    return suffix ? { start: Math.max(0, size - suffix), end: size - 1 } : null;
  }
  const start = decimal(pair[1]);
  const end = pair[2] ? decimal(pair[2]) : size - 1;
  if (start === undefined || end === undefined || start > end || start >= size) return null;
  return { start, end: Math.min(end, size - 1) };
}

function isLocalAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function isDirectLoopback(request) {
  return isLocalAddress(request.socket.localAddress) && isLocalAddress(request.socket.remoteAddress) &&
    /^(?:127\.0\.0\.1|\[::1\]|localhost)(?::\d{1,5})?$/iu.test(request.headers.host ?? '') &&
    !Object.keys(request.headers).some((name) => name === 'forwarded' || name === 'via' || name.startsWith('x-forwarded-'));
}

function showSignIn(response, root, next, { status = 401, error } = {}) {
  const html = signInPage(root, next, error);
  response.statusCode = status;
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.setHeader('Content-Length', Buffer.byteLength(html));
  response.setHeader('Content-Security-Policy', SIGN_IN_CSP);
  response.end(html);
}

function destination(root, next) {
  return next && next.startsWith(root) && (next === root || isSiteFile(next.slice(root.length))) ? next : root;
}

async function unlock(request, response, store, visitor, site) {
  const root = `${PUBLIC}${site}/`;
  visitorHeaders(response);
  if (!visitor.sessions.secure && !isDirectLoopback(request)) throw new HostError(403, 'Insecure login requires direct loopback');
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') throw new HostError(403, 'Cross-origin sign-in is disabled');
  expectContentType(request, 'application/x-www-form-urlencoded');
  const fields = new URLSearchParams(await readText(request, MAX_ACCESS_BODY));
  const next = destination(root, fields.get('next'));
  if (!store.siteRequiresPassword(site)) {
    response.setHeader('Location', next);
    return send(response, 303);
  }
  const passwords = fields.getAll('password');
  if (passwords.length !== 1 || !validPassword(passwords[0])) return showSignIn(response, root, next, { error: '密码不正确。' });
  const finishCheck = visitor.checks.begin(request.socket.remoteAddress, site);
  if (!finishCheck) {
    response.setHeader('Retry-After', '60');
    return showSignIn(response, root, next, { status: 429, error: '尝试次数过多，请稍后重试。' });
  }
  let accepted = false;
  try {
    const grant = await store.unlock(site, passwords[0]);
    accepted = Boolean(grant.public || grant.id);
    if (!accepted) return showSignIn(response, root, next, { error: '密码不正确。' });
    if (grant.id) response.setHeader('Set-Cookie', visitor.sessions.cookie(site, grant.id));
    response.setHeader('Location', next);
    return send(response, 303);
  } finally {
    finishCheck(accepted);
  }
}

function visitorHeaders(response) {
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Vary', 'Cookie');
}

async function serveFile(request, response, store, visitor, parts) {
  const [site, ...segments] = parts;
  if (!isSite(site)) throw new HostError(404, 'Not found');
  visitorHeaders(response);
  if (segments.length === 0) {
    // 相对链接以站点目录为基准，重定向保持当前访问来源。
    response.setHeader('Location', `${PUBLIC}${site}/`);
    return send(response, 308);
  }
  const path = segments.length === 1 && segments[0] === '' ? 'index.html' : segments.join('/');
  if (!isSiteFile(path)) throw new HostError(404, 'Not found');
  const credential = visitor.sessions.secure || isDirectLoopback(request) ? visitor.sessions.credential(site, request.headers.cookie) : undefined;
  const type = contentType(path);
  let opened;
  try {
    opened = await store.openPublished(site, path, credential);
  } catch (error) {
    if (!(error instanceof HostError) || error.status !== 401) throw error;
    if (!type.startsWith('text/html')) return send(response, 401);
    const root = `${PUBLIC}${site}/`;
    return showSignIn(response, root, segments[0] ? `${root}${path}` : root);
  }
  try {
    const { file, size } = opened;
    const asset = path.startsWith('assets/');
    const range = asset && !request.headers['if-range'] ? byteRange(request.headers.range, size) : undefined;
    response.setHeader('Content-Security-Policy', CSP);
    if (asset) response.setHeader('Accept-Ranges', 'bytes');
    if (range === null) {
      response.setHeader('Content-Range', `bytes */${size}`);
      return send(response, 416);
    }
    response.setHeader('Content-Type', type);
    if (type === 'application/pdf') response.setHeader('Content-Disposition', `attachment; filename="${basename(path)}"`);
    if (range) response.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    response.statusCode = range ? 206 : 200;
    response.setHeader('Content-Length', range ? range.end - range.start + 1 : size);
    if (request.method === 'HEAD' || size === 0) {
      response.end();
      return;
    }
    const stream = file.createReadStream({ autoClose: false, start: range?.start ?? 0, end: range?.end ?? size - 1 });
    try {
      await pipeline(stream, response);
    } finally {
      stream.destroy();
    }
  } finally {
    await opened.close();
  }
}

async function handle(request, response, store, tokenHash, visitor) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    // 请求目标必须是原始绝对路径，不能交给 URL 解析器折叠点目录或解码分隔符。
    const path = request.url?.split('?', 1)[0];
    if (!path || !/^\/[A-Za-z0-9._/-]*$/u.test(path) || path.includes('//') || path.length > 512) {
      throw new HostError(404, 'Not found');
    }
    const read = request.method === 'GET' || request.method === 'HEAD';
    if (path.startsWith(PUBLIC)) {
      const parts = path.slice(PUBLIC.length).split('/');
      if (read) return await serveFile(request, response, store, visitor, parts);
      if (request.method === 'POST' && parts.length === 2 && isSite(parts[0]) && parts[1] === 'unlock') {
        return await unlock(request, response, store, visitor, parts[0]);
      }
    }
    const capabilityRequest = request.method === 'GET' && path === CAPABILITIES;
    const hostingRequest = request.method !== 'OPTIONS' && (path === ACCOUNT_SITES || path === ACCOUNTS || path.startsWith(ACCOUNTS + '/'));
    const parts = path.startsWith(API) ? path.slice(API.length).split('/') : undefined;
    const privateRead = request.method === 'GET' && parts?.length === 2 && ['access', 'revision', 'publishers'].includes(parts[1]);
    if (hostingRequest || capabilityRequest || privateRead || (!read && request.method !== 'OPTIONS' && parts)) {
      const authorization = request.headers.authorization;
      const proposed = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined;
      if (!tokenIsValid(proposed)) {
        response.setHeader('WWW-Authenticate', 'Bearer');
        throw new HostError(401, 'Unauthorized');
      }
      const hash = digest(proposed);
      const owner = timingSafeEqual(tokenHash, hash);
      const account = !owner && isAccountToken(proposed) ? store.authenticateAccount(hash) : undefined;
      if (!owner && !account && !isPublisherToken(proposed)) {
        response.setHeader('WWW-Authenticate', 'Bearer');
        throw new HostError(401, 'Unauthorized');
      }
      const actor = owner ? null : account ?? hash;
      if (hostingRequest) return await manageHosting(request, response, store, path, actor);
      if (capabilityRequest) {
        if (!owner && !account) throw new HostError(403, 'Publisher cannot manage this resource');
        return send(response, 200, SITE_CAPABILITIES);
      }
      return await manage(request, response, store, parts, tokenHash, actor);
    }
    throw new HostError(404, 'Not found');
  } catch (error) {
    if (response.destroyed) return;
    if (response.headersSent) {
      response.destroy();
      return;
    }
    if (!request.complete) response.setHeader('Connection', 'close');
    const known = error instanceof HostError;
    send(response, known ? error.status : 500, { error: known ? error.message : 'Site host operation failed' });
  }
}

export async function createSiteHost({ root, token, secureCookies = true }) {
  if (!tokenIsValid(token)) throw new Error('Site host token must contain 32 to 256 URL-safe ASCII characters');
  if (typeof secureCookies !== 'boolean') throw new Error('Invalid site host cookie configuration');
  const store = await SiteStorage.prepare(root);
  const tokenHash = digest(token);
  const visitor = { sessions: new VisitorSessions(token, secureCookies), checks: new LoginChecks() };
  const server = createServer({ requestTimeout: 5 * 60_000, headersTimeout: 15_000, keepAliveTimeout: 5_000 },
    (request, response) => void handle(request, response, store, tokenHash, visitor));
  server.setTimeout(60_000);
  let timer;
  server.on('listening', () => { timer = setInterval(() => void store.sweep().catch(() => undefined), 60_000).unref(); });
  server.on('close', () => clearInterval(timer));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const host = process.env.HOST?.trim() || '127.0.0.1';
    const port = decimal(process.env.PORT ?? '8790');
    if (!port || port > 65535) throw new Error('PORT must be a TCP port from 1 to 65535');
    const secureCookies = process.env.CODE_READER_SITE_HOST_INSECURE_LOCAL_HTTP !== '1';
    if (!secureCookies && !['127.0.0.1', '::1'].includes(process.env.HOST?.trim())) {
      throw new Error('Insecure local HTTP requires HOST=127.0.0.1 or HOST=::1');
    }
    const server = await createSiteHost({ root: process.env.CODE_READER_SITE_HOST_DIR, token: process.env.CODE_READER_SITE_HOST_TOKEN, secureCookies });
    server.once('error', () => {
      console.error('Site host could not listen on the configured address');
      process.exitCode = 1;
    });
    server.listen(port, host, () => console.log(`Site host listening on ${host}:${port}`));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
