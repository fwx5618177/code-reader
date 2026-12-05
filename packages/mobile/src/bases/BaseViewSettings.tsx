import { useState } from 'react';
import { BaseLayoutAppearance } from '@code-reader/vault-views/base-layouts';
import { baseColumnTitle, type BaseDocument, type BaseView } from '@code-reader/vault-views/base-query';
import { isMobileBaseLayout, mobileBaseLayouts } from './BaseResults';
import styles from './MobileBase.module.scss';

interface Props {
  base: BaseDocument;
  view: BaseView;
  configuredType?: string;
  fields: readonly string[];
  set: (key: string, value: unknown) => void;
  filter: (expression: string) => boolean;
}

const summaries = [
  ['Filled', '有值数量'], ['Empty', '空值数量'], ['Unique', '去重数量'], ['Sum', '求和'], ['Average', '平均值'],
  ['Min', '最小值'], ['Max', '最大值'], ['Median', '中位数'], ['Checked', '勾选数量'], ['Unchecked', '未勾选数量'],
] as const;
const mapFields = [
  ['coordinates', '标记坐标字段'], ['latitude', '纬度字段'], ['longitude', '经度字段'],
  ['title', '标记标题字段'], ['markerIcon', '标记图标字段'], ['markerColor', '标记颜色字段'], ['markerSize', '标记大小字段'],
] as const;
const mapNumbers = [['defaultZoom', '初始缩放'], ['minZoom', '最小缩放'], ['maxZoom', '最大缩放'], ['mapHeight', '嵌入高度（像素）']] as const;

