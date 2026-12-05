import { describe, expect, it } from 'vitest';
import { DEFAULT_APP_STATE } from '../../../types/app-modes';
import {
  layoutNameKey, normalizeLayoutName, pruneWorkspaceTabs, readWorkspaceLayouts,
  updateWorkspaceLayouts, workspaceLayoutKey, type WorkspaceLayoutSnapshot,
} from '../workspace-layouts';

const snapshot: WorkspaceLayoutSnapshot = {
  navigation: { mode: 'writing', writingFeature: 'focus', sidebarPanels: DEFAULT_APP_STATE.sidebarPanels, sidebarVisible: false },
  explorerExpanded: true,
  widths: { sidebar: 300, backlinks: 320, inspector: 490, 'split-editor': 62 },
  editor: {
    panes: [{ tabs: ['notes'], activeId: 'notes', view: 'edit' }, { tabs: ['draft'], activeId: 'draft', view: 'preview' }],
    focusedPane: 1,
  },
  backlinks: false,
  readingItem: 'paper',
  knowledge: {
    view: 'graph', graphMode: 'local', prefs: { sort: 'title', groupBy: 'type', layout: 'card', inspectorOpen: false },
    item: 'notes', folder: 'research', filters: { query: '论文', tagIds: ['tag'], types: ['note'] },
  },
};

describe('工作区布局', () => {
  it('按知识库独立保存和更新布局', () => {
    const layout = { id: 'layout', name: '论文校对', snapshot };
    updateWorkspaceLayouts('vault-layout-test-a', () => [layout]);
    updateWorkspaceLayouts('vault-layout-test-b', () => [{ ...layout, name: '研读' }]);
    updateWorkspaceLayouts('vault-layout-test-a', (entries) => entries.map((entry) => ({ ...entry, name: '论文' })));
    expect(readWorkspaceLayouts('vault-layout-test-a')).toEqual([{ ...layout, name: '论文' }]);
    expect(readWorkspaceLayouts('vault-layout-test-b')).toEqual([{ ...layout, name: '研读' }]);
  });

  it('读取时校验已保存布局，旧版本或无效内容可以重新保存', () => {
    const scope = 'vault-layout-test-invalid';
    localStorage.setItem(workspaceLayoutKey(scope), '{');
    expect(readWorkspaceLayouts(scope)).toEqual([]);
    localStorage.setItem(workspaceLayoutKey(scope), JSON.stringify({ version: 2, layouts: [{ id: 'group' }] }));
    expect(readWorkspaceLayouts(scope)).toEqual([]);
    localStorage.setItem(workspaceLayoutKey(scope), JSON.stringify({ version: 1, layouts: [{ id: 'group', name: '样本', snapshot: {
      navigation: { mode: 'constructor', writingFeature: 'focus', sidebarPanels: { reading: 'outline', writing: 'outline' } },
      widths: { sidebar: 1000, 'split-editor': 0 },
      knowledge: { filters: { types: ['note', 'unsupported'], tagIds: ['tag', false] } },
    } }] }));
    expect(readWorkspaceLayouts(scope)[0].snapshot).toMatchObject({
      navigation: { mode: 'knowledge', writingFeature: 'normal', sidebarPanels: { reading: 'files', writing: 'outline' } },
      widths: { sidebar: 480, 'split-editor': 20 },
      knowledge: { filters: { types: ['note'], tagIds: ['tag'] } },
    });
  });

  it('恢复时跳过不可用的文档，使用剩余栏的视图和焦点', () => {
    const remaining = pruneWorkspaceTabs(snapshot.editor, new Set(['notes']));
    expect(remaining.missing).toEqual(['draft']);
    expect(remaining.editor).toEqual({ panes: [snapshot.editor.panes[0]], focusedPane: 0 });
    expect(snapshot.editor.panes).toHaveLength(2);
  });

  it('统一名称中的 Unicode 和字母大小写，拒绝空名称和控制字符', () => {
    expect(normalizeLayoutName('  Cafe\u0301  ')).toBe('Café');
    expect(layoutNameKey('CAFÉ')).toBe(layoutNameKey('  Cafe\u0301  '));
    expect(() => normalizeLayoutName('  ')).toThrow();
    expect(() => normalizeLayoutName('第一行\n第二行')).toThrow();
  });
});
