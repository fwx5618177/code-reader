// @vitest-environment node
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { communityApprove, communityBuild, communityCheck, communityReview, communitySubmit, communityWithdraw } from '../../../../scripts/community-plugins';
import { generateSigningKey, sha256Hex, signPlugin, verifyPluginSignature } from '../../../shared/plugin-signing';

const id = 'community-test';
const source = 'https://example.invalid/archive/v1';
let root: string;
let catalog: string;
const signer = generateSigningKey();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'code-reader-community-'));
  catalog = join(root, 'catalog');
  await mkdir(catalog);
  await writeFile(join(catalog, 'approved.json'), '{"format":1,"approvals":[]}');
});

afterEach(() => rm(root, { recursive: true, force: true }));

async function author(version: string, options: { key?: typeof signer; permissions?: string[]; pluginId?: string; main?: string;
  entry?: string; activationEvents?: string[]; contributes?: unknown } = {}) {
  const pluginId = options.pluginId ?? id;
  const main = options.main ?? 'dist/main.mjs';
  const dir = join(root, `author-${pluginId}-${version}`);
  await mkdir(dir);
  const manifest = Buffer.from(JSON.stringify({ id: pluginId, version, name: '<测试插件>', main,
    author: '例子作者', permissions: options.permissions ?? ['editor:read'], activationEvents: options.activationEvents,
    contributes: options.contributes }, null, 2));
  const entry = Buffer.from(options.entry ?? 'throw new Error("构建工具不应执行插件代码");\nexport function activate() {}\n');
  await mkdir(dirname(join(dir, main)), { recursive: true });
  await Promise.all([
    writeFile(join(dir, 'manifest.json'), manifest), writeFile(join(dir, main), entry),
    writeFile(join(dir, 'README.md'), '# <script>仅作为纯文本</script>\n'), writeFile(join(dir, 'LICENSE'), 'MIT 测试授权\n'),
    writeFile(join(dir, 'private-author-info.txt'), '不属于投稿物'),
    writeFile(join(dir, 'signature.json'), JSON.stringify(signPlugin({ id: pluginId, version, files: {
      'manifest.json': manifest, [main]: entry,
    } }, (options.key ?? signer).privateKeyPem))),
  ]);
  return dir;
}

async function submit(version: string, options?: Parameters<typeof author>[1]) {
  return communitySubmit(await author(version, options), catalog, source, 'MIT');
}

async function approve(version: string) {
  const { sha256 } = await communityReview(catalog, id, version);
  await communityApprove(catalog, id, version, sha256);
  return sha256;
}

it('投稿仅复制需要的文件，待审包不会进入构建产物，批准后 ZIP 可独立验签且可复现', async () => {
  await submit('1.0.0');
  expect(await communityCheck(catalog)).toEqual({ submissions: 1, approved: 0 });
  const candidate = join(catalog, 'submissions', id, '1.0.0');
  expect((await readdir(candidate)).sort()).toEqual(['LICENSE', 'README.md', 'dist', 'manifest.json', 'signature.json', 'submission.json']);
  const empty = join(root, 'empty');
  await communityBuild(catalog, empty);
  expect(JSON.parse(await readFile(join(empty, 'registry.json'), 'utf8')).plugins).toEqual([]);
  expect((await readdir(empty)).sort()).toEqual(['directory.css', 'index.html', 'registry.json']);

  await approve('1.0.0');
  const first = join(root, 'first');
  const second = join(root, 'second');
  await communityBuild(catalog, first);
  await communityBuild(catalog, second);
  const { plugins } = JSON.parse(await readFile(join(first, 'registry.json'), 'utf8'));
  expect(plugins).toEqual([expect.objectContaining({ id, version: '1.0.0', source, license: 'MIT',
    download: `packages/${id}/1.0.0.zip`, readme: `docs/${id}/1.0.0/README.txt`, licenseFile: `docs/${id}/1.0.0/LICENSE.txt`,
  })]);
  const pkg = plugins[0];
  const bytes = await readFile(join(first, pkg.download));
  expect(bytes).toEqual(await readFile(join(second, pkg.download)));
  expect(pkg.sha256).toBe(sha256Hex(bytes));
  expect(pkg.size).toBe(bytes.length);
  const zip = await JSZip.loadAsync(bytes);
  expect(Object.keys(zip.files).sort()).toEqual(['dist/main.mjs', 'manifest.json', 'signature.json']);
  const files = { 'manifest.json': await zip.file('manifest.json')!.async('nodebuffer'), 'dist/main.mjs': await zip.file('dist/main.mjs')!.async('nodebuffer') };
  const signature = JSON.parse(await zip.file('signature.json')!.async('string'));
  expect(verifyPluginSignature({ id, version: pkg.version, files }, signature, [])).toEqual({ status: 'untrusted', keyId: signer.keyId });
  expect(await readFile(join(first, pkg.readme), 'utf8')).toContain('<script>仅作为纯文本</script>');
  expect(await readFile(join(first, 'index.html'), 'utf8')).not.toContain('<测试插件>');
  await expect(communityBuild(catalog, first)).rejects.toThrow();
});

