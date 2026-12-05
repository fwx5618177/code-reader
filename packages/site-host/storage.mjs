import { randomUUID } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { accessMetadata, findPassword, makePassword, MAX_PASSWORDS, restorePasswords } from './access.mjs';
import { createPublisher, findPublisher, MAX_PUBLISHERS, publisherMetadata, restorePublishers } from './publishers.mjs';
import { accountMetadata, isAccountActor, matchAccountToken, MAX_ACCOUNTS, provisionAccount, restoreAccounts } from './accounts.mjs';

const MiB = 1024 * 1024;
export const MAX_MANIFEST_BYTES = MiB;
export const MAX_SITES = 64;
const MAX_FILES = 4096;
const MAX_FILE_BYTES = 256 * MiB;
const MAX_RELEASE_BYTES = 1024 * MiB;
const MAX_RESERVED_BYTES = 8192 * MiB;
const MAX_STAGED = 32;
const MAX_RELEASES = MAX_SITES + MAX_STAGED + 64;
const MAX_WRITES = 16;
const MAX_READS = 64;
const STAGING_TTL = 30 * 60_000;
const ROOT_FILES = ['index.html', 'styles.css'];
const TYPES = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg', '.pdf': 'application/pdf',
}));

export const isSite = (site) => typeof site === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(site) && site.trim() === site;
export const isReleaseId = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id) && id.trim() === id;
export const isRouteMode = (value) => value === 'legacy' || value === 'portable';
export const contentType = (path) => TYPES.get(extname(path));

export class HostError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function isSiteFile(path) {
  if (typeof path !== 'string' || path.trim() !== path) return false;
  if (ROOT_FILES.includes(path)) return true;
  const match = /^(pages|assets)\/([A-Za-z0-9_-]{1,128})(\.[a-z0-9]{1,8})$/u.exec(path);
  if (!match || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(match[2])) return false;
  if (match[1] === 'pages') return match[3] === '.html';
  return match[3] !== '.html' && match[3] !== '.css' && TYPES.has(match[3]);
}

export function parseManifest(value) {
  if (!value || !Array.isArray(value.files) || value.files.length > MAX_FILES) {
    throw new HostError(400, 'Invalid file manifest');
  }
  const files = new Map();
  const names = new Set();
  let bytes = 0;
  for (const file of value.files) {
    if (!file || !isSiteFile(file.path) || !Number.isSafeInteger(file.size) || file.size < 0 || names.has(file.path.toLowerCase())) {
      throw new HostError(400, 'Invalid file manifest');
    }
    bytes += file.size;
    if (file.size > MAX_FILE_BYTES || bytes > MAX_RELEASE_BYTES) throw new HostError(413, 'Release exceeds storage limits');
    names.add(file.path.toLowerCase());
    files.set(file.path, file.size);
  }
  if (!ROOT_FILES.every((path) => files.has(path))) throw new HostError(400, 'Missing required site files');
  return { files, bytes };
}

async function ownedDirectory(path, options) {
  await mkdir(path, options).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const info = await lstat(path);
  if (!info.isDirectory() || await realpath(path) !== path) throw new Error('Site host data path is not a regular directory');
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) throw new Error('Site host data directory must be private (0700)');
}

async function openRegular(path, expectedSize, maximum) {
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || await realpath(path) !== path) throw new Error('Unexpected site file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size ||
        (expectedSize !== undefined && opened.size !== BigInt(expectedSize)) || (maximum !== undefined && opened.size > BigInt(maximum))) {
      throw new Error('Unexpected site file');
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function readJson(path) {
  const file = await openRegular(path, undefined, MAX_MANIFEST_BYTES);
  try {
    return JSON.parse(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
}

async function writeJson(path, value) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(value));
    await file.sync();
  } finally {
    await file.close();
  }
}

async function syncDirectory(path) {
  if (process.platform === 'win32') return;
  const dir = await open(path, 'r');
  try {
    await dir.sync().catch((error) => {
      if (error.code !== 'EINVAL' && error.code !== 'ENOTSUP') throw error;
    });
  } finally {
    await dir.close();
  }
}

function makeRelease(site, id, path, manifest, state, { base = null, actorId = null, routeMode = 'legacy' } = {}) {
  const aborted = new AbortController();
  setMaxListeners(MAX_WRITES, aborted.signal);
  return { site, id, path, ...manifest, state, base, actorId, routeMode, completed: new Set(), writes: new Map(),
    reads: 0, updatedAt: Date.now(), aborted, stale: false, protectUntilSync: false };
}

