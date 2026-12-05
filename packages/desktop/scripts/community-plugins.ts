import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { compareVersions } from '@code-reader/plugin-system/lifecycle';
import JSZip from 'jszip';
import { sha256Hex, SIGNATURE_FILE, signedEntryName, verifyPluginSignature } from '../src/shared/plugin-signing';
import type { PluginManifest } from '../src/render/lib/plugins/types';
import { validateManifest } from '../src/render/lib/plugins/manifest';
import { assertSelfContained } from '../src/render/lib/plugins/worker-plugin';
import { communityDirectoryCss, communityDirectoryName, renderCommunityDirectory, type CommunityDirectoryEntry } from './community-directory-page';

const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = 'manifest.json';
const METADATA = 'submission.json';
const README = 'README.md';
const LICENSE = 'LICENSE';
const APPROVALS = 'approved.json';
const MAX_REGISTRY = 1024 * 1024;
// 桌面插件安装器对清单与入口使用相同上限。
const MAX_MANIFEST = 64 * 1024;
const MAX_ENTRY = 1024 * 1024;
const MAX_DOC = 256 * 1024;
const MAX_SUBMISSIONS = 4096;
const MAX_PACKAGE = 5 * 1024 * 1024;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;
const KEY_ID = /^[a-f0-9]{16}$/u;
const SHA = /^[a-f0-9]{64}$/u;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface SubmissionMetadata { format: 1; source: string; license: string }
interface Approval { id: string; version: string; sha256: string; keyId: string; keySha256: string; withdrawn?: true }
interface Candidate {
  manifest: PluginManifest;
  metadata: SubmissionMetadata;
  keyId: string;
  keySha256: string;
  sha256: string;
  entry: string;
  files: Map<string, Buffer>;
}
interface ApprovalSnapshot { entries: Map<string, Approval>; sha256: string }
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && value.trim() === value && pattern.test(value);
}

function validId(value: unknown): value is string {
  return matches(value, ID) && !WINDOWS_DEVICE.test(value);
}

function validVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 80 || value.trim() !== value) return false;
  const parsed = VERSION.exec(value);
  if (!parsed || !parsed.slice(1, 4).every((number) => Number.isSafeInteger(Number(number)))) return false;
  return (parsed[4]?.split('.') ?? []).every((part) => !/^\d+$/u.test(part) ||
    (String(Number(part)) === part && Number.isSafeInteger(Number(part))));
}

function normalizedSource(value: unknown): string {
  if (typeof value === 'string' && value.length <= 2048 && !/[\u0000-\u001f\u007f\\]/u.test(value)) {
    try {
      const url = new URL(value.trim());
      if (url.protocol === 'https:' && url.hostname && !url.username && !url.password && url.href.length <= 2048) return url.href;
    } catch { /* 统一报告不合法的来源，不回显用户输入。 */ }
  }
  throw new Error('来源必须是无用户信息的 HTTPS 地址');
}

function normalizedLicense(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text.length || text.length > 100 || !/^[A-Za-z0-9.+() -]+$/u.test(text) || !/[A-Za-z0-9]/u.test(text) ||
      typeof value !== 'string' || /[\r\n]/u.test(value)) throw new Error('许可证必须是单行 SPDX 标识或表达式');
  return text;
}

