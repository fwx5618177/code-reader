import { readerOcrPrefix } from './reader-position';

const byteBudget = 240_000;
const pageBudget = 40;
const cacheKey = (positionKey: string) => positionKey.replace(/^reader:/u, readerOcrPrefix);

/** 本机缓存扫描页结果，让重开 PDF 时仍可定位文本高亮。 */
export function readPdfOcr(positionKey: string, version: string | undefined): Map<number, string> {
  if (!version) return new Map();
  try {
    const text = localStorage.getItem(cacheKey(positionKey));
    if (!text || text.length > byteBudget * 2) return new Map();
    const record = JSON.parse(text) as { version?: unknown; pages?: unknown } | null;
    if (record?.version !== version || !Array.isArray(record.pages)) return new Map();
    return new Map(record.pages.slice(0, pageBudget).filter((entry): entry is [number, string] => Array.isArray(entry) &&
      entry.length === 2 && Number.isSafeInteger(entry[0]) && entry[0] > 0 && typeof entry[1] === 'string'));
  } catch { return new Map(); }
}

export function storePdfOcr(positionKey: string, version: string | undefined, page: number, text: string): void {
  if (!version || text.length > byteBudget) return;
  const recent = readPdfOcr(positionKey, version);
  recent.delete(page);
  recent.set(page, text);
  const pages: Array<[number, string]> = [];
  let remaining = byteBudget;
  for (const entry of [...recent].reverse()) {
    remaining -= entry[1].length;
    if (remaining < 0 || pages.length >= pageBudget) break;
    pages.unshift(entry);
  }
  try { localStorage.setItem(cacheKey(positionKey), JSON.stringify({ version, pages })); }
  catch { /* 存储空间不足时，本次阅读仍可使用识别结果。 */ }
}
