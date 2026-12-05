import { useCallback, useEffect, useRef, useState } from 'react';
import type { SearchCommand, SearchResponse, SearchSource } from './search-message.js';
import type { IndexedDraft, IndexProgress, SearchFile, SearchHit, SearchPresentation } from './vault-search.js';

export interface QueryResults {
  hits: SearchHit[];
  total: number;
  complete?: boolean;
  error?: string;
}

export interface QuerySubscription {
  setLimit(limit: number): void;
  close(): void;
}

export type SubscribeQuery = (text: string, limit: number, receive: (result: QueryResults | undefined) => void,
  presentation?: SearchPresentation) => QuerySubscription;

export interface SearchTransport {
  createWorker: () => Worker;
  /** 按目录命令提供的 key 或原路径读取正文。回传时使用相同标识。 */
  read: (folderId: string, paths: string[]) => Promise<{ documents: SearchSource[] }>;
}

interface EmbeddedListener {
  limit: number;
  receive: (result: QueryResults | undefined) => void;
}

interface EmbeddedQuery {
  channel: number;
  text: string;
  limit: number;
  listeners: Set<EmbeddedListener>;
  result?: QueryResults;
  presentation?: SearchPresentation;
}

const samePresentation = (a?: SearchPresentation, b?: SearchPresentation) => a?.order === b?.order &&
  Boolean(a?.expandedContext) === Boolean(b?.expandedContext);

function distribute(query: EmbeddedQuery, result?: QueryResults) {
  query.result = result;
  for (const listener of query.listeners) deliver(listener, result);
}

function deliver(listener: EmbeddedListener, result: QueryResults | undefined) {
  listener.receive(result && { ...result, hits: result.hits.slice(0, listener.limit) });
}

