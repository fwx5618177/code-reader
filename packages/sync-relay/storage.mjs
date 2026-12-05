import { createHash } from 'node:crypto';
import { constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { link, lstat, mkdir, open, opendir, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const DEVICE = `devices/${UUID}`;
const HASH = '[0-9a-f]{64}';
const MANIFEST = 'sync\\.json';
const CHANGESET = `${DEVICE}/changes/[0-9]{9,16}\\.json`;
export const UPLOAD_ID = new RegExp(`^${UUID}$`);
const OBJECT = new RegExp(`^(?:${MANIFEST}|${DEVICE}/device\\.json|${CHANGESET}|${DEVICE}/missing-blobs/${HASH}|blobs/${HASH})$`);
const IMMUTABLE = new RegExp(`^(?:${MANIFEST}|${CHANGESET})$`);
const DIRECTORY = new RegExp(`^(?:|devices|blobs|${DEVICE}(?:/changes|/missing-blobs)?)$`);
const MARKER = new RegExp(`^${DEVICE}/missing-blobs/${HASH}$`);
const FIXED_METADATA = new RegExp(`^(?:sync\\.json|${DEVICE}/device\\.json)$`);
const STAGING_DIRECTORY = /^\.relay-uploads-([1-9][0-9]*)-[A-Za-z0-9]{6}$/;
export const READ_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
export const WRITE_FILE = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export class RelayError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function protocolPath(path, type = 'entry') {
  const format = type === 'directory' ? DIRECTORY : type === 'marker' ? MARKER : OBJECT;
  if (typeof path !== 'string' || !(format.test(path) || (type === 'entry' && DIRECTORY.test(path)))) {
    throw new RelayError(400, 'Invalid protocol path');
  }
  return path;
}

export function stagedObjectLimit(path) {
  if (MARKER.test(path)) return 0;
  return FIXED_METADATA.test(path) ? 64 * 1024 : Infinity;
}

function processIsActive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

export function prepareStorage(path) {
  if (typeof path !== 'string' || path.trim() === '') throw new TypeError('Relay storage root is required');
  const location = resolve(path);
  mkdirSync(location, { recursive: true, mode: 0o700 });
  if (!lstatSync(location).isDirectory()) throw new Error('Relay storage root must be a real directory');
  const root = realpathSync(location);
  const staging = mkdtempSync(join(root, `.relay-uploads-${process.pid}-`));
  try {
    // 先建立本进程的目录再检查其它服务实例。并发启动时最多一个实例可继续。
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const staged = join(root, entry.name);
      const pid = Number(STAGING_DIRECTORY.exec(entry.name)?.[1]);
      if (staged === staging || !entry.isDirectory() || !Number.isInteger(pid) || pid > 0x7fffffff) continue;
      if (processIsActive(pid)) throw new Error('Relay storage root is already in use');
      rmSync(staged, { recursive: true, force: true });
    }
    return { root, staging };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

async function pathStat(path) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function parentDirectory(root, path, create) {
  if (!(await pathStat(root))?.isDirectory()) {
    if (create) throw new RelayError(409, 'Relay storage root changed');
    return null;
  }
  const parts = path.split('/');
  const name = parts.pop();
  let directory = root;
  for (const part of parts) {
    directory = join(directory, part);
    let stat = await pathStat(directory);
    if (stat === null && create) {
      try {
        await mkdir(directory, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      stat = await pathStat(directory);
    }
    if (stat === null) return null;
    if (!stat.isDirectory()) {
      if (create) throw new RelayError(409, 'Protocol parent is occupied');
      return null;
    }
  }
  return { directory, name };
}

async function locate(root, path, create = false) {
  const parent = await parentDirectory(root, path, create);
  if (!parent) return null;
  const file = join(parent.directory, parent.name);
  return { file, stat: await pathStat(file) };
}

export function stamp(stat) {
  return createHash('sha256').update(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`).digest('hex');
}

function entry(path, stat) {
  if (!stat || !(DIRECTORY.test(path) ? stat.isDirectory() : stat.isFile())) return null;
  const directory = stat.isDirectory();
  return { name: basename(path) || '.', kind: directory ? 'directory' : 'file', stamp: stamp(stat), size: directory ? 0 : Number(stat.size) };
}

export async function statEntry(root, path) {
  const found = await locate(root, path);
  return entry(path, found?.stat);
}

export async function listEntries(root, path) {
  const found = await locate(root, path);
  if (!found?.stat?.isDirectory()) return [];
  const entries = [];
  const directory = await opendir(found.file);
  for await (const child of directory) {
    const childPath = path ? path + '/' + child.name : child.name;
    if (!DIRECTORY.test(childPath) && !OBJECT.test(childPath)) continue;
    const verified = entry(childPath, await pathStat(join(found.file, child.name)));
    if (verified) entries.push(verified);
  }
  return entries.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
}

export async function readRange(root, path, expected, offset, length) {
  const found = await locate(root, path);
  if (!found?.stat?.isFile()) throw new RelayError(404, 'Object not found');
  let handle;
  try {
    handle = await open(found.file, READ_FILE);
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new RelayError(404, 'Object not found');
    if (stamp(stat) !== expected) throw new RelayError(412, 'Object changed');
    if (BigInt(offset) + BigInt(length) > stat.size) throw new RelayError(416, 'Range is outside the object');
    const bytes = Buffer.alloc(length);
    for (let consumed = 0; consumed < length;) {
      const { bytesRead } = await handle.read(bytes, consumed, length - consumed, offset + consumed);
      if (!bytesRead) throw new RelayError(412, 'Object changed');
      consumed += bytesRead;
    }
    if (stamp(await handle.stat({ bigint: true })) !== expected) throw new RelayError(412, 'Object changed');
    return bytes;
  } catch (error) {
    if (error.code === 'ELOOP' || error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw new RelayError(404, 'Object not found');
    }
    throw error;
  } finally {
    await handle?.close();
  }
}

export async function publishObject(root, path, staging, expected) {
  const immutable = IMMUTABLE.test(path);
  const checkPriorVersion = expected !== undefined && expected !== 'missing';
  const target = await locate(root, path, !checkPriorVersion);
  if (!target) throw new RelayError(412, 'Object changed');
  if (target.stat && !target.stat.isFile()) throw new RelayError(409, 'Object destination is occupied');
  if (immutable && checkPriorVersion) {
    if (!target.stat) throw new RelayError(412, 'Object changed');
    throw new RelayError(409, 'An immutable object already exists');
  }
  if (immutable || expected === 'missing') {
    // 独占发布使用同一文件系统的硬链接，目标由内核保证不会被覆盖。
    try {
      await link(staging, target.file);
    } catch (error) {
      if (error.code === 'EEXIST') throw new RelayError(409, 'Object destination is occupied');
      throw error;
    }
  } else {
    if (checkPriorVersion && (!target.stat || stamp(target.stat) !== expected)) {
      throw new RelayError(412, 'Object changed');
    }
    await rename(staging, target.file);
  }
  // 提交后尽量将目录项也落盘，错误不会把已发布的对象误报为未提交。
  try {
    const directory = await open(dirname(target.file), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch {
    // 部分文件系统不支持同步目录描述符。
  }
}

export async function removeMarker(root, path) {
  const target = await locate(root, path);
  if (!target?.stat) return;
  if (!target.stat.isFile()) throw new RelayError(409, 'Marker destination is occupied');
  try {
    await unlink(target.file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
