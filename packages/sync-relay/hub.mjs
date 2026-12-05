import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { maxBookmarkPayloadBytes, maxPreferencePayloadBytes, openHubAccounts } from './accounts.mjs';
import { bearer, cors, createRelayServer, decimal, json, noContent, positiveInteger, relayExchange } from './server.mjs';
import { listEntries, prepareStorage, READ_FILE, RelayError, statEntry, UPLOAD_ID } from './storage.mjs';
import { Uploads } from './uploads.mjs';

const MAX_JSON_BYTES = 8192;
const CIPHER_HEADER_BYTES = 32;
const GIB = 1024 ** 3;
const DEVICE_TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const managementMethods = {
  register: ['POST'], login: ['POST'], logout: ['POST'],
  vaults: ['GET', 'POST'], devices: ['GET', 'POST'], device: ['DELETE'],
  members: ['GET', 'POST'], member: ['DELETE'], invitations: ['GET'], invitation: ['POST', 'DELETE'],
  preferences: ['GET', 'POST'],
  preferenceDevice: ['POST', 'DELETE'],
  bookmarks: ['GET', 'POST'],
};

function isId(value) {
  return typeof value === 'string' && value.length === 36 && UPLOAD_ID.test(value);
}

function requireToken(request) {
  const token = bearer(request);
  if (!token || token.length !== 43 || !DEVICE_TOKEN.test(token)) throw new RelayError(401, 'Authentication required');
  return token;
}

function managementRoute(url) {
  const parts = url.split('/').slice(3);
  if (parts.length === 1 && ['register', 'login', 'logout', 'vaults', 'invitations', 'preferences'].includes(parts[0])) return { kind: parts[0] };
  const [resource, vaultId, collection, entry] = parts;
  if (resource === 'preferences' && vaultId === 'device' && parts.length === 2) return { kind: 'preferenceDevice' };
  if (resource === 'invitations' && isId(vaultId) && parts.length === 2) return { kind: 'invitation', vaultId };
  if (resource === 'vaults' && isId(vaultId)) {
    if (parts.length === 3 && ['devices', 'members', 'bookmarks'].includes(collection)) return { kind: collection, vaultId };
    if (parts.length === 4 && collection === 'devices' && isId(entry)) return { kind: 'device', vaultId, deviceId: entry };
    if (parts.length === 4 && collection === 'members' && entry.length <= 192) {
      try { return { kind: 'member', vaultId, memberAccount: decodeURIComponent(entry) }; }
      catch { throw new RelayError(400, 'Invalid account identifier'); }
    }
  }
  throw new RelayError(404, 'Endpoint not found');
}

function requireNoBody(request) {
  if (request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0) {
    throw new RelayError(400, 'Unexpected request body');
  }
}

async function jsonObject(request, keys, limit = MAX_JSON_BYTES) {
  const contentType = request.headers['content-type'];
  if (request.headersDistinct['content-type']?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType ?? '')) {
    throw new RelayError(415, 'Expected application/json');
  }
  if (Number(request.headers['content-length']) > limit) throw new RelayError(413, 'Request body is too large');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new RelayError(413, 'Request body is too large');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(textDecoder.decode(Buffer.concat(chunks, size)));
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) {
      throw new Error('Invalid body');
    }
    return value;
  } catch {
    throw new RelayError(400, 'Invalid JSON request body');
  }
}

