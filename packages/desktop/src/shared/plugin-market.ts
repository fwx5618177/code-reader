export const CATALOG_REGISTRY = 'code-reader://plugin-catalog';

/** 市场索引声明的可选来源信息。 */
export interface PluginMarketMetadata {
  source?: string;
  license?: string;
}

/** 仅接受明确写出的 HTTPS 地址，禁止凭据和 URL 解析器会折叠的分隔符。 */
export function normalizePluginSource(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return undefined;
  const authority = /^https:\/\/([^/?#]+)/iu.exec(value)?.[1];
  if (!authority || authority.includes('@')) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname && !url.username && !url.password && url.href.length <= 2048
      ? url.href : undefined;
  } catch {
    return undefined;
  }
}
