import { ITEM_TYPES, type ItemFilters } from '../../components/KnowledgeWorkspace/filtering';
import { normalizeWorkspacePrefs, type WorkspacePrefs } from '../../components/KnowledgeWorkspace/preferences';
import type { WorkspaceView } from '../../components/KnowledgeWorkspace/Toolbar';
import { DEFAULT_APP_STATE, MODE_SIDEBAR_PANELS, type AppMode, type AppState } from '../../types/app-modes';
import type { KnowledgeItemType } from '../../types/knowledge';
import { editorTabsReducer, normalizeEditorTabsState, referencedDocIds, type EditorTabsLayout } from '../editor-tabs';
import { normalizePanelSizes } from './panel-sizes';

export interface KnowledgeLayout {
  view: WorkspaceView;
  graphMode: 'local' | 'global';
  prefs: WorkspacePrefs;
}

export interface WorkspaceLayoutSnapshot {
  navigation: Pick<AppState, 'mode' | 'writingFeature' | 'sidebarPanels' | 'sidebarVisible'>;
  explorerExpanded: boolean;
  widths: Record<string, number>;
  editor: EditorTabsLayout;
  backlinks: boolean;
  readingItem: string | null;
  knowledge: KnowledgeLayout & { folder: string; item: string | null; filters: ItemFilters };
}

export interface WorkspaceLayout {
  id: string;
  name: string;
  snapshot: WorkspaceLayoutSnapshot;
}

const workspaceModes: readonly AppMode[] = ['knowledge', 'writing', 'reading'];
export const workspaceLayoutKey = (workspaceId: string) => `code-reader:workspace-layouts:${workspaceId}`;

export function pruneWorkspaceTabs(layout: EditorTabsLayout, available: ReadonlySet<string>) {
  const source = { panes: layout.panes, focusedPane: layout.focusedPane, closed: [] };
  const missing = referencedDocIds(source).filter((docId) => !available.has(docId));
  const { panes, focusedPane } = editorTabsReducer(source, { type: 'prune', docIds: missing });
  return { editor: { panes, focusedPane }, missing };
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function id(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null;
}

function schema(value: unknown): WorkspaceLayoutSnapshot {
  const raw = object(value);
  const navigation = object(raw.navigation);
  const storedPanels = object(navigation.sidebarPanels);
  const sidebarPanels = { ...DEFAULT_APP_STATE.sidebarPanels };
  for (const mode of workspaceModes) {
    const panel = MODE_SIDEBAR_PANELS[mode].find(({ id }) => id === storedPanels[mode]);
    if (panel) sidebarPanels[mode] = panel.id;
  }
  const mode = workspaceModes.find((candidate) => candidate === navigation.mode) ?? DEFAULT_APP_STATE.mode;
  const { panes, focusedPane } = normalizeEditorTabsState(raw.editor);
  const knowledge = object(raw.knowledge);
  const view = knowledge.view;
  const filters = object(knowledge.filters);
  const allowed = new Set<unknown>(ITEM_TYPES);
  return {
    navigation: { mode, sidebarPanels, writingFeature: mode === 'writing' && navigation.writingFeature === 'focus' ? 'focus' : 'normal',
      sidebarVisible: navigation.sidebarVisible !== false },
    explorerExpanded: raw.explorerExpanded !== false,
    widths: normalizePanelSizes(raw.widths),
    editor: { panes, focusedPane },
    backlinks: raw.backlinks !== false,
    readingItem: id(raw.readingItem),
    knowledge: {
      view: view === 'graph' || view === 'ask' ? view : 'items',
      graphMode: knowledge.graphMode === 'local' ? 'local' : 'global',
      prefs: normalizeWorkspacePrefs(knowledge.prefs),
      folder: id(knowledge.folder) ?? 'all',
      item: id(knowledge.item),
      filters: {
        query: typeof filters.query === 'string' ? filters.query : '',
        types: Array.isArray(filters.types) ? filters.types.filter((value): value is KnowledgeItemType => allowed.has(value)) : [],
        tagIds: Array.isArray(filters.tagIds) ? filters.tagIds.flatMap((value) => id(value) ?? []) : [],
      },
    },
  };
}

function parseLayouts(value: unknown): WorkspaceLayout[] {
  const raw = object(value);
  if (raw.version !== 1 || !Array.isArray(raw.layouts)) return [];
  const seen = new Set<string>();
  return raw.layouts.flatMap((entry) => {
    const value = object(entry);
    const key = id(value.id);
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    if (!key || !name || name.length > 80 || seen.has(key) || !value.snapshot) return [];
    seen.add(key);
    return [{ id: key, name, snapshot: schema(value.snapshot) }];
  });
}

export function readWorkspaceLayouts(workspaceId: string, storage: Storage = localStorage): WorkspaceLayout[] {
  try {
    return parseLayouts(JSON.parse(storage.getItem(workspaceLayoutKey(workspaceId)) ?? 'null'));
  } catch { return []; }
}

export function updateWorkspaceLayouts(workspaceId: string, change: (layouts: WorkspaceLayout[]) => WorkspaceLayout[],
  storage: Storage = localStorage): WorkspaceLayout[] {
  const layouts = change(readWorkspaceLayouts(workspaceId, storage));
  storage.setItem(workspaceLayoutKey(workspaceId), JSON.stringify({ version: 1, layouts }));
  return layouts;
}

export function layoutNameKey(value: string): string {
  return value.trim().normalize('NFC').toLowerCase();
}

export function normalizeLayoutName(value: string): string {
  const clean = value.trim().normalize('NFC');
  if (!clean || clean.length > 80 || /[\u0000-\u001f]/u.test(clean)) throw new Error('请输入 1 至 80 个字符的布局名称');
  return clean;
}
