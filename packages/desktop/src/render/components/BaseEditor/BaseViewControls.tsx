import React, { useState, type FormEvent } from 'react';
import { BaseLayoutAppearance } from '@code-reader/vault-views/base-layouts';
import { addBaseViewFilter, baseColumnTitle, setBaseViewProperty, type BaseDocument, type BaseView } from '@code-reader/vault-views/base-query';
import { NATIVE_BASE_LAYOUTS, type BaseLayoutCatalog } from '../../lib/bases/base-layouts';
import styles from './BaseEditor.module.scss';

const MAP_PROPERTIES = [
  ['coordinates', '坐标字段'],
  ['markerIcon', '标记图标字段'],
  ['markerColor', '标记颜色字段'],
  ['markerSize', '标记大小字段'],
] as const;
const MAP_NUMBERS = [
  ['defaultZoom', '初始缩放', 0, 24],
  ['minZoom', '最小缩放', 0, 24],
  ['maxZoom', '最大缩放', 0, 24],
  ['mapHeight', '地图高度', 200, 800],
] as const;

export function BaseViewControls({ configuration, view, displayView, plugins, columns, source, update, onError }: {
  configuration: BaseDocument;
  view: BaseView;
  displayView: BaseView;
  plugins: BaseLayoutCatalog;
  columns: readonly string[];
  source: string;
  update: (next: string) => void;
  onError: (message: string) => void;
}) {
  const [condition, setCondition] = useState('');
  const [newColumn, setNewColumn] = useState('');
  const [viewName, setViewName] = useState(view.name);
  const [newProperty, setNewProperty] = useState('');
  const plugin = plugins.get(view.type);
  const centerOption = view.options?.get('center');
  const center = typeof centerOption === 'string' ? centerOption : '';
  const set = (key: string, value: unknown) => {
    try {
      update(setBaseViewProperty(source, view.index, key, value));
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };
  const addCondition = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!condition.trim()) return;
    try {
      update(addBaseViewFilter(source, view.index, condition));
      setCondition('');
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <div className={styles.settings} aria-label="视图设置">
      <form className={styles.controlRow} onSubmit={(event) => {
        event.preventDefault();
        if (viewName.trim()) set('name', viewName.trim());
      }}>
        <label>视图名称<input value={viewName} onChange={(event) => setViewName(event.currentTarget.value)} /></label>
        <button type="submit" disabled={viewName.trim() === view.name || !viewName.trim()}>重命名</button>
      </form>
      <div className={styles.controlRow}>
        <label>布局<select value={view.type} onChange={(event) => set('type', event.currentTarget.value)}>
          {NATIVE_BASE_LAYOUTS.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          {[...plugins.values()].map(({ key, name }) => <option key={key} value={key}>{name}（{key}）</option>)}
          {!NATIVE_BASE_LAYOUTS.some(({ id }) => id === view.type) && !plugin && <option value={view.type}>{view.type}（不可用）</option>}
        </select></label>
        <label>分组<select value={displayView.groupBy?.property ?? ''} onChange={(event) =>
          set('groupBy', event.currentTarget.value ? { property: event.currentTarget.value, direction: 'ASC' } : plugin?.roles?.groupBy ? null : undefined)}>
          <option value="">无分组</option>
          {columns.map((column) => <option key={column} value={column}>{baseColumnTitle(configuration, column)}</option>)}
        </select></label>
        <label>分组方向<select disabled={!displayView.groupBy} value={displayView.groupBy?.direction ?? 'ASC'} onChange={(event) => {
          if (displayView.groupBy) set('groupBy', { ...displayView.groupBy, direction: event.currentTarget.value });
        }}><option value="ASC">升序</option><option value="DESC">降序</option></select></label>
        {(displayView.type === 'cards' || displayView.type === 'kanban') && <label>封面字段<select value={displayView.image ?? ''}
          onChange={(event) => set('image', event.currentTarget.value || (plugin?.roles?.image ? null : undefined))}>
          <option value="">无封面</option>
          {columns.map((column) => <option key={column} value={column}>{baseColumnTitle(configuration, column)}</option>)}
        </select></label>}
        {displayView.type === 'map' && MAP_PROPERTIES.map(([key, label]) => {
          const value = displayView.options?.get(key);
          return <label key={key}>{label}<select value={typeof value === 'string' ? value : ''}
            onChange={(event) => set(key, event.currentTarget.value || (plugin?.roles?.[key] ? null : undefined))}>
            <option value="">未指定</option>
            {columns.map((column) => <option key={column} value={column}>{baseColumnTitle(configuration, column)}</option>)}
          </select></label>;
        })}
        {displayView.type === 'kanban' && <BaseLayoutAppearance view={displayView} set={set} />}
      </div>
      {displayView.type === 'map' && <div className={styles.controlRow}>
        <label>初始中心<input key={center} defaultValue={center}
          placeholder="纬度, 经度或表达式" onBlur={(event) => {
            const next = event.currentTarget.value.trim();
            if (next !== center) set('center', next || undefined);
          }} /></label>
        {MAP_NUMBERS.map(([key, label, min, max]) => {
          const value = view.options?.get(key);
          const current = typeof value === 'number' ? value : undefined;
          return <label key={`${key}:${current ?? ''}`}>{label}<input type="number" min={min} max={max} step="any"
            defaultValue={current} onBlur={(event) => {
              const field = event.currentTarget;
              if (!field.validity.valid) {
                field.reportValidity();
                return;
              }
              const next = field.value === '' ? undefined : field.valueAsNumber;
              if (current !== next) set(key, next);
            }} /></label>;
        })}
        <BaseLayoutAppearance view={displayView} set={set} />
      </div>}
      <form className={styles.controlRow} onSubmit={addCondition}>
        <label>筛选表达式<input value={condition} onChange={(event) => setCondition(event.currentTarget.value)}
          placeholder='例如 status == "进行中"' /></label>
        <button type="submit" disabled={!condition.trim()}>添加筛选</button>
        <button type="button" onClick={() => set('filters', undefined)}>清除本视图筛选</button>
      </form>
      <div className={styles.controlRow}>
        <label>排序字段<select value={view.sort[0]?.property ?? ''} onChange={(event) =>
          set('sort', event.currentTarget.value ? [{ property: event.currentTarget.value, direction: view.sort[0]?.direction ?? 'ASC' }] : undefined)}>
          <option value="">按路径</option>
          {columns.map((column) => <option key={column} value={column}>{baseColumnTitle(configuration, column)}</option>)}
        </select></label>
        <label>排序方向<select disabled={!view.sort.length} value={view.sort[0]?.direction ?? 'ASC'} onChange={(event) => {
          if (view.sort.length) set('sort', [{ ...view.sort[0], direction: event.currentTarget.value }, ...view.sort.slice(1)]);
        }}><option value="ASC">升序</option><option value="DESC">降序</option></select></label>
      </div>
      <form className={styles.controlRow} onSubmit={(event) => {
        event.preventDefault();
        const column = newColumn || (newProperty.trim() && `note.${newProperty.trim()}`);
        if (column && !view.columns.includes(column)) set('order', [...view.columns, column]);
        setNewColumn('');
        setNewProperty('');
      }}>
        <label>添加现有列<select value={newColumn} onChange={(event) => setNewColumn(event.currentTarget.value)}>
          <option value="">选择字段</option>
          {columns.filter((column) => !view.columns.includes(column)).map((column) =>
            <option key={column} value={column}>{baseColumnTitle(configuration, column)}</option>)}
        </select></label>
        <label>或添加新属性<input value={newProperty} onChange={(event) => { setNewColumn(''); setNewProperty(event.currentTarget.value); }} /></label>
        <button type="submit" disabled={!newColumn && !newProperty.trim()}>添加列</button>
      </form>
      <div className={styles.columnList} aria-label="显示列">
        {view.columns.map((column) => <button type="button" key={column} disabled={view.columns.length < 2}
          title={`移除${baseColumnTitle(configuration, column)}列`}
          onClick={() => set('order', view.columns.filter((name) => name !== column))}>
          {baseColumnTitle(configuration, column)} <span aria-hidden="true">×</span>
        </button>)}
      </div>
    </div>
  );
}
