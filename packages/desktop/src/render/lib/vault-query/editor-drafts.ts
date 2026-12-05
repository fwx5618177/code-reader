import type { IndexedDraft } from '@code-reader/vault-search/engine';
import { getEditorManager, type ManagedEditorInstance } from '../core/editor-model/editor-manager';
import type { DesktopSearchCatalog, DesktopSearchEntry } from './desktop-catalog';

const EDIT_DEBOUNCE = 240;
const DISCOVER_INTERVAL = 850;

interface EditorWatch {
  instance: ManagedEditorInstance;
  close: () => void;
}

interface SavedOverlay {
  previous: string;
  current: string;
}

/**
 * 只关心托管的编辑器实例。没有查询订阅时移除监听，有活跃查询时才发现新实例。
 * 自动保存成功到 SQLite 快照刷新之间，继续使用刚保存的正文。
 */
export class DesktopQueryDrafts {
  private readonly watched = new Map<string, EditorWatch>();
  private readonly saved = new Map<string, SavedOverlay>();
  private published: readonly IndexedDraft[] = [];
  private discover: ReturnType<typeof setInterval> | undefined;
  private pending: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly getCatalog: () => DesktopSearchCatalog,
    private readonly onDrafts: (drafts: readonly IndexedDraft[]) => void,
  ) {}

  start(): void {
    this.refresh();
    this.discover ??= setInterval(() => this.refresh(), DISCOVER_INTERVAL);
  }

  stop(): void {
    clearInterval(this.discover);
    clearTimeout(this.pending);
    this.discover = undefined;
    this.pending = undefined;
    for (const watch of this.watched.values()) watch.close();
    this.watched.clear();
  }

  refresh(): void {
    const manager = getEditorManager();
    const catalog = this.getCatalog();
    const active = new Set(manager.getActiveDocumentIds());
    for (const [id, watch] of this.watched) {
      if (active.has(id) && catalog.ids.get(id)?.source !== undefined && !watch.instance.isDestroyed) continue;
      watch.close();
      this.watched.delete(id);
    }
    for (const id of active) {
      if (this.watched.has(id) || catalog.ids.get(id)?.source === undefined) continue;
      const instance = manager.get(id);
      if (!instance) continue;
      const offContent = instance.model.onContentChange(() => this.schedule());
      const offSave = instance.saveEngine.addEventListener((event) => {
        if (event.type !== 'SAVE_SUCCESS') return;
        const previous = this.getCatalog().ids.get(id)?.source;
        const current = instance.model.getLastSavedDocument()?.content;
        if (previous !== undefined && current !== undefined && previous !== current) this.saved.set(id, { previous, current });
        else this.saved.delete(id);
        this.schedule();
      });
      this.watched.set(id, { instance, close: () => { offContent(); offSave(); } });
    }
    this.publish();
  }

  source(record: DesktopSearchEntry): string | undefined {
    if (record.source === undefined) return undefined;
    const id = record.entry.item.id;
    const model = this.watched.get(id)?.instance.model ?? getEditorManager().get(id)?.model;
    return model?.hasUnsavedChanges() ? model.getContent() : this.savedSource(record) ?? record.source;
  }

  private schedule(): void {
    clearTimeout(this.pending);
    this.pending = setTimeout(() => {
      this.pending = undefined;
      this.publish();
    }, EDIT_DEBOUNCE);
  }

  private savedSource(record: DesktopSearchEntry): string | undefined {
    const id = record.entry.item.id;
    const saved = this.saved.get(id);
    if (!saved) return undefined;
    if (record.source === saved.previous) return saved.current;
    this.saved.delete(id);
    return undefined;
  }

  private publish(): void {
    const catalog = this.getCatalog();
    const drafts = new Map<string, IndexedDraft>();
    for (const id of this.saved.keys()) {
      const record = catalog.ids.get(id);
      if (!record) { this.saved.delete(id); continue; }
      const content = this.savedSource(record);
      if (content !== undefined) drafts.set(id, { path: record.entry.path, key: id, content });
    }
    for (const [id, { instance }] of this.watched) {
      const record = catalog.ids.get(id);
      if (!record || instance.isDestroyed || !instance.model.hasUnsavedChanges()) continue;
      const content = instance.model.getContent();
      if (content !== record.source) drafts.set(id, { path: record.entry.path, key: id, content });
      else drafts.delete(id);
    }
    const next = [...drafts.values()];
    if (this.published.length === next.length &&
        this.published.every((entry, index) => entry.key === next[index]!.key &&
          entry.path === next[index]!.path && entry.content === next[index]!.content)) return;
    this.published = next;
    this.onDrafts(next);
  }
}