it('审核指纹覆盖签名之外的 README 且与批准绑定，构建前再次核对', async () => {
  await submit('1.0.0');
  const { sha256 } = await communityReview(catalog, id, '1.0.0');
  const readme = join(catalog, 'submissions', id, '1.0.0', 'README.md');
  await writeFile(readme, '# 审查后改写\n');
  await expect(communityApprove(catalog, id, '1.0.0', sha256)).rejects.toThrow(/指纹/u);
  await approve('1.0.0');
  await writeFile(readme, '# 批准后改写\n');
  const target = join(root, 'blocked');
  await expect(communityBuild(catalog, target)).rejects.toThrow(/指纹/u);
  expect(await readdir(root)).not.toContain('blocked');
});

it('升级需要原作者签名和更高版本，撤下保留作者且允许原样恢复', async () => {
  await submit('1.0.0');
  const original = await approve('1.0.0');
  await submit('2.0.0', { key: generateSigningKey() });
  await expect(approve('2.0.0')).rejects.toThrow(/作者/u);
  await submit('1.1.0', { permissions: ['editor:read', 'storage'] });
  const review = await communityReview(catalog, id, '1.1.0');
  expect(review).toMatchObject({ keyId: signer.keyId, permissions: ['editor:read', 'storage'], addedPermissions: ['storage'] });
  await communityWithdraw(catalog, id);
  expect(JSON.parse(await readFile(join(catalog, 'approved.json'), 'utf8'))).toEqual({ format: 1,
    approvals: [{ id, version: '1.0.0', sha256: original, keyId: signer.keyId,
      keySha256: sha256Hex(Buffer.from(signer.publicKey, 'base64')), withdrawn: true }] });
  await communityBuild(catalog, join(root, 'withdrawn'));
  expect(JSON.parse(await readFile(join(root, 'withdrawn', 'registry.json'), 'utf8')).plugins).toEqual([]);
  await communityApprove(catalog, id, '1.0.0', original);
  await approve('1.1.0');
  await expect(communityApprove(catalog, id, '1.0.0', original)).rejects.toThrow(/版本/u);
});

it('拒绝非法清单、保留 ID、签名修改和投稿元数据或目录的符号链接', async () => {
  const unsafe = await author('1.0.0', { permissions: ['network:all'] });
  await expect(communitySubmit(unsafe, catalog, source, 'MIT')).rejects.toThrow(/权限/u);
  const reserved = await author('1.0.0', { pluginId: 'writing-tools' });
  await expect(communitySubmit(reserved, catalog, source, 'MIT')).rejects.toThrow(/保留/u);
  const bad = await author('1.1.0');
  await writeFile(join(bad, 'dist', 'main.mjs'), '// 已篡改');
  await expect(communitySubmit(bad, catalog, source, 'MIT')).rejects.toThrow(/签名/u);
  const clean = await author('1.2.0');
  await expect(communitySubmit(clean, catalog, 'https://secret@example.invalid/', 'MIT')).rejects.toThrow(/HTTPS/u);
  await expect(communitySubmit(clean, catalog, source, 'MIT / ISC')).rejects.toThrow(/SPDX/u);
  const nested = join(clean, 'dist');
  await rm(nested, { recursive: true });
  await symlink(join(bad, 'dist'), nested, 'junction');
  await expect(communitySubmit(clean, catalog, source, 'MIT')).rejects.toThrow(/普通|目录/u);
  await submit('1.3.0');
  const metadata = join(catalog, 'submissions', id, '1.3.0', 'submission.json');
  const external = join(root, 'other.json');
  await writeFile(external, await readFile(metadata));
  await rm(metadata);
  await symlink(external, metadata, 'file');
  await expect(communityCheck(catalog)).rejects.toThrow(/普通/u);
});

