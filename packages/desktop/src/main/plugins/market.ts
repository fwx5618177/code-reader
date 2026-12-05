// ================================
// 插件市场（主进程）
// 市场是一个可配置的 registry 索引（JSON，https:// 或 file://，本机回环地址也可用 http://），格式：
//   { "format": 1, "name": "市场名称", "plugins": [ { "id", "name", "version", "description"?, "author"?,
//     "source"?: "HTTPS 源码地址", "license"?: "许可证标识", "permissions": [...],
//     "download": "插件 zip（可相对 registry 地址）", "sha256": "zip 的 SHA-256", "authorFingerprint"?, "size"? } ] }
// 安装 / 更新：重新读取 registry，匹配用户查看的 ID、版本与 SHA-256，再按 registry 地址下载并校验 zip →
// 解压出 manifest.json、入口文件与 signature.json → 校验 ID / 版本 → 按信任策略验签 →
// 写入临时目录后替换 userData/plugins/<id>。registry 地址保存在 userData/config/plugin-market.json
// ================================

import { app, ipcMain, net } from 'electron';
import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { lstat, mkdir, rename, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import JSZip from 'jszip';
import { compareVersions as compareLifecycleVersions, isValidVersion } from '@code-reader/plugin-system/lifecycle';
import { CATALOG_REGISTRY, normalizePluginSource, type PluginMarketMetadata } from '../../shared/plugin-market';
import { SIGNATURE_FILE, sha256Hex, signedEntryName, verifyPluginSignature, type SignatureCheck } from '../../shared/plugin-signing';
import {
  assertPluginId,
  checkPluginSignature,
  entryPath,
  errorMessage,
  installedAuthorKey,
  isFile,
  MANIFEST_FILE,
  MARKET_RECEIPT,
  MAX_ENTRY_BYTES,
  MAX_MANIFEST_BYTES,
  readLimited,
  pluginContentRevision,
  signingFields,
  userPluginsDir,
  verifiedAuthorKey,
  withPluginMutation,
} from './package-files';
import { readTrustSettings, signatureRejection } from './trust';
import {
  CATALOG_NAME, catalogIds, catalogRoot, hasCatalogPackage, installCatalogPackage, installedCatalogIds,
  isCatalogInstalled, readCatalogPackage,
} from './catalog';

const MAX_REGISTRY_BYTES = 1024 * 1024;
const MAX_PACKAGE_BYTES = 5 * 1024 * 1024;
const REGISTRY_TIMEOUT_MS = 8_000;
const PACKAGE_TIMEOUT_MS = 30_000;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256 = /^[0-9a-f]{64}$/i;

export interface RegistryPlugin extends PluginMarketMetadata {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  permissions: string[];
  /** 已解析为绝对地址 */
  download: string;
  sha256: string;
  authorFingerprint?: string;
  size?: number;
}

export interface MarketPlugin extends Omit<RegistryPlugin, 'download'> {
  download?: string;
  registry: string;
  registryName: string;
  installedVersion: string | null;
  installedSource: 'builtin' | 'user' | 'catalog' | null;
  updateAvailable: boolean;
}

/** 用户在市场中查看的插件包版本和摘要 */
export type MarketPackageSelection = Pick<RegistryPlugin, 'version' | 'sha256'> & { restoreRevision?: string };

export interface MarketListing {
  registries: string[];
  plugins: MarketPlugin[];
  errors: Array<{ registry: string; error: string }>;
}

// ================================
// 纯函数：地址、版本、registry 解析
// ================================

/** registry 地址：https:、file:，或回环地址上的 http:；无效时抛出 */
export function normalizeRegistryUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('市场地址无效');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && url.protocol !== 'file:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('市场地址只支持 https://、file://，或本机的 http://');
  }
  return url.toString();
}

/** 与插件生命周期共用语义化版本顺序，无法比较的本地版本仍可显示在市场。 */
export function compareVersions(a: string, b: string): number {
  return isValidVersion(a) && isValidVersion(b) ? compareLifecycleVersions(a, b) : Number.NaN;
}

