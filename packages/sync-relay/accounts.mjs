import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { READ_FILE, RelayError } from './storage.mjs';

const ledgerName = '.hub-accounts.json';
const stagedName = '.hub-accounts.tmp';
const maxLedgerBytes = 4 * 1024 * 1024;
export const maxPreferencePayloadBytes = 48 * 1024;
export const maxBookmarkPayloadBytes = 512 * 1024;
const maxPendingMutations = 32;
const maxVaultDevices = 128;
const maxPreferenceDevices = 16;
const preferenceDeviceLifetime = 90 * 24 * 60 * 60 * 1000;
const defaults = Object.freeze({ accounts: 64, vaultsPerAccount: 8, devicesPerVault: 16,
  membersPerVault: 20, sharesPerAccount: 32, sessionsPerAccount: 8, passwordJobs: 2,
  sessionTtlMs: 30 * 24 * 60 * 60 * 1000 });
const accountPattern = /^[a-z0-9][a-z0-9._@+-]{2,63}$/u;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;
const hashPattern = /^[0-9a-f]{64}$/u;
const saltPattern = /^[0-9a-f]{32}$/u;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const unsafeText = /[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u;
const writeFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const deriveKey = promisify(scrypt);
// 保持同等内存难度的同时限制每次口令验证的内存，留出同步数据处理所需的空间。
const scryptOptions = { N: 32_768, r: 8, p: 3, maxmem: 40 * 1024 * 1024 };
const dummySalt = randomBytes(16).toString('hex');
const dummyDigest = randomBytes(32);

const invalid = () => new RelayError(400, 'Invalid account fields');
const unauthorized = () => new RelayError(401, 'Invalid credentials');
const inviteRequired = () => new RelayError(403, 'Signup is not available with this invitation');
const absent = () => new RelayError(404, 'Account resource not found');
const duplicate = () => new RelayError(409, 'Account already exists');
const limited = () => new RelayError(429, 'Account service limit reached');
const unavailable = () => new RelayError(503, 'Account storage unavailable');

function exact(object, ...keys) {
  return object !== null && typeof object === 'object' && !Array.isArray(object) &&
    Object.keys(object).length === keys.length && keys.every((key) => Object.hasOwn(object, key));
}

function accountName(name) {
  if (typeof name !== 'string' || name.length > 128) return undefined;
  const input = name.trim();
  if (/[^\x00-\x7f]/u.test(input)) return undefined;
  const account = input.toLowerCase();
  return accountPattern.test(account) ? account : undefined;
}

function displayName(value) {
  if (typeof value !== 'string' || value.length > 160 || unsafeText.test(value)) return undefined;
  const name = value.trim();
  return name.length > 0 && name.length <= 80 ? name : undefined;
}

function validPassword(password) {
  return typeof password === 'string' && password.length >= 12 && password.length <= 256 &&
    password.trim() !== '' && !unsafeText.test(password);
}

function usableInvite(invite) {
  return typeof invite === 'string' && invite.length <= 256 && invite.trim() !== '' && !unsafeText.test(invite);
}

function id(value) { return typeof value === 'string' && value.length === 36 && idPattern.test(value); }
function timestamp(value) { return Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000; }
function matches(value, pattern) { return typeof value === 'string' && pattern.test(value); }
function token() { return randomBytes(32).toString('base64url'); }
function digest(value) { return createHash('sha256').update(value, 'utf8').digest('hex'); }

function encryptedPreferencePayload(value) {
  if (typeof value !== 'string' || value.length > maxPreferencePayloadBytes || value.length < 72 || value.length % 4 !== 0) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.toString('base64') === value && bytes.subarray(0, 4).toString('ascii') === 'PRF1' &&
    bytes.subarray(20, 24).toString('ascii') === 'CRS1';
}

function validPreferences(value) {
  return value === null || (exact(value, 'revision', 'payload', 'updatedAt') && id(value.revision) &&
    timestamp(value.updatedAt) && encryptedPreferencePayload(value.payload));
}

function encryptedBookmarkPayload(value) {
  if (typeof value !== 'string' || value.length > maxBookmarkPayloadBytes || value.length < 72 || value.length % 4 !== 0) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.toString('base64') === value && bytes.subarray(0, 4).toString('ascii') === 'BKM1' &&
    bytes.subarray(20, 24).toString('ascii') === 'CRS1';
}

async function loadBookmarkProfile(file) {
  let handle;
  try { handle = await open(file, READ_FILE); }
  catch (error) { if (error.code === 'ENOENT') return null; throw unavailable(); }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBookmarkPayloadBytes + 256) throw unavailable();
    const bytes = await handle.readFile();
    if (bytes.length !== stat.size) throw unavailable();
    const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!exact(result, 'revision', 'payload', 'updatedAt') || !id(result.revision) ||
        !timestamp(result.updatedAt) || !encryptedBookmarkPayload(result.payload)) throw unavailable();
    return result;
  } catch { throw unavailable(); }
  finally { await handle.close().catch(() => {}); }
}