async function manage(request, response, accounts, revoke, removeMember) {
  if (!cors(request, response)) throw new RelayError(403, 'Origin is not allowed');
  const { kind, vaultId, deviceId, memberAccount } = managementRoute(request.url);
  const methods = [...managementMethods[kind], 'OPTIONS'].join(', ');
  if (request.method === 'OPTIONS') {
    requireNoBody(request);
    response.setHeader('Access-Control-Allow-Methods', methods);
    response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    return noContent(response);
  }
  if (!managementMethods[kind].includes(request.method)) {
    response.setHeader('Allow', methods);
    throw new RelayError(405, 'Method not allowed');
  }
  if (kind === 'register') {
    return json(response, 201, await accounts.register(await jsonObject(request, ['account', 'password', 'invite'])));
  }
  if (kind === 'login') {
    return json(response, 200, await accounts.login(await jsonObject(request, ['account', 'password'])));
  }

  const session = requireToken(request);
  if (request.method !== 'POST' || kind === 'logout' || kind === 'invitation' || kind === 'preferenceDevice') requireNoBody(request);
  switch (kind) {
    case 'logout':
      await accounts.logout(session);
      return noContent(response);
    case 'preferences': {
      const preferences = request.method === 'GET' ? accounts.readPreferences(session)
        : await accounts.savePreferences(session, await jsonObject(request, ['revision', 'payload'], maxPreferencePayloadBytes + 256));
      return json(response, 200, { preferences });
    }
    case 'bookmarks': {
      if (request.method === 'GET') return json(response, 200, await accounts.readBookmarkProfile(vaultId, session));
      accounts.authorizeDevice(vaultId, session);
      const body = await jsonObject(request, ['account', 'revision', 'payload'], maxBookmarkPayloadBytes + 256);
      return json(response, 200, await accounts.saveBookmarkProfile(vaultId, session, body));
    }
    case 'preferenceDevice':
      if (request.method === 'POST') return json(response, 201, await accounts.issuePreferenceDevice(session));
      await accounts.revokePreferenceDevice(session);
      return noContent(response);
    case 'vaults':
      if (request.method === 'GET') return json(response, 200, { vaults: accounts.listVaults(session) });
      return json(response, 201, { vault: await accounts.createVault(session, await jsonObject(request, ['name'])) });
    case 'devices':
      if (request.method === 'GET') return json(response, 200, { devices: accounts.listDevices(session, vaultId) });
      return json(response, 201, await accounts.createDevice(session, vaultId, await jsonObject(request, ['name'])));
    case 'device':
      await revoke(session, vaultId, deviceId);
      return noContent(response);
    case 'members':
      if (request.method === 'GET') return json(response, 200, { members: accounts.listMembers(session, vaultId) });
      return json(response, 201, { member: await accounts.inviteMember(session, vaultId, await jsonObject(request, ['account'])) });
    case 'member':
      await removeMember(session, vaultId, memberAccount);
      return noContent(response);
    case 'invitations':
      return json(response, 200, { invitations: accounts.listInvitations(session) });
    case 'invitation':
      if (request.method === 'POST') await accounts.acceptInvitation(session, vaultId);
      else await accounts.declineInvitation(session, vaultId);
      return noContent(response);
  }
}

function createStagingBudget(maxUploads, maxBytes) {
  let uploads = 0;
  let bytes = 0;
  return {
    start() {
      if (uploads >= maxUploads) throw new RelayError(503, 'Hub staged upload count exceeded');
      uploads++;
    },
    grow(size) {
      if (size > maxBytes - bytes) throw new RelayError(413, 'Hub staged byte limit exceeded');
      bytes += size;
    },
    finish(size) {
      uploads--;
      bytes -= size;
    },
  };
}

function checkRoot(path, previous) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info?.isDirectory() || (previous && (previous.dev !== info.dev || previous.ino !== info.ino))) {
    throw new Error('Hub storage directory is not safe');
  }
  return info;
}

function openVaultDirectory(parent, id) {
  if (!isId(id)) throw new Error('Invalid vault identifier');
  return prepareStorage(join(parent, id));
}

async function publishedUsage(root) {
  const pending = [''];
  let bytes = 0;
  let objects = 0;
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of await listEntries(root, directory)) {
      if (entry.kind === 'directory') {
        pending.push(directory ? directory + '/' + entry.name : entry.name);
      } else {
        bytes += entry.size;
        objects++;
      }
    }
  }
  if (!Number.isSafeInteger(bytes)) throw new RelayError(507, 'Vault storage limit exceeded');
  return { bytes, objects };
}

