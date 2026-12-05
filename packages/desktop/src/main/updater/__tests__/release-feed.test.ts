import { describe, expect, it, vi } from 'vitest';
import { checkOfficialRelease, releaseUrl } from '../release-feed';

function release(version: string, names: string[], extra: Record<string, unknown> = {}) {
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease: version.includes('-'),
    assets: names.map((name) => ({ name: `Code-Reader-${version}-${name}`, size: 1024, state: 'uploaded' })),
    ...extra,
  };
}

const json = (payload: unknown, headers?: HeadersInit) => new Response(JSON.stringify(payload), { headers });

describe('官方发布源', () => {
  it('稳定版跳过草稿、预发布、空附件、其他架构与同版本，选择最新的兼容版本', async () => {
    const get = vi.fn(async () => json([
      release('5.0.0', ['win-x64-portable.exe'], { draft: true }),
      release('4.0.0-alpha.1', ['win-x64-portable.exe']),
      release('4.0.0', ['win-x64-setup.exe']),
      release('3.0.0', ['win-arm64-portable.exe']),
      release('3.0.0', [], { assets: [{ name: 'Code-Reader-3.0.0-win-x64-portable.exe', size: 0, state: 'starter' }] }),
      release('3.0.0', ['win-x64-portable.exe.blockmap']),
      release('1.2.0', ['win-x64-portable.exe']),
      release('2.0.0', ['win-x64-portable.exe']),
      release('1.0.0', ['win-x64-portable.exe']),
    ]));

    await expect(checkOfficialRelease('1.0.0', 'portable', 'x64', get)).resolves.toEqual({
      isUpdateAvailable: true, updateInfo: { version: '2.0.0' },
    });
    expect(get).toHaveBeenCalledWith('https://api.github.com/repos/fwx5618177/code-reader/releases?per_page=100&page=1',
      expect.objectContaining({ redirect: 'error' }));
    expect(releaseUrl('2.0.0')).toBe('https://github.com/fwx5618177/code-reader/releases/tag/v2.0.0');
  });

  it('严格核对 SemVer 和预发布渠道，按数字比较预发布序号', async () => {
    const previews = [
      release('01.3.0-beta.2', ['linux-amd64.deb']),
      release('7.0.0-beta.00', ['linux-amd64.deb']),
      release('8.0.0-beta..2', ['linux-amd64.deb']),
      release('9.0.0-alpha.1', ['linux-amd64.deb']),
      release('3.0.0-beta.9', ['linux-amd64.deb']),
      release('3.0.0-beta.10', ['linux-amd64.deb']),
      release('2.9.0', ['linux-amd64.deb']),
    ];
    const get = vi.fn(async () => json(previews));
    await expect(checkOfficialRelease('2.0.0-beta.1', 'deb', 'x64', get)).resolves.toMatchObject({ updateInfo: { version: '3.0.0-beta.10' } });
    await expect(checkOfficialRelease('3.0.0-beta.10', 'deb', 'x64', async () => json([
      ...previews, release('3.0.0', ['linux-amd64.deb']),
    ]))).resolves.toMatchObject({ updateInfo: { version: '3.0.0' } });
  });

  it('只查官方列表的下一页，允许相同架构的 macOS ZIP 作为手动下载选项', async () => {
    const get = vi.fn()
      .mockResolvedValueOnce(json([release('2.0.0', ['mac-arm64.dmg'])], { link: '<https://other.test/releases>; rel="next"' }))
      .mockResolvedValueOnce(json([release('1.5.0', ['mac-x64.zip'])]));
    await expect(checkOfficialRelease('1.0.0', 'mac', 'x64', get)).resolves.toMatchObject({ updateInfo: { version: '1.5.0' } });
    expect(get.mock.calls.map(([url]) => url)).toEqual([
      'https://api.github.com/repos/fwx5618177/code-reader/releases?per_page=100&page=1',
      'https://api.github.com/repos/fwx5618177/code-reader/releases?per_page=100&page=2',
    ]);
  });

  it('缺少当前安装包时不推荐其他类型，未识别的 Linux 安装可选发布的任一 Linux 包', async () => {
    const get = vi.fn(async () => json([release('2.0.0', ['linux-x86_64.AppImage'])]));
    await expect(checkOfficialRelease('1.0.0', 'deb', 'x64', get)).resolves.toMatchObject({ isUpdateAvailable: false });
    await expect(checkOfficialRelease('1.0.0', 'appimage', 'x64', get)).resolves.toMatchObject({ updateInfo: { version: '2.0.0' } });
    await expect(checkOfficialRelease('1.0.0', 'linux', 'x64', get)).resolves.toMatchObject({ updateInfo: { version: '2.0.0' } });
    await expect(checkOfficialRelease('1.0.0', 'linux', 'arm64', get)).resolves.toMatchObject({ isUpdateAvailable: false });
    await expect(checkOfficialRelease('1.0.0', 'nsis', 'x64', async () => new Response(null, { status: 403 }))).rejects.toThrow('403');
  });
});
