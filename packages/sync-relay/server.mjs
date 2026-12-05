import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { listEntries, prepareStorage, protocolPath, readRange, RelayError, statEntry, UPLOAD_ID } from './storage.mjs';
import { Uploads } from './uploads.mjs';

const MAX_CHUNK = 256 * 1024;
const ORIGINS = new Set(['capacitor://localhost', 'https://localhost', 'http://localhost']);
const ROUTES = new Map([
  ['list', ['GET']], ['stat', ['GET']], ['read', ['GET']],
  ['upload', ['POST']], ['upload-item', ['PUT', 'POST', 'DELETE']], ['object', ['DELETE']],
]);
const ALLOWED_HEADERS = 'Authorization, Content-Type, X-Code-Reader-Expected';

export function decimal(value, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (typeof value !== 'string' || !/^[0-9]{1,16}$/.test(value) || !Number.isSafeInteger(number) || number > max) {
    throw new RelayError(400, 'Invalid integer parameter');
  }
  return number;
}

function one(query, key) {
  const values = query.getAll(key);
  if (values.length !== 1) throw new RelayError(400, 'Missing or repeated query parameter');
  return values[0];
}

export function json(response, status, value) {
  const bytes = Buffer.from(JSON.stringify(value));
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': bytes.length });
  response.end(bytes);
}

export function noContent(response) {
  response.writeHead(204);
  response.end();
}

function route(url) {
  const separator = url.indexOf('?');
  const pathname = separator === -1 ? url : url.slice(0, separator);
  const query = new URLSearchParams(separator === -1 ? '' : url.slice(separator + 1));
  const [, prefix, endpoint, id, ...rest] = pathname.split('/');
  if (!pathname.startsWith('/') || prefix !== 'v1' || rest.length) throw new RelayError(404, 'Endpoint not found');
  if (id !== undefined) {
    if (endpoint !== 'upload' || !UPLOAD_ID.test(id)) throw new RelayError(404, 'Endpoint not found');
    return { endpoint: 'upload-item', query, id };
  }
  if (!ROUTES.has(endpoint) || endpoint === 'upload-item') throw new RelayError(404, 'Endpoint not found');
  return { endpoint, query, id: undefined };
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

export function bearer(request) {
  if (request.headersDistinct.authorization?.length !== 1) return undefined;
  const value = request.headers.authorization;
  return typeof value === 'string' && /^Bearer [!-~]+$/i.test(value) ? value.slice(7) : undefined;
}

export function cors(request, response) {
  response.setHeader('Vary', 'Origin');
  response.setHeader('Cache-Control', 'no-store');
  const origin = request.headers.origin;
  if (ORIGINS.has(origin)) response.setHeader('Access-Control-Allow-Origin', origin);
  return origin === undefined || ORIGINS.has(origin);
}

async function bodyBytes(request) {
  const declared = request.headers['content-length'];
  if (declared !== undefined && Number(declared) > MAX_CHUNK) throw new RelayError(413, 'Upload chunk is too large');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_CHUNK) throw new RelayError(413, 'Upload chunk is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function relayExchange(request, response, { url = request.url, authorize, open }) {
  const allowedOrigin = cors(request, response);
  const access = request.method === 'OPTIONS' ? undefined : authorize();
  if (!allowedOrigin) throw new RelayError(403, 'Origin is not allowed');
  const { endpoint, query, id } = route(url);
  const methods = ROUTES.get(endpoint);
  if (request.method === 'OPTIONS') {
    response.setHeader('Access-Control-Allow-Methods', [...methods, 'OPTIONS'].join(', '));
    response.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
    return noContent(response);
  }
  if (!methods.includes(request.method)) {
    response.setHeader('Allow', [...methods, 'OPTIONS'].join(', '));
    throw new RelayError(405, 'Method not allowed');
  }
  if (request.method !== 'PUT' && (request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0)) {
    throw new RelayError(400, 'Request body is allowed only for upload chunks');
  }
  const { root, uploads } = await open();
  access?.authorize();
  if (endpoint === 'upload-item') {
    if (request.method === 'PUT') {
      const offset = decimal(one(query, 'offset'));
      await uploads.write(id, offset, () => bodyBytes(request), access);
    } else if (request.method === 'POST') {
      await uploads.commit(id, decimal(one(query, 'length')), access);
    } else {
      await uploads.discard(id, access);
    }
    return noContent(response);
  }

  const path = one(query, 'path');
  switch (endpoint) {
    case 'list': {
      const entries = await listEntries(root, protocolPath(path, 'directory'));
      access?.authorize();
      return json(response, 200, { entries });
    }
    case 'stat': {
      const entry = await statEntry(root, protocolPath(path));
      access?.authorize();
      return json(response, 200, { entry });
    }
    case 'read': {
      const expected = one(query, 'stamp');
      const offset = decimal(one(query, 'offset'));
      const length = decimal(one(query, 'length'), MAX_CHUNK);
      const bytes = await readRange(root, protocolPath(path, 'object'), expected, offset, length);
      access?.authorize();
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length });
      return response.end(bytes);
    }
    case 'upload': {
      const expected = request.headers['x-code-reader-expected'];
      if (expected !== undefined && (typeof expected !== 'string' || !expected.length || expected.length > 4096)) {
        throw new RelayError(400, 'Invalid expected object version');
      }
      const uploadId = await uploads.start(protocolPath(path, 'object'), expected, access);
      access?.authorize();
      return json(response, 200, { uploadId });
    }
    case 'object':
      await uploads.remove(protocolPath(path, 'marker'), access);
      return noContent(response);
  }
}

