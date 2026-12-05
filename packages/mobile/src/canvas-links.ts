import { canvasFilePath, parseCanvas } from '@code-reader/vault-views/canvas-document';
import { markdownReferences } from './markdown';

export function canvasReferences(source: string, definitions?: Set<string>) {
  const notes = new Set<string>();
  const files = new Set<string>();
  try {
    for (const node of parseCanvas(source).nodes) {
      if (node.type === 'text' && node.text) {
        for (const link of markdownReferences(node.text, definitions)) notes.add(link);
        continue;
      }
      const reference = node.type === 'file' ? node.file : node.type === 'group' ? node.background : undefined;
      const file = reference ? canvasFilePath(reference) : null;
      if (file) files.add(file);
    }
  } catch { /* 无法解析的画布继续保留在文件树中。 */ }
  return { notes, files };
}

export function canvasEntryLookup(paths: readonly string[]): (source: string) => string | undefined {
  const exact = new Map<string, string | null>();
  const folded = new Map<string, string | null>();
  const add = (index: Map<string, string | null>, key: string, path: string) => {
    index.set(key, index.has(key) && index.get(key) !== path ? null : path);
  };
  for (const path of paths) {
    const normalized = canvasFilePath(path)?.normalize('NFC');
    if (!normalized) continue;
    add(exact, normalized, path);
    add(folded, normalized.toLowerCase(), path);
  }
  return (source) => {
    const key = canvasFilePath(source)?.normalize('NFC');
    if (!key) return undefined;
    return (exact.has(key) ? exact.get(key) : folded.get(key.toLowerCase())) ?? undefined;
  };
}