/** 活动表只引用完整发布目录。操作活动表的任务串行，文件正文按流独立写入。 */
export class SiteStorage {
  #active = new Map();
  #accounts = new Map();
  #owners = new Map();
  #releases = new Map();
  #tail = Promise.resolve();
  #writing = 0;
  #reading = 0;
  #temporaryBytes = 0;
  #registryNeedsSync = false;

  constructor(home) {
    this.home = home;
    this.releases = join(home, 'releases');
    this.index = join(home, 'active.json');
  }

  static async prepare(root) {
    if (typeof root !== 'string' || !root.trim()) throw new Error('Site host data directory is required');
    const configured = resolve(root);
    await mkdir(configured, { recursive: true, mode: 0o700 });
    if (!(await lstat(configured)).isDirectory()) throw new Error('Site host root must be a regular directory');
    const store = new SiteStorage(join(await realpath(configured), '.code-reader-site-host'));
    await ownedDirectory(store.home, { mode: 0o700 });
    await ownedDirectory(store.releases, { mode: 0o700 });
    await store.#load();
    return store;
  }

  async #load() {
    let data;
    try {
      data = await readJson(this.index);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      data = { sites: [] };
    }
    const legacy = data?.version === undefined && Array.isArray(data?.sites);
    const v4 = data?.version === 4;
    const v3 = data?.version === 3 || v4;
    if (v4) {
      this.#accounts = restoreAccounts(data.accounts);
      if (!Array.isArray(data.ownedSites) || data.ownedSites.length > MAX_SITES) throw new Error('Invalid owned site index');
      for (const { site, ownerId } of data.ownedSites) {
        if (!isSite(site) || this.#owners.has(site) || !this.#accounts.has(ownerId)) throw new Error('Invalid site owner');
        this.#owners.set(site, ownerId);
      }
    }
    const items = legacy ? data.sites : (v3 || data?.version === 2) && !Object.hasOwn(data, 'sites') ? data.releases : undefined;
    if (!Array.isArray(items) || items.length > MAX_SITES) throw new Error('Invalid active site index');
    for (const item of items) {
      if (!isSite(item?.site) || !isReleaseId(item?.id) || this.#active.has(item.site) || this.#releases.has(item.id)) {
        throw new Error('Invalid active site index');
      }
      const passwords = legacy ? [] : restorePasswords(item.passwords);
      const publishers = v3 ? restorePublishers(item.publishers) : [];
      const actorId = v3 ? item.actorId : null;
      if (actorId !== null && !isReleaseId(actorId)) throw new Error('Invalid active release actor');
      const routeMode = v3 && item.routeMode !== undefined ? item.routeMode : 'legacy';
      if (!isRouteMode(routeMode)) throw new Error('Invalid active site route mode');
      const path = join(this.releases, item.id);
      const manifest = parseManifest(await readJson(join(path, 'manifest.json')));
      const release = makeRelease(item.site, item.id, path, manifest, 'active', { actorId, routeMode });
      await this.#verifyFiles(release);
      this.#active.set(item.site, { release, passwords, publishers });
      this.#releases.set(item.id, release);
    }
    for (const name of await readdir(this.releases)) {
      if (isReleaseId(name) && !this.#releases.has(name)) await rm(join(this.releases, name), { recursive: true, force: true });
    }
    for (const name of await readdir(this.home)) {
      if (name.startsWith('.active-') && isReleaseId(name.slice(8))) await rm(join(this.home, name), { force: true });
    }
  }

  #serial(action) {
    const result = this.#tail.then(action);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  #reserved() {
    let bytes = this.#temporaryBytes;
    for (const release of this.#releases.values()) bytes += release.bytes;
    return bytes;
  }

  #countStaged() {
    let count = 0;
    for (const release of this.#releases.values()) count += Number(release.state === 'staged');
    return count;
  }

  authorizeActor(site, actor) {
    if (actor === null) return null;
    if (isAccountActor(actor)) {
      this.#requireAccount(actor);
      const owner = this.#owners.get(site);
      if ((owner || this.#active.has(site)) && owner !== actor.accountId) throw new HostError(403, 'Account is not authorized for this site');
      return actor.accountId;
    }
    const actorId = findPublisher(this.#active.get(site)?.publishers ?? [], actor);
    if (!actorId) throw new HostError(403, 'Publisher is not authorized for this site');
    return actorId;
  }

  authenticateAccount(hash) {
    return matchAccountToken(this.#accounts, hash);
  }

  #requireAccount(actor) {
    const account = this.#accounts.get(actor.accountId);
    if (!account?.tokenHash || account.tokenHash !== actor.tokenHash) throw new HostError(401, 'Unauthorized');
    return account;
  }

  accountSites(actor) {
    return this.#serial(async () => {
      const account = this.#requireAccount(actor);
      await this.#confirmRegistrySync();
      const sites = [...this.#owners].filter(([, ownerId]) => ownerId === account.id).map(([site]) => site).sort();
      return { account: accountMetadata(account), sites };
    });
  }

  listAccounts() {
    return this.#serial(async () => {
      await this.#confirmRegistrySync();
      return { accounts: [...this.#accounts.values()].map(accountMetadata) };
    });
  }

  addAccount(name) {
    return this.#serial(async () => {
      if (this.#accounts.size >= MAX_ACCOUNTS) throw new HostError(429, 'Site account limit reached');
      if ([...this.#accounts.values()].some((entry) => entry.name.toLowerCase() === name.toLowerCase())) {
        throw new HostError(409, 'Site account name already exists');
      }
      const { token, entry } = provisionAccount(name);
      await this.#publish(this.#active, new Map(this.#accounts).set(entry.id, entry));
      this.#assertRegistrySync();
      return { account: accountMetadata(entry), token };
    });
  }

  changeAccountToken(id, enabled) {
    return this.#serial(async () => {
      const account = this.#accounts.get(id);
      if (!account) throw new HostError(404, 'Site account not found');
      const { token, entry } = enabled ? provisionAccount(account.name, id)
        : { token: undefined, entry: { ...account, tokenHash: null } };
      if (entry.tokenHash !== account.tokenHash) {
        await this.#publish(this.#active, new Map(this.#accounts).set(id, entry));
      } else {
        await this.#confirmRegistrySync();
      }
      for (const release of this.#releases.values()) {
        if (release.accountActor?.accountId === id && release.state === 'staged') await this.#retire(release);
      }
      this.#assertRegistrySync();
      return { account: accountMetadata(entry), ...(token ? { token } : {}) };
    });
  }

  #authorizeOwner(site, actor) {
    if (actor !== null && !isAccountActor(actor)) throw new HostError(403, 'Publisher cannot manage this resource');
    this.authorizeActor(site, actor);
  }