/** 解析 registry；无效条目跳过，结构无效时抛出 */
export function parseRegistry(raw: unknown, registryUrl: string): { name: string; plugins: RegistryPlugin[] } {
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as Record<string, unknown>).plugins)) {
    throw new Error('不是有效的插件市场索引（缺少 plugins）');
  }
  const record = raw as Record<string, unknown>;
  if (record.format !== 1) throw new Error('不支持的插件市场索引版本');
  const plugins: RegistryPlugin[] = [];
  for (const entry of record.plugins as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as Record<string, unknown>;
    if (
      typeof item.id !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(item.id) ||
      typeof item.name !== 'string' ||
      typeof item.version !== 'string' ||
      !VERSION.test(item.version) ||
      typeof item.download !== 'string' ||
      typeof item.sha256 !== 'string' ||
      !SHA256.test(item.sha256) ||
      (item.authorFingerprint !== undefined &&
        (typeof item.authorFingerprint !== 'string' || !SHA256.test(item.authorFingerprint)))
    ) {
      continue;
    }
    let download: string;
    try {
      download = new URL(item.download, registryUrl).toString();
    } catch {
      continue;
    }
    const source = normalizePluginSource(item.source);
    const license = typeof item.license === 'string' && !/[^A-Za-z0-9 .+()-]/u.test(item.license) ? item.license.trim() : '';
    plugins.push({
      id: item.id,
      name: item.name,
      version: item.version,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      ...(typeof item.author === 'string' ? { author: item.author } : {}),
      ...(source ? { source } : {}),
      ...(license && license.length <= 100 ? { license } : {}),
      permissions: Array.isArray(item.permissions) ? item.permissions.filter((p): p is string => typeof p === 'string') : [],
      download,
      sha256: item.sha256.toLowerCase(),
      ...(typeof item.authorFingerprint === 'string' && SHA256.test(item.authorFingerprint)
        ? { authorFingerprint: item.authorFingerprint.toLowerCase() } : {}),
      ...(typeof item.size === 'number' ? { size: item.size } : {}),
    });
  }
  return { name: typeof record.name === 'string' && record.name ? record.name : new URL(registryUrl).host || registryUrl, plugins };
}

/** 插件包 zip 中的文件（允许所有文件位于同一个顶层目录下） */
export async function readPackageZip(data: Buffer): Promise<Map<string, Buffer>> {
  const zip = await JSZip.loadAsync(data);
  const names = Object.values(zip.files)
    .filter((file) => !file.dir)
    .map((file) => file.name);
  const prefix =
    !names.includes(MANIFEST_FILE) && names.length > 0 && names.every((name) => name.startsWith(`${names[0].split('/')[0]}/`))
      ? `${names[0].split('/')[0]}/`
      : '';
  const files = new Map<string, Buffer>();
  for (const name of names) {
    const content = await zip.files[name].async('nodebuffer');
    if (content.length > MAX_ENTRY_BYTES) throw new Error(`插件包中的 ${name} 超过 1 MB`);
    files.set(name.slice(prefix.length), content);
  }
  return files;
}

/**
 * 从插件包文件中取出需要安装的文件并验签；ID 与版本必须与市场条目一致
 */
export function preparePackage(
  files: Map<string, Buffer>,
  expected: { id: string; version: string }
): { files: Map<string, Buffer>; signature: SignatureCheck; authorKey?: string } {
  const manifestData = files.get(MANIFEST_FILE);
  if (!manifestData) throw new Error('插件包缺少 manifest.json');
  if (manifestData.length > MAX_MANIFEST_BYTES) throw new Error('manifest.json 超过 64 KB');
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestData.toString('utf-8'));
  } catch {
    throw new Error('manifest.json 无法解析');
  }
  const id = (manifest as Record<string, unknown>)?.id;
  const { version, main } = signingFields(manifest);
  if (id !== expected.id || version !== expected.version) {
    throw new Error(`插件包内容（${String(id)}@${version}）与市场条目（${expected.id}@${expected.version}）不一致`);
  }
  // 入口必须是插件目录内的 .js / .mjs
  entryPath('/plugin', main);
  const entryName = signedEntryName(main);
  const entry = files.get(entryName);
  if (!entry) throw new Error(`插件包缺少入口文件 ${entryName}`);

  const selected = new Map<string, Buffer>([
    [MANIFEST_FILE, manifestData],
    [entryName, entry],
  ]);
  const signatureData = files.get(SIGNATURE_FILE);
  let signatureJson: unknown = null;
  if (signatureData) {
    try {
      signatureJson = JSON.parse(signatureData.toString('utf-8'));
    } catch {
      throw new Error('signature.json 无法解析');
    }
    if (signatureJson === null) throw new Error('signature.json 格式无效');
    selected.set(SIGNATURE_FILE, signatureData);
  }
  const signature = verifyPluginSignature(
    { id: expected.id, version, files: { [MANIFEST_FILE]: manifestData, [entryName]: entry } },
    signatureJson,
    readTrustSettings().keys
  );
  return { files: selected, signature, authorKey: verifiedAuthorKey(signatureJson, signature) };
}