function unique(set, value) {
  if (set.has(value)) return false;
  set.add(value);
  return true;
}

function validateLedger(data) {
  if (!exact(data, 'version', 'accounts') || ![1, 2, 3, 4].includes(data.version) || !Array.isArray(data.accounts) ||
      data.accounts.length > defaults.accounts) throw unavailable();
  const legacy = data.version === 1;
  const registered = new Set(data.accounts.map((record) => record?.account));
  const accounts = new Set();
  const vaults = new Set();
  const devices = new Set();
  const hashes = new Set();
  const shares = new Map();
  for (const account of data.accounts) {
    const fields = ['account', 'salt', 'passwordDigest', 'vaults', 'sessions'];
    if (data.version >= 3) fields.push('preferences');
    if (data.version >= 4) fields.push('preferenceDevices');
    if (!exact(account, ...fields) ||
        !matches(account.account, accountPattern) || !unique(accounts, account.account) ||
        !matches(account.salt, saltPattern) || !matches(account.passwordDigest, hashPattern) ||
        !Array.isArray(account.vaults) || account.vaults.length > defaults.vaultsPerAccount ||
        !Array.isArray(account.sessions) || account.sessions.length > defaults.sessionsPerAccount) throw unavailable();
    if (data.version < 3) account.preferences = null;
    if (data.version < 4) account.preferenceDevices = [];
    if (!validPreferences(account.preferences)) throw unavailable();
    if (!Array.isArray(account.preferenceDevices) || account.preferenceDevices.length > maxPreferenceDevices) throw unavailable();
    for (const device of account.preferenceDevices) {
      if (!exact(device, 'id', 'hash', 'expiresAt') || !id(device.id) || !unique(devices, device.id) ||
          !matches(device.hash, hashPattern) || !unique(hashes, device.hash) || !timestamp(device.expiresAt)) throw unavailable();
    }
    for (const session of account.sessions) {
      if (!exact(session, 'hash', 'expiresAt') || !matches(session.hash, hashPattern) ||
          !unique(hashes, session.hash) || !timestamp(session.expiresAt)) throw unavailable();
    }
    for (const vault of account.vaults) {
      if (!(legacy ? exact(vault, 'id', 'name', 'devices') : exact(vault, 'id', 'name', 'devices', 'members')) ||
          !id(vault.id) || !unique(vaults, vault.id) ||
          typeof vault.name !== 'string' || displayName(vault.name) !== vault.name ||
          !Array.isArray(vault.devices) || vault.devices.length > (legacy ? defaults.devicesPerVault : maxVaultDevices)) throw unavailable();
      if (legacy) vault.members = [];
      if (!Array.isArray(vault.members) || vault.members.length > defaults.membersPerVault) throw unavailable();
      const active = new Set([account.account]);
      const invited = new Set([account.account]);
      for (const member of vault.members) {
        if (!exact(member, 'account', 'status') || !registered.has(member.account) || !unique(invited, member.account) ||
            !['pending', 'active'].includes(member.status)) throw unavailable();
        if (member.status === 'active') active.add(member.account);
        const count = (shares.get(member.account) ?? 0) + 1;
        if (count > defaults.sharesPerAccount) throw unavailable();
        shares.set(member.account, count);
      }
      const deviceCounts = new Map();
      for (const device of vault.devices) {
        if (!(legacy ? exact(device, 'id', 'name', 'createdAt', 'hash') : exact(device, 'id', 'name', 'createdAt', 'hash', 'account')) ||
            !id(device.id) || !unique(devices, device.id) ||
            typeof device.name !== 'string' || displayName(device.name) !== device.name || !timestamp(device.createdAt) ||
            !matches(device.hash, hashPattern) || !unique(hashes, device.hash)) throw unavailable();
        if (legacy) device.account = account.account;
        const count = (deviceCounts.get(device.account) ?? 0) + 1;
        if (!active.has(device.account) || count > defaults.devicesPerVault) throw unavailable();
        deviceCounts.set(device.account, count);
      }
    }
  }
  data.version = 4;
  return data;
}

