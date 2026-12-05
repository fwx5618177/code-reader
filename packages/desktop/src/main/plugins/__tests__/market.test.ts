// ================================
// 插件市场与信任策略测试：地址限制、版本比较、索引解析、插件包解压与校验、签名策略
// ================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { generateSigningKey, sha256Hex, signPlugin } from '../../../shared/plugin-signing';

const electron = vi.hoisted(() => ({ userData: '', fetch: vi.fn(), handle: vi.fn() }));
const trust = vi.hoisted(() => ({ keys: [] as Array<{ keyId: string; name: string; publicKey: string }> }));
vi.mock('electron', () => ({ app: { getPath: () => electron.userData }, ipcMain: { handle: electron.handle }, net: { fetch: electron.fetch } }));
vi.mock('../trust', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../trust')>()),
  readTrustSettings: () => ({ policy: 'warn', keys: trust.keys }),
}));

import { compareVersions, normalizeRegistryUrl, parseRegistry, preparePackage, readPackageZip, registerMarketHandlers, type MarketListing } from '../market';
import { normalizeTrustSettings, signatureRejection } from '../trust';
import { registerPluginHandlers, type PluginPackageList } from '../ipc-handlers';

const manifest = Buffer.from(JSON.stringify({ id: 'demo', name: 'Demo', version: '1.2.0', main: 'main.js', permissions: [] }));
const entry = Buffer.from('export function activate() {}');

beforeEach(() => {
  trust.keys = [];
});

describe('normalizeRegistryUrl', () => {
  it('只接受 https、file 与本机 http', () => {
    expect(normalizeRegistryUrl(' https://a.com/r.json ')).toBe('https://a.com/r.json');
    expect(normalizeRegistryUrl('file:///tmp/r.json')).toBe('file:///tmp/r.json');
    expect(normalizeRegistryUrl('http://localhost:8080/r.json')).toBe('http://localhost:8080/r.json');
    expect(() => normalizeRegistryUrl('http://a.com/r.json')).toThrow('只支持');
    expect(() => normalizeRegistryUrl('not a url')).toThrow('无效');
  });
});

describe('compareVersions', () => {
  it('按数字比较，预发布低于正式版', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBe(1);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.0.0-beta', '1.0.0')).toBe(-1);
    expect(compareVersions('2.0.0', '10.0.0')).toBe(-1);
    expect(compareVersions('1.0.0-preview-2', '1.0.0-preview-1')).toBe(1);
  });
});

describe('parseRegistry', () => {
  it('解析条目，相对下载地址按索引地址解析，无效条目跳过', () => {
    const sha = 'a'.repeat(64);
    const registry = parseRegistry(
      {
        format: 1,
        name: '测试',
        plugins: [
          { id: 'demo', name: 'Demo', version: '1.2.0', download: 'demo-1.2.0.zip', sha256: sha, permissions: ['storage', 1] },
          { id: 'Bad ID', name: 'x', version: '1.0.0', download: 'x.zip', sha256: sha },
          { id: 'nohash', name: 'x', version: '1.0.0', download: 'x.zip', sha256: 'zz' },
        ],
      },
      'https://a.com/market/registry.json'
    );
    expect(registry.name).toBe('测试');
    expect(registry.plugins).toEqual([
      {
        id: 'demo',
        name: 'Demo',
        version: '1.2.0',
        permissions: ['storage'],
        download: 'https://a.com/market/demo-1.2.0.zip',
        sha256: sha,
      },
    ]);
    expect(() => parseRegistry({ plugins: [] }, 'https://a.com/r.json')).toThrow('不支持');
    expect(() => parseRegistry([], 'https://a.com/r.json')).toThrow('缺少 plugins');
  });

  it('保留合法的源码地址和许可证，舍弃不安全元数据但保留插件条目', () => {
    const required = { name: 'Demo', version: '1.2.0', download: 'demo.zip', sha256: 'a'.repeat(64) };
    const unwanted = [
      '/repository/tree/v1.2.0', '//code.example.test/repository', 'https:code.example.test', 'https:///code.example.test',
      'http://code.example.test/repository', 'file:///tmp/source', 'javascript:noop()',
      'https://user:password@code.example.test/source', 'https://@code.example.test/source',
      'https://code.example.test/unsafe\\path', 'https://code.example.test/line\nfeed', 'https://[invalid]/source',
    ];
    const registry = parseRegistry({
      format: 1,
      plugins: [
        { ...required, id: 'safe', source: 'HTTPS://Code.Example.test/repo/tree/v1.2.0', license: '(MIT OR Apache-2.0) AND GPL-2.0+' },
        { ...required, id: 'license-ref', license: ' LicenseRef-Example ' },
        ...unwanted.map((source, index) => ({ ...required, id: `source-${index}`, source, license: 'MIT <other>' })),
        { ...required, id: 'long-license', license: 'A'.repeat(101) },
        { ...required, id: 'legacy' },
      ],
    }, 'https://registry.example.test/community/registry.json');
    expect(registry.plugins).toHaveLength(unwanted.length + 4);
    expect(registry.plugins[0]).toMatchObject({ source: 'https://code.example.test/repo/tree/v1.2.0', license: '(MIT OR Apache-2.0) AND GPL-2.0+' });
    expect(registry.plugins[1]).toHaveProperty('license', 'LicenseRef-Example');
    for (const plugin of registry.plugins.slice(2)) {
      expect(plugin).not.toHaveProperty('source');
      expect(plugin).not.toHaveProperty('license');
      expect(plugin.download).toBe('https://registry.example.test/community/demo.zip');
    }
  });
});

