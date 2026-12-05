import { parseWikiLinkInner, type BlockNode, type InlineNode } from '@code-reader/markdown-parser';
import { isCanvasFile } from '@code-reader/reading-formats/document-extensions';
import { vaultWikiTarget } from '@code-reader/reading-formats/vault-path';
import { canvasEntryLookup } from '../canvas-links';
import { markdownAddress, parseVaultMarkdown, visitMarkdown } from '../markdown';
import { createVaultFileResolver } from '../reading-links';
import { decodeVaultAddress, folderName, isMarkdown, noteTitle, pathKey } from '../vault-paths';
import { canvasLinkEdits } from './relocation-canvas';

export interface LinkEdit {
  from: number;
  to: number;
  text: string;
}

function applyEdits(source: string, edits: LinkEdit[]): string {
  let end = 0;
  const output: string[] = [];
  for (const edit of edits.sort((a, b) => a.from - b.from)) {
    if (edit.from < end || edit.to < edit.from || edit.to > source.length) return source;
    output.push(source.slice(end, edit.from), edit.text);
    end = edit.to;
  }
  return edits.length ? output.join('') + source.slice(end) : source;
}

const encodeSegment = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g,
  (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

function markdownTarget(path: string, origin: string, address: string): string {
  const parts = path.split('/');
  if (address.startsWith('/')) return `/${parts.map(encodeSegment).join('/')}`;
  const parent = folderName(origin).split('/').filter(Boolean);
  let common = 0;
  while (common < parent.length && common < parts.length - 1 && parent[common] === parts[common]) common++;
  const up = '../'.repeat(parent.length - common);
  const prefix = up || (address.startsWith('./') ? './' : '');
  return prefix + parts.slice(common).map(encodeSegment).join('/');
}

/** HTML 字符引用中的 # 并非都表示 URL 片段，保留实际片段的源码拼写。 */
function rawFragmentOffset(raw: string, url: string): number | undefined {
  if (!url.includes('#')) return raw.length;
  for (const match of raw.matchAll(/\\[\\#&]|&(?:#[xX][\da-fA-F]{1,6}|#\d{1,7}|[A-Za-z][A-Za-z0-9]{1,31});|#/g)) {
    if (/^(?:#|\\#|&(?:#0*35|#[xX]0*23|num);)$/.test(match[0])) return match.index;
  }
  return undefined;
}

export function createRelocationRewriter(
  paths: readonly string[], moves: ReadonlyMap<string, string>, resolveBeforeWiki?: (target: string, origin: string) => string | undefined,
): (content: string, oldSourcePath: string) => string {
  const moved = new Map([...moves].filter(([from, to]) => from !== to));
  if (!moved.size) return (content) => content;
  const before = createVaultFileResolver(paths);
  const pathsAfter = paths.map((path) => moved.get(path) ?? path);
  const after = createVaultFileResolver(pathsAfter);
  const titlesAfter = new Set(pathsAfter.map((path) => pathKey(noteTitle(path))));
  const canvas = canvasEntryLookup(paths);
  const knownPaths = new Set(paths);

  function markdownEdits(source: string, oldPath: string, newPath: string): LinkEdit[] {
    const edits: LinkEdit[] = [];
    const bom = Number(source.startsWith('\uFEFF'));
    // 已移动文件之间的引用若仍指向同一条目，保留原文。目录之外的入链仍更新目标。
    const replacement = (resolved: string, now: string | undefined): string | undefined => {
      const movedTo = moved.get(resolved);
      const next = movedTo ?? resolved;
      return now === next && (oldPath !== newPath || movedTo === undefined) ? undefined : next;
    };
    const rewriteWiki = (node: BlockNode | InlineNode) => {
      if (!node.content || (node.name !== 'wiki_link' && node.name !== 'wiki_embed')) return;
      const target = parseWikiLinkInner(node.content)?.target;
      if (!target) return;
      const direct = before(target, oldPath);
      const resolved = direct ?? resolveBeforeWiki?.(target, oldPath);
      if (!resolved || !knownPaths.has(resolved)) return;
      const alias = !direct && !titlesAfter.has(pathKey(decodeVaultAddress(target).trim()));
      const now = after(target, newPath) ?? (alias ? moved.get(resolved) ?? resolved : undefined);
      const next = replacement(resolved, now);
      if (next === undefined) return;
      const start = node.position.start + bom;
      const raw = source.slice(start, node.position.end + bom);
      const opening = raw.indexOf('[[') + 2;
      const offset = start + opening + node.content.length - node.content.trimStart().length;
      // 表格中的别名分隔符在 AST 中已解转义；只比较真正要替换的目标。
      if (opening < 2 || !source.startsWith(target, offset)) return;
      edits.push({ from: offset, to: offset + target.length, text: vaultWikiTarget(next) });
    };
    const rewriteDestination = (url: string | undefined, destination: InlineNode['destination']) => {
      if (!url || !destination) return;
      const address = markdownAddress(url);
      if (!address) return;
      const resolved = before(address, oldPath);
      if (!resolved) return;
      const next = replacement(resolved, after(address, newPath));
      if (next === undefined) return;
      const start = destination.start + bom;
      const fragment = rawFragmentOffset(source.slice(start, destination.end + bom), url);
      if (fragment === undefined) return;
      edits.push({ from: start, to: start + fragment, text: markdownTarget(next, newPath, url) });
    };
    const { document, references } = parseVaultMarkdown(source, true);
    visitMarkdown(document, rewriteWiki, (node) => {
      rewriteWiki(node);
      rewriteDestination(node.url, node.destination);
    });
    for (const { url, destination } of references.values()) rewriteDestination(url, destination);
    return edits;
  }

  return (content, oldSourcePath) => {
    if (!content) return content;
    const newSourcePath = moved.get(oldSourcePath) ?? oldSourcePath;
    if (isCanvasFile(oldSourcePath)) return applyEdits(content, canvasLinkEdits(content,
      (path) => {
        const resolved = canvas(path);
        return resolved === undefined ? undefined : moved.get(resolved);
      }, (text) => markdownEdits(text, oldSourcePath, newSourcePath)));
    if (!isMarkdown(oldSourcePath) || !content.includes('[')) return content;
    return applyEdits(content, markdownEdits(content, oldSourcePath, newSourcePath));
  };
}
