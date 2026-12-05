import type { IndexedDraft, IndexProgress, SearchFile, SearchHit, SearchPresentation } from './vault-search.js';

export interface SearchSource {
  /** 对应 catalog 条目的 key，未提供 key 的条目使用原路径。 */
  path: string;
  content: string;
}

export type SearchCommand =
  | { type: 'open'; folderId: string }
  | { type: 'catalog'; generation: number; files: readonly SearchFile[]; drafts: readonly IndexedDraft[]; force: boolean; changed: readonly string[] }
  | { type: 'query'; channel: number; id: number; text: string; limit: number; presentation?: SearchPresentation }
  | { type: 'limit'; channel: number; generation: number; limit: number }
  | { type: 'cancel'; channel: number }
  | { type: 'source'; id: number; documents: SearchSource[] };

export type SearchResponse =
  | { type: 'read'; id: number; paths: string[] }
  | { type: 'progress'; generation: number; detail?: IndexProgress }
  | { type: 'result'; channel: number; generation: number; id: number; hits: SearchHit[]; total: number; complete?: boolean; error?: string }
  | { type: 'failure'; generation: number; error: string };