  #assertReleaseActor(release, actorId) {
    if (release.actorId !== actorId) throw new HostError(403, 'Release belongs to another publisher');
  }

  begin(site, manifest, { actor, initialPassword, expectedRevisionId, routeMode }) {
    return this.#serial(async () => {
      const actorId = this.authorizeActor(site, actor);
      const active = this.#active.get(site);
      const base = active?.release.id ?? null;
      const accountActor = isAccountActor(actor) ? actor : undefined;
      if (actorId && !accountActor && initialPassword) throw new HostError(403, 'Publisher cannot change site access');
      if (actorId && (expectedRevisionId !== null || !accountActor) && !isReleaseId(expectedRevisionId)) {
        throw new HostError(400, 'Publisher must supply a reviewed revision');
      }
      if (expectedRevisionId !== undefined && expectedRevisionId !== base) throw new HostError(409, 'Reviewed site revision has changed');
      if (active && initialPassword) throw new HostError(409, 'Initial password requires a new site');
      if (active && routeMode !== undefined && routeMode !== active.release.routeMode) throw new HostError(409, 'Site route mode has already been set');
      await this.#collectInactive();
      if (this.#countStaged() >= MAX_STAGED || this.#releases.size >= MAX_RELEASES) throw new HostError(429, 'Too many site releases');
      if (this.#reserved() + manifest.bytes > MAX_RESERVED_BYTES) throw new HostError(507, 'Site host storage limit reached');
      const id = randomUUID();
      const path = join(this.releases, id);
      const release = makeRelease(site, id, path, manifest, 'allocating', { base, actorId, routeMode: active?.release.routeMode ?? routeMode });
      release.accountActor = accountActor;
      this.#releases.set(id, release);
      let created = false;
      try {
        if (initialPassword) release.initialPassword = await makePassword(initialPassword);
        await mkdir(path, { mode: 0o700 });
        created = true;
        for (const part of ['pages', 'assets']) await mkdir(join(path, part), { mode: 0o700 });
        await writeJson(join(path, 'manifest.json'), { files: [...manifest.files].map(([path, size]) => ({ path, size })) });
      } catch (error) {
        if (created) await this.#retire(release);
        else this.#releases.delete(id);
        throw error;
      }
      release.state = 'staged';
      return id;
    });
  }

  #staged(site, id, actorId) {
    const release = this.#releases.get(id);
    if (!release || release.site !== site || release.state !== 'staged') throw new HostError(404, 'Release not found');
    this.#assertReleaseActor(release, actorId);
    return release;
  }

  async upload(site, id, path, size, request, actor) {
    const release = this.#staged(site, id, this.authorizeActor(site, actor));
    if (!release.files.has(path)) throw new HostError(404, 'File not in release');
    if (release.files.get(path) !== size) throw new HostError(409, 'File length does not match the release');
    if (release.writes.has(path)) throw new HostError(409, 'File is already being uploaded');
    if (this.#writing >= MAX_WRITES) throw new HostError(429, 'Too many concurrent uploads');
    const extra = release.completed.has(path) ? size : 0;
    if (this.#reserved() + extra > MAX_RESERVED_BYTES) throw new HostError(507, 'Site host storage limit reached');
    this.#writing++;
    this.#temporaryBytes += extra;
    const write = this.#writeUpload(release, path, size, request);
    release.writes.set(path, write);
    try {
      await write;
      release.completed.add(path);
    } finally {
      release.writes.delete(path);
      release.updatedAt = Date.now();
      this.#temporaryBytes -= extra;
      this.#writing--;
    }
  }

  async #writeUpload(release, path, size, request) {
    const temporary = join(release.path, `.upload-${randomUUID()}`);
    const signal = release.aborted.signal;
    const abort = () => request.destroy();
    signal.addEventListener('abort', abort, { once: true });
    let created = false;
    try {
      const file = await open(temporary, 'wx', 0o600);
      created = true;
      try {
        this.#assertUploadAllowed(release);
        let received = 0;
        for await (const chunk of request) {
          this.#assertUploadAllowed(release);
          received += chunk.length;
          if (received > size) throw new HostError(409, 'File length does not match the release');
          await file.writeFile(chunk, { signal });
        }
        if (!request.complete || received !== size) throw new HostError(409, 'Upload was incomplete');
        await file.sync();
      } finally {
        await file.close();
      }
      this.#assertUploadAllowed(release);
      await rename(temporary, join(release.path, path));
    } finally {
      signal.removeEventListener('abort', abort);
      if (created) await rm(temporary, { force: true });
    }
  }

  #assertUploadAllowed(release) {
    release.aborted.signal.throwIfAborted();
    if (release.accountActor) this.authorizeActor(release.site, release.accountActor);
    else if (release.actorId && !this.#active.get(release.site)?.publishers.some(({ id }) => id === release.actorId)) {
      throw new HostError(403, 'Publisher is not authorized for this site');
    }
  }

  commit(site, id, actor) {
    return this.#serial(async () => {
      const actorId = this.authorizeActor(site, actor);
      const previous = this.#active.get(site);
      if (previous?.release.id === id) {
        this.#assertReleaseActor(previous.release, actorId);
        return;
      }
      const release = this.#staged(site, id, actorId);
      if (release.stale || release.base !== (previous?.release.id ?? null) || (previous && release.initialPassword) ||
          release.writes.size || release.completed.size !== release.files.size) {
        throw new HostError(409, 'Release is incomplete or conflicts with a newer site version');
      }
      if (!previous && this.#active.size >= MAX_SITES) throw new HostError(507, 'Published site limit reached');
      const accountId = release.accountActor?.accountId;
      const needsOwner = accountId && !this.#owners.has(site);
      if (needsOwner && this.#owners.size >= MAX_SITES) throw new HostError(507, 'Reserved site limit reached');
      release.state = 'committing';
      try {
        await this.#verifyFiles(release);
        for (const name of ['pages', 'assets', '']) await syncDirectory(join(release.path, name));
        await syncDirectory(this.releases);
        const passwords = release.initialPassword ? [release.initialPassword] : previous?.passwords ?? [];
        const next = new Map(this.#active).set(site, { release, passwords, publishers: previous?.publishers ?? [] });
        await this.#publish(next, this.#accounts, needsOwner ? new Map(this.#owners).set(site, accountId) : this.#owners);
      } catch (error) {
        release.state = 'staged';
        throw error;
      }
      release.state = 'active';
      release.initialPassword = undefined;
      if (previous) await this.#retire(previous.release, true);
    });
  }

  abort(site, id, actor) {
    return this.#serial(async () => {
      const actorId = this.authorizeActor(site, actor);
      const release = this.#releases.get(id);
      if (release?.site === site && release.state === 'staged') {
        this.#assertReleaseActor(release, actorId);
        await this.#retire(release);
      }
    });
  }

  unpublish(site, actor = null) {
    return this.#serial(async () => {
      this.#authorizeOwner(site, actor);
      const previous = this.#active.get(site);
      if (!previous && isAccountActor(actor)) throw new HostError(404, 'Site not found');
      if (previous) {
        const next = new Map(this.#active);
        next.delete(site);
        await this.#publish(next);
      }
      // 下线后重新发布不能复用看到旧状态的暂存任务，即使两次都看到空站点。
      for (const release of this.#releases.values()) {
        if (release.site !== site || release.state !== 'staged') continue;
        if (release.actorId) await this.#retire(release);
        else release.stale = true;
      }
      if (previous) await this.#retire(previous.release, true);
      else await this.#collectInactive();
      this.#assertRegistrySync();
    });
  }

  #site(site) {
    const active = this.#active.get(site);
    if (!active) throw new HostError(404, 'Site not found');
    return active;
  }

  siteRevision(site, actor) {
    return this.#serial(async () => {
      const actorId = this.authorizeActor(site, actor);
      await this.#confirmRegistrySync();
      const release = this.#active.get(site)?.release;
      const pages = release ? [...release.files.keys()].filter((path) => path.startsWith('pages/')).sort() : [];
      return { role: actorId && !isAccountActor(actor) ? 'publisher' : 'owner', revisionId: release?.id ?? null, pages, routeMode: release?.routeMode ?? 'portable' };
    });
  }

  listPublishers(site, actor = null) {
    return this.#serial(async () => {
      this.#authorizeOwner(site, actor);
      await this.#confirmRegistrySync();
      return publisherMetadata(this.#site(site).publishers);
    });
  }

  addPublisher(site, name, actor = null) {
    return this.#serial(async () => {
      this.#authorizeOwner(site, actor);
      const active = this.#site(site);
      if (active.publishers.length >= MAX_PUBLISHERS) throw new HostError(409, 'Site publisher limit reached');
      if (active.publishers.some((entry) => entry.name.toLowerCase() === name.toLowerCase())) {
        throw new HostError(409, 'Site already has a publisher with that name');
      }
      const { token, entry } = createPublisher(name);
      await this.#publish(new Map(this.#active).set(site, { ...active, publishers: [...active.publishers, entry] }));
      this.#assertRegistrySync();
      return { publisher: { id: entry.id, name: entry.name }, token };
    });
  }

  removePublisher(site, id, actor = null) {
    return this.#serial(async () => {
      this.#authorizeOwner(site, actor);
      const active = this.#site(site);
      const publishers = active.publishers.filter((entry) => entry.id !== id);
      if (publishers.length === active.publishers.length) {
        await this.#confirmRegistrySync();
        return publisherMetadata(publishers);
      }
      await this.#publish(new Map(this.#active).set(site, { ...active, publishers }));
      for (const release of this.#releases.values()) {
        if (release.site === site && release.actorId === id && release.state === 'staged') await this.#retire(release);
      }
      this.#assertRegistrySync();
      return publisherMetadata(publishers);
    });
  }

  siteAccess(site, actor = null) {
    return this.#serial(async () => {
      this.#authorizeOwner(site, actor);
      await this.#confirmRegistrySync();
      return accessMetadata(this.#site(site).passwords);
    });
  }

  siteRequiresPassword(site) {
    return this.#site(site).passwords.length !== 0;
  }

  addPassword(site, input, actor = null) {
    return this.#serial(async () => {
      this.#authorizeOwner(site, actor);
      const { passwords } = this.#site(site);
      if (passwords.length >= MAX_PASSWORDS) throw new HostError(409, 'Site password limit reached');
      if (passwords.some(({ name }) => name.toLowerCase() === input.name.toLowerCase()) || await findPassword(input.password, passwords)) {
        throw new HostError(409, 'Site already has that password or name');
      }
      return this.#setPasswords(site, [...passwords, await makePassword(input)]);
    });
  }

  removePassword(site, id, actor = null) {
    return this.#serial(async () => {
      this.#authorizeOwner(site, actor);
      const { passwords } = this.#site(site);
      if (!passwords.some((password) => password.id === id)) {
        await this.#confirmRegistrySync();
        return accessMetadata(passwords);
      }
      if (passwords.length === 1) throw new HostError(409, 'Make the site public explicitly before removing the last password');
      return this.#setPasswords(site, passwords.filter((password) => password.id !== id));
    });
  }

  makePublic(site, actor = null) {
    return this.#serial(async () => {
      this.#authorizeOwner(site, actor);
      if (this.#site(site).passwords.length === 0) {
        await this.#confirmRegistrySync();
        return accessMetadata([]);
      }
      return this.#setPasswords(site, []);
    });
  }

  async #setPasswords(site, passwords) {
    const active = this.#site(site);
    await this.#publish(new Map(this.#active).set(site, { ...active, passwords }));
    this.#assertRegistrySync();
    return accessMetadata(passwords);
  }

  async #confirmRegistrySync() {
    await this.#flushRegistry();
    this.#assertRegistrySync();
  }

  #assertRegistrySync() {
    if (this.#registryNeedsSync) throw new HostError(503, 'Site access durability could not be confirmed');
  }

  async unlock(site, password) {
    const { passwords } = this.#site(site);
    const id = await findPassword(password, passwords);
    const active = this.#site(site);
    if (active.passwords.length === 0) return { public: true };
    return { id: id && active.passwords.some((entry) => entry.id === id) ? id : undefined };
  }

  async #publish(next, accounts = this.#accounts, owners = this.#owners) {
    const temporary = join(this.home, `.active-${randomUUID()}`);
    try {
      await writeJson(temporary, {
        version: accounts.size ? 4 : 3,
        ...(accounts.size ? { accounts: [...accounts.values()], ownedSites: Array.from(owners, ([site, ownerId]) => ({ site, ownerId })) } : {}),
        releases: Array.from(next, ([site, { release, passwords, publishers }]) => ({
          site, id: release.id, actorId: release.actorId, routeMode: release.routeMode, passwords, publishers,
        })),
      });
      await rename(temporary, this.index);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    this.#active = next;
    this.#accounts = accounts;
    this.#owners = owners;
    this.#registryNeedsSync = true;
    await this.#flushRegistry();
  }

  async #flushRegistry() {
    if (!this.#registryNeedsSync) return;
    try {
      await syncDirectory(this.home);
      this.#registryNeedsSync = false;
    } catch {
      // 新活动表已在线，但先前的表可能还会在崩溃后恢复。保留其引用的版本直到刷新成功。
    }
  }

  async #verifyFiles(release) {
    for (const [path, size] of release.files) {
      const file = await openRegular(join(release.path, path), size);
      await file.close();
    }
  }

  async #retire(release, wasActive = false) {
    release.state = 'retired';
    release.protectUntilSync = wasActive;
    if (release.writes.size) {
      release.aborted.abort();
      await Promise.allSettled(release.writes.values());
    }
    await this.#removeRetired(release);
  }

  async #removeRetired(release) {
    if (release.state !== 'retired' || release.reads !== 0 || (release.protectUntilSync && this.#registryNeedsSync)) return;
    try {
      await rm(release.path, { recursive: true, force: true });
      this.#releases.delete(release.id);
    } catch {
      // 保留占用额度，之后再次清理。当前活动版本由活动表独立控制。
    }
  }

  async #collectInactive() {
    await this.#flushRegistry();
    const now = Date.now();
    for (const release of this.#releases.values()) {
      if (release.state === 'staged' && release.writes.size === 0 && now - release.updatedAt >= STAGING_TTL) await this.#retire(release);
      else if (release.state === 'retired') await this.#removeRetired(release);
    }
  }

  sweep() {
    return this.#serial(() => this.#collectInactive());
  }

  async openPublished(site, path, credential) {
    const { release, passwords } = this.#site(site);
    if (passwords.length && !passwords.some(({ id }) => id === credential)) throw new HostError(401, 'Site password required');
    const size = release.files.get(path);
    if (size === undefined) throw new HostError(404, 'Site file not found');
    if (this.#reading >= MAX_READS) throw new HostError(429, 'Too many concurrent site reads');
    this.#reading++;
    release.reads++;
    const end = () => {
      this.#reading--;
      release.reads--;
      if (release.state === 'retired' && release.reads === 0) void this.sweep().catch(() => undefined);
    };
    try {
      const file = await openRegular(join(release.path, path), size);
      return { file, size, close: async () => {
        try { await file.close(); } finally { end(); }
      } };
    } catch (error) {
      end();
      throw error;
    }
  }
}
