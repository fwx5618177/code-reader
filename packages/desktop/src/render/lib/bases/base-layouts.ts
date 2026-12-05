import { useMemo, useSyncExternalStore } from 'react';
import { applyBaseLayout, type BaseView } from '@code-reader/vault-views/base-query';
export { withBaseLayout } from '@code-reader/vault-views/base-query';
import type { BaseLayoutContribution } from '../plugins/types';
import { pluginService } from '../../services/pluginService';

export type BaseLayoutKind = BaseLayoutContribution['layout'];

export const NATIVE_BASE_LAYOUTS: ReadonlyArray<{ id: BaseLayoutKind; name: string }> = [
  { id: 'table', name: '表格' },
  { id: 'cards', name: '卡片' },
  { id: 'list', name: '列表' },
  { id: 'kanban', name: '看板' },
  { id: 'map', name: '地图' },
];

type AvailableBaseLayout = BaseLayoutContribution & { key: string };
export type BaseLayoutCatalog = ReadonlyMap<string, AvailableBaseLayout>;

/** 声明只在插件通过签名、启用、授权及依赖检查时生效。 */
export function useBaseLayoutCatalog(): BaseLayoutCatalog {
  const { plugins } = useSyncExternalStore(pluginService.subscribe, pluginService.getSnapshot);
  return useMemo(() => new Map<string, AvailableBaseLayout>(plugins.flatMap((plugin) => {
    if (!plugin.enabled || plugin.blocked || !plugin.grantedPermissions.includes('ui:base-layout') ||
        (plugin.status !== 'idle' && plugin.status !== 'active')) return [];
    return (plugin.manifest?.contributes.baseLayouts ?? []).map((layout) => {
      const key = `${plugin.id}:${layout.id}`;
      return [key, { ...layout, key }] as const;
    });
  })), [plugins]);
}

export interface ResolvedBaseLayout {
  view: BaseView;
  unavailable: boolean;
  titleProperty?: string;
}

/** 角色绑定只作用于渲染与求值，原始 YAML 保留插件视图名和所有设置。 */
export function resolveBaseLayout(view: BaseView, plugins?: BaseLayoutCatalog): ResolvedBaseLayout {
  if (NATIVE_BASE_LAYOUTS.some(({ id }) => id === view.type)) return { view, unavailable: false };
  const plugin = plugins?.get(view.type);
  if (!plugin) return { view: { ...view, type: 'table' }, unavailable: true };
  const layout = applyBaseLayout(view, plugin.layout, plugin.roles);
  const title = layout.options?.get('title');
  const titleProperty = typeof title === 'string' && title ? title : undefined;
  return { view: layout, unavailable: false, titleProperty };
}
