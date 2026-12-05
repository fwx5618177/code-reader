import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';
import { normalizeVaultPath } from '@code-reader/reading-formats/vault-path';
import type { SearchHit } from '@code-reader/vault-search/engine';
import type { QueryResults, QuerySubscription, SubscribeQuery } from '@code-reader/vault-search/react';
import type { SearchLocation } from '@code-reader/vault-search/text';
import { isMarkdown } from '../vault-paths';

export interface AiSource {
  path: string;
  text: string;
  location?: SearchLocation;
  truncated?: boolean;
}

export const MAX_SOURCES = 6;
export const SUMMARY_CONTEXT_LIMIT = 6_000;
export const AI_RESULT_PROPERTY = 'code_reader_ai';
const HIT_LIMIT = 48;
const QUESTION_TERMS = 12;
const markdownFilter = `file:/\\.(?:${DOCUMENT_EXTENSIONS.markdown.map((extension) => extension.slice(1)).join('|')})$/i`;
const commonWords = new Set(`the a an to of in on and or is are was were what why who where which when how can could
  do does did from for with by as at about has have please me summarize explain tell show compare
  的 了 在 和 与 有 是 把 吗 呢 关于 请 请问 为什么 什么 多少 哪些 如何 怎么 怎样 总结 解释 告诉 一下 可以 是否`.split(/\s+/u));

export function isSourcePath(path: string): boolean {
  return isMarkdown(path) && !/[\\\p{Cc}]/u.test(path) && normalizeVaultPath(path) === path;
}

function fallbackWords(question: string): string[] {
  const parts = question.replace(/为什么|怎么样|怎么|如何|什么|(?:是)?多少|哪些|请问|请|吗|总结|一下|告诉我/gu, ' ')
    .match(/\p{Script=Han}+|[\p{Script=Latin}\p{N}][\p{Script=Latin}\p{M}\p{N}]*/gu) ?? [];
  return parts.flatMap((part) => {
    const characters = Array.from(part);
    if (characters.length < 3 || !/^\p{Script=Han}/u.test(part)) return [part];
    return [part, ...characters.slice(0, -1).map((character, index) => `${character}${characters[index + 1]}`)];
  });
}

function segmentedWords(sample: string): string[] {
  const terms: string[] = [];
  const segments = new Intl.Segmenter(['zh', 'en'], { granularity: 'word' }).segment(sample);
  let hanRun = '';
  for (const { segment, isWordLike } of segments) {
    // 有些 WebView 存在分词器，但缺少中文词典，会把连写汉字逐字返回。
    if (isWordLike && /^\p{Script=Han}$/u.test(segment)) {
      hanRun += segment;
      continue;
    }
    if (hanRun) {
      terms.push(...fallbackWords(hanRun));
      hanRun = '';
    }
    if (isWordLike) terms.push(segment);
  }
  if (hanRun) terms.push(...fallbackWords(hanRun));
  return terms;
}

function questionTerms(question: string): string[] {
  const sample = question.slice(0, 1200);
  const terms = typeof Intl.Segmenter === 'function' ? segmentedWords(sample) : fallbackWords(sample);
  return [...new Set(terms.map((term) => term.toLowerCase()))]
    .filter((term) => term.length > 1 && term.length <= 36 && !commonWords.has(term))
    .sort((left, right) => right.length - left.length).slice(0, QUESTION_TERMS);
}

function rankedSources(hits: SearchHit[], terms: string[]): AiSource[] {
  const candidates = new Map<string, { source: AiSource; score: number }>();
  for (const { path, location, excerpt } of hits) {
    if (!isSourcePath(path) || !location || !excerpt?.text.trim() || candidates.has(path)) continue;
    const folded = excerpt.text.toLowerCase();
    const score = terms.reduce((total, term) => folded.includes(term) ? total + term.length : total, 0);
    candidates.set(path, { source: { path, text: excerpt.text, location }, score });
  }
  return [...candidates.values()].sort((left, right) => right.score - left.score).slice(0, MAX_SOURCES).map(({ source }) => source);
}

export async function retrieveAiSources(question: string, subscribe: SubscribeQuery, signal?: AbortSignal): Promise<AiSource[]> {
  const cancelled = () => new DOMException('已取消本地资料检索', 'AbortError');
  if (signal?.aborted) throw cancelled();
  const terms = questionTerms(question);
  if (!terms.length) return [];
  // 仅将自动选择的词放入引号，问题原文不作为搜索语法解析。
  const query = `${markdownFilter} -[${AI_RESULT_PROPERTY}:true] content:(${terms.map((term) => JSON.stringify(term)).join(' OR ')})`;
  return new Promise((resolve, reject) => {
    let subscription: QuerySubscription | undefined;
    let settled = false;
    const finish = (result: AiSource[] | Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      subscription?.close();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const abort = () => finish(cancelled());
    signal?.addEventListener('abort', abort, { once: true });
    try {
      subscription = subscribe(query, HIT_LIMIT, (result?: QueryResults) => {
        if (!result || settled) return;
        if (result.error) finish(new Error(result.error));
        else if (result.complete !== false) finish(rankedSources(result.hits, terms));
      });
      // 已缓存的查询可能在订阅函数返回之前同步提供结果。
      if (settled) subscription.close();
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export function summarizeSource(path: string, content: string, location?: SearchLocation): AiSource | undefined {
  if (!isSourcePath(path)) return undefined;
  let end = Math.min(content.length, SUMMARY_CONTEXT_LIMIT);
  if (/[\uDC00-\uDFFF]/u.test(content[end] ?? '')) end--;
  const text = content.slice(0, end);
  if (!text.trim()) return undefined;
  const truncated = end < content.length;
  return {
    path, text,
    ...(location && { location: truncated ? { ...location, term: text, to: location.from + text.length } : location }),
    ...(truncated && { truncated }),
  };
}