// ================================
// registry 地址的持久化
// ================================

function marketConfigPath(): string {
  return join(app.getPath('userData'), 'config', 'plugin-market.json');
}

export function readRegistries(): string[] {
  const path = marketConfigPath();
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, 'utf-8')) as { registries?: unknown };
    return Array.isArray(data.registries)
      ? data.registries.filter((url): url is string => typeof url === 'string') : [];
  } catch {
    return [];
  }
}

function writeRegistries(registries: string[]): string[] {
  const path = marketConfigPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ registries }, null, 2), 'utf-8');
  return registries;
}

// ================================
// 网络与市场来源
// ================================

async function download(url: string, maxBytes: number, timeoutMs: number): Promise<Buffer> {
  const response = await net.fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`下载失败（HTTP ${response.status}）：${url}`);
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > maxBytes) throw new Error(`文件超过 ${Math.round(maxBytes / 1024)} KB：${url}`);
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) return Buffer.concat(chunks, length);
      length += next.value.byteLength;
      if (length > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`文件超过 ${Math.round(maxBytes / 1024)} KB：${url}`);
      }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
}

/**
 * 插件市场来源：只负责“有哪些插件”与“下载插件包”。
 * 插件包校验和替换由 installFromMarket 统一处理。
 */
export interface MarketProvider {
  /** 市场地址（用户添加的地址，作为市场的唯一标识） */
  readonly url: string;
  /** 市场名称与插件列表（下载地址已解析为绝对地址） */
  fetchListing(): Promise<{ name: string; plugins: RegistryPlugin[] }>;
  /** 下载插件包（zip，不超过 MAX_PACKAGE_BYTES） */
  downloadPackage(entry: RegistryPlugin): Promise<Buffer>;
}

/** 静态 JSON 索引市场（格式见文件头） */
class RegistryMarketProvider implements MarketProvider {
  constructor(readonly url: string) {}

  async fetchListing(): Promise<{ name: string; plugins: RegistryPlugin[] }> {
    const data = await download(this.url, MAX_REGISTRY_BYTES, REGISTRY_TIMEOUT_MS);
    let raw: unknown;
    try {
      raw = JSON.parse(data.toString('utf-8'));
    } catch {
      throw new Error('插件市场索引不是有效的 JSON');
    }
    return parseRegistry(raw, this.url);
  }

  downloadPackage(entry: RegistryPlugin): Promise<Buffer> {
    return download(entry.download, MAX_PACKAGE_BYTES, PACKAGE_TIMEOUT_MS);
  }
}

/** 按市场地址取得来源 */
function marketProvider(url: string): MarketProvider {
  return new RegistryMarketProvider(url);
}

/** 已安装插件的版本（用户插件优先） */
async function installedVersion(
  id: string,
  builtinDir: string
): Promise<{ version: string | null; source: 'builtin' | 'user' | null }> {
  for (const [root, source] of [
    [userPluginsDir(), 'user'],
    [builtinDir, 'builtin'],
  ] as const) {
    const manifestPath = join(root, id, MANIFEST_FILE);
    if (!(await isFile(manifestPath))) continue;
    try {
      const { version } = signingFields(JSON.parse(await readLimited(manifestPath, MAX_MANIFEST_BYTES)));
      return { version: version || null, source };
    } catch {
      return { version: null, source };
    }
  }
  return { version: null, source: null };
}

async function registryRows(registry: string, builtinDir: string, include: (id: string) => boolean | Promise<boolean>): Promise<MarketPlugin[]> {
  const { name, plugins } = await marketProvider(registry).fetchListing();
  const rows: MarketPlugin[] = [];
  for (const plugin of plugins) {
    if (!await include(plugin.id)) continue;
    const installed = await installedVersion(plugin.id, builtinDir);
    rows.push({
      ...plugin, registry, registryName: name, installedVersion: installed.version, installedSource: installed.source,
      updateAvailable: !!installed.version && compareVersions(plugin.version, installed.version) > 0,
    });
  }
  return rows;
}

