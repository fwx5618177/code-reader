export interface SearchLocation {
  from: number;
  to: number;
  term: string;
  line: number;
  anchor?: { before: string; after: string };
}

export interface SearchExcerpt {
  text: string;
  from: number;
  to: number;
}

export interface SourceRange {
  from: number;
  to: number;
}

export const normalizeSearchSource = (source: string): string => source.replace(/\r\n?/g, '\n');
export const foldSearchText = (source: string): string => source.toLowerCase().replace(/ς/g, 'σ');

/** 小写映射偶尔会增加字符，例如 İ。返回原文的 UTF-16 位置供 CodeMirror 使用。 */
function rawRange(source: string, folded: string, start: number, stop: number) {
  if (source.length === folded.length) return { from: start, to: stop };
  let raw = 0;
  let offset = 0;
  let from: number | undefined;
  for (const point of source) {
    const end = offset + foldSearchText(point).length;
    if (from === undefined && start < end) from = raw;
    raw += point.length;
    if (stop <= end) return { from: from ?? raw, to: raw };
    offset = end;
  }
  return { from: from ?? source.length, to: source.length };
}

function withLine(source: string, range: SourceRange, term: string): SearchLocation {
  let line = 1;
  let index = source.indexOf('\n');
  while (index !== -1 && index < range.from) { line++; index = source.indexOf('\n', index + 1); }
  return { ...range, term, line };
}

export function findText(source: string, folded: string, term: string, query: string): SearchLocation | undefined {
  const match = textRange(source, folded, query);
  return match && withLine(source, match, term);
}

export function textRange(source: string, folded: string, query: string): SourceRange | undefined {
  const at = folded.indexOf(query);
  return at < 0 ? undefined : rawRange(source, folded, at, at + query.length);
}

export function locationAt(source: string, range: SourceRange): SearchLocation {
  const location = withLine(source, range, source.slice(range.from, range.to));
  if (range.from === range.to) location.anchor = {
    before: source.slice(Math.max(0, range.from - 24), range.from), after: source.slice(range.from, range.from + 24),
  };
  return location;
}

/** 同一份文档有大量命中位置时，预先计算每行起点。 */
export function sourceLocator(source: string): (range: SourceRange) => SearchLocation {
  const starts = [0];
  for (let index = source.indexOf('\n'); index !== -1; index = source.indexOf('\n', index + 1)) starts.push(index + 1);
  return (range) => {
    let low = 0;
    let high = starts.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (starts[middle]! <= range.from) low = middle + 1;
      else high = middle;
    }
    return { ...range, term: source.slice(range.from, range.to), line: low };
  };
}

export function sourceMatch(source: string, location: SearchLocation): SearchLocation | undefined {
  const term = foldSearchText(location.term);
  const { from, to } = location;
  if (!term) {
    const anchor = location.anchor;
    if (!anchor) return undefined;
    const { before, after } = anchor;
    const context = before + after;
    if (!context) return source.length === 0 ? location : undefined;
    const start = from - before.length;
    const matchesAt = (index: number) => index >= 0 && source.startsWith(context, index)
      && (before.length > 0 || index === 0) && (after.length > 0 || index + context.length === source.length);
    let index = matchesAt(start) ? start : -1;
    if (index < 0) {
      const earlier = source.lastIndexOf(context, start);
      const later = source.indexOf(context, start);
      if (matchesAt(earlier)) index = earlier;
      if (matchesAt(later) && (index === -1 || later - start < start - index)) index = later;
    }
    const offset = index + before.length;
    return index < 0 ? undefined : locationAt(source, { from: offset, to: offset });
  }
  if (term && from >= 0 && to > from && to <= source.length && foldSearchText(source.slice(from, to)).includes(term)) {
    return withLine(source, location, location.term);
  }
  const folded = foldSearchText(source);
  // 偏移变化时优先选择旧命中位置附近的同一个词。
  const oldIndex = foldSearchText(source.slice(0, Math.min(Math.max(0, from), source.length))).length;
  const after = folded.indexOf(term, oldIndex);
  const before = folded.lastIndexOf(term, oldIndex);
  const at = before === -1 || (after !== -1 && after - oldIndex < oldIndex - before) ? after : before;
  return at < 0 ? undefined : withLine(source, rawRange(source, folded, at, at + term.length), location.term);
}

function safeBoundary(text: string, at: number): number {
  return /[\uDC00-\uDFFF]/.test(text[at] ?? '') ? at - 1 : at;
}

export function searchExcerpt(source: string, { from, to }: SearchLocation, expanded = false): SearchExcerpt {
  const start = safeBoundary(source, Math.max(0, from - (expanded ? 120 : 33)));
  const end = safeBoundary(source, Math.min(source.length, Math.max(from + (expanded ? 270 : 96), Math.min(to, from + (expanded ? 390 : 150)))));
  const prefix = start ? '…' : '';
  const text = prefix + source.slice(start, end).replace(/[\t\n]/g, ' ') + (end < source.length ? '…' : '');
  return { text, from: prefix.length + from - start, to: prefix.length + Math.min(end, to) - start };
}
