import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

const decoder = new TextDecoder('utf-8', { fatal: true });
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
const metadata = (path: string) => lstat(path).catch((error: unknown) => { if (missing(error)) return null; throw error; });
export const OBSIDIAN_PROFILES_AMBIGUOUS = '找到多个 Obsidian 配置目录。请保留标准 .obsidian，或在副本中只保留要导入的配置目录。';
const knownFiles = ['daily-notes.json', 'bookmarks.json', 'appearance.json', 'hotkeys.json', 'workspace.json', 'workspace', 'workspaces.json', 'app.json'];
const standardProfile = '.obsidian';
const validProfileName = (name: string) => name.length > 1 && name.startsWith('.') && !name.startsWith('..') &&
  name.toLowerCase() !== '.obsidian' && Buffer.byteLength(name) <= 128 &&
  !/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]|[. ]$/u.test(name);

async function discoverProfiles(root: string): Promise<{ names: string[]; standardConfigured: boolean }> {
  const names = await readdir(root, { withFileTypes: true });
  const hasConfig = async (directory: string) => {
    const entries = await readdir(directory);
    return knownFiles.some((file) => entries.includes(file));
  };
  const standard = join(root, standardProfile);
  const standardEntry = names.find(({ name }) => name === standardProfile);
  if (standardEntry && !standardEntry.isDirectory()) throw new Error('Obsidian 配置目录不是普通目录。');
  const standardConfigured = !!standardEntry && await hasConfig(standard);
  const hidden = names.filter((entry) => entry.isDirectory() && validProfileName(entry.name));
  if (hidden.length > 64) throw new Error(OBSIDIAN_PROFILES_AMBIGUOUS);
  const candidates: string[] = [];
  for (const { name } of hidden) {
    if (await hasConfig(join(root, name))) candidates.push(name);
  }
  candidates.sort();
  if (standardEntry) standardConfigured ? candidates.unshift(standardProfile) : candidates.push(standardProfile);
  return { names: candidates, standardConfigured };
}

export async function listObsidianProfiles(root: string): Promise<string[]> {
  return (await discoverProfiles(await realpath(root))).names;
}

/** 使用一个固定资料夹，不把来自不同配置目录的设置混在一起。 */
async function configDirectory(root: string, profile?: string): Promise<string | null> {
  const { names, standardConfigured } = await discoverProfiles(root);
  if (profile !== undefined) {
    if (!names.includes(profile)) throw new Error('Obsidian 配置目录已移除或不可用，请重新选择。');
    return join(root, profile);
  }
  if (standardConfigured) return join(root, standardProfile);
  if (names.filter((name) => name !== standardProfile).length > 1) throw new Error(OBSIDIAN_PROFILES_AMBIGUOUS);
  return names[0] ? join(root, names[0]) : null;
}

/** 只从用户选定的库读取 Obsidian 日记配置。存在配置目录时，缺省文件表示使用 Obsidian 默认值。 */
export async function readObsidianDailyNotes(root: string, profile?: string): Promise<string | null> {
  return readObsidianConfig(await configDirectory(await realpath(root), profile), 'daily-notes.json', 64 * 1024, '日记设置', '{}');
}

export async function readObsidianBookmarks(root: string, profile?: string): Promise<string | null> {
  return readObsidianConfig(await configDirectory(await realpath(root), profile), 'bookmarks.json', 4 * 1024 * 1024, '书签', null);
}

export async function readObsidianImportSettings(root: string, profile?: string) {
  const directory = await configDirectory(await realpath(root), profile);
  return Promise.allSettled([
    readObsidianConfig(directory, 'daily-notes.json', 64 * 1024, '日记设置', '{}'),
    readObsidianConfig(directory, 'bookmarks.json', 4 * 1024 * 1024, '书签', null),
  ] as const);
}

export async function readObsidianDesktopSettings(root: string, profile?: string) {
  const directory = await configDirectory(await realpath(root), profile);
  const files = [
    ['appearance', 'appearance.json', 64 * 1024, '外观设置'], ['hotkeys', 'hotkeys.json', 256 * 1024, '快捷键设置'],
    ['workspace', 'workspace.json', 2 * 1024 * 1024, '当前布局'], ['workspaces', 'workspaces.json', 4 * 1024 * 1024, '保存的布局'],
  ] as const;
  const results = await Promise.allSettled(files.map(async ([key, name, bytes, label]) => {
    const current = await readObsidianConfig(directory, name, bytes, label, null);
    return current === null && key === 'workspace' ? readObsidianConfig(directory, 'workspace', bytes, label, null) : current;
  }));
  const settings: Partial<Record<(typeof files)[number][0], string>> = {};
  const issues: string[] = [];
  files.forEach(([key, , , label], index) => {
    const result = results[index]!;
    if (result.status === 'rejected') issues.push(`无法读取 Obsidian ${label}。`);
    else if (result.value !== null) settings[key] = result.value;
  });
  return { ...settings, issues };
}

async function readObsidianConfig(directory: string | null, name: string,
  maximumBytes: number, label: string, fallback: string | null): Promise<string | null> {
  if (!directory) return null;
  const folder = await metadata(directory);
  if (!folder) return null;
  if (!folder.isDirectory()) throw new Error('Obsidian 配置目录不是普通目录。');

  const path = join(directory, name);
  const listed = (await readdir(directory)).includes(name);
  const named = listed ? await metadata(path) : null;
  if (!named) return fallback;
  if (!named.isFile()) throw new Error(`Obsidian ${label}不是普通文件。`);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const activeDirectory = await lstat(directory);
    const info = await handle.stat();
    if (!activeDirectory.isDirectory() || activeDirectory.dev !== folder.dev || activeDirectory.ino !== folder.ino ||
        !info.isFile() || info.dev !== named.dev || info.ino !== named.ino) throw new Error('Obsidian 配置已变更，请重新读取。');
    if (info.size > maximumBytes) throw new Error(`Obsidian ${label}文件超过 ${maximumBytes / 1024} KB。`);
    const buffer = Buffer.alloc(info.size + 1);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const [afterward, finalDirectory, finalNamed] = await Promise.all([handle.stat(), lstat(directory), lstat(path)]);
    if (read !== info.size || afterward.mtimeMs !== info.mtimeMs || afterward.ctimeMs !== info.ctimeMs ||
        finalDirectory.dev !== folder.dev || finalDirectory.ino !== folder.ino ||
        finalNamed.dev !== info.dev || finalNamed.ino !== info.ino || !finalNamed.isFile()) {
      throw new Error('Obsidian 配置已变更，请重新读取。');
    }
    try { return decoder.decode(buffer.subarray(0, read)); }
    catch { throw new Error(`Obsidian ${label}需要 UTF-8 编码。`); }
  } finally { await handle.close(); }
}
