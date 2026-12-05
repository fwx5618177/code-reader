export function readerIndex(key: string, anchor: string | null, unit: 'chapter' | 'page', count: number): number {
  const fromLink = anchor?.match(new RegExp(`^${unit}=(\\d+)$`, 'i'))?.[1];
  let raw = fromLink;
  if (!raw) {
    try { raw = localStorage.getItem(key) ?? undefined; } catch { /* 阅读仍可继续。 */ }
  }
  const index = Number(raw);
  return Number.isSafeInteger(index) && index > 0 ? Math.min(count, index) : 1;
}

export function storeReaderIndex(key: string, index: number): void {
  try { localStorage.setItem(key, String(index)); } catch { /* 阅读仍可继续。 */ }
}
const positionPrefix = 'reader:';
export const readerHighlightPrefix = 'reader-highlights:';
export const readerOcrPrefix = 'reader-ocr:';

export function readerPositionKey(folderId: string, path: string): string {
  return positionPrefix + JSON.stringify([folderId, path]);
}


export function migrateReaderPositions(folderId: string, relocate: (path: string) => string): void {
  try {
    for (const key of Object.keys(localStorage)) {
      const prefix = [positionPrefix, readerHighlightPrefix, readerOcrPrefix].find((candidate) => key.startsWith(candidate));
      if (!prefix) continue;
      let address: unknown;
      try { address = JSON.parse(key.slice(prefix.length)); } catch { continue; }
      if (!Array.isArray(address) || address[0] !== folderId || typeof address[1] !== 'string') continue;
      const path = address[1];
      const next = relocate(path);
      if (next === path) continue;
      const position = localStorage.getItem(key);
      if (position === null) continue;
      localStorage.setItem(prefix + JSON.stringify([folderId, next]), position);
      localStorage.removeItem(key);
    }
  } catch { /* 无法写入新的阅读位置时保留旧位置。 */ }
}
