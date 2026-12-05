import { compareVersions } from '@code-reader/plugin-system/lifecycle';
import type { ReleaseTarget } from './code-signature';
import type { UpdateCheck } from './update-service';
import { updateHttpError } from './update-network';

/** 与 electron-builder.json 的 publish 配置一致。 */
const REPOSITORY = 'fwx5618177/code-reader';
const RELEASE_API = `https://api.github.com/repos/${REPOSITORY}/releases`;
const RELEASES = `https://github.com/${REPOSITORY}/releases`;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
// electron-builder 按不同 Linux 目标展开各自的架构名称。
const APPIMAGE_SUFFIX = 'linux-x86_64.AppImage';
const DEB_SUFFIX = 'linux-amd64.deb';

function channelOf(version: string): { prerelease: string | undefined } | null {
  const match = VERSION.exec(version);
  if (!match || match[0] !== version) return null;
  const identifiers = match[4]?.split('.') ?? [];
  const numbers = [...match.slice(1, 4), ...identifiers.filter((part) => /^\d+$/.test(part))];
  if (numbers.some((part) => /^0\d/.test(part) || !Number.isSafeInteger(Number(part)))) return null;
  return { prerelease: identifiers[0] };
}

export function releaseUrl(version: string): string {
  if (!channelOf(version)) throw new Error('更新版本号无效');
  return `${RELEASES}/tag/${encodeURIComponent(`v${version}`)}`;
}

function targetSuffixes(target: ReleaseTarget, arch: string): string[] {
  if (target === 'mac' && (arch === 'arm64' || arch === 'x64')) return [`mac-${arch}.dmg`, `mac-${arch}.zip`];
  if (arch !== 'x64') return [];
  switch (target) {
    case 'nsis': return ['win-x64-setup.exe'];
    case 'portable': return ['win-x64-portable.exe'];
    case 'appimage': return [APPIMAGE_SUFFIX];
    case 'deb': return [DEB_SUFFIX];
    case 'linux': return [APPIMAGE_SUFFIX, DEB_SUFFIX];
    default: return [];
  }
}

function isEligibleChannel(current: string | undefined, candidate: string | undefined): boolean {
  // 和 electron-updater 的 GitHub 源一致：alpha 可升 beta，beta 不接收 alpha，自定义预发布只接收同渠道。
  if (!current || current === candidate) return current === candidate;
  if (current === 'alpha') return candidate === 'beta' || candidate === undefined;
  return current === 'beta' && candidate === undefined;
}

function compatibleVersion(entry: unknown, channel: string | undefined, suffixes: readonly string[]): string | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const { tag_name: tag, draft, prerelease, assets } = entry as Record<string, unknown>;
  if (draft !== false || typeof tag !== 'string' || !tag.startsWith('v') || !Array.isArray(assets)) return null;

  const version = tag.slice(1);
  const parsed = channelOf(version);
  if (!parsed || prerelease !== Boolean(parsed.prerelease) || !isEligibleChannel(channel, parsed.prerelease)) return null;
  const names = new Set(suffixes.map((suffix) => `Code-Reader-${version}-${suffix}`));
  const hasInstaller = assets.some((asset: unknown) => {
    if (typeof asset !== 'object' || asset === null) return false;
    const { name, size, state } = asset as Record<string, unknown>;
    return typeof name === 'string' && names.has(name) && typeof size === 'number' && size > 0 && state === 'uploaded';
  });
  return hasInstaller ? version : null;
}

/** 只查询官方仓库的公开列表，根据当前版本、发行包和架构筛选可下载的新版。 */
export async function checkOfficialRelease(
  currentVersion: string,
  target: ReleaseTarget,
  arch: string,
  get: (url: string, options: RequestInit) => Promise<Response>,
): Promise<UpdateCheck> {
  const current = channelOf(currentVersion);
  if (!current) throw new Error('当前版本号无效');
  const suffixes = targetSuffixes(target, arch);
  let newest = currentVersion;
  if (suffixes.length > 0) {
    const signal = AbortSignal.timeout(15_000);
    for (let page = 1; ; page++) {
      const response = await get(`${RELEASE_API}?per_page=100&page=${page}`, {
        headers: { Accept: 'application/vnd.github+json' },
        redirect: 'error',
        signal,
      });
      if (!response.ok) throw updateHttpError(response);
      const releases: unknown = await response.json();
      if (!Array.isArray(releases)) throw new Error('官方发行记录格式无效');
      for (const entry of releases) {
        const candidate = compatibleVersion(entry, current.prerelease, suffixes);
        if (candidate && compareVersions(candidate, newest) > 0) newest = candidate;
      }
      // 只读取是否有后续页，继续请求本应用指定的官方 URL。
      if (!response.headers.get('link')?.includes('rel="next"')) break;
    }
  }
  return { isUpdateAvailable: newest !== currentVersion, updateInfo: { version: newest } };
}
