export interface SiteHostCredentials {
  origin: string;
  token: string;
}

export interface SiteHostTarget extends SiteHostCredentials {
  site: string;
}

export interface SiteHostingAccount extends SitePublisher {
  enabled: boolean;
}

export interface SiteHostingAccountSites {
  account: SiteHostingAccount;
  sites: string[];
}

export type SiteHostingAccountChange = { type: 'create'; name: string } | { type: 'rotate' | 'revoke'; id: string };
export interface SiteHostingAccountReceipt {
  account: SiteHostingAccount;
  token?: string;
}

export interface WebsiteNoteSource {
  itemId: string;
  path: string;
  revision: string;
}

export interface SiteAccessPassword {
  name: string;
  password: string;
}

export interface SiteAccessStatus {
  mode: 'public' | 'password';
  passwords: Array<{ id: string; name: string }>;
}

export interface SitePublisher {
  id: string;
  name: string;
}

export interface SitePublisherGrant {
  publisher: SitePublisher;
  token: string;
}

export type SiteRouteMode = 'legacy' | 'portable';

export interface SitePublicationRevision {
  role: 'owner' | 'publisher';
  revisionId: string | null;
  pages: string[];
  routeMode?: SiteRouteMode;
}

export const WEBSITE_NOTE_SOURCE_CHANGED = '笔记原件已变化，请重新预览发布范围。';
export const WEBSITE_REVISION_CHANGED = '站点发布版本已变化，请重新预览发布范围。';
export const SITE_PUBLISHER_TOKEN_PREFIX = 'crpub_';
export const SITE_HOST_ACCOUNT_TOKEN_PREFIX = 'cracct_';

export function parseSitePublisherName(input: unknown): string {
  if (typeof input !== 'string' || /[\u0000-\u001f\u007f]/u.test(input)) throw new Error('发布协作者名称应为 1–64 个字符，不能包含控制字符。');
  const name = input.trim();
  if (!name || name.length > 64) throw new Error('发布协作者名称应为 1–64 个字符，不能包含控制字符。');
  return name;
}


export function parseSiteAccessPassword(input: unknown, publisherToken?: string): SiteAccessPassword {
  const controls = /[\u0000-\u001f\u007f]/u;
  if (!input || typeof input !== 'object') throw new Error('网站访问密码设置无效。');
  const { name, password } = input as Record<string, unknown>;
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 64 || controls.test(name)) {
    throw new Error('访问密码名称应为 1–64 个字符，不能包含控制字符。');
  }
  if (typeof password !== 'string' || password.length < 12 || password.length > 128 || controls.test(password)) {
    throw new Error('访问密码应为 12–128 个字符，不能包含控制字符。');
  }
  if (password === publisherToken) throw new Error('访问密码不能与发布令牌相同。');
  return { name: name.trim(), password };
}

/** 只接受服务源，HTTP 仅用于明确写出的本机回环地址。 */
export function parseSiteHostCredentials(input: unknown): SiteHostCredentials {
  if (!input || typeof input !== 'object') throw new Error('网站发布服务设置无效。');
  const { origin, token } = input as Record<string, unknown>;
  if (typeof token !== 'string' || token.length < 32 || token.length > 256 || /[^A-Za-z0-9_-]/u.test(token)) {
    throw new Error('网站发布令牌应为 32–256 位字母、数字、下划线或连字符。');
  }
  const address = typeof origin === 'string' ? origin.trim() : '';
  const parts = /^(https?):\/\/([^/?#\\]+)\/?$/iu.exec(address);
  if (address.length > 2048 || !parts || /[\u0000-\u0020\u007f]/u.test(address)) {
    throw new Error('请输入网站服务的源地址。地址中仅可填写协议、主机和端口。');
  }
  if (parts[1]!.toLowerCase() === 'http' && !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/iu.test(parts[2]!)) {
    throw new Error('网站服务应使用 HTTPS。HTTP 仅支持 localhost、127.0.0.1 或 [::1]。');
  }
  let url: URL;
  try { url = new URL(address); } catch { throw new Error('网站服务源地址无效。'); }
  if (parts[2]!.includes('@') || url.username || url.password || !url.hostname || url.pathname !== '/') {
    throw new Error('请输入网站服务的源地址。地址中仅可填写协议、主机和端口。');
  }
  return { origin: url.origin, token };
}

export function isWebsiteSiteId(site: unknown): site is string {
  return typeof site === 'string' && site.trim() === site && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(site);
}

export function parseSiteHostTarget(input: unknown): SiteHostTarget {
  if (!input || typeof input !== 'object') throw new Error('网站发布服务设置无效。');
  const { site } = input as Record<string, unknown>;
  if (!isWebsiteSiteId(site)) throw new Error('站点标识应为 1–63 位小写字母、数字或连字符，且以字母或数字开头和结尾。');
  return { ...parseSiteHostCredentials(input), site };
}

export function sitePublicUrl(target: Pick<SiteHostTarget, 'origin' | 'site'>): string {
  return new URL(`/sites/${encodeURIComponent(target.site)}/`, target.origin).href;
}
