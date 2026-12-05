import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { IndexedDraft } from '@code-reader/vault-search/engine';
import { useVaultSearch, type QuerySubscription, type SearchTransport, type SubscribeQuery } from '@code-reader/vault-search/react';
import type { SearchLocation } from '@code-reader/vault-search/text';
import { workspaceService } from '../../services/workspaceService';
import type { CanvasFileEntry } from '../canvas/canvas-files';
import { displayTitle } from '../links/link-index';
import type { SourceLocation } from '../markdown/extract';
import type { VaultQueryContextValue } from './context';
import {
  createDesktopSearchCatalog, readDesktopSearchCatalog, resolveDesktopSearchLocation, type DesktopSearchCatalog,
} from './desktop-catalog';
import { DesktopQueryDrafts } from './editor-drafts';

interface PendingSubscription {
  text: string;
  limit: number;
  receive: Parameters<SubscribeQuery>[2];
  presentation?: Parameters<SubscribeQuery>[3];
  active?: QuerySubscription;
}

export function useDesktopVaultQuery(
  entries: readonly CanvasFileEntry[],
  onOpenItem: (id: string, location?: SourceLocation) => void,
  catalogReady = true,
): VaultQueryContextValue | undefined {
  const [workspace, setWorkspace] = useState<{ id?: string; error?: string }>({});
  const [drafts, setDrafts] = useState<readonly IndexedDraft[]>([]);
  const [queueVersion, setQueueVersion] = useState(0);
  const catalogSnapshot = useRef<DesktopSearchCatalog>();
  const workspaceSnapshot = useRef<string>();
  const subscriptions = useRef(new Set<PendingSubscription>());
  const catalog = useMemo(() => createDesktopSearchCatalog(entries, catalogSnapshot.current), [entries]);
  const draftsMonitor = useMemo(() => new DesktopQueryDrafts(
    () => catalogSnapshot.current ?? createDesktopSearchCatalog([]), setDrafts,
  ), []);
  const folderId = catalogReady ? workspace.id : undefined;

  useLayoutEffect(() => {
    catalogSnapshot.current = catalog;
    workspaceSnapshot.current = folderId;
    if (folderId && subscriptions.current.size) draftsMonitor.refresh();
  }, [catalog, draftsMonitor, folderId]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => workspaceService.getCurrent()).then(
      ({ id }) => { if (active) setWorkspace({ id }); },
      (error: unknown) => {
        if (active) setWorkspace({ error: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => { active = false; };
  }, []);

  const transport = useMemo<SearchTransport>(() => ({
    createWorker: () => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }),
    async read(id, paths) {
      const current = catalogSnapshot.current;
      if (!current || id !== workspaceSnapshot.current) return { documents: [] };
      return { documents: readDesktopSearchCatalog(current, paths) };
    },
  }), []);
  const search = useVaultSearch(folderId, catalog.files, drafts, '', 0, 0, catalog.changed, transport);
  const { subscribe: subscribeToIndex, progress, serviceError } = search;

  const subscribe = useCallback<SubscribeQuery>((text, limit, receive, presentation) => {
    const request: PendingSubscription = { text, limit, receive, presentation };
    const pending = subscriptions.current;
    pending.add(request);
    if (workspaceSnapshot.current) draftsMonitor.start();
    setQueueVersion((value) => value + 1);
    return {
      setLimit(next) {
        if (!pending.has(request)) return;
        request.limit = next;
        request.active?.setLimit(next);
      },
      close() {
        if (!pending.delete(request)) return;
        request.active?.close();
        if (!pending.size) draftsMonitor.stop();
      },
    };
  }, [draftsMonitor]);

  useEffect(() => {
    if (!folderId) return;
    // 在共享 Hook 提交最新草稿目录后再启动新查询。
    for (const pending of subscriptions.current) {
      pending.active ??= pending.presentation
        ? subscribeToIndex(pending.text, pending.limit, pending.receive, pending.presentation)
        : subscribeToIndex(pending.text, pending.limit, pending.receive);
    }
  }, [drafts, folderId, queueVersion, subscribeToIndex]);

  useEffect(() => () => draftsMonitor.stop(), [draftsMonitor]);

  const describe = useCallback<VaultQueryContextValue['describe']>((key) => {
    const entry = catalog.ids.get(key)?.entry;
    if (!entry) return undefined;
    const { id, title, type } = entry.item;
    return { id, title: displayTitle(title) || '无标题', type };
  }, [catalog.ids]);

  const open = useCallback((id: string, location?: SearchLocation) => {
    const record = catalogSnapshot.current?.ids.get(id);
    if (!record) return;
    const raw = location ? draftsMonitor.source(record) : undefined;
    const hit = raw === undefined || !location ? undefined : resolveDesktopSearchLocation(record.entry, raw, location);
    onOpenItem(id, hit);
  }, [draftsMonitor, onOpenItem]);

  return useMemo(() => {
    if (!folderId && !workspace.error) return undefined;
    return { subscribe, describe, open, progress, error: workspace.error || serviceError };
  }, [describe, folderId, open, progress, serviceError, subscribe, workspace.error]);
}