async function zipOf(files: Record<string, Buffer>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, data] of Object.entries(files)) zip.file(name, data);
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('插件包', () => {
  it('允许所有文件位于同一个顶层目录；只取 manifest、入口与签名', async () => {
    const files = await readPackageZip(
      await zipOf({ 'demo/manifest.json': manifest, 'demo/main.js': entry, 'demo/README.md': Buffer.from('x') })
    );
    expect([...files.keys()].sort()).toEqual(['README.md', 'main.js', 'manifest.json']);
    const prepared = preparePackage(files, { id: 'demo', version: '1.2.0' });
    expect([...prepared.files.keys()].sort()).toEqual(['main.js', 'manifest.json']);
    expect(prepared.signature).toEqual({ status: 'unsigned' });
  });

  it('ID 或版本与市场条目不一致、缺少入口时报错', async () => {
    const files = await readPackageZip(await zipOf({ 'manifest.json': manifest, 'main.js': entry }));
    expect(() => preparePackage(files, { id: 'demo', version: '1.3.0' })).toThrow('不一致');
    const missing = await readPackageZip(await zipOf({ 'manifest.json': manifest }));
    expect(() => preparePackage(missing, { id: 'demo', version: '1.2.0' })).toThrow('缺少入口文件');
  });

  it('带签名的包：受信任签名者通过，改动后无效', async () => {
    const key = generateSigningKey();
    const signature = Buffer.from(
      JSON.stringify(
        signPlugin({ id: 'demo', version: '1.2.0', files: { 'manifest.json': manifest, 'main.js': entry } }, key.privateKeyPem)
      )
    );
    trust.keys = [{ keyId: key.keyId, name: '作者', publicKey: key.publicKey }];
    const files = await readPackageZip(await zipOf({ 'manifest.json': manifest, 'main.js': entry, 'signature.json': signature }));
    expect(preparePackage(files, { id: 'demo', version: '1.2.0' }).signature).toMatchObject({ status: 'trusted', signer: '作者' });

    const tampered = await readPackageZip(
      await zipOf({ 'manifest.json': manifest, 'main.js': Buffer.from('evil()'), 'signature.json': signature })
    );
    expect(preparePackage(tampered, { id: 'demo', version: '1.2.0' }).signature.status).toBe('invalid');
  });
});