function signedPath(main: string): string {
  const path = signedEntryName(main);
  const parts = path.split('/');
  const rootFiles = [MANIFEST, SIGNATURE_FILE, README, LICENSE, METADATA].map((name) => name.toLowerCase());
  if (path.length > 240 || parts.length > 8 || !/\.m?js$/u.test(path) || parts.some((part) =>
    !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/u.test(part) || part.endsWith('.') || WINDOWS_DEVICE.test(part.split('.')[0])) ||
    rootFiles.includes(parts[0].toLowerCase())) {
    throw new Error('插件入口必须是普通的相对 .js/.mjs 文件路径');
  }
  return path;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function directory(path: string, canonical = true): Promise<string> {
  if (!(await lstat(path)).isDirectory()) throw new Error(`${path} 必须是普通目录`);
  const resolved = await realpath(path);
  if (canonical && resolved !== path) throw new Error(`${path} 的目录路径无效`);
  return resolved;
}

async function readRegular(root: string, name: string, limit: number): Promise<Buffer> {
  const parts = name.split('/');
  let parent = root;
  for (const part of parts.slice(0, -1)) parent = await directory(join(parent, part));
  const path = join(parent, parts[parts.length - 1]);
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || await realpath(path) !== path) throw new Error(`${name} 必须是普通文件`);
  if (info.size > BigInt(limit)) throw new Error(`${name} 超过 ${limit / 1024} KB`);
  const same = (stat: typeof info) => stat.isFile() && stat.dev === info.dev && stat.ino === info.ino &&
    stat.size === info.size && stat.mtimeNs === info.mtimeNs && stat.ctimeNs === info.ctimeNs;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!same(await file.stat({ bigint: true }))) throw new Error(`${name} 在读取前被修改`);
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error(`${name} 在读取过程中被截断`);
      offset += bytesRead;
    }
    if (!same(await file.stat({ bigint: true })) || !same(await lstat(path, { bigint: true })) || await realpath(path) !== path) {
      throw new Error(`${name} 在读取过程中被修改`);
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function text(bytes: Buffer, name: string): string {
  try { return UTF8.decode(bytes); } catch { throw new Error(`${name} 必须是 UTF-8 文本`); }
}

function json(bytes: Buffer, name: string): unknown {
  try { return JSON.parse(text(bytes, name)); } catch { throw new Error(`${name} 必须是有效的 UTF-8 JSON`); }
}

function jsonBytes(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
}

async function validateEntry(bytes: Buffer, entry: string, manifest: PluginManifest): Promise<void> {
  const code = text(bytes, entry);
  const activates = manifest.activationEvents === undefined || manifest.activationEvents.length > 0 ||
    manifest.contributes.commands.length > 0 || manifest.contributes.views.length > 0;
  if (activates) assertSelfContained(code);
  const { build } = await import('esbuild');
  // Worker 以 ESM 载入入口。追加空导出只用于模块语法解析，关闭打包避免读取依赖文件。
  const result = await build({ stdin: { contents: `${code}\nexport {};\n`, loader: 'js', sourcefile: entry },
    format: 'esm', target: 'esnext', bundle: false, write: false, metafile: true, logLevel: 'silent' }).catch(() => {
    throw new Error(`${entry} 不是有效的 JavaScript 模块`);
  });
  const [module] = Object.values(result.metafile.outputs);
  if (module.imports.length) throw new Error('插件入口是单文件模块，不能引用其他模块或运行时依赖');
  if (activates && !module.exports.includes('activate')) throw new Error('插件入口必须导出 activate(app)');
}

async function reservedIds(): Promise<Set<string>> {
  const entries = await Promise.all(['plugins', 'plugin-catalog'].map((name) => readdir(join(DESKTOP, 'assets', name), { withFileTypes: true })));
  return new Set(entries.flat().filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map(({ name }) => name));
}

async function checkTree(root: string, names: readonly string[]): Promise<void> {
  const expected = new Map<string, string[]>();
  for (const name of names) {
    const [first, rest] = name.split(/\/(.*)/u);
    const children = expected.get(first) ?? [];
    if (rest !== undefined) children.push(rest);
    expected.set(first, children);
  }
  const actual = await readdir(root);
  if (actual.length !== expected.size || actual.some((name) => !expected.has(name))) {
    throw new Error('投稿目录包含缺失或多余的文件');
  }
  for (const [name, children] of expected) {
    if (children.length) await checkTree(await directory(join(root, name)), children);
  }
}

function fingerprint(files: Map<string, Buffer>): string {
  const hash = createHash('sha256').update('code-reader-community-submission-v1\0');
  for (const name of [...files.keys()].sort()) {
    const bytes = files.get(name)!;
    hash.update(`${name}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest('hex');
}

async function readCandidate(root: string, reserved: ReadonlySet<string>, submission?: SubmissionMetadata,
                             expected?: { id: string; version: string }): Promise<Candidate> {
  const manifestBytes = await readRegular(root, MANIFEST, MAX_MANIFEST);
  const raw = json(manifestBytes, MANIFEST);
  if (!isRecord(raw) || !validId(raw.id) || !validVersion(raw.version)) throw new Error('插件 ID 或版本无效');
  if (reserved.has(raw.id)) throw new Error('该 ID 由随应用发布的插件保留');
  if (expected && (raw.id !== expected.id || raw.version !== expected.version)) throw new Error('清单 ID 或版本与投稿目录不一致');
  const result = validateManifest(raw, raw.id);
  if (!result.manifest) throw new Error(result.errors.join('；'));
  const manifest = result.manifest;
  const entry = signedPath(manifest.main);
  const entryBytes = await readRegular(root, entry, MAX_ENTRY);
  const signature = await readRegular(root, SIGNATURE_FILE, MAX_MANIFEST);
  const signatureJson = json(signature, SIGNATURE_FILE);
  const check = verifyPluginSignature({ id: manifest.id, version: manifest.version, files: { [MANIFEST]: manifestBytes, [entry]: entryBytes } }, signatureJson, []);
  if (check.status !== 'untrusted') throw new Error(`需要有效的作者 Ed25519 签名${check.status === 'invalid' ? `：${check.reason}` : ''}`);
  const publicKey = (signatureJson as { publicKey: string }).publicKey;
  const keySha256 = sha256Hex(createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    .export({ format: 'der', type: 'spki' }));
  await validateEntry(entryBytes, entry, manifest);
  const readme = await readRegular(root, README, MAX_DOC);
  const license = await readRegular(root, LICENSE, MAX_DOC);
  for (const [name, bytes] of [[README, readme], [LICENSE, license]] as const) {
    const body = text(bytes, name);
    if (!body.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(body)) throw new Error(`${name} 必须是非空纯文本`);
  }
  const metaBytes = submission ? jsonBytes(submission) : await readRegular(root, METADATA, MAX_MANIFEST);
  const meta = submission ?? json(metaBytes, METADATA);
  if (!isRecord(meta) || meta.format !== 1 || Object.keys(meta).length !== 3 ||
      normalizedSource(meta.source) !== meta.source || normalizedLicense(meta.license) !== meta.license) {
    throw new Error('投稿元数据不是规范的 HTTPS 来源与许可证');
  }
  const metadata = { format: 1, source: meta.source, license: meta.license } as SubmissionMetadata;
  const files = new Map([[MANIFEST, manifestBytes], [entry, entryBytes], [SIGNATURE_FILE, signature], [README, readme], [LICENSE, license], [METADATA, metaBytes]]);
  if (!submission) await checkTree(root, [...files.keys()]);
  return { manifest, metadata, keyId: check.keyId, keySha256, sha256: fingerprint(files), entry, files };
}

async function readApprovals(root: string): Promise<ApprovalSnapshot> {
  const bytes = await readRegular(root, APPROVALS, MAX_REGISTRY);
  const raw = json(bytes, APPROVALS);
  if (!isRecord(raw) || raw.format !== 1 || !Array.isArray(raw.approvals) || Object.keys(raw).length !== 2 || raw.approvals.length > MAX_SUBMISSIONS) {
    throw new Error('批准表格式无效');
  }
  const entries = new Map<string, Approval>();
  for (const value of raw.approvals as unknown[]) {
    if (!isRecord(value) || !validId(value.id) || !validVersion(value.version) || !matches(value.keyId, KEY_ID) || !matches(value.sha256, SHA) ||
        !matches(value.keySha256, SHA) || !value.keySha256.startsWith(value.keyId) ||
        (value.withdrawn !== undefined && value.withdrawn !== true) || Object.keys(value).length !== (value.withdrawn ? 6 : 5) || entries.has(value.id)) {
      throw new Error('批准记录无效或包含重复的插件 ID');
    }
    entries.set(value.id, { id: value.id, version: value.version, sha256: value.sha256, keyId: value.keyId, keySha256: value.keySha256,
      ...(value.withdrawn ? { withdrawn: true } : {}) });
  }
  return { entries, sha256: sha256Hex(bytes) };
}

function checkApproval(approval: Approval, candidate: Candidate): void {
  if (approval.keyId !== candidate.keyId || approval.keySha256 !== candidate.keySha256 || approval.sha256 !== candidate.sha256) {
    throw new Error(`${approval.id}@${approval.version} 的作者或审核指纹与批准记录不一致`);
  }
}

async function candidateAt(root: string, reserved: ReadonlySet<string>, id: string, version: string): Promise<Candidate> {
  if (!validId(id) || !validVersion(version)) throw new Error('插件 ID 或版本无效');
  const parent = await directory(join(await directory(join(root, 'submissions')), id));
  return readCandidate(await directory(join(parent, version)), reserved, undefined, { id, version });
}

async function inspectCatalog(root: string, reserved: ReadonlySet<string>, approval: ApprovalSnapshot): Promise<number> {
  const submissions = join(root, 'submissions');
  const ids = await directory(submissions).then((path) => readdir(path)).catch((error) => { if (missing(error)) return []; throw error; });
  const matched = new Set<string>();
  let count = 0;
  for (const id of ids.sort()) {
    if (!validId(id) || reserved.has(id)) throw new Error(`投稿目录的 ID 无效或受保留：${id}`);
    const parent = await directory(join(submissions, id));
    const versions = new Set<string>();
    for (const version of (await readdir(parent)).sort()) {
      if (++count > MAX_SUBMISSIONS || !validVersion(version) || versions.has(version.toLowerCase())) {
        throw new Error(`投稿版本无效、存在大小写冲突或目录超出上限：${id}`);
      }
      versions.add(version.toLowerCase());
      const candidate = await readCandidate(await directory(join(parent, version)), reserved, undefined, { id, version });
      const selected = approval.entries.get(id);
      if (selected?.version === version) {
        checkApproval(selected, candidate);
        matched.add(id);
      }
    }
  }
  if (matched.size !== approval.entries.size) throw new Error('批准记录缺少对应的投稿包');
  return count;
}

async function absent(path: string): Promise<void> {
  try { await lstat(path); } catch (error) { if (missing(error)) return; throw error; }
  throw new Error(`位置已存在：${path}`);
}

async function createDirectory(path: string): Promise<string> {
  await mkdir(path).catch((error) => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
  return directory(path);
}

async function publishDirectory(target: string, stagingParent: string, write: (stage: string) => Promise<void>,
                                finalize: (publish: () => Promise<void>) => Promise<void> = (publish) => publish()): Promise<void> {
  await absent(target);
  const stage = await mkdtemp(join(stagingParent, '.community-stage-'));
  const identity = await lstat(stage, { bigint: true });
  const ownsStage = async () => {
    const current = await lstat(stage, { bigint: true }).catch(() => undefined);
    return current?.isDirectory() && current.dev === identity.dev && current.ino === identity.ino && await realpath(stage) === stage;
  };
  let published = false;
  try {
    await write(stage);
    await finalize(async () => {
      if (!await ownsStage()) throw new Error('暂存目录已变化');
      await directory(dirname(target));
      await chmod(stage, 0o755);
      await absent(target);
      await rename(stage, target);
      published = true;
    });
  } finally {
    if (!published && await ownsStage()) await rm(stage, { recursive: true, force: true });
  }
}

async function writeOutput(stage: string, name: string, data: string | Buffer): Promise<void> {
  const path = join(stage, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data, { flag: 'wx', mode: 0o644 });
}

async function withApprovalLock<T>(root: string, action: () => Promise<T>): Promise<T> {
  const lock = join(root, '.community-approval-lock');
  const until = Date.now() + 3000;
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() >= until) throw new Error('批准表正在由另一项操作使用');
      await delay(30);
    }
  }
  try {
    return await action();
  } finally {
    await rmdir(lock);
  }
}

async function updateApprovals(root: string, update: (current: ApprovalSnapshot) => Promise<boolean>): Promise<void> {
  await withApprovalLock(root, async () => {
    const current = await readApprovals(root);
    if (!await update(current)) return;
    const temporary = join(root, `.community-approvals-${randomUUID()}`);
    const bytes = jsonBytes({ format: 1, approvals: [...current.entries.keys()].sort().map((id) => current.entries.get(id)) });
    if (bytes.length > MAX_REGISTRY) throw new Error('批准表超过大小上限');
    await writeFile(temporary, bytes, { mode: 0o644, flag: 'wx' });
    try {
      if ((await readApprovals(root)).sha256 !== current.sha256) throw new Error('批准表已变化，请重新审核');
      await rename(temporary, join(root, APPROVALS));
    } finally {
      await rm(temporary, { force: true });
    }
  });
}

export async function communitySubmit(author: string, catalog: string, source: string, license: string): Promise<{ id: string; version: string; path: string }> {
  const root = await directory(resolve(catalog), false);
  await readApprovals(root);
  const candidate = await readCandidate(await directory(resolve(author), false), await reservedIds(),
    { format: 1, source: normalizedSource(source), license: normalizedLicense(license) });
  const { id, version } = candidate.manifest;
  const parent = await createDirectory(join(await createDirectory(join(root, 'submissions')), id));
  if ((await readdir(parent)).some((entry) => entry.toLowerCase() === version.toLowerCase())) throw new Error('投稿版本已存在');
  const path = join(parent, version);
  await publishDirectory(path, root, async (stage) => {
    for (const [name, data] of candidate.files) await writeOutput(stage, name, data);
  });
  return { id, version, path };
}

export async function communityCheck(catalog: string): Promise<{ submissions: number; approved: number }> {
  const root = await directory(resolve(catalog), false);
  const approvals = await readApprovals(root);
  const submissions = await inspectCatalog(root, await reservedIds(), approvals);
  return { submissions, approved: [...approvals.entries.values()].filter(({ withdrawn }) => !withdrawn).length };
}

export async function communityReview(catalog: string, id: string, version: string) {
  const root = await directory(resolve(catalog), false);
  const reserved = await reservedIds();
  const candidate = await candidateAt(root, reserved, id, version);
  const current = (await readApprovals(root)).entries.get(id);
  const previous = current ? await candidateAt(root, reserved, id, current.version) : undefined;
  if (current && previous) checkApproval(current, previous);
  const permissions = candidate.manifest.permissions;
  const currentPermissions = previous?.manifest.permissions ?? [];
  return { sha256: candidate.sha256, keyId: candidate.keyId, keySha256: candidate.keySha256, permissions, currentPermissions,
    addedPermissions: permissions.filter((permission) => !currentPermissions.includes(permission)), ownerKeyId: current?.keyId,
    currentVersion: current?.version, source: candidate.metadata.source, license: candidate.metadata.license };
}

export async function communityApprove(catalog: string, id: string, version: string, sha256: string): Promise<void> {
  if (!matches(sha256, SHA)) throw new Error('请用 --sha256 指定 64 位小写审核指纹');
  const root = await directory(resolve(catalog), false);
  const reserved = await reservedIds();
  await updateApprovals(root, async (current) => {
    await inspectCatalog(root, reserved, current);
    const candidate = await candidateAt(root, reserved, id, version);
    if (candidate.sha256 !== sha256) throw new Error('投稿与明确指定的审核指纹不一致');
    const previous = current.entries.get(id);
    if (previous) {
      if (previous.keySha256 !== candidate.keySha256) throw new Error('更新必须由原作者签名');
      if (previous.version === version && previous.sha256 === sha256) {
        if (!previous.withdrawn) return false;
      } else if (compareVersions(version, previous.version) <= 0) throw new Error('更新版本必须高于当前已批准版本');
    }
    current.entries.set(id, { id, version, sha256, keyId: candidate.keyId, keySha256: candidate.keySha256 });
    return true;
  });
}

export async function communityWithdraw(catalog: string, id: string): Promise<void> {
  if (!validId(id)) throw new Error('插件 ID 无效');
  const root = await directory(resolve(catalog), false);
  await updateApprovals(root, async (current) => {
    const previous = current.entries.get(id);
    if (!previous) throw new Error('没有可撤下的批准记录');
    if (previous.withdrawn) return false;
    current.entries.set(id, { ...previous, withdrawn: true });
    return true;
  });
}

export async function communityBuild(catalog: string, output: string): Promise<number> {
  const root = await directory(resolve(catalog), false);
  const targetParent = await directory(dirname(resolve(output)), false);
  const target = join(targetParent, basename(resolve(output)));
  const reserved = await reservedIds();
  const approvals = await readApprovals(root);
  await inspectCatalog(root, reserved, approvals);
  const selected = [...approvals.entries.keys()].sort().map((id) => approvals.entries.get(id)!).filter(({ withdrawn }) => !withdrawn);
  await publishDirectory(target, targetParent, async (stage) => {
    const entries: Array<CommunityDirectoryEntry & { size: number; sha256: string; authorFingerprint: string }> = [];
    for (const approval of selected) {
      const { id, version } = approval;
      const candidate = await candidateAt(root, reserved, id, version);
      checkApproval(approval, candidate);
      const zip = new JSZip();
      for (const file of [MANIFEST, candidate.entry, SIGNATURE_FILE]) {
        zip.file(file, candidate.files.get(file)!, { date: new Date(Date.UTC(1980, 0, 1)), createFolders: false, unixPermissions: 0o100644 });
      }
      const packageBytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', platform: 'UNIX' });
      if (packageBytes.length > MAX_PACKAGE) throw new Error('插件 ZIP 超过 5 MB');
      const download = `packages/${id}/${version}.zip`;
      const readme = `docs/${id}/${version}/README.txt`;
      const licenseFile = `docs/${id}/${version}/LICENSE.txt`;
      await writeOutput(stage, download, packageBytes);
      await writeOutput(stage, readme, candidate.files.get(README)!);
      await writeOutput(stage, licenseFile, candidate.files.get(LICENSE)!);
      const { name, description, author, permissions } = candidate.manifest;
      entries.push({ id, version, name, ...(description ? { description } : {}), ...(author ? { author } : {}), permissions,
        source: candidate.metadata.source, license: candidate.metadata.license, download, readme, licenseFile,
        size: packageBytes.length, sha256: sha256Hex(packageBytes), authorFingerprint: approval.keySha256 });
    }
    const index = jsonBytes({ format: 1, name: communityDirectoryName, plugins: entries });
    if (index.length > MAX_REGISTRY) throw new Error('市场索引超过 1 MB');
    await writeOutput(stage, 'registry.json', index);
    await writeOutput(stage, 'index.html', renderCommunityDirectory(entries));
    await writeOutput(stage, 'directory.css', communityDirectoryCss);
  }, (publish) => withApprovalLock(root, async () => {
    if ((await readApprovals(root)).sha256 !== approvals.sha256) throw new Error('构建期间批准表已变化，请重新构建');
    await publish();
  }));
  return selected.length;
}
