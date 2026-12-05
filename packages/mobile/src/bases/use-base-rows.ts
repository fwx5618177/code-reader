import { useMemo, useSyncExternalStore } from 'react';
import { mobileVault, type VaultEntry } from '../native-vault';
import { isMarkdown } from '../vault-paths';
import { buildBaseVaultRows, parseBaseNote, type BaseNoteData, type BaseVaultRow } from './base-vault-rows';

interface CachedNote {
  modified: number;
  size: number;
  data: Promise<BaseNoteData>;
}

interface Progress {
  rows: readonly BaseVaultRow[];
  total: number;
  loaded: number;
  failed: number;
}

const batchSize = 16;
const empty: Progress = { rows: [], total: 0, loaded: 0, failed: 0 };
const idle = { snapshot: () => empty, subscribe: () => () => undefined, refresh: () => undefined };
let remembered: {
  folder: string;
  notes: Map<string, CachedNote>;
  indices: WeakMap<readonly VaultEntry[], ReturnType<typeof createIndex>>;
} | undefined;

export function invalidateBaseNote(folderId: string, path: string): void {
  if (remembered?.folder === folderId) remembered.notes.delete(path);
}

function loadNote(folderId: string, entry: VaultEntry, cache: Map<string, CachedNote>): Promise<BaseNoteData> {
  const current = cache.get(entry.path);
  if (current?.modified === entry.modified && current.size === entry.size) return current.data;
  const data = mobileVault.read({ folderId, path: entry.path }).then(({ content }) => parseBaseNote(content));
  const next = { modified: entry.modified, size: entry.size, data };
  cache.set(entry.path, next);
  void data.catch(() => { if (cache.get(entry.path) === next) cache.delete(entry.path); });
  return data;
}

function createIndex(folderId: string, files: readonly VaultEntry[], cache: Map<string, CachedNote>) {
  const markdown = files.filter(({ path }) => isMarkdown(path));
  const listeners = new Set<() => void>();
  const total = markdown.length;
  let state: Progress = { rows: buildBaseVaultRows(files, new Map()), total, loaded: 0, failed: 0 };
  let started = false;
  let generation = 0;

  const scan = async () => {
    started = true;
    const run = ++generation;
    const paths = new Set(markdown.map(({ path }) => path));
    for (const path of cache.keys()) if (!paths.has(path)) cache.delete(path);
    const notes = new Map<string, BaseNoteData>();
    let last = 0;
    let failed = 0;
    const publish = (loaded: number) => {
      last = performance.now();
      state = { rows: buildBaseVaultRows(files, notes), loaded, total, failed };
      listeners.forEach((listen) => listen());
    };
    if (state.loaded > 0) publish(0);
    for (let start = 0; run === generation && start < total; start += batchSize) {
      const batch = markdown.slice(start, start + batchSize);
      await Promise.all(batch.map(async (entry) => {
        try { notes.set(entry.path, await loadNote(folderId, entry, cache)); }
        catch { failed += 1; }
      }));
      if (run !== generation) break;
      const loaded = start + batch.length;
      if (loaded === total || performance.now() - last > 100) publish(loaded);
    }
  };

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (!started) void scan();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && state.loaded < total) {
          generation += 1;
          started = false;
        }
      };
    },
    refresh() {
      cache.clear();
      void scan();
    },
  };
}

function indexFor(folder: string, files: readonly VaultEntry[]) {
  if (remembered?.folder !== folder) remembered = { folder, notes: new Map(), indices: new WeakMap() };
  const existing = remembered.indices.get(files);
  if (existing) return existing;
  const index = createIndex(folder, files, remembered.notes);
  remembered.indices.set(files, index);
  return index;
}

export function useBaseRows(folderId: string, files: readonly VaultEntry[], enabled = true) {
  const index = useMemo(() => enabled ? indexFor(folderId, files) : idle, [enabled, files, folderId]);
  const state = useSyncExternalStore(index.subscribe, index.snapshot, index.snapshot);
  return { ...state, refresh: index.refresh };
}