function validBase64(value, minimum, maxLength) {
  if (typeof value !== 'string' || value.length > maxLength || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length >= minimum && bytes.toString('base64') === value;
}

function encryptedManifest(info) {
  if (!info || info.format !== 2 || info.kind !== 'vault' || !isId(info.id) ||
      typeof info.createdAt !== 'string' || !Number.isFinite(Date.parse(info.createdAt))) return false;
  const kdf = info.encryption?.kdf;
  return kdf?.algorithm === 'scrypt' && validBase64(kdf.salt, 16, 120) &&
    [32768, 65536, 131072].includes(kdf.N) && Number.isSafeInteger(kdf.r) && kdf.r >= 8 &&
    kdf.N * kdf.r <= 1048576 && Number.isSafeInteger(kdf.p) && kdf.p >= 1 && kdf.p <= 4 &&
    validBase64(info.encryption.check, CIPHER_HEADER_BYTES, 128) &&
    Buffer.from(info.encryption.check, 'base64').subarray(0, 4).toString('ascii') === 'CRS1';
}

async function requireEncryption({ path, file, size }) {
  if (path === 'sync.json') {
    const staged = await open(file, READ_FILE);
    try {
      let info;
      try { info = JSON.parse(textDecoder.decode(await staged.readFile())); }
      catch (error) {
        if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
      }
      if (!encryptedManifest(info)) throw new RelayError(400, 'Hub requires an encrypted vault manifest');
    } finally {
      await staged.close();
    }
  } else if (path.startsWith('blobs/') || path.includes('/changes/')) {
    if (size < CIPHER_HEADER_BYTES) throw new RelayError(400, 'Hub requires an encrypted exchange object');
    const staged = await open(file, READ_FILE);
    try {
      const prefix = Buffer.alloc(4);
      const { bytesRead } = await staged.read(prefix, 0, prefix.length, 0);
      if (bytesRead !== prefix.length || !prefix.equals(Buffer.from('CRS1'))) {
        throw new RelayError(400, 'Hub requires an encrypted exchange object');
      }
    } finally {
      await staged.close();
    }
  }
}

function publicationPolicy(root, usage, maxBytes, maxObjects) {
  return {
    async publish(upload, publish) {
      await requireEncryption(upload);
      const prior = await statEntry(root, upload.path);
      const bytes = usage.bytes - (prior?.size ?? 0) + upload.size;
      const objects = usage.objects + (prior ? 0 : 1);
      if (bytes > maxBytes || objects > maxObjects) throw new RelayError(507, 'Vault published storage limit exceeded');
      await publish();
      Object.assign(usage, { bytes, objects });
    },
    async remove(path, remove) {
      const prior = await statEntry(root, path);
      await remove();
      if (prior) {
        usage.bytes -= prior.size;
        usage.objects--;
      }
    },
  };
}

export async function createSyncHub({
  root, signupToken, maxRequests = 128, maxUploads = 64, maxStagedBytes = 8 * GIB, uploadTtlMs = 30 * 60_000,
  maxTotalUploads = 256, maxTotalStagedBytes = 32 * GIB, maxVaultBytes = 32 * GIB, maxVaultObjects = 100_000,
} = {}) {
  positiveInteger({ maxRequests, maxUploads, maxStagedBytes, uploadTtlMs,
    maxTotalUploads, maxTotalStagedBytes, maxVaultBytes, maxVaultObjects });
  // 根目录的现有中继锁覆盖账号状态、各库缓存以及全部交换对象。
  const lock = prepareStorage(root);
  const vaultParent = join(lock.root, 'vaults');
  const vaults = new Map();
  const authority = new Map();
  const stagingBudget = createStagingBudget(maxTotalUploads, maxTotalStagedBytes);
  let accounts;
  let parentInfo;

  function serialized(vaultId, operation) {
    const before = authority.get(vaultId) ?? Promise.resolve();
    const task = before.then(operation);
    const idle = task.catch(() => {});
    authority.set(vaultId, idle);
    return task.finally(() => {
      if (authority.get(vaultId) === idle) authority.delete(vaultId);
    });
  }

  async function openVault(id) {
    checkRoot(vaultParent, parentInfo);
    let pending = vaults.get(id);
    if (!pending) {
      pending = (async () => {
        const lease = openVaultDirectory(vaultParent, id);
        const { root: vaultRoot } = lease;
        // 所有暂存字节都在实例的锁目录中，崩溃重启时一次清理旧暂存。
        const staging = join(lock.staging, id);
        let staged = false;
        try {
          const info = checkRoot(vaultRoot);
          mkdirSync(staging, { mode: 0o700 });
          staged = true;
          if (checkRoot(staging).dev !== info.dev) throw new Error('Hub vault and stage must share a filesystem');
          const usage = await publishedUsage(vaultRoot);
          const policy = publicationPolicy(vaultRoot, usage, maxVaultBytes, maxVaultObjects);
          const uploads = new Uploads({ root: vaultRoot, staging },
            { maxUploads, maxStagedBytes, uploadTtlMs, stagingBudget, publicationPolicy: policy });
          return { root: vaultRoot, info, uploads, close: () => {
            try { uploads.close(); }
            finally { rmSync(lease.staging, { recursive: true, force: true }); }
          } };
        } catch (error) {
          if (staged) rmSync(staging, { recursive: true, force: true });
          rmSync(lease.staging, { recursive: true, force: true });
          throw error;
        }
      })();
      vaults.set(id, pending);
      pending.catch(() => {
        if (vaults.get(id) === pending) vaults.delete(id);
      });
    }
    const vault = await pending;
    checkRoot(vault.root, vault.info);
    return vault;
  }

  async function revoke(session, vaultId, deviceId) {
    await serialized(vaultId, async () => {
      await accounts.revokeDevice(session, vaultId, deviceId);
      const vault = await vaults.get(vaultId)?.catch(() => undefined);
      vault?.uploads.revoke(deviceId);
    });
  }

  async function removeMember(session, vaultId, account) {
    await serialized(vaultId, async () => {
      const revoked = await accounts.removeMember(session, vaultId, account);
      const vault = await vaults.get(vaultId)?.catch(() => undefined);
      for (const deviceId of revoked) vault?.uploads.revoke(deviceId);
    });
  }

  function deviceAccess(vaultId, request) {
    const token = requireToken(request);
    const owner = accounts.authorizeDevice(vaultId, token);
    const authorize = () => {
      if (accounts.authorizeDevice(vaultId, token) !== owner) throw new RelayError(401, 'Authentication required');
    };
    return {
      owner, authorize,
      // 撤销与最终发布串行；落盘时先确认令牌仍有效，不在读取请求体期间占用锁。
      mutate: (operation) => serialized(vaultId, () => {
        authorize();
        return operation();
      }),
    };
  }

  async function handle(request, response) {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.url.startsWith('/hub/v1/')) return manage(request, response, accounts, revoke, removeMember);
    const match = /^\/vaults\/([^/]+)(\/v1\/.*)$/u.exec(request.url);
    if (match && isId(match[1])) {
      const [, vaultId, url] = match;
      return relayExchange(request, response, { url, authorize: () => deviceAccess(vaultId, request), open: () => openVault(vaultId) });
    }
    cors(request, response);
    throw new RelayError(404, 'Endpoint not found');
  }

  try {
    try {
      mkdirSync(vaultParent, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    parentInfo = checkRoot(vaultParent);
    accounts = await openHubAccounts({ root: lock.root, signupToken });
    return createRelayServer(handle, { maxRequests, dispose: async () => {
      try {
        try {
          for (const result of await Promise.allSettled(vaults.values())) {
            if (result.status === 'fulfilled') result.value.close();
          }
        } finally {
          await accounts.close?.();
        }
      } finally {
        rmSync(lock.staging, { recursive: true, force: true });
      }
    } });
  } catch (error) {
    rmSync(lock.staging, { recursive: true, force: true });
    throw error;
  }
}

async function main() {
  const {
    CODE_READER_HUB_ROOT: root,
    CODE_READER_HUB_SIGNUP_TOKEN: signupToken,
    CODE_READER_HUB_HOST: host = '127.0.0.1',
    CODE_READER_HUB_PORT: portValue = '8788',
  } = process.env;
  const port = decimal(portValue, 65_535);
  if (port === 0 || host.trim() === '') throw new Error('Hub host or port is invalid');
  const server = await createSyncHub({ root, signupToken });
  server.once('error', (error) => {
    console.error('Unable to start sync hub (' + (error.code ?? 'server error') + ')');
    process.exitCode = 1;
    server.close();
  });
  server.listen(port, host, () => console.log('Sync hub listening on ' + host + ':' + port));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      server.close();
      setTimeout(() => server.closeAllConnections(), 5_000).unref();
    });
  }
  await server.disposed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch {
    console.error('Unable to start or close the sync hub. Verify the storage directory and configuration.');
    process.exitCode = 1;
  }
}
