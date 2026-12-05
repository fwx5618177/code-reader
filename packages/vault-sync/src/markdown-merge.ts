import { HistogramDiffEngine } from '@code-reader/diff-algorithm/histogram';
import type { VaultVersion } from './protocol.js';

const diff = new HistogramDiffEngine({ maxAnchorOccurrences: 32 });
const maxAncestrySteps = 2048;
const maxMergeLines = 24_000;

interface Edit {
  start: number;
  end: number;
  replacement: string;
}

/** 查找各版本共有的基线。遇到内容不同的多父版本时，保留原有冲突处理。 */
export function commonMarkdownBase(heads: readonly VaultVersion[], version: (id: string) => VaultVersion | undefined): string | null {
  const frontier = [...heads];
  for (let step = 0; step < maxAncestrySteps; step += 1) {
    const first = frontier[0]!;
    if (!first.hash) return null;
    if (frontier.every(({ id }) => id === first.id)) return first.hash;
    const newest = frontier.reduce((latest, head) => head.clock > latest.clock ? head : latest);
    const parents = version(newest.id)?.parents;
    if (parents?.length !== 1) return null;
    const parent = version(parents[0]!);
    if (!parent?.hash) return null;
    for (const [index, candidate] of frontier.entries()) {
      if (candidate.id === newest.id) frontier[index] = parent;
    }
  }
  return null;
}

function lineEdits(base: string, draft: string): Edit[] {
  const changes: Edit[] = [];
  let position = 0;
  let current: Edit | undefined;
  for (const hunk of diff.diff(base, draft).hunks) {
    if (hunk.op === 'equal') {
      current = undefined;
      position += hunk.oldCount;
      continue;
    }
    if (!current) {
      current = { start: position, end: position, replacement: '' };
      changes.push(current);
    }
    position += hunk.oldCount;
    current.end = position;
    if (hunk.op === 'insert') current.replacement += hunk.lines.join('');
  }
  return changes;
}

/** 按基线行号合并。重叠且不相同的修改交给已有的冲突副本流程。 */
export function mergeMarkdown(base: string, drafts: readonly string[]): string | null {
  const lines = base.split(/(?<=\n)/u);
  if (lines.length > maxMergeLines || drafts.some((draft) => (draft.match(/\n/gu)?.length ?? 0) >= maxMergeLines)) return null;
  const edits = drafts.flatMap((draft) => lineEdits(base, draft))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const parts: string[] = [];
  let previous: Edit | undefined;
  for (const edit of edits) {
    if (previous && edit.start === previous.start && edit.end === previous.end && edit.replacement === previous.replacement) continue;
    if (previous && (edit.start === previous.start || edit.start < previous.end)) return null;
    parts.push(lines.slice(previous?.end ?? 0, edit.start).join(''), edit.replacement);
    previous = edit;
  }
  parts.push(lines.slice(previous?.end ?? 0).join(''));
  return parts.join('');
}
