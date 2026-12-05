import type { BibliographySource } from '../../../shared/paper';
import { latexToPlainText } from './text-symbols';

export interface BibliographyReferences {
  sources: string[];
  citations: string[];
}

export interface BibliographyEntry {
  key: string;
  label: string;
  author: string;
  year: string;
  title: string;
  details: string;
}

export interface BibliographyPreview {
  entries: BibliographyEntry[];
  issues: string[];
}

type EntryFields = Map<string, string>;

/** 逐字段读取 BibTeX，分组与引号可以包含逗号，字符串变量在当前库文件内解析。 */
class BibtexReader {
  private cursor = 0;
  private readonly strings = new Map(
    ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
      .map((month) => [month.slice(0, 3).toLowerCase(), month] as const),
  );

  constructor(private readonly text: string) {}

  private whitespace(): void {
    while (this.cursor < this.text.length) {
      if (/\s/u.test(this.text.charAt(this.cursor))) this.cursor++;
      else if (this.text.charAt(this.cursor) === '%') {
        const newline = this.text.indexOf('\n', this.cursor);
        this.cursor = newline < 0 ? this.text.length : newline + 1;
      } else break;
    }
  }

  private word(): string {
    this.whitespace();
    const start = this.cursor;
    while (this.cursor < this.text.length && !/[\s"{}(),=#%]/u.test(this.text.charAt(this.cursor))) this.cursor++;
    if (start === this.cursor) throw new Error(`第 ${this.cursor + 1} 个字符附近缺少标识符`);
    return this.text.slice(start, this.cursor);
  }

  private take(character: string): boolean {
    this.whitespace();
    if (this.text.charAt(this.cursor) !== character) return false;
    this.cursor++;
    return true;
  }

  private expect(character: string): void {
    if (!this.take(character)) throw new Error(`第 ${this.cursor + 1} 个字符附近缺少「${character}」`);
  }

  private enclosed(close: string, trackParentheses = false): string {
    const start = this.cursor;
    let depth = 0;
    let parentheses = 0;
    while (this.cursor < this.text.length) {
      const character = this.text.charAt(this.cursor++);
      if (character === '\\') {
        this.cursor++;
        continue;
      }
      if (depth === 0 && parentheses === 0 && character === close) return this.text.slice(start, this.cursor - 1);
      if (character === '{') depth++;
      if (character === '}' && depth > 0) depth--;
      if (trackParentheses && depth === 0 && character === '(') parentheses++;
      if (trackParentheses && depth === 0 && character === ')') parentheses--;
    }
    throw new Error('文献库中有未闭合的字段');
  }

  private value(): string {
    const pieces: string[] = [];
    do {
      if (this.take('{')) pieces.push(this.enclosed('}'));
      else if (this.take('"')) pieces.push(this.enclosed('"'));
      else {
        const value = this.word();
        pieces.push(this.strings.get(value.toLowerCase()) ?? value);
      }
    } while (this.take('#'));
    return pieces.join('');
  }

  read(): Map<string, EntryFields> {
    const entries = new Map<string, EntryFields>();
    while (this.cursor < this.text.length) {
      this.whitespace();
      if (this.cursor >= this.text.length) break;
      if (!this.take('@')) {
        // BibTeX 允许条目之间出现自由文本。
        const newline = this.text.indexOf('\n', this.cursor);
        this.cursor = newline === -1 ? this.text.length : newline + 1;
        continue;
      }
      const type = this.word().toLowerCase();
      const close = this.take('{') ? '}' : this.take('(') ? ')' : '';
      if (!close) throw new Error('文献条目缺少起始括号');
      if (type === 'comment' || type === 'preamble') {
        this.enclosed(close, close === ')');
        continue;
      }
      const key = this.word();
      if (type === 'string') {
        this.expect('=');
        this.strings.set(key.toLowerCase(), this.value());
        this.take(',');
        this.expect(close);
        continue;
      }
      const fields = new Map<string, string>();
      while (!this.take(close)) {
        this.expect(',');
        if (this.take(close)) break;
        const field = this.word().toLowerCase();
        this.expect('=');
        fields.set(field, this.value());
      }
      if (!entries.has(key)) entries.set(key, fields);
    }
    return entries;
  }
}

export function readBibliographies(sources: readonly BibliographySource[]) {
  const known = new Map<string, EntryFields>();
  const issues: string[] = [];
  for (const source of sources) {
    if (source.error) {
      issues.push(`${source.name}　${source.error}`);
      continue;
    }
    try {
      for (const [key, fields] of new BibtexReader(source.text ?? '').read()) {
        if (!known.has(key)) known.set(key, fields);
        else if (issues.length < 24) issues.push(`${source.name}　文献键「${key}」重复，沿用前一条`);
      }
    } catch (error) {
      issues.push(`${source.name}　${error instanceof Error ? error.message : '无法解析文献库'}`);
    }
  }
  return { known, issues };
}

/** 从参与本论文的文献库生成引用编号，缺失和重复条目都保留可读提示。 */
export function bibliographyPreview({ known, issues }: ReturnType<typeof readBibliographies>,
  references: BibliographyReferences): BibliographyPreview {
  const keys = new Set(references.citations.filter((key) => key !== '*'));
  if (!keys.size || references.citations.includes('*')) for (const key of known.keys()) keys.add(key);
  const entries: BibliographyEntry[] = [];
  for (const key of keys) {
    const entry = known.get(key);
    if (!entry) continue; // 手写 bibliography 与普通未定义引用仍由文档诊断处理。
    const parent = known.get(entry.get('crossref') ?? '');
    const field = (name: string): string => latexToPlainText(entry.get(name) ?? parent?.get(name) ?? '').replace(/\s+/gu, ' ').trim();
    entries.push({
      key, label: String(entries.length + 1), title: field('title') || key,
      author: (field('author') || field('editor')).replace(/\s+and\s+/gu, '、'),
      year: field('year') || field('date').slice(0, 4),
      details: [field('journal') || field('journaltitle') || field('booktitle') || field('publisher'),
        field('volume'), field('pages'), field('doi') ? 'DOI ' + field('doi') : ''].filter(Boolean).join(' · '),
    });
  }
  return { entries, issues };
}