async function loadLedger(file) {
  let handle;
  try {
    handle = await open(file, READ_FILE);
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 4, accounts: [] };
    throw unavailable();
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxLedgerBytes ||
        (process.platform !== 'win32' && (info.mode & 0o777) !== 0o600)) throw unavailable();
    const bytes = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== info.size) throw unavailable();
    return validateLedger(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))));
  } catch {
    throw unavailable();
  } finally {
    await handle.close().catch(() => {});
  }
}

async function persistLedger(root, file, staged, data) {
  const bytes = Buffer.from(JSON.stringify(data));
  if (bytes.length > maxLedgerBytes) throw limited();
  let handle;
  let ownsStagedFile = false;
  try {
    handle = await open(staged, writeFlags, 0o600);
    ownsStagedFile = true;
    await handle.chmod(0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(staged, file);
    ownsStagedFile = false;
  } catch {
    throw unavailable();
  } finally {
    await handle?.close().catch(() => {});
    if (ownsStagedFile) await unlink(staged).catch(() => {});
  }
  // 文件已经提交；目录同步在平台支持时增强断电恢复保证。
  try {
    const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await directory.sync(); }
    finally { await directory.close(); }
  } catch { /* 部分文件系统不允许同步目录描述符。 */ }
}

function indexLedger(data) {
  const accounts = new Map();
  const sessions = new Map();
  const devices = new Map();
  const preferenceDevices = new Map();
  const vaults = new Map();
  const shares = new Map();
  for (const account of data.accounts) {
    accounts.set(account.account, account);
    for (const device of account.preferenceDevices) preferenceDevices.set(device.hash, { ...device, account: account.account });
    for (const session of account.sessions) sessions.set(session.hash, { account: account.account, expiresAt: session.expiresAt });
    for (const vault of account.vaults) {
      vaults.set(vault.id, { vault, owner: account.account });
      for (const member of vault.members) {
        const entries = shares.get(member.account) ?? [];
        entries.push({ id: vault.id, name: vault.name, owner: account.account, status: member.status });
        shares.set(member.account, entries);
      }
      for (const device of vault.devices) devices.set(device.hash, { vaultId: vault.id, id: device.id, account: device.account });
    }
  }
  return { data, accounts, sessions, devices, vaults, shares, preferenceDevices };
}

function canManageDevice(caller, owner, device) {
  return caller === owner || caller === device.account;
}

function checkedName(input) {
  const name = exact(input, 'name') && displayName(input.name);
  if (!name) throw invalid();
  return name;
}

