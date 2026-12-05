// ================================
// 插件包文件的读取与验签（插件 IPC 与插件市场共用）
// ================================

import { app } from 'electron';
import { createPublicKey } from 'node:crypto';
import { isAbsolute, join, relative, resolve } from 'path';
import { lstat, readFile, stat } from 'fs/promises';
import { SIGNATURE_FILE, sha256Hex, signedEntryName, verifyPluginSignature, type SignatureCheck } from '../../shared/plugin-signing';
import { readTrustSettings } from './trust';

/** 插件 ID（即目录名）：小写字母、数字与连字符，杜绝路径穿越 */
export const PLUGIN_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MANIFEST_FILE = 'manifest.json';
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_ENTRY_BYTES = 1024 * 1024;
export const MARKET_RECEIPT = '.market-package.json';
export const PLUGIN_SHA256 = /^[0-9a-f]{64}$/u;
const mutations = new Map<string, Promise<void>>();

/** 同一插件的安装和卸载按请求顺序执行。 */
export async function withPluginMutation<T>(id: string, action: () => Promise<T>): Promise<T> {
  const result = (mutations.get(id) ?? Promise.resolve()).then(action);
  const settled = result.then(() => undefined, () => undefined);
  mutations.set(id, settled);
  try {
    return await result;
  } finally {
    if (mutations.get(id) === settled) mutations.delete(id);
  }
}

export function userPluginsDir(): string {
  return join(app.getPath('userData'), 'plugins');
}

export function assertPluginId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !PLUGIN_ID.test(id)) throw new Error('插件 ID 无效');
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function readLimited(path: string, maxBytes: number): Promise<string> {
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`${path} 不是文件`);
  if (info.size > maxBytes) throw new Error(`文件超过 ${Math.round(maxBytes / 1024)} KB`);
  return readFile(path, 'utf-8');
}

export function pluginContentRevision(metadata: string, code: string): string {
  return sha256Hex(JSON.stringify([metadata, code]));
}

/** 本机手动改动包内容后，不沿用市场安装时的归档摘要。 */
export async function marketArchiveSha256(dir: string, revision: string): Promise<string | undefined> {
  try {
    const { sha256, contentRevision } = JSON.parse(await readLimited(join(dir, MARKET_RECEIPT), 1024)) as Record<string, unknown>;
    if (contentRevision === revision && typeof sha256 === 'string' && PLUGIN_SHA256.test(sha256)) return sha256;
  } catch { /* 旧安装和手动安装没有市场记录。 */ }
  return undefined;
}

/** 入口文件必须是插件目录内的 .js / .mjs；返回绝对路径 */
export function entryPath(dir: string, main: unknown): string {
  if (typeof main !== 'string') throw new Error('入口文件路径无效');
  const path = resolve(dir, main);
  const relativePath = relative(dir, path);
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath) || !/\.m?js$/.test(path)) {
    throw new Error('入口文件必须是插件目录内的 .js/.mjs 文件');
  }
  return path;
}

/** manifest 中验签需要的字段（完整校验在渲染进程 lib/plugins/manifest.ts） */
export function signingFields(manifest: unknown): { version: string; main: string } {
  const record = typeof manifest === 'object' && manifest !== null ? (manifest as Record<string, unknown>) : {};
  return {
    version: typeof record.version === 'string' ? record.version : '',
    main: typeof record.main === 'string' ? record.main : 'main.js',
  };
}

/** 验证插件目录的签名：覆盖 manifest.json 与入口文件 */
export async function checkPluginSignature(dir: string, id: string, manifest: unknown,
  content?: { metadata: string; code: string }): Promise<SignatureCheck> {
  let signature: unknown = null;
  const signaturePath = join(dir, SIGNATURE_FILE);
  if (await isFile(signaturePath)) {
    try {
      signature = JSON.parse(await readLimited(signaturePath, MAX_MANIFEST_BYTES));
    } catch {
      return { status: 'invalid', reason: 'signature.json 无法解析' };
    }
  }
  return checkSignatureContent(dir, id, manifest, signature, content);
}

async function checkSignatureContent(dir: string, id: string, manifest: unknown, signature: unknown,
  content?: { metadata: string; code: string }): Promise<SignatureCheck> {
  if (signature === null) return { status: 'unsigned' };
  const { version, main } = signingFields(manifest);
  let files: Record<string, Buffer>;
  try {
    files = {
      [MANIFEST_FILE]: content ? Buffer.from(content.metadata) : await readFile(join(dir, MANIFEST_FILE)),
      [signedEntryName(main)]: content ? Buffer.from(content.code) : await readFile(entryPath(dir, main)),
    };
  } catch (error) {
    return { status: 'invalid', reason: errorMessage(error) };
  }
  return verifyPluginSignature({ id, version, files }, signature, readTrustSettings().keys);
}

/** 只从已经通过验签的记录取得完整公钥，统一为 SPKI DER Base64。 */
export function verifiedAuthorKey(signature: unknown, check: SignatureCheck): string | undefined {
  if (check.status !== 'trusted' && check.status !== 'untrusted') return undefined;
  const { publicKey } = signature as { publicKey: string };
  return createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    .export({ format: 'der', type: 'spki' }).toString('base64');
}

/** 只有确实没有签名文件的安装才沿用未签名策略。 */
export async function installedAuthorKey(dir: string, id: string): Promise<string | undefined> {
  const repair = '已安装插件的签名无法验证，请修复原插件或先卸载后重新安装。';
  const optionalStat = async (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  try {
    const directory = await optionalStat(dir);
    if (!directory) return undefined;
    if (!directory.isDirectory()) throw new Error(repair);
    const signaturePath = join(dir, SIGNATURE_FILE);
    const file = await optionalStat(signaturePath);
    if (!file) return undefined;
    if (!file.isFile()) throw new Error(repair);
    const signature: unknown = JSON.parse(await readLimited(signaturePath, MAX_MANIFEST_BYTES));
    const manifest: unknown = JSON.parse(await readLimited(join(dir, MANIFEST_FILE), MAX_MANIFEST_BYTES));
    const key = verifiedAuthorKey(signature, await checkSignatureContent(dir, id, manifest, signature));
    if (key) return key;
  } catch {
    throw new Error(repair);
  }
  throw new Error(repair);
}