export function positiveInteger(options) {
  for (const [name, value] of Object.entries(options)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`Invalid relay option ${name}`);
  }
}

export function createRelayServer(handle, { maxRequests, dispose }) {
  let active = 0;
  let closed = false;
  let disposing = false;
  let finished;
  let closeFailed;
  const disposed = new Promise((resolve, reject) => { finished = resolve; closeFailed = reject; });
  void disposed.catch(() => {});
  const cleanup = () => {
    if (!closed || active || disposing) return;
    disposing = true;
    try {
      void Promise.resolve(dispose()).then(finished, closeFailed);
    } catch (error) {
      closeFailed(error);
    }
  };
  const server = createServer({
    headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 1_000, keepAliveTimeout: 5_000,
  }, (request, response) => {
    function reject(error) {
      if (response.destroyed || response.headersSent) return;
      // 拒绝未读完的请求时关闭连接，避免客户端继续占用接收缓冲区。
      if (!request.readableEnded) response.setHeader('Connection', 'close');
      const status = error instanceof RelayError ? error.status : 500;
      response.setHeader('Cache-Control', 'no-store');
      if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
      json(response, status, { error: status === 500 ? 'Relay storage error' : error.message });
    }

    if (active >= maxRequests) {
      reject(new RelayError(503, 'Too many active requests'));
      return;
    }
    active += 1;
    void handle(request, response).catch(reject).finally(() => {
      active -= 1;
      cleanup();
    });
  });
  server.once('close', () => {
    closed = true;
    cleanup();
  });
  server.disposed = disposed;
  server.maxConnections = Math.min(2 * maxRequests, Number.MAX_SAFE_INTEGER);
  return server;
}

export function createSyncRelay({
  root, token, maxUploads = 64, maxStagedBytes = 32 * 1024 ** 3, uploadTtlMs = 30 * 60_000, maxRequests = 128,
} = {}) {
  if (typeof token !== 'string' || !/^[!-~]{32,4096}$/.test(token)) throw new TypeError('Relay bearer token must be 32–4096 visible ASCII characters');
  positiveInteger({ maxUploads, maxStagedBytes, uploadTtlMs, maxRequests });
  const key = digest(token);
  const storage = prepareStorage(root);
  const uploads = new Uploads(storage, { maxUploads, maxStagedBytes, uploadTtlMs });
  return createRelayServer((request, response) => relayExchange(request, response, {
    authorize() {
      const candidate = bearer(request);
      if (!candidate || !timingSafeEqual(key, digest(candidate))) throw new RelayError(401, 'Authentication required');
    },
    open: () => ({ root: storage.root, uploads }),
  }), { maxRequests, dispose: () => uploads.close() });
}

function main() {
  const {
    CODE_READER_RELAY_ROOT: root,
    CODE_READER_RELAY_TOKEN: token,
    CODE_READER_RELAY_HOST: host = '127.0.0.1',
    CODE_READER_RELAY_PORT: portValue = '8787',
  } = process.env;
  const port = decimal(portValue, 65_535);
  if (port === 0 || host.trim() === '') throw new Error('Relay host or port is invalid');
  const server = createSyncRelay({ root, token });
  server.once('error', (error) => {
    console.error(`Unable to start sync relay (${error.code ?? 'server error'})`);
    process.exitCode = 1;
    server.close();
  });
  server.listen(port, host, () => {
    console.log(`Sync relay listening on ${host}:${port}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      server.close();
      setTimeout(() => server.closeAllConnections(), 5_000).unref();
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