async function listMarket(builtinDir: string, catalogOnly: boolean): Promise<MarketListing> {
  const registries = readRegistries();
  const plugins: MarketPlugin[] = [];
  const errors: MarketListing['errors'] = [];
  const root = catalogRoot(builtinDir);
  const reserved = new Set<string>();
  try {
    for (const id of await installedCatalogIds()) reserved.add(id);
  } catch (error) {
    errors.push({ registry: CATALOG_NAME, error: errorMessage(error) });
  }
  try {
    for (const id of await catalogIds(root)) {
      if (!(await hasCatalogPackage(root, id))) continue;
      reserved.add(id);
      try {
        const { manifest, version, sha256 } = await readCatalogPackage(root, id);
        if (!VERSION.test(version)) throw new Error('插件版本无效');
        const installed = await isCatalogInstalled(id)
          ? { version, source: 'catalog' as const }
          : await installedVersion(id, builtinDir);
        plugins.push({
          id, name: manifest.name, version, sha256, registry: CATALOG_REGISTRY, registryName: CATALOG_NAME,
          permissions: Array.isArray(manifest.permissions) ? manifest.permissions.filter((entry): entry is string => typeof entry === 'string') : [],
          ...(typeof manifest.description === 'string' ? { description: manifest.description } : {}),
          ...(typeof manifest.author === 'string' ? { author: manifest.author } : {}),
          installedVersion: installed.version,
          installedSource: installed.source,
          updateAvailable: false,
        });
      } catch (error) {
        errors.push({ registry: `${CATALOG_NAME} · ${id}`, error: errorMessage(error) });
      }
    }
  } catch (error) {
    errors.push({ registry: CATALOG_NAME, error: errorMessage(error) });
  }
  if (catalogOnly) return { registries, plugins, errors };

  const external = await Promise.all(registries.map(async (registry) => {
    try {
      return { rows: await registryRows(registry, builtinDir, (id) => !reserved.has(id)) };
    } catch (error) {
      return { failure: { registry, error: errorMessage(error) } };
    }
  }));
  for (const result of external) {
    if (result.failure) errors.push(result.failure);
    else if (result.rows) plugins.push(...result.rows);
  }
  return { registries, plugins, errors };
}

async function installFromCatalog(builtinDir: string, id: string, selection: MarketPackageSelection) {
  const root = catalogRoot(builtinDir);
  if (!(await hasCatalogPackage(root, id))) throw new Error('精选条目已移除，请刷新市场后重试');
  const { version, sha256 } = await readCatalogPackage(root, id);
  if (version !== selection.version || sha256 !== selection.sha256) throw new Error('精选条目已变化，请刷新市场后重试');
  if (selection.restoreRevision && selection.restoreRevision !== sha256) throw new Error('精选插件内容摘要与偏好档案不一致');
  if (!(await isCatalogInstalled(id))) {
    if ((await installedVersion(id, builtinDir)).source) throw new Error('已安装同 ID 的插件，请先卸载');
    await installCatalogPackage(id);
  }
  return { id, version, signature: null };
}