it('签名有效也不能投稿语法错误的 JavaScript 模块', async () => {
  await expect(submit('1.0.0', { entry: 'export const = ;' })).rejects.toThrow(/JavaScript/u);
  await expect(submit('1.1.0', { entry: 'return 42;' })).rejects.toThrow(/JavaScript/u);
  expect(await communityCheck(catalog)).toEqual({ submissions: 0, approved: 0 });
  await submit('1.2.0', { entry: 'export function activate() {}\n' });
  expect(await communityCheck(catalog)).toEqual({ submissions: 1, approved: 0 });
});

it('批准表的作者必须匹配完整公钥指纹，而非仅匹配简写', async () => {
  await submit('1.0.0');
  await approve('1.0.0');
  const path = join(catalog, 'approved.json');
  const approvals = JSON.parse(await readFile(path, 'utf8'));
  const pin = approvals.approvals[0].keySha256 as string;
  approvals.approvals[0].keySha256 = `${pin.slice(0, -1)}${pin.endsWith('0') ? '1' : '0'}`;
  await writeFile(path, JSON.stringify(approvals));
  await expect(communityCheck(catalog)).rejects.toThrow(/作者/u);
});

it('运行时入口应导出 activate 且不能依赖额外模块，纯声明式入口可保持空模块', async () => {
  await expect(submit('1.0.0', { entry: 'export { activate } from "./helper.mjs";' })).rejects.toThrow(/单文件|依赖/u);
  await expect(submit('1.1.0', { entry: 'import "./helpers.mjs"; export function activate() {}' })).rejects.toThrow(/单文件|依赖/u);
  await expect(submit('1.2.0', { entry: 'export default { activate() {} };' })).rejects.toThrow(/activate/u);
  await submit('1.3.0', { entry: 'export {};', activationEvents: [], permissions: [], contributes: {
    themes: [{ id: 'paper', label: '纸面', type: 'light', colors: { '--bg-canvas': '#fcfaf7' } }],
  } });
  expect(await communityCheck(catalog)).toEqual({ submissions: 1, approved: 0 });
});

it('构建完成后等待批准锁，撤下版本无法在最终重命名中发布', async () => {
  await submit('1.0.0');
  await approve('1.0.0');
  const lock = join(catalog, '.community-approval-lock');
  const target = join(root, 'racing-build');
  await mkdir(lock);
  const result = communityBuild(catalog, target).then(() => null, (error: unknown) => error);
  try {
    const ready = async () => {
      for (const name of await readdir(root)) {
        if (name === 'racing-build') return true;
        if (name.startsWith('.community-stage-') && (await readdir(join(root, name)).catch((): string[] => [])).includes('directory.css')) return true;
      }
      return false;
    };
    for (let attempt = 0; attempt < 500 && !await ready(); attempt++) await delay(5);
    expect(await ready()).toBe(true);
    expect(await Promise.race([result.then(() => 'finished'), delay(100, 'waiting')])).toBe('waiting');
    const path = join(catalog, 'approved.json');
    const approvals = JSON.parse(await readFile(path, 'utf8'));
    approvals.approvals[0].withdrawn = true;
    await writeFile(path, JSON.stringify(approvals));
  } finally {
    await rmdir(lock);
  }
  expect(await result).toBeInstanceOf(Error);
  expect(await readdir(root)).not.toContain('racing-build');
  expect((await readdir(root)).filter((name) => name.startsWith('.community-stage-'))).toEqual([]);
});
