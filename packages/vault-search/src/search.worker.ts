import { VaultSearch, type SearchHit, type SearchPresentation } from './vault-search.js';
import { parseQuery, type SearchQuery } from './search-query.js';
import { openSearchStore } from './search-storage.js';
import type { SearchCommand, SearchResponse } from './search-message.js';

type Catalog = Extract<SearchCommand, { type: 'catalog' }>;
type QueryCommand = Extract<SearchCommand, { type: 'query' }>;

interface Query {
  id: number;
  parsed: SearchQuery;
  limit: number;
  presentation?: SearchPresentation;
  hits?: SearchHit[];
  complete?: boolean;
}

let index: VaultSearch | undefined;
let scan: AbortController | undefined;
let scanTail: Promise<void> = Promise.resolve();
let ready = false;
let complete = false;
let generation = 0;
let pendingForce = false;
const pendingPaths = new Set<string>();
let catalog: Catalog | undefined;
let started = false;
const channels = new Map<number, Query | { id: number; error: string }>();
const queued = new Map<number, Query>();
let running: { channel: number; controller: AbortController } | undefined;
let requestId = 0;
const reads = new Map<number, (content: ReadonlyMap<string, string>) => void>();

const send = (message: SearchResponse) => self.postMessage(message);
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

function read(paths: readonly string[], signal: AbortSignal): Promise<ReadonlyMap<string, string>> {
  const id = ++requestId;
  return new Promise((resolve) => {
    const finish = (content: ReadonlyMap<string, string>) => {
      reads.delete(id);
      signal.removeEventListener('abort', cancel);
      resolve(content);
    };
    const cancel = () => finish(new Map());
    if (signal.aborted) { cancel(); return; }
    reads.set(id, finish);
    signal.addEventListener('abort', cancel, { once: true });
    send({ type: 'read', id, paths: [...paths] });
  });
}

function showResults(channel: number, { id, hits, limit, complete }: Query) {
  if (hits) send({ type: 'result', channel, generation, id, hits: hits.slice(0, limit), total: hits.length, complete });
}

function showError(channel: number, id: number, error: string) {
  send({ type: 'result', channel, generation, id, hits: [], total: 0, error });
}

function runNextQuery() {
  if (!ready || !index || running) return;
  const next = queued.entries().next();
  if (next.done) return;
  const [channel, query] = next.value;
  queued.delete(channel);
  const controller = new AbortController();
  const catalogGeneration = generation;
  // 查询结束时索引可能已经推进，按实际查询的索引阶段标记结果。
  const queryComplete = complete;
  running = { channel, controller };
  const current = () => !controller.signal.aborted && generation === catalogGeneration && channels.get(channel) === query;
  void index.find(query.parsed, controller.signal, query.presentation).then((hits) => {
    if (!current()) return;
    query.hits = hits;
    query.complete = queryComplete;
    showResults(channel, query);
  }).catch((failure: unknown) => {
    if (!current()) return;
    query.hits = undefined;
    showError(channel, query.id, reason(failure));
  }).finally(() => {
    if (running?.controller !== controller) return;
    running = undefined;
    runNextQuery();
  });
}

function abortRunning() {
  running?.controller.abort();
  running = undefined;
}

function queueQueries() {
  // Map 为同一频道合并多次进度更新，保留其他频道的排队顺序。
  for (const [channel, query] of channels) if ('parsed' in query) queued.set(channel, query);
  runNextQuery();
}

function replaceCatalog(command: Catalog) {
  if (!index) return;
  const engine = index;
  scan?.abort();
  const controller = new AbortController();
  scan = controller;
  send({ type: 'progress', generation: command.generation });
  scanTail = scanTail.then(async () => {
    if (controller.signal.aborted) return;
    await engine.update(command.files, command.drafts, pendingForce, controller.signal, (detail) => {
      if (controller.signal.aborted) return;
      ready = true;
      complete = detail.completed === detail.total;
      send({ type: 'progress', generation: command.generation, detail });
      queueQueries();
    }, pendingPaths);
    if (!controller.signal.aborted) {
      pendingForce = false;
      pendingPaths.clear();
    }
  }).catch((failure: unknown) => {
    if (!controller.signal.aborted) send({ type: 'failure', generation: command.generation, error: reason(failure) });
  });
}

function startIndexing() {
  if (started || !catalog || !index || !queued.size) return;
  started = true;
  replaceCatalog(catalog);
}

function updateCatalog(command: Catalog) {
  if (catalog && command.generation <= generation) return;
  catalog = command;
  generation = command.generation;
  ready = false;
  complete = false;
  abortRunning();
  for (const [channel, query] of channels) {
    if ('parsed' in query) {
      query.hits = undefined;
      queued.set(channel, query);
    } else showError(channel, query.id, query.error);
  }
  pendingForce ||= command.force;
  for (const path of command.changed) pendingPaths.add(path);
  if (started) replaceCatalog(command);
  else startIndexing();
}

function cancelQuery(channel: number) {
  if (running?.channel === channel) abortRunning();
  channels.delete(channel);
  queued.delete(channel);
}

function setQuery({ channel, id, text, limit, presentation }: QueryCommand) {
  cancelQuery(channel);
  if (!text.trim()) { runNextQuery(); return; }
  try {
    const query = { id, parsed: parseQuery(text), limit, presentation };
    channels.set(channel, query);
    queued.set(channel, query);
  } catch (failure) {
    const error = reason(failure);
    channels.set(channel, { id, error });
    showError(channel, id, error);
    runNextQuery();
    return;
  }
  startIndexing();
  runNextQuery();
}

self.onmessage = ({ data }: MessageEvent<SearchCommand>) => {
  switch (data.type) {
    case 'open':
      index = new VaultSearch(openSearchStore(data.folderId), read);
      startIndexing();
      break;
    case 'catalog': updateCatalog(data); break;
    case 'query': setQuery(data); break;
    case 'cancel': cancelQuery(data.channel); runNextQuery(); break;
    case 'limit': {
      if (data.generation !== generation) break;
      const query = channels.get(data.channel);
      if (query && 'parsed' in query) {
        query.limit = data.limit;
        showResults(data.channel, query);
      }
      break;
    }
    case 'source': {
      const pending = reads.get(data.id);
      if (!pending) break;
      pending(new Map(data.documents.map(({ path, content }) => [path, content])));
      break;
    }
  }
};