export async function openHubAccounts({ root: location, signupToken, now = Date.now, limits: overrides = {} } = {}) {
  const limits = { ...defaults, ...overrides };
  if (typeof location !== 'string' || !location.trim() || typeof now !== 'function' ||
      Object.entries(limits).some(([key, value]) => !Number.isSafeInteger(value) || value < 1 ||
        !Object.hasOwn(defaults, key) || value > defaults[key])) throw unavailable();
  const signupClosed = signupToken === undefined || signupToken === null || (typeof signupToken === 'string' && !signupToken.trim());
  if (!signupClosed && !usableInvite(signupToken)) throw unavailable();
  const inviteHash = signupClosed ? undefined : Buffer.from(digest(signupToken), 'hex');
  let root;
  try {
    await mkdir(location, { recursive: true, mode: 0o700 });
    if (!(await lstat(location)).isDirectory()) throw unavailable();
    root = await realpath(location);
  } catch { throw unavailable(); }
  const file = join(root, ledgerName);
  const staged = join(root, stagedName);
  let current = indexLedger(await loadLedger(file));
  try { await unlink(staged); }
  catch (error) { if (error.code !== 'ENOENT') throw unavailable(); }

  let tail = Promise.resolve();
  let pending = 0;
  let passwordJobs = 0;
  let closed = false;

  function time() {
    const value = now();
    if (!timestamp(value)) throw unavailable();
    return value;
  }

  async function passwordKey(password, salt) {
    if (closed) throw unavailable();
    if (passwordJobs >= limits.passwordJobs) throw limited();
    passwordJobs++;
    try { return await deriveKey(password, Buffer.from(salt, 'hex'), 32, scryptOptions); }
    catch { throw unavailable(); }
    finally { passwordJobs--; }
  }

  async function queueMutation(operation) {
    if (closed) throw unavailable();
    if (pending >= maxPendingMutations) throw limited();
    pending++;
    const next = tail.then(operation);
    tail = next.then(() => {}, () => {});
    try { return await next; }
    finally { pending--; }
  }

  function mutate(apply) {
    return queueMutation(async () => {
      const data = structuredClone(current.data);
      const result = apply(data);
      const next = indexLedger(data);
      await persistLedger(root, file, staged, data);
      current = next;
      return result;
    });
  }

  function authorizedDevice(vaultId, credential) {
    const hash = matches(credential, tokenPattern) ? digest(credential) : undefined;
    const device = current.devices.get(hash);
    if (!device || device.vaultId !== vaultId) throw unauthorized();
    return device;
  }

  function bookmarkFile(vaultId, account) {
    return join(root, '.hub-bookmarks-' + digest(vaultId + '\u0000' + account) + '.json');
  }

  function sessionFor(credential) {
    const hash = matches(credential, tokenPattern) ? digest(credential) : undefined;
    const session = current.sessions.get(hash);
    if (!session || session.expiresAt <= time()) throw unauthorized();
    return { account: session.account, hash };
  }

  function preferenceDeviceFor(credential) {
    const device = matches(credential, tokenPattern) ? current.preferenceDevices.get(digest(credential)) : undefined;
    if (!device || device.expiresAt <= time()) throw unauthorized();
    return device;
  }

  function preferenceAccount(credential) {
    if (matches(credential, tokenPattern) && current.sessions.has(digest(credential))) return sessionFor(credential).account;
    return preferenceDeviceFor(credential).account;
  }

  function issueCredential() {
    const secret = token();
    const hash = digest(secret);
    if (current.sessions.has(hash) || current.devices.has(hash) || current.preferenceDevices.has(hash)) throw unavailable();
    return { secret, hash };
  }

  function issueSession(account) {
    const { secret, hash } = issueCredential();
    const issuedAt = time();
    const expiresAt = issuedAt + limits.sessionTtlMs;
    if (!timestamp(expiresAt)) throw unavailable();
    // 新登录仍可使用账号，超过上限时撤销最旧的有效会话。
    const active = account.sessions.filter((session) => session.expiresAt > issuedAt);
    account.sessions = active.slice(Math.max(0, active.length - limits.sessionsPerAccount + 1));
    account.sessions.push({ hash, expiresAt });
    return { account: account.account, session: secret };
  }

  function changeAccount(credential, update) {
    sessionFor(credential);
    return mutate((data) => {
      // 排队期间可能发生登出或会话过期，切换到队首时重新校验。
      const { account, hash } = sessionFor(credential);
      return update(data.accounts.find((item) => item.account === account), hash, data);
    });
  }

  function vaultAccess(vaultId, caller, access) {
    const entry = current.vaults.get(vaultId);
    if (!entry) throw absent();
    if (access === 'owner' && entry.owner === caller) return entry;
    if (access === 'active' && entry.owner === caller) return entry;
    if (entry.vault.members.some(({ account, status }) => account === caller && status === access)) return entry;
    throw absent();
  }

  function changeVault(session, vaultId, access, update) {
    return changeAccount(session, (caller, _hash, data) => {
      const { owner } = vaultAccess(vaultId, caller.account, access);
      const vault = data.accounts.find(({ account }) => account === owner).vaults.find(({ id }) => id === vaultId);
      return update(vault, caller.account, owner);
    });
  }

  return {
    async register(input) {
      if (!exact(input, 'account', 'password', 'invite')) throw invalid();
      if (!inviteHash || !usableInvite(input.invite) || !timingSafeEqual(Buffer.from(digest(input.invite), 'hex'), inviteHash)) throw inviteRequired();
      const account = accountName(input.account);
      if (!account || !validPassword(input.password)) throw invalid();
      if (current.accounts.has(account)) throw duplicate();
      if (current.accounts.size >= limits.accounts) throw limited();
      const salt = randomBytes(16).toString('hex');
      const passwordDigest = (await passwordKey(input.password, salt)).toString('hex');
      return mutate((data) => {
        if (current.accounts.has(account)) throw duplicate();
        if (current.accounts.size >= limits.accounts) throw limited();
        const record = { account, salt, passwordDigest, vaults: [], sessions: [], preferences: null, preferenceDevices: [] };
        data.accounts.push(record);
        return issueSession(record);
      });
    },
    async login(input) {
      if (!exact(input, 'account', 'password') || !validPassword(input.password)) throw unauthorized();
      const account = accountName(input.account);
      if (!account) throw unauthorized();
      const record = current.accounts.get(account);
      // 不存在的账号也执行等成本的口令派生并进行同长度比较。
      const candidate = await passwordKey(input.password, record?.salt ?? dummySalt);
      if (!timingSafeEqual(candidate, record ? Buffer.from(record.passwordDigest, 'hex') : dummyDigest) || !record) throw unauthorized();
      return mutate((data) => issueSession(data.accounts.find((item) => item.account === account)));
    },
    async logout(session) {
      await changeAccount(session, (account, hash) => {
        account.sessions = account.sessions.filter((item) => item.hash !== hash);
      });
    },
    readPreferences(session) {
      const account = preferenceAccount(session);
      const preferences = current.accounts.get(account).preferences;
      return preferences && { ...preferences };
    },
    savePreferences(session, input) {
      if (!exact(input, 'revision', 'payload') || (input.revision !== null && !id(input.revision)) ||
          !encryptedPreferencePayload(input.payload)) throw invalid();
      preferenceAccount(session);
      return mutate((data) => {
        const name = preferenceAccount(session);
        const account = data.accounts.find((item) => item.account === name);
        if ((account.preferences?.revision ?? null) !== input.revision) throw new RelayError(409, 'Preferences revision has changed');
        const preferences = { revision: randomUUID(), payload: input.payload, updatedAt: time() };
        account.preferences = preferences;
        return { ...preferences };
      });
    },
    issuePreferenceDevice(session) {
      return changeAccount(session, (account) => {
        const currentTime = time();
        account.preferenceDevices = account.preferenceDevices.filter((device) => device.expiresAt > currentTime);
        if (account.preferenceDevices.length >= maxPreferenceDevices) throw limited();
        const expiresAt = currentTime + preferenceDeviceLifetime;
        if (!timestamp(expiresAt)) throw unavailable();
        const { secret, hash } = issueCredential();
        const id = randomUUID();
        account.preferenceDevices.push({ id, hash, expiresAt });
        return { id, token: secret, expiresAt };
      });
    },
    revokePreferenceDevice(token) {
      preferenceDeviceFor(token);
      return mutate((data) => {
        const device = preferenceDeviceFor(token);
        const account = data.accounts.find((item) => item.account === device.account);
        account.preferenceDevices = account.preferenceDevices.filter(({ id }) => id !== device.id);
      });
    },
    listVaults(session) {
      const { account } = sessionFor(session);
      const owned = current.accounts.get(account).vaults.map(({ id, name }) => ({ id, name }));
      const joined = (current.shares.get(account) ?? []).filter(({ status }) => status === 'active')
        .map(({ id, name, owner }) => ({ id, name, owner }));
      return [...owned, ...joined];
    },
    async createVault(session, input) {
      const name = checkedName(input);
      return changeAccount(session, (owner) => {
        if (owner.vaults.length >= limits.vaultsPerAccount) throw limited();
        const id = randomUUID();
        owner.vaults.push({ id, name, devices: [], members: [] });
        return { id, name };
      });
    },
    listDevices(session, vaultId) {
      const { account } = sessionFor(session);
      const { vault, owner } = vaultAccess(vaultId, account, 'active');
      return vault.devices.filter((device) => canManageDevice(account, owner, device))
        .map(({ id, name, createdAt, account: holder }) => holder === account ? { id, name, createdAt } : { id, name, createdAt, account: holder });
    },
    async createDevice(session, vaultId, input) {
      const name = checkedName(input);
      return changeVault(session, vaultId, 'active', (vault, account) => {
        if (vault.devices.length >= maxVaultDevices ||
            vault.devices.filter((device) => device.account === account).length >= limits.devicesPerVault) throw limited();
        const { secret, hash } = issueCredential();
        const device = { id: randomUUID(), name, createdAt: time() };
        vault.devices.push({ ...device, hash, account });
        return { device, token: secret };
      });
    },
    async revokeDevice(session, vaultId, deviceId) {
      await changeVault(session, vaultId, 'active', (vault, account, owner) => {
        const position = id(deviceId) ? vault.devices.findIndex((device) => device.id === deviceId && canManageDevice(account, owner, device)) : -1;
        if (position < 0) throw absent();
        vault.devices.splice(position, 1);
      });
    },
    listMembers(session, vaultId) {
      const { account } = sessionFor(session);
      const { vault } = vaultAccess(vaultId, account, 'owner');
      return vault.members.map((member) => ({ ...member }));
    },
    async inviteMember(session, vaultId, input) {
      const target = exact(input, 'account') && accountName(input.account);
      if (!target) throw invalid();
      return changeVault(session, vaultId, 'owner', (vault, owner) => {
        if (target === owner) throw invalid();
        if (!current.accounts.has(target)) throw absent();
        if (vault.members.some(({ account }) => account === target)) throw new RelayError(409, 'Account already invited or joined');
        if (vault.members.length >= limits.membersPerVault || (current.shares.get(target)?.length ?? 0) >= limits.sharesPerAccount) throw limited();
        const member = { account: target, status: 'pending' };
        vault.members.push(member);
        return member;
      });
    },
    listInvitations(session) {
      const { account } = sessionFor(session);
      return (current.shares.get(account) ?? []).filter(({ status }) => status === 'pending')
        .map(({ id, name, owner }) => ({ id, name, owner }));
    },
    async acceptInvitation(session, vaultId) {
      await changeVault(session, vaultId, 'pending', (vault, account) => {
        vault.members.find((member) => member.account === account).status = 'active';
      });
    },
    async declineInvitation(session, vaultId) {
      await changeVault(session, vaultId, 'pending', (vault, account) => {
        vault.members = vault.members.filter((member) => member.account !== account);
      });
    },
    removeMember(session, vaultId, target) {
      if (!target || accountName(target) !== target) throw invalid();
      return changeVault(session, vaultId, 'active', (vault, account, owner) => {
        if (target === owner || (account !== owner && account !== target) || !vault.members.some((member) => member.account === target)) throw absent();
        const revoked = vault.devices.filter((device) => device.account === target).map(({ id }) => id);
        vault.devices = vault.devices.filter((device) => device.account !== target);
        vault.members = vault.members.filter((member) => member.account !== target);
        return revoked;
      });
    },
    authorizeDevice(vaultId, credential) {
      return authorizedDevice(vaultId, credential).id;
    },
    async readBookmarkProfile(vaultId, credential) {
      const { account } = authorizedDevice(vaultId, credential);
      const profile = await loadBookmarkProfile(bookmarkFile(vaultId, account));
      authorizedDevice(vaultId, credential);
      return { account, profile };
    },
    async saveBookmarkProfile(vaultId, credential, input) {
      authorizedDevice(vaultId, credential);
      if (!exact(input, 'account', 'revision', 'payload') || (input.revision !== null && !id(input.revision)) ||
          !encryptedBookmarkPayload(input.payload)) throw invalid();
      return queueMutation(async () => {
        const { account } = authorizedDevice(vaultId, credential);
        if (account !== input.account) throw unauthorized();
        const path = bookmarkFile(vaultId, account);
        const previous = await loadBookmarkProfile(path);
        if ((previous?.revision ?? null) !== input.revision) throw new RelayError(409, 'Bookmark profile revision has changed');
        const profile = { revision: randomUUID(), payload: input.payload, updatedAt: time() };
        await persistLedger(root, path, path + '.' + randomUUID() + '.tmp', profile);
        return { account, profile };
      });
    },
    async close() {
      closed = true;
      await tail;
    },
  };
}