export function BaseViewSettings({ base, view, configuredType = view.type, fields, set, filter }: Props) {
  const [expression, setExpression] = useState('');
  const [column, setColumn] = useState('');
  const [customColumn, setCustomColumn] = useState('');
  const [summaryColumn, setSummaryColumn] = useState(view.columns[0] ?? '');
  const fieldOptions = fields.map((field) => <option key={field} value={field}>{baseColumnTitle(base, field)}</option>);
  const sort = view.sort[0];
  const summary = view.summaries.get(summaryColumn) ?? '';
  const center = view.options?.get('center');
  const cardTitle = view.options?.get('title');
  return <div className={styles.settings} aria-label="视图设置">
    <div className={styles.options}>
      <label>源码布局<select value={configuredType} onChange={(event) => set('type', event.currentTarget.value)}>
        {mobileBaseLayouts.map(([type, title]) => <option key={type} value={type}>{title}</option>)}
        {!isMobileBaseLayout(configuredType) && <option value={configuredType}>{configuredType}</option>}
      </select></label>
      <label>分组字段<select value={view.groupBy?.property ?? ''} onChange={(event) => {
        const property = event.currentTarget.value;
        set('groupBy', property ? { property, direction: view.groupBy?.direction ?? 'ASC' }
          : configuredType !== view.type ? null : undefined);
      }}><option value="">无分组</option>{fieldOptions}</select></label>
      <label>排序字段<select value={sort?.property ?? ''} onChange={(event) => {
        const property = event.currentTarget.value;
        set('sort', property ? [{ property, direction: sort?.direction ?? 'ASC' }, ...view.sort.slice(1).filter((entry) => entry.property !== property)] : undefined);
      }}><option value="">按路径</option>{fieldOptions}</select></label>
      <label>排序方向<select value={sort?.direction ?? 'ASC'} disabled={!sort} onChange={(event) => {
        if (sort) set('sort', [{ ...sort, direction: event.currentTarget.value }, ...view.sort.slice(1)]);
      }}><option value="ASC">升序</option><option value="DESC">降序</option></select></label>
      {(view.type === 'cards' || view.type === 'kanban') && <label>封面字段<select value={view.image ?? ''}
        onChange={(event) => set('image', event.currentTarget.value || (configuredType !== view.type ? null : undefined))}>
        <option value="">无封面</option>{fieldOptions}
      </select></label>}
      {view.type === 'kanban' && <label>卡片标题字段<select value={typeof cardTitle === 'string' ? cardTitle : ''}
        onChange={(event) => set('title', event.currentTarget.value || undefined)}>
        <option value="">首个显示列</option>
        {fieldOptions}
        {typeof cardTitle === 'string' && cardTitle && !fields.includes(cardTitle) &&
          <option value={cardTitle}>{baseColumnTitle(base, cardTitle)}</option>}
      </select></label>}
      <BaseLayoutAppearance view={view} set={set} />
      {view.type === 'map' && mapFields.map(([key, label]) => {
        const configured = view.options?.get(key);
        const property = typeof configured === 'string' ? configured : '';
        return <label key={key}>{label}<select value={property} onChange={(event) => set(key, event.currentTarget.value || undefined)}>
          <option value="">自动</option>
          {fieldOptions}
          {property && !fields.includes(property) && <option value={property}>{baseColumnTitle(base, property)}</option>}
        </select></label>;
      })}
      {view.type === 'map' && <>
        <label>中心坐标<input key={String(center)} defaultValue={typeof center === 'string' ? center : Array.isArray(center) ? center.join(', ') : ''}
          placeholder="纬度, 经度" onBlur={(event) => {
            const value = event.currentTarget.value.trim();
            const previous = typeof center === 'string' ? center : Array.isArray(center) ? center.join(', ') : '';
            if (value !== previous) set('center', value || undefined);
          }} /></label>
        {mapNumbers.map(([key, label]) => {
          const value = view.options?.get(key);
          return <label key={key}>{label}<input key={String(value)} type="number" step="any" inputMode="decimal"
            defaultValue={typeof value === 'number' || typeof value === 'string' ? value : ''} onBlur={(event) => {
              const text = event.currentTarget.value;
              const number = event.currentTarget.valueAsNumber;
              if (!text && value !== undefined) set(key, undefined);
              else if (Number.isFinite(number) && number !== Number(value)) set(key, number);
            }} /></label>;
        })}
      </>}
      {view.groupBy && <label>分组方向<select value={view.groupBy.direction} onChange={(event) => {
        if (view.groupBy) set('groupBy', { ...view.groupBy, direction: event.currentTarget.value });
      }}><option value="ASC">升序</option><option value="DESC">降序</option></select></label>}
    </div>
    <form className={styles.rule} onSubmit={(event) => {
      event.preventDefault();
      if (expression.trim() && filter(expression.trim())) setExpression('');
    }}>
      <label>筛选表达式<input value={expression} onChange={(event) => setExpression(event.currentTarget.value)}
        placeholder={'status == "进行中"'} autoCapitalize="off" spellCheck={false} /></label>
      <div className={styles.controls}>
        <button type="submit" disabled={!expression.trim()}>添加筛选</button>
        <button type="button" onClick={() => set('filters', undefined)}>清除此视图筛选</button>
      </div>
    </form>
    <form className={styles.rule} onSubmit={(event) => {
      event.preventDefault();
      const property = column || (customColumn.trim() ? 'note.' + customColumn.trim() : '');
      if (property && !view.columns.includes(property)) set('order', [...view.columns, property]);
      setColumn('');
      setCustomColumn('');
    }}>
      <div className={styles.options}>
        <label>添加显示列<select value={column} onChange={(event) => { setColumn(event.currentTarget.value); setCustomColumn(''); }}>
          <option value="">选择字段</option>
          {fields.filter((field) => !view.columns.includes(field)).map((field) => <option key={field} value={field}>{baseColumnTitle(base, field)}</option>)}
        </select></label>
        <label>或输入属性名<input value={customColumn} onChange={(event) => { setCustomColumn(event.currentTarget.value); setColumn(''); }} /></label>
      </div>
      <div className={styles.controls}>
        <button type="submit" disabled={!column && !customColumn.trim()}>添加列</button>
        {view.columns.map((field) => <button className={styles.column} type="button" key={field} disabled={view.columns.length < 2}
          aria-label={`移除 ${baseColumnTitle(base, field)} 列`}
          onClick={() => set('order', view.columns.filter((candidate) => candidate !== field))}>{baseColumnTitle(base, field)} ×</button>)}
      </div>
    </form>
    <div className={styles.options}>
      <label>汇总字段<select value={summaryColumn} onChange={(event) => setSummaryColumn(event.currentTarget.value)}>
        <option value="">选择字段</option>{fieldOptions}
      </select></label>
      <label>汇总方式<select value={summary} disabled={!summaryColumn} onChange={(event) => {
        const label = event.currentTarget.value;
        const next = new Map(view.summaries);
        if (label) next.set(summaryColumn, label);
        else next.delete(summaryColumn);
        set('summaries', next.size ? next : undefined);
      }}>
        <option value="">无汇总</option>
        {summaries.map(([label, name]) => <option key={label} value={label}>{name}</option>)}
        {[...base.summaries.keys()].filter((key) => !summaries.some(([label]) => label === key)).map((key) =>
          <option key={key} value={key}>{key}</option>)}
        {summary && !summaries.some(([label]) => label === summary) && !base.summaries.has(summary) &&
          <option value={summary}>{summary}</option>}
      </select></label>
    </div>
  </div>;
}
