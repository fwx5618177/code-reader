import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, rename, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserClip, BrowserClipSummary } from '../../shared/browser-clipper';
import { clipId, isRecord, maxRequestBytes, summarizeClip, tokenPattern, validateClip } from './validation';

export interface ClipperSettings {
  version: 1;
  enabled: boolean;
  port: number | null;
  token: string;
}

const maximumItems = 500;
const headerBytes = 16 * 1024;
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function errorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

export function clipReceipt(clip: BrowserClip): string {
  return createHash('sha256').update(JSON.stringify(clip), 'utf8').digest('hex');
}

async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw new Error('浏览器剪藏存储目录无效。');
}

async function openRegularFile(path: string): Promise<FileHandle | null> {
  let handle: FileHandle | undefined;
  try {
    const named = await lstat(path);
    if (!named.isFile()) return null;
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const actual = await handle.stat();
    if (actual.isFile() && named.dev === actual.dev && named.ino === actual.ino) return handle;
    await handle.close();
    return null;
  } catch (error) {
    await handle?.close().catch(() => {});
    if (errorCode(error, 'ENOENT') || errorCode(error, 'ELOOP')) return null;
    throw error;
  }
}

async function atomicWrite(directory: string, target: string, bytes: string | Buffer, exclusive: boolean): Promise<void> {
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  const staged = await open(temporary, 'wx', 0o600);
  try {
    try {
      await staged.writeFile(bytes);
      await staged.sync();
    } finally {
      await staged.close();
    }
    // 硬链接原子发布完整文件，存在同名目录项时保留原有内容。
    if (exclusive) await link(temporary, target);
    else await rename(temporary, target);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

function parseSettings(contents: string): ClipperSettings {
  const value: unknown = JSON.parse(contents);
  if (!isRecord(value) || value.version !== 1 || typeof value.enabled !== 'boolean' ||
      typeof value.token !== 'string' || !tokenPattern.test(value.token) ||
      (value.port !== null && (typeof value.port !== 'number' || !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535))) {
    throw new Error('浏览器剪藏配对设置无效。');
  }
  return { version: 1, enabled: value.enabled, token: value.token, port: value.port };
}

function parseSpoolName(name: string): string | null {
  const id = name.endsWith('.clip') ? name.slice(0, -5) : '';
  return clipId(id) === id ? id : null;
}

async function readHeader(handle: FileHandle, id: string): Promise<{ summary: BrowserClipSummary; offset: number; size: number } | null> {
  const file = await handle.stat();
  if (file.size <= 0 || file.size > headerBytes + maxRequestBytes) return null;
  const prefix = Buffer.alloc(Math.min(headerBytes, file.size));
  const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
  const separator = prefix.subarray(0, bytesRead).indexOf(10);
  if (separator < 0 || file.size - separator - 1 > maxRequestBytes) return null;
  try {
    const value: unknown = JSON.parse(textDecoder.decode(prefix.subarray(0, separator)));
    const clip = isRecord(value) ? validateClip({ ...value, markdown: '' }) : null;
    if (!clip || clip.id !== id) return null;
    return { summary: summarizeClip(clip), offset: separator + 1, size: file.size };
  } catch {
    return null;
  }
}

export class ClipStorage {
  private readonly inbox: string;
  private readonly settingsPath: string;
  private pendingPreparation: Promise<void> | undefined;

  constructor(private readonly root: string) {
    this.inbox = join(root, 'inbox');
    this.settingsPath = join(root, 'settings.json');
  }

  async loadSettings(): Promise<ClipperSettings | null> {
    await this.prepare();
    const handle = await openRegularFile(this.settingsPath);
    if (!handle) return null;
    try {
      if ((await handle.stat()).size > 1024) throw new Error('浏览器剪藏配对设置无效。');
      return parseSettings(await handle.readFile('utf8'));
    } finally {
      await handle.close();
    }
  }

  async saveSettings(settings: ClipperSettings): Promise<void> {
    await this.prepare();
    await atomicWrite(this.root, this.settingsPath, JSON.stringify(settings), false);
  }

  async list(): Promise<BrowserClipSummary[]> {
    await this.prepare();
    const summaries: BrowserClipSummary[] = [];
    for (const name of await readdir(this.inbox)) {
      const id = parseSpoolName(name);
      if (!id) continue;
      const handle = await openRegularFile(this.path(id));
      if (!handle) continue;
      try {
        const header = await readHeader(handle, id);
        if (header) summaries.push(header.summary);
      } finally {
        await handle.close();
      }
    }
    return summaries.sort((left, right) => right.capturedAt - left.capturedAt || left.id.localeCompare(right.id));
  }

  async read(value: string): Promise<BrowserClip | null> {
    const id = clipId(value);
    if (!id) return null;
    await this.prepare();
    const handle = await openRegularFile(this.path(id));
    if (!handle) return null;
    try {
      const header = await readHeader(handle, id);
      if (!header) return null;
      const bytes = Buffer.alloc(header.size - header.offset);
      let total = 0;
      while (total < bytes.length) {
        const { bytesRead } = await handle.read(bytes, total, bytes.length - total, header.offset + total);
        if (!bytesRead) return null;
        total += bytesRead;
      }
      try {
        return validateClip({ ...header.summary, markdown: textDecoder.decode(bytes) });
      } catch {
        return null;
      }
    } finally {
      await handle.close();
    }
  }

  async receive(clip: BrowserClip): Promise<'new' | 'existing' | 'conflict' | 'full'> {
    await this.prepare();
    const target = this.path(clip.id);
    if (await lstat(target).then(() => true, (error: unknown) => {
      if (errorCode(error, 'ENOENT')) return false;
      throw error;
    })) return this.compareExisting(clip);
    if ((await readdir(this.inbox)).filter(parseSpoolName).length >= maximumItems) return 'full';

    // 首行是有界的元数据，列表可以跳过磁盘中的正文。
    const bytes = Buffer.from(`${JSON.stringify(summarizeClip(clip))}\n${clip.markdown}`, 'utf8');
    try {
      await atomicWrite(this.inbox, target, bytes, true);
      return 'new';
    } catch (error) {
      if (!errorCode(error, 'EEXIST')) throw error;
      return this.compareExisting(clip);
    }
  }

  async remove(value: string, receipt: string): Promise<boolean> {
    const id = clipId(value);
    if (!id || typeof receipt !== 'string' || !/^[a-f0-9]{64}$/u.test(receipt)) throw new Error('剪藏标识或收据无效。');
    await this.prepare();
    try {
      const clip = await this.read(id);
      if (!clip) await lstat(this.path(id));
      if (!clip || clipReceipt(clip) !== receipt) throw new Error('收件箱中的剪藏已变化，请重新打开后再试。');
      await unlink(this.path(id));
      return true;
    } catch (error) {
      if (errorCode(error, 'ENOENT')) return false;
      throw error;
    }
  }

  private prepare(): Promise<void> {
    this.pendingPreparation ??= privateDirectory(this.root).then(() => privateDirectory(this.inbox)).catch((error: unknown) => {
      this.pendingPreparation = undefined;
      throw error;
    });
    return this.pendingPreparation;
  }

  private path(id: string): string {
    return join(this.inbox, `${id}.clip`);
  }

  private async compareExisting(clip: BrowserClip): Promise<'existing' | 'conflict'> {
    const previous = await this.read(clip.id);
    return previous !== null && JSON.stringify(previous) === JSON.stringify(clip) ? 'existing' : 'conflict';
  }
}