export function useVaultSearch(folderId: string | undefined, files: readonly SearchFile[], drafts: readonly IndexedDraft[], text: string,
  limit: number, refresh: number, changed: readonly string[], { createWorker, read }: SearchTransport, presentation?: SearchPresentation) {
  const worker = useRef<Worker>();
  const catalogWorker = useRef<Worker>();
  const forced = useRef(refresh);
  const lastChanges = useRef(changed);
  const generation = useRef(0);
  const request = useRef<{ id: number; text: string; presentation?: SearchPresentation }>({ id: 0, text: '' });
  const nextChannel = useRef(0);
  const embedded = useRef(new Map<number, EmbeddedQuery>());
  const page = useRef(limit);
  page.current = limit;
  const [result, setResult] = useState<QueryResults & { folderId: string; text: string; presentation?: SearchPresentation }>();
  const [progress, setProgress] = useState<IndexProgress>();
  const [failure, setFailure] = useState('');

  const subscribe = useCallback<SubscribeQuery>((queryText, initialLimit, receive, options) => {
    const found = [...embedded.current.values()].find((entry) => entry.text === queryText && samePresentation(entry.presentation, options));
    const query: EmbeddedQuery = found ?? { channel: ++nextChannel.current, text: queryText, limit: initialLimit,
      listeners: new Set(), presentation: options };
    const listener = { limit: initialLimit, receive };
    query.listeners.add(listener);
    const post = (message: SearchCommand) => {
      if (catalogWorker.current === worker.current) worker.current?.postMessage(message);
    };
    const resize = () => {
      const maximum = Math.max(...[...query.listeners].map((item) => item.limit));
      if (maximum === query.limit) return;
      query.limit = maximum;
      post({ type: 'limit', channel: query.channel, generation: generation.current, limit: maximum });
    };
    if (!found) {
      embedded.current.set(query.channel, query);
      post({ type: 'query', channel: query.channel, id: 1, text: queryText, limit: initialLimit, ...(options ? { presentation: options } : {}) });
    } else {
      resize();
      if (query.result) deliver(listener, query.result);
    }
    return {
      setLimit(next) {
        if (!query.listeners.has(listener)) return;
        listener.limit = next;
        resize();
        if (query.result) deliver(listener, query.result);
      },
      close() {
        if (!query.listeners.delete(listener)) return;
        if (query.listeners.size > 0) resize();
        else {
          embedded.current.delete(query.channel);
          post({ type: 'cancel', channel: query.channel });
        }
      },
    };
  }, []);

  useEffect(() => {
    setFailure('');
    setProgress(undefined);
    if (!folderId) return;
    let instance: Worker;
    try {
      instance = createWorker();
    } catch {
      setFailure('无法启动本机正文索引');
      return;
    }
    worker.current = instance;
    let active = true;
    const send = (message: SearchCommand) => { if (active) instance.postMessage(message); };
    const fail = (error: string) => {
      setFailure(error);
      for (const query of embedded.current.values()) distribute(query, { hits: [], total: 0, error });
    };
    instance.onmessage = ({ data }: MessageEvent<SearchResponse>) => {
      if (!active) return;
      if (data.type !== 'read' && data.generation !== generation.current) return;
      switch (data.type) {
        case 'read': void (async () => {
          let documents: SearchSource[];
          try { ({ documents } = await read(folderId, data.paths)); } catch { documents = []; }
          send({ type: 'source', id: data.id, documents });
        })(); break;
        case 'progress': setProgress(data.detail); break;
        case 'failure': fail(data.error); break;
        case 'result': {
          if (data.channel !== 0) {
            const query = embedded.current.get(data.channel);
            if (query) distribute(query, data);
          } else if (data.id === request.current.id) setResult({
              folderId, text: request.current.text, presentation: request.current.presentation,
              hits: data.hits, total: data.total, complete: data.complete, error: data.error,
          });
          break;
        }
      }
    };
    instance.onerror = () => { if (active) fail('无法运行本机正文索引'); };
    send({ type: 'open', folderId });
    return () => {
      active = false;
      instance.terminate();
      worker.current = undefined;
    };
  }, [folderId, createWorker, read]);

  useEffect(() => {
    if (!worker.current || !folderId) return;
    const fresh = catalogWorker.current !== worker.current;
    catalogWorker.current = worker.current;
    const force = refresh !== forced.current;
    forced.current = refresh;
    setResult(undefined);
    setProgress(undefined);
    setFailure('');
    for (const query of embedded.current.values()) distribute(query);
    const command: SearchCommand = { type: 'catalog', generation: ++generation.current, files, drafts, force,
      changed: lastChanges.current === changed ? [] : changed };
    lastChanges.current = changed;
    worker.current.postMessage(command);
    if (fresh) {
      for (const { channel, text, limit, presentation: options } of embedded.current.values()) {
        worker.current.postMessage({ type: 'query', channel, id: 1, text, limit, ...(options ? { presentation: options } : {}) } satisfies SearchCommand);
      }
    }
  }, [files, drafts, folderId, refresh, changed, createWorker, read]);

  const order = presentation?.order;
  const expandedContext = presentation?.expandedContext;
  useEffect(() => {
    if (!folderId) return;
    const id = request.current.id + 1;
    const options = order || expandedContext ? { order, expandedContext } : undefined;
    request.current = { id, text, presentation: options };
    setResult(undefined);
    const delay = window.setTimeout(() => {
      const command: SearchCommand = { type: 'query', channel: 0, id, text, limit: page.current, ...(options ? { presentation: options } : {}) };
      worker.current?.postMessage(command);
    }, text ? 150 : 0);
    return () => window.clearTimeout(delay);
  }, [text, folderId, createWorker, read, order, expandedContext]);

  useEffect(() => {
    const command: SearchCommand = { type: 'limit', channel: 0, generation: generation.current, limit };
    worker.current?.postMessage(command);
  }, [limit, folderId, createWorker, read]);

  const current = result && result.folderId === folderId && result.text === text && samePresentation(result.presentation, presentation) ? result : undefined;
  return {
    hits: current?.hits ?? [],
    total: current?.total ?? 0,
    error: failure || current?.error || '',
    serviceError: failure,
    pending: Boolean(text && !current && !failure),
    progress,
    subscribe,
  };
}