describe('市场安装请求', () => {
  const registry = 'https://example.test/market/registry.json';
  const packageUrl = 'https://example.test/market/demo.zip';
  const oldManifest = '{"id":"demo","name":"Demo","version":"1.1.0","main":"main.js"}';
  const oldEntry = 'export function activate() { return "1.1.0"; }';
  let target: string;
  let packageBytes: Buffer;

  function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    const handler = electron.handle.mock.calls.find(([name]) => name === channel)?.[1];
    if (!handler) throw new Error(`缺少测试用的 IPC 处理器 ${channel}`);
    return handler(null, ...args);
  }

  function serveListing(version = '1.2.0', sha256 = sha256Hex(packageBytes)) {
    electron.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ format: 1, plugins: [{
      id: 'demo', name: 'Demo', version, download: packageUrl, sha256,
    }] })));
  }

  beforeEach(async () => {
    electron.userData = await mkdtemp(join(tmpdir(), 'code-reader-market-'));
    const configDir = join(electron.userData, 'config');
    target = join(electron.userData, 'plugins', 'demo');
    await mkdir(configDir);
    await mkdir(target, { recursive: true });
    await writeFile(join(configDir, 'plugin-market.json'), JSON.stringify({ registries: [registry] }));
    await writeFile(join(target, 'manifest.json'), oldManifest);
    await writeFile(join(target, 'main.js'), oldEntry);
    packageBytes = await zipOf({ 'manifest.json': manifest, 'main.js': entry });
    registerMarketHandlers(join(electron.userData, 'builtin'));
  });

  afterEach(async () => {
    await rm(electron.userData, { recursive: true, force: true });
  });

  it('市场列表 IPC 转发可选的社区来源源码和许可证', async () => {
    const source = 'https://code.example.test/developer/demo/tree/v1.2.0';
    electron.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ format: 1, name: '社区目录', plugins: [{
      id: 'demo', name: 'Demo', version: '1.2.0', download: packageUrl, sha256: sha256Hex(packageBytes), source, license: 'MIT',
    }] })));
    const result = await invoke('plugins:marketList') as MarketListing;
    expect(result.plugins).toMatchObject([{ registry, registryName: '社区目录', source, license: 'MIT', installedVersion: '1.1.0' }]);
    expect(electron.fetch.mock.calls.map(([url]) => url)).toEqual([registry]);
  });

  it('已配置的市场可安装由发布者指纹绑定的签名版本', async () => {
    const key = generateSigningKey();
    const signature = signPlugin({ id: 'demo', version: '1.2.0', files: { 'manifest.json': manifest, 'main.js': entry } }, key.privateKeyPem);
    packageBytes = await zipOf({ 'manifest.json': manifest, 'main.js': entry, 'signature.json': Buffer.from(JSON.stringify(signature)) });
    const index = { format: 1, plugins: [{ id: 'demo', name: 'Demo', version: '1.2.0', download: 'demo.zip',
      sha256: sha256Hex(packageBytes), authorFingerprint: sha256Hex(Buffer.from(signature.publicKey, 'base64')) }] };
    const payload = JSON.stringify(index);
    electron.fetch.mockResolvedValueOnce(new Response(payload)).mockResolvedValueOnce(new Response(payload))
      .mockResolvedValueOnce(new Response(new Uint8Array(packageBytes)));
    const result = await invoke('plugins:marketList') as MarketListing;
    expect(result.plugins).toMatchObject([{ id: 'demo', registry, updateAvailable: true }]);
    expect(result.registries).toEqual([registry]);
    expect(electron.fetch.mock.calls[0]?.[0]).toBe(registry);
    await invoke('plugins:marketInstall', registry, 'demo', { version: '1.2.0', sha256: sha256Hex(packageBytes) });
    expect(electron.fetch.mock.calls[2]?.[0]).toBe(packageUrl);
    expect(await readFile(join(target, 'signature.json'), 'utf8')).toContain(signature.publicKey);
  });

  it('已配置的市场拒绝与索引指纹不一致的包', async () => {
    const key = generateSigningKey();
    const signature = signPlugin({ id: 'demo', version: '1.2.0', files: { 'manifest.json': manifest, 'main.js': entry } }, key.privateKeyPem);
    packageBytes = await zipOf({ 'manifest.json': manifest, 'main.js': entry, 'signature.json': Buffer.from(JSON.stringify(signature)) });
    const record = { id: 'demo', name: 'Demo', version: '1.2.0', sha256: sha256Hex(packageBytes), authorFingerprint: 'a'.repeat(64) };
    electron.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ format: 1, plugins: [{ ...record, download: packageUrl }] })));
    electron.fetch.mockResolvedValueOnce(new Response(new Uint8Array(packageBytes)));
    await expect(invoke('plugins:marketInstall', registry, 'demo', record)).rejects.toThrow('签名者指纹');
    expect(await readFile(join(target, 'main.js'), 'utf8')).toBe(oldEntry);
  });

  it.each([
    { installed: '1.2.0-beta.9', listed: '1.2.0-beta.10', available: true },
    { installed: '1.2.0-beta.10', listed: '1.2.0-beta.9', available: false },
    { installed: '坏版本', listed: '1.2.0', available: false },
  ])('市场比较已安装 $installed 与目录 $listed 时仍列出插件', async ({ installed, listed, available }) => {
    await writeFile(join(target, 'manifest.json'), JSON.stringify({ id: 'demo', name: 'Demo', version: installed }));
    serveListing(listed);
    const result = await invoke('plugins:marketList') as MarketListing;
    expect(result.errors).toEqual([]);
    expect(result.plugins).toMatchObject([{ installedVersion: installed, version: listed, updateAvailable: available }]);
  });

  it.each([
    { changed: '版本', version: '1.1.1', sha256: undefined },
    { changed: '哈希', version: '1.2.0', sha256: 'b'.repeat(64) },
  ])('展示后$changed发生变化，下载前拒绝并保留原插件', async ({ version, sha256 }) => {
    serveListing(version, sha256);
    const { plugins: [visible] } = (await invoke('plugins:marketList')) as MarketListing;
    serveListing();
    electron.fetch.mockResolvedValueOnce(new Response(new Uint8Array(packageBytes)));

    await expect(invoke('plugins:marketInstall', visible.registry, visible.id, {
      version: visible.version, sha256: visible.sha256,
    })).rejects.toThrow(/市场条目已更新/);
    expect(electron.fetch.mock.calls.map(([url]) => url)).toEqual([registry, registry]);
    expect(await readFile(join(target, 'manifest.json'), 'utf-8')).toBe(oldManifest);
    expect(await readFile(join(target, 'main.js'), 'utf-8')).toBe(oldEntry);
  });

  it('展示的版本和哈希仍一致时可以安装更新', async () => {
    serveListing();
    electron.fetch.mockResolvedValueOnce(new Response(new Uint8Array(packageBytes)));

    await expect(invoke('plugins:marketInstall', registry, 'demo', {
      version: '1.2.0', sha256: sha256Hex(packageBytes),
    })).resolves.toMatchObject({ id: 'demo', version: '1.2.0' });
    expect(await readFile(join(target, 'manifest.json'))).toEqual(manifest);
    expect(await readFile(join(target, 'main.js'))).toEqual(entry);
  });

  async function signedInstalled(key: ReturnType<typeof generateSigningKey>): Promise<Buffer> {
    const signature = Buffer.from(JSON.stringify(signPlugin({ id: 'demo', version: '1.1.0', files: {
      'manifest.json': Buffer.from(oldManifest), 'main.js': Buffer.from(oldEntry),
    } }, key.privateKeyPem)));
    await writeFile(join(target, 'signature.json'), signature);
    return signature;
  }

  async function signedUpdate(key: ReturnType<typeof generateSigningKey>, canonicalVariant = false): Promise<Buffer> {
    const files = { 'manifest.json': manifest, 'main.js': entry };
    const signature = signPlugin({ id: 'demo', version: '1.2.0', files }, key.privateKeyPem);
    if (canonicalVariant) signature.publicKey = signature.publicKey.replace(/=+$/u, '');
    return zipOf({ ...files, 'signature.json': Buffer.from(JSON.stringify(signature)) });
  }

  function installRelease(bytes: Buffer): Promise<unknown> {
    const sha256 = sha256Hex(bytes);
    serveListing('1.2.0', sha256);
    electron.fetch.mockResolvedValueOnce(new Response(new Uint8Array(bytes)));
    return invoke('plugins:marketInstall', registry, 'demo', { version: '1.2.0', sha256 });
  }

  it('已签名安装可用同一 Ed25519 公钥继续更新，即使 Base64 表达不同', async () => {
    const key = generateSigningKey();
    await signedInstalled(key);
    await expect(installRelease(await signedUpdate(key, true))).resolves.toMatchObject({ id: 'demo', version: '1.2.0' });
    expect(await readFile(join(target, 'main.js'))).toEqual(entry);
  });

  it('按档案还原市场插件时校验归档与内容，拒绝替换目标设备的现有安装', async () => {
    await rm(target, { recursive: true });
    registerPluginHandlers(electron.userData);
    const sha256 = sha256Hex(packageBytes);
    const revision = sha256Hex(JSON.stringify([manifest.toString('utf-8'), entry.toString('utf-8')]));
    const selection = { version: '1.2.0', sha256, restoreRevision: revision };
    const serveAndRestore = (targetRevision: string) => {
      serveListing('1.2.0', sha256);
      electron.fetch.mockResolvedValueOnce(new Response(new Uint8Array(packageBytes)));
      return invoke('plugins:marketInstall', registry, 'demo', { ...selection, restoreRevision: targetRevision });
    };
    await expect(serveAndRestore('a'.repeat(64))).rejects.toThrow(/内容摘要/u);
    expect((await invoke('plugins:list') as PluginPackageList).packages).toEqual([]);
    await expect(serveAndRestore(revision)).resolves.toMatchObject({ id: 'demo', version: '1.2.0' });
    const [installed] = (await invoke('plugins:list') as PluginPackageList).packages;
    expect(installed).toMatchObject({ revision, archiveSha256: sha256 });
    await expect(invoke('plugins:marketInstall', registry, 'demo', selection)).rejects.toThrow(/已有同 ID/u);
    await writeFile(join(target, 'main.js'), 'export function activate() { return 42; }');
    await expect(invoke('plugins:readEntry', 'demo', 'main.js', 'user', revision)).rejects.toThrow(/内容已变化/u);
    const [changed] = (await invoke('plugins:list') as PluginPackageList).packages;
    expect(changed?.revision).not.toBe(revision);
    expect(changed?.archiveSha256).toBeUndefined();
  });

  it.each(['其他受信任公钥', '未签名'] as const)('拒绝用%s替换已签名安装，保留全部原字节', async (type) => {
    const original = generateSigningKey();
    const alternate = generateSigningKey();
    const signature = await signedInstalled(original);
    trust.keys = [original, alternate].map(({ keyId, publicKey }) => ({ keyId, publicKey, name: '受信任签名者' }));
    const candidate = type === '未签名' ? packageBytes : await signedUpdate(alternate);
    await expect(installRelease(candidate)).rejects.toThrow(/原签名者.*卸载/);
    expect(await readFile(join(target, 'manifest.json'), 'utf-8')).toBe(oldManifest);
    expect(await readFile(join(target, 'main.js'), 'utf-8')).toBe(oldEntry);
    expect(await readFile(join(target, 'signature.json'))).toEqual(signature);
  });

  it.each(['篡改入口', '空签名记录'] as const)('已安装插件%s时要求修复或卸载', async (type) => {
    const key = generateSigningKey();
    const signature = await signedInstalled(key);
    const changedEntry = type === '篡改入口' ? `${oldEntry}\n// 本地改动` : oldEntry;
    const changedSignature = type === '空签名记录' ? Buffer.from('null') : signature;
    await writeFile(join(target, 'main.js'), changedEntry);
    await writeFile(join(target, 'signature.json'), changedSignature);
    await expect(installRelease(await signedUpdate(key))).rejects.toThrow(/修复.*卸载/);
    expect(await readFile(join(target, 'main.js'), 'utf-8')).toBe(changedEntry);
    expect(await readFile(join(target, 'signature.json'))).toEqual(changedSignature);
  });

  it('同一 ID 的并发更新重新检查刚安装的签名者，只允许一个签名者接管原未签名插件', async () => {
    const registries = [registry, 'https://another.example.test/registry.json'];
    await writeFile(join(electron.userData, 'config', 'plugin-market.json'), JSON.stringify({ registries }));
    const keys = [generateSigningKey(), generateSigningKey()];
    const updates = await Promise.all(keys.map((key) => signedUpdate(key)));
    const packages = updates.map((bytes) => ({ bytes, sha256: sha256Hex(bytes) }));
    electron.fetch.mockImplementation(async (url: string) => {
      const index = registries.findIndex((candidate) => new URL(candidate).host === new URL(url).host);
      const update = packages[index];
      if (url === registries[index]) return new Response(JSON.stringify({ format: 1, plugins: [{
        id: 'demo', name: 'Demo', version: '1.2.0', download: 'demo.zip', sha256: update.sha256,
      }] }));
      return new Response(new Uint8Array(update.bytes));
    });
    const results = await Promise.allSettled(registries.map((source, index) => invoke('plugins:marketInstall', source, 'demo', {
      version: '1.2.0', sha256: packages[index].sha256,
    })));
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(failure?.reason?.message).toMatch(/原签名者.*卸载/);
    const winner = results.findIndex(({ status }) => status === 'fulfilled');
    expect(JSON.parse(await readFile(join(target, 'signature.json'), 'utf-8')).publicKey).toBe(keys[winner].publicKey);
  });

  it('没有已查看的版本与哈希时拒绝安装', async () => {
    serveListing();
    electron.fetch.mockResolvedValueOnce(new Response(new Uint8Array(packageBytes)));
    await expect(invoke('plugins:marketInstall', registry, 'demo')).rejects.toThrow(/版本.*哈希/);
    expect(electron.fetch).not.toHaveBeenCalled();
  });
});