async function installFromMarket(
  registry: string,
  id: string,
  { version, sha256, restoreRevision }: MarketPackageSelection
): Promise<{ id: string; version: string; signature: SignatureCheck }> {
  if (!readRegistries().includes(registry)) throw new Error('该市场不在已添加的列表中');
  const provider = marketProvider(registry);
  const { plugins } = await provider.fetchListing();
  const entry = plugins.find((plugin) => plugin.id === id && plugin.version === version && plugin.sha256 === sha256);
  if (!entry) throw new Error('市场条目已更新或移除，请刷新市场后重试');

  const data = await provider.downloadPackage(entry);
  if (data.length > MAX_PACKAGE_BYTES) throw new Error('插件包超过大小限制');
  if (sha256Hex(data) !== entry.sha256) throw new Error('插件包校验失败（SHA-256 与市场索引不一致）');
  const { files, signature, authorKey } = preparePackage(await readPackageZip(data), entry);
  if (entry.authorFingerprint && (!authorKey || sha256Hex(Buffer.from(authorKey, 'base64')) !== entry.authorFingerprint)) {
    throw new Error('插件签名者指纹与市场索引不一致');
  }
  const metadata = files.get(MANIFEST_FILE)!.toString('utf-8');
  const manifest: unknown = JSON.parse(metadata);
  const main = signedEntryName(signingFields(manifest).main);
  const contentRevision = pluginContentRevision(metadata, files.get(main)!.toString('utf-8'));
  if (restoreRevision && restoreRevision !== contentRevision) throw new Error('插件内容摘要与偏好档案不一致');
  const rejection = signatureRejection(signature, readTrustSettings().policy);
  if (rejection) throw new Error(rejection);

  const root = userPluginsDir();
  const staging = join(root, `.install-${id}-${randomUUID().slice(0, 8)}`);
  const target = join(root, id);
  await mkdir(staging, { recursive: true });
  try {
    for (const [name, content] of files) {
      const path = join(staging, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    }
    await writeFile(join(staging, MARKET_RECEIPT), JSON.stringify({ sha256, contentRevision }), { mode: 0o600 });
    // 写入后再次按目录验签，与加载时走同一路径
    const check = await checkPluginSignature(staging, id, manifest);
    if (check.status === 'invalid') throw new Error(`签名无效：${check.reason}`);
    const currentAuthor = await installedAuthorKey(target, id);
    if (currentAuthor && currentAuthor !== authorKey) {
      throw new Error('更新必须由原签名者签署。如需更换签名者，请先卸载再重新安装。');
    }
    if (restoreRevision) await assertMissingUserPlugin(target);
    else await rm(target, { recursive: true, force: true });
    await rename(staging, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { id, version: entry.version, signature };
}

async function assertMissingUserPlugin(target: string): Promise<void> {
  try { await lstat(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error('本机已有同 ID 的插件，还原不会覆盖现有安装');
}

export function registerMarketHandlers(builtinDir: string): void {
  ipcMain.handle('plugins:marketList', (_event, scope: unknown) => {
    if (scope !== undefined && scope !== 'catalog') throw new Error('未知的市场范围');
    return listMarket(builtinDir, scope === 'catalog');
  });
  ipcMain.handle('plugins:marketInstall', async (_event, registry: unknown, id: unknown, selection: unknown) => {
    if (typeof registry !== 'string') throw new Error('参数无效');
    assertPluginId(id);
    const record = typeof selection === 'object' && selection !== null ? selection as Record<string, unknown> : {};
    const { version, sha256, restoreRevision } = record;
    if (typeof version !== 'string' || !VERSION.test(version) || typeof sha256 !== 'string' || !SHA256.test(sha256) ||
        (restoreRevision !== undefined && (typeof restoreRevision !== 'string' || !SHA256.test(restoreRevision)))) {
      throw new Error('安装请求缺少有效的插件版本或 SHA-256 哈希，请刷新市场后重试');
    }
    const selected = { version, sha256: sha256.toLowerCase(), restoreRevision: restoreRevision?.toLowerCase() };
    return withPluginMutation(id, async () => {
      if (selected.restoreRevision) {
        if (await isCatalogInstalled(id) || (await installedVersion(id, builtinDir)).source) {
          throw new Error('本机已有同 ID 的插件，还原不会覆盖现有安装');
        }
        await assertMissingUserPlugin(join(userPluginsDir(), id));
      }
      if (registry === CATALOG_REGISTRY) return installFromCatalog(builtinDir, id, selected);
      if (await hasCatalogPackage(catalogRoot(builtinDir), id) || await isCatalogInstalled(id)) {
        throw new Error('该插件 ID 属于 Code Reader 精选目录');
      }
      return installFromMarket(registry, id, selected);
    });
  });
  ipcMain.handle('plugins:marketAddRegistry', async (_event, url: unknown) => {
    if (typeof url !== 'string') throw new Error('市场地址无效');
    const normalized = normalizeRegistryUrl(url);
    // 添加前先读取一次，确认是有效的市场
    await marketProvider(normalized).fetchListing();
    const registries = readRegistries();
    return registries.includes(normalized) ? registries : writeRegistries([...registries, normalized]);
  });
  ipcMain.handle('plugins:marketRemoveRegistry', (_event, url: unknown) =>
    writeRegistries(readRegistries().filter((registry) => registry !== url))
  );
}
