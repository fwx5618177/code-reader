import type { KnowledgeItem } from '../../types/knowledge';
import { baseEmpty, baseText, type BaseRow } from '@code-reader/vault-views/base-expression';
import { baseColumnTitle, evaluateBaseView, parseBase, type BaseDocument, type BaseResult, type BaseView } from '@code-reader/vault-views/base-query';
import { resolveBaseLayout, withBaseLayout, type BaseLayoutCatalog } from './base-layouts';

export interface AdvancedBasePreview {
  base: BaseDocument;
  view: BaseView;
  result: BaseResult;
}

export interface BasePreview {
  layout: string;
  columns: string[];
  linkColumn: number;
  groups: Array<{ title?: string; rows: Array<{ path: string; cells: string[] }> }>;
  total: number;
  shown: number;
  warning?: string;
  advanced?: AdvancedBasePreview;
}

export function previewBase(
  item: KnowledgeItem, originId: string | undefined, viewName: string | null, rows: readonly BaseRow[], layouts?: BaseLayoutCatalog,
): BasePreview {
  return previewBaseSource(item.content ?? '', originId ?? item.id, viewName, rows, layouts);
}

export function previewBaseSource(
  source: string, originId: string | undefined, viewName: string | null, rows: readonly BaseRow[], layouts?: BaseLayoutCatalog,
): BasePreview {
  const parsed = parseBase(source);
  const selected = viewName ? parsed.views.find((candidate) => candidate.name === viewName) : parsed.views[0];
  if (!selected) throw new Error(`没有找到视图「${viewName ?? ''}」`);
  const { view, unavailable, titleProperty } = resolveBaseLayout(selected, layouts);
  const config = withBaseLayout(parsed, view);
  const context = rows.find((row) => row.id === originId);
  const result = evaluateBaseView(config, view.index, rows, context);
  const columns = view.columns.map((column) => baseColumnTitle(config, column));
  let budget = 20;
  const groups: BasePreview['groups'] = [];
  const visibleGroups: BaseResult['groups'] = [];
  for (const group of result.groups) {
    if (!budget) break;
    const preview = group.rows.slice(0, budget);
    budget -= preview.length;
    visibleGroups.push({ ...group, rows: preview });
    groups.push({
      title: view.groupBy ? (baseEmpty(group.key) ? '未填写' : baseText(group.key)) : undefined,
      rows: preview.map(({ row, values }) => ({
        path: baseText(row.file.get('path')),
        cells: view.columns.map((name) => baseText(values.get(name)) || '—'),
      })),
    });
  }
  const linkColumn = view.columns.findIndex((name) => name === titleProperty || ['file.name', 'file.basename', 'file.path'].includes(name));
  const advanced = view.type === 'kanban' || view.type === 'map'
    ? { base: config, view, result: { ...result, groups: visibleGroups } } : undefined;
  return {
    layout: advanced ? 'table' : view.type, columns, linkColumn, groups, total: result.shown, shown: 20 - budget,
    ...(advanced ? { advanced } : {}),
    ...(unavailable ? { warning: `布局「${selected.type}」不可用，当前以表格查看。` } : {}),
  };
}