describe('签名策略', () => {
  it('签名无效总是拒绝；require 策略拒绝未签名与未受信任', () => {
    expect(signatureRejection({ status: 'invalid', reason: '被改动' }, 'warn')).toContain('签名无效');
    expect(signatureRejection({ status: 'unsigned' }, 'warn')).toBeNull();
    expect(signatureRejection({ status: 'untrusted', keyId: 'k' }, 'warn')).toBeNull();
    expect(signatureRejection({ status: 'unsigned' }, 'require')).toContain('未签名');
    expect(signatureRejection({ status: 'untrusted', keyId: 'k' }, 'require')).toContain('不在信任列表');
    expect(signatureRejection({ status: 'trusted', keyId: 'k', signer: 'a' }, 'require')).toBeNull();
  });

  it('信任设置规范化：丢弃无效公钥，默认 warn', () => {
    const key = generateSigningKey();
    expect(
      normalizeTrustSettings({ policy: 'x', keys: [{ name: 'a', publicKey: key.publicKey }, { name: 'b', publicKey: 'bad' }] })
    ).toEqual({ policy: 'warn', keys: [{ keyId: key.keyId, name: 'a', publicKey: key.publicKey, addedAt: '' }] });
  });
});

describe('随应用提供的精选目录', () => {
  const id = 'code-reader-note-templates';
  const source = 'code-reader://plugin-catalog';
  const registry = 'https://example.test/market/registry.json';
  const code = 'export function activate() { return "packaged"; }';
  let resourceRoot: string;
  let packageDir: string;

  function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    const handler = electron.handle.mock.calls.find(([name]) => name === channel)?.[1];
    if (!handler) throw new Error(`缺少测试用的 IPC 处理器 ${channel}`);
    return handler(null, ...args);
  }

  async function entry() {
    const result = await invoke('plugins:marketList') as MarketListing;
    expect(result.registries).toEqual([]);
    expect(result.plugins).toHaveLength(1);
    return result.plugins[0];
  }

  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), 'code-reader-catalog-'));
    electron.userData = root;
    resourceRoot = join(root, 'app');
    packageDir = join(resourceRoot, 'assets', 'plugin-catalog', id);
    electron.handle.mockClear();
    electron.fetch.mockReset();
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'manifest.json'), JSON.stringify({ id, name: '笔记模板', version: '1.0.0' }));
    await writeFile(join(packageDir, 'main.js'), code);
    registerPluginHandlers(resourceRoot);
  });

  afterEach(async () => {
    await rm(electron.userData, { recursive: true, force: true });
  });

  it('离线可发现，点安装后才能列出和读取，卸载后仍可再次安装', async () => {
    const item = await entry();
    expect(item).toMatchObject({ id, registry: source, registryName: 'Code Reader 精选', installedVersion: null });
    expect((await invoke('plugins:list') as PluginPackageList).packages).toEqual([]);
    await expect(invoke('plugins:readEntry', id, 'main.js', 'catalog', item.sha256)).rejects.toThrow('不存在');

    await expect(invoke('plugins:marketInstall', source, id, { version: item.version, sha256: item.sha256 })).resolves.toMatchObject({ id, version: '1.0.0' });
    expect(await entry()).toMatchObject({ installedVersion: '1.0.0', installedSource: 'catalog' });
    expect((await invoke('plugins:list') as PluginPackageList).packages).toMatchObject([{ id, source: 'catalog', blocked: null }]);
    await expect(invoke('plugins:readEntry', id, 'main.js', 'catalog', item.sha256)).resolves.toBe(code);

    await invoke('plugins:uninstall', id, 'catalog');
    expect(await entry()).toMatchObject({ installedVersion: null });
    expect((await invoke('plugins:list') as PluginPackageList).packages).toEqual([]);
    expect(await readFile(join(packageDir, 'main.js'), 'utf-8')).toBe(code);
    expect(electron.fetch).not.toHaveBeenCalled();
  });

  it('目录中的入口在查看后变化时要求刷新', async () => {
    const item = await entry();
    await writeFile(join(packageDir, 'main.js'), `${code}\n`);
    await expect(invoke('plugins:marketInstall', source, id, { version: item.version, sha256: item.sha256 })).rejects.toThrow('刷新');
    expect((await invoke('plugins:list') as PluginPackageList).packages).toEqual([]);
  });

  it('第三方市场不能用相同 ID 替换精选扩展', async () => {
    await mkdir(join(electron.userData, 'config'));
    await writeFile(join(electron.userData, 'config', 'plugin-market.json'), JSON.stringify({ registries: [registry] }));
    const external = await zipOf({
      'manifest.json': Buffer.from(JSON.stringify({ id, name: '第三方插件', version: '2.0.0' })),
      'main.js': Buffer.from('export function activate() {}'),
    });
    const sha256 = sha256Hex(external);
    electron.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ format: 1, plugins: [{
      id, name: '第三方插件', version: '2.0.0', sha256, download: 'plugin.zip',
    }] })));
    electron.fetch.mockResolvedValueOnce(new Response(new Uint8Array(external)));
    await expect(invoke('plugins:marketInstall', registry, id, { version: '2.0.0', sha256 })).rejects.toThrow('精选');
    expect(electron.fetch).not.toHaveBeenCalled();
  });

  it('历史同名用户插件保留原来源，卸载后才能安装精选版本', async () => {
    const existing = join(electron.userData, 'plugins', id);
    await mkdir(existing, { recursive: true });
    await writeFile(join(existing, 'manifest.json'), JSON.stringify({ id, name: '用户插件', version: '0.1.0' }));
    await writeFile(join(existing, 'main.js'), 'export function activate() {}');
    const item = await entry();
    expect(item).toMatchObject({ installedSource: 'user', installedVersion: '0.1.0' });
    await expect(invoke('plugins:marketInstall', source, id, { version: item.version, sha256: item.sha256 })).rejects.toThrow('已安装');
    expect((await invoke('plugins:list') as PluginPackageList).packages).toMatchObject([{ id, source: 'user' }]);
  });

  it('加载和卸载核对扫描版本的来源，精选入口也核对摘要', async () => {
    const item = await entry();
    await invoke('plugins:marketInstall', source, id, { version: item.version, sha256: item.sha256 });
    await expect(invoke('plugins:readEntry', id, 'main.js', 'user')).rejects.toThrow('刷新');
    await expect(invoke('plugins:uninstall', id, 'user')).rejects.toThrow('刷新');
    const installed = (await invoke('plugins:list') as PluginPackageList).packages[0];
    expect(installed).toMatchObject({ source: 'catalog', revision: item.sha256 });
    await writeFile(join(packageDir, 'main.js'), `${code}\n`);
    await expect(invoke('plugins:readEntry', id, 'main.js', 'catalog', item.sha256)).rejects.toThrow('刷新');
  });

  it('读取离线精选列表无需等待已添加的市场', async () => {
    await mkdir(join(electron.userData, 'config'));
    await writeFile(join(electron.userData, 'config', 'plugin-market.json'), JSON.stringify({ registries: [registry] }));
    electron.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ format: 1, plugins: [] })));
    expect(await invoke('plugins:marketList', 'catalog')).toMatchObject({ registries: [registry], plugins: [{ id, registry: source }] });
    expect(electron.fetch).not.toHaveBeenCalled();
  });

  it('精选插件入口只读取应用包中的普通文件', async () => {
    const outside = join(electron.userData, 'other.js');
    await writeFile(outside, code);
    await unlink(join(packageDir, 'main.js'));
    await symlink(outside, join(packageDir, 'main.js'));
    expect(await invoke('plugins:marketList')).toMatchObject({ plugins: [], errors: [{ error: expect.stringContaining('普通文件') }] });
  });

  it('同名非普通文件占用安装标记时报告失败', async () => {
    const item = await entry();
    const marker = join(electron.userData, 'config', 'plugin-catalog', id);
    await mkdir(marker, { recursive: true });
    await expect(invoke('plugins:marketInstall', source, id, { version: item.version, sha256: item.sha256 })).rejects.toThrow('安装记录');
    expect((await invoke('plugins:list') as PluginPackageList).packages).toEqual([]);
  });
});
