import { fuzzyScore } from '@code-reader/fuzzy-match-algorithm/fuzzy-score';
import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';

export interface QuickNoteCandidate {
  id: string;
  path: string;
  aliases?: readonly string[];
  modifiedAt?: number;
}

export interface QuickNoteMatch {
  note: QuickNoteCandidate;
  title: string;
  matchedAlias?: string;
}

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const key = (value: string) => value.normalize('NFC').toLowerCase();
const leaf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
function noteExtension(name: string): string | undefined {
  const dot = name.lastIndexOf('.');
  if (dot === -1) return undefined;
  const extension = name.slice(dot).toLowerCase();
  return DOCUMENT_EXTENSIONS.markdown.includes(extension) ? extension : undefined;
}

function withoutExtension(name: string): string {
  const extension = noteExtension(name);
  return extension ? name.slice(0, -extension.length) : name;
}

/** 精确名称优先，文件路径和别名可以使用同样的模糊匹配。 */
export function rankQuickNotes(notes: readonly QuickNoteCandidate[], input: string, recent: readonly string[], limit = 50): QuickNoteMatch[] {
  const entered = input.trim().replace(/^\.?\//u, '').normalize('NFC');
  const query = entered.toLowerCase();
  const pattern = query.replace(/\s+/gu, '');
  const recency = new Map(recent.map((id, index) => [id, index]));
  const compareRecent = (a: QuickNoteCandidate, b: QuickNoteCandidate) =>
    (recency.get(a.id) ?? recent.length) - (recency.get(b.id) ?? recent.length) ||
    (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0) || collator.compare(a.path, b.path);

  if (!query) return [...notes].sort(compareRecent).slice(0, limit).map((note) => ({ note, title: withoutExtension(leaf(note.path)) }));

  const results: Array<{ result: QuickNoteMatch; rank: number }> = [];
  for (const note of notes) {
    const title = withoutExtension(leaf(note.path));
    const titleKey = key(title);
    const originalPath = note.path.normalize('NFC');
    const path = originalPath.toLowerCase();
    let rank = 0;
    let matchedAlias: string | undefined;
    if (originalPath === entered || withoutExtension(originalPath) === entered) rank = 1100;
    else if (path === query || withoutExtension(path) === query) rank = 1000;
    else if (title.normalize('NFC') === entered || leaf(originalPath) === entered) rank = 950;
    else if (titleKey === query || key(leaf(note.path)) === query) rank = 900;
    else if (titleKey.startsWith(query)) rank = 700;
    else {
      const match = fuzzyScore(pattern, titleKey);
      if (match.matched) rank = 400 + match.score;
    }
    if (rank < 800) {
      for (const alias of note.aliases ?? []) {
        const aliasKey = key(alias.trim());
        const match = aliasKey === query ? 800 : aliasKey.startsWith(query) ? 600 : 0;
        const fuzzy = match === 0 ? fuzzyScore(pattern, aliasKey) : undefined;
        const score = match || (fuzzy?.matched ? 260 + fuzzy.score : 0);
        if (score > rank) { rank = score; matchedAlias = alias; }
      }
    }
    if (rank < 400 && note.path.includes('/')) {
      const contains = path.includes(query);
      const match = contains ? undefined : fuzzyScore(pattern, withoutExtension(path));
      const rankWithPath = contains ? 550 : match?.matched ? 140 + match.score : 0;
      if (rankWithPath > rank) { rank = rankWithPath; matchedAlias = undefined; }
    }
    if (rank) results.push({ result: { note, title, matchedAlias }, rank });
  }
  return results.sort((a, b) => b.rank - a.rank || compareRecent(a.result.note, b.result.note))
    .slice(0, limit).map(({ result }) => result);
}

/** 快速新建仅接受当前目录内的单个 Markdown 文件名。 */
export function quickNoteFileName(input: string): string | undefined {
  const name = input.trim().normalize('NFC');
  if (!name || name.startsWith('.') || /[. ]$/u.test(name) || /[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(name)) return undefined;
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name)) return undefined;
  const filename = noteExtension(name) ? name : `${name}.md`;
  return new TextEncoder().encode(filename).length <= 255 ? filename : undefined;
}

export function findQuickNote(notes: readonly QuickNoteCandidate[], folder: string, fileName: string): QuickNoteCandidate | undefined {
  const exact = fileName.normalize('NFC');
  const folded = exact.toLowerCase();
  const stem = withoutExtension(folded);
  let sameFileName: QuickNoteCandidate | undefined;
  let sameStem: QuickNoteCandidate | undefined;
  for (const note of notes) {
    if (parent(note.path) !== folder) continue;
    const name = leaf(note.path).normalize('NFC');
    if (name === exact) return note;
    const base = name.toLowerCase();
    if (base === folded) sameFileName ??= note;
    else if (withoutExtension(base) === stem) sameStem ??= note;
  }
  return sameFileName ?? sameStem;
}
