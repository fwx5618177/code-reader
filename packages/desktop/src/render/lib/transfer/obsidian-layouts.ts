import { createObsidianBookmarkPathResolver } from '@code-reader/vault-views/obsidian-bookmarks';
import type { EditorTabsLayout, PaneIndex, TabGroup } from '../editor-tabs';
import { normalizeEditorTabsState } from '../editor-tabs';
import { normalizePanelSizes, PANELS } from '../layout/panel-sizes';
import { layoutNameKey, type WorkspaceLayoutSnapshot } from '../layout/workspace-layouts';
import { obsidianRecord, readObsidianRecord } from './obsidian-preferences';

type RecordNode = Record<string, unknown>;
const childrenOf = (node: RecordNode): RecordNode[] => Array.isArray(node.children)
  ? node.children.slice(0, 160).flatMap((child) => {
    const record = obsidianRecord(child);
    return record ? [record] : [];
  }) : [];
const layoutName = (name: string) => name.replace(/[\u0000-\u001f]/gu, '').trim().slice(0, 65);

interface Tab { leaf: unknown; id: string; view: TabGroup['view'] }

export function translateObsidianLayouts(source: { workspace?: string; workspaces?: string },
  notes: readonly { path: string; id: string }[], base: WorkspaceLayoutSnapshot) {
  const entries: { name: string; snapshot: WorkspaceLayoutSnapshot }[] = [];
  const issues: string[] = [];
  const paths = new Map(notes.map(({ path, id }) => [path, id]));
  const resolve = createObsidianBookmarkPathResolver(paths.keys());
  const names = new Set<string>();

  function add(name: string, node: RecordNode) {
    const main = obsidianRecord(node.main);
    if (!name || !main || names.has(layoutNameKey(name))) return;
    const left = obsidianRecord(node.left);
    const right = obsidianRecord(node.right);
    const groups: { tabs: Tab[]; current?: Tab }[] = [];
    let graph = false;
    let activeGraph = false;
    let omitted = 0;
    let visited = 0;
    function tab(leaf: RecordNode): Tab[] {
      const state = obsidianRecord(leaf.state);
      if (state?.type === 'graph') {
        graph = true;
        if (typeof leaf.id === 'string' && leaf.id === node.active) activeGraph = true;
        return [];
      }
      if (!state || state.type === 'empty') return [];
      const values = obsidianRecord(state.state);
      const resolved = state.type === 'markdown' && typeof values?.file === 'string' ? resolve(values.file) : undefined;
      const id = resolved ? paths.get(resolved) : undefined;
      if (!id) { omitted++; return []; }
      return [{ id, view: values?.mode === 'preview' ? 'preview' : 'edit', leaf: leaf.id }];
    }
    function visit(part: RecordNode, depth: number) {
      if (++visited > 320 || depth > 12) return;
      if (part.type === 'tabs' || part.type === 'leaf') {
        const children = part.type === 'leaf' ? [part] : childrenOf(part);
        const opened = children.flatMap(tab);
        if (opened.length) {
          const selected = typeof part.currentTab === 'number' ? children[part.currentTab]?.id : undefined;
          groups.push({ tabs: opened, current: opened.find((candidate) => candidate.leaf === node.active) ??
            (selected === undefined ? undefined : opened.find((candidate) => candidate.leaf === selected)) });
        }
      } else if (part.type === 'split') {
        for (const child of childrenOf(part)) visit(child, depth + 1);
      }
    }
    visit(main, 0);
    if (!groups.length && !graph && !left && !right) return;
    if (omitted) issues.push(`布局「${name}」跳过 ${omitted} 个不支持或找不到文件的标签。`);
    if (groups.length > 2) issues.push(`布局「${name}」的额外窗格标签已合并到第二栏。`);
    const active = groups.findIndex(({ tabs }) => tabs.some((candidate) => candidate.leaf === node.active));
    const rawPanes: TabGroup[] = groups.slice(0, 2).map((group, index) => {
      const activeGroup = index === 1 && active > 1 ? groups[active] : group;
      const current = activeGroup?.current ?? group.tabs[0];
      const tabs = index === 1 ? groups.slice(1).flatMap((entry) => entry.tabs) : group.tabs;
      return { tabs: [...new Set(tabs.map(({ id }) => id))], activeId: current?.id ?? null, view: current?.view ?? 'edit' };
    });
    const focusedPane: PaneIndex = active > 0 && rawPanes.length > 1 ? 1 : 0;
    const graphView = activeGraph || (graph && !rawPanes.length);
    const editor: EditorTabsLayout = rawPanes.length ? normalizeEditorTabsState({ panes: rawPanes, focusedPane }) : base.editor;
    const widths = normalizePanelSizes({ ...base.widths,
      [PANELS.sidebar.id]: left?.width ?? base.widths[PANELS.sidebar.id],
      [PANELS.backlinks.id]: right?.width ?? base.widths[PANELS.backlinks.id] });
    names.add(layoutNameKey(name));
    entries.push({ name, snapshot: { ...base, editor, widths,
      navigation: { ...base.navigation, mode: graphView ? 'knowledge' : rawPanes.length ? 'writing' : base.navigation.mode,
        writingFeature: 'normal', sidebarVisible: typeof left?.collapsed === 'boolean' ? !left.collapsed : base.navigation.sidebarVisible },
      backlinks: typeof right?.collapsed === 'boolean' ? !right.collapsed : base.backlinks,
      knowledge: graphView ? { ...base.knowledge, view: 'graph', graphMode: 'global' } : base.knowledge,
    } });
  }

  if (source.workspace) {
    try { add('Obsidian 当前布局', readObsidianRecord(source.workspace)); }
    catch { issues.push('无法解析 Obsidian 当前布局。'); }
  }
  if (source.workspaces) {
    try {
      const data = readObsidianRecord(source.workspaces);
      const saved = obsidianRecord(data.workspaces) ?? data;
      Object.entries(saved).slice(0, 30).forEach(([name, value]) => {
        const entry = obsidianRecord(value);
        if (entry) add(`Obsidian · ${layoutName(name)}`, obsidianRecord(entry.layout ?? entry.workspace) ?? entry);
      });
    } catch { issues.push('无法解析 Obsidian 保存的布局。'); }
  }
  return { layouts: entries, issues };
}
