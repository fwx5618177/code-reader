import { app } from 'electron';
import { lstat, mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { entryPath, MANIFEST_FILE, MAX_ENTRY_BYTES, MAX_MANIFEST_BYTES, PLUGIN_ID, pluginContentRevision, readLimited, signingFields } from './package-files';

export const CATALOG_NAME = 'Code Reader 精选';

export interface CatalogPackage {
  manifest: Record<string, unknown> & { id: string; name: string };
  entry: string;
  main: string;
  version: string;
  sha256: string;
}

export function catalogRoot(builtinDir: string): string {
  return join(dirname(builtinDir), 'plugin-catalog');
}

async function resourceIds(root: string, kind: 'directory' | 'file'): Promise<string[]> {
  try {
    if (!(await lstat(root)).isDirectory()) throw new Error('精选目录必须是普通目录');
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter((entry) => PLUGIN_ID.test(entry.name) && (kind === 'directory' ? entry.isDirectory() : entry.isFile()))
      .map((entry) => entry.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function catalogIds(root: string): Promise<string[]> {
  return resourceIds(root, 'directory');
}

export async function hasCatalogPackage(root: string, id: string): Promise<boolean> {
  const dir = join(root, id);
  const validRoots = (await lstat(root).catch(() => null))?.isDirectory() && (await lstat(dir).catch(() => null))?.isDirectory();
  return Boolean(validRoots && (await lstat(join(dir, MANIFEST_FILE)).catch(() => null))?.isFile());
}

export async function readCatalogPackage(root: string, id: string): Promise<CatalogPackage> {
  if (!(await hasCatalogPackage(root, id))) throw new Error('精选插件清单必须是应用目录中的普通文件');
  const dir = join(root, id);
  const metadata = await readLimited(join(dir, MANIFEST_FILE), MAX_MANIFEST_BYTES);
  const manifest = JSON.parse(metadata) as Record<string, unknown> | null;
  const { version, main } = signingFields(manifest);
  if (manifest?.id !== id || typeof manifest.name !== 'string' || !manifest.name.trim() || !version) {
    throw new Error('精选插件的清单无效');
  }
  const path = entryPath(dir, main);
  if (dirname(path) !== dir || !(await lstat(path).catch(() => null))?.isFile()) {
    throw new Error('精选插件入口必须是插件目录中的普通文件');
  }
  const entry = await readLimited(path, MAX_ENTRY_BYTES);
  return { manifest: { ...manifest, id, name: manifest.name }, main, entry, version, sha256: pluginContentRevision(metadata, entry) };
}

function installationsDir(): string {
  return join(app.getPath('userData'), 'config', 'plugin-catalog');
}

export function installedCatalogIds(): Promise<string[]> {
  return resourceIds(installationsDir(), 'file');
}

export async function isCatalogInstalled(id: string): Promise<boolean> {
  const root = installationsDir();
  return Boolean((await lstat(root).catch(() => null))?.isDirectory()
    && (await lstat(join(root, id)).catch(() => null))?.isFile());
}

/** 安装状态由独立标记记录，插件代码始终从随应用发布的资源中读取。 */
export async function installCatalogPackage(id: string): Promise<void> {
  const root = installationsDir();
  await mkdir(root, { recursive: true });
  if (!(await lstat(root)).isDirectory()) throw new Error('精选插件的安装记录目录无效');
  try {
    await writeFile(join(root, id), '', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!(await isCatalogInstalled(id))) throw new Error('精选插件的安装记录位置已被占用');
  }
}

export async function uninstallCatalogPackage(id: string): Promise<void> {
  await unlink(join(installationsDir(), id));
}
