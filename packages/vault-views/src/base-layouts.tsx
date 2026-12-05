import { Fragment, lazy, Suspense, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { BaseLink, baseEmpty, baseText, equalBaseValues, existingBaseLink } from './base-expression.js';
import { parseBasePropertyValue } from './base-properties.js';
import { baseColumnTitle, notePropertyName, type BaseDocument, type BaseGroup, type BaseResult, type BaseResultRow, type BaseView } from './base-query.js';
import { mapSources, type BaseMapFetch } from './base-map-tiles.js';
import styles from '@code-reader/vault-views/base-layouts.module.scss';

export interface AdvancedBaseLayoutProps {
  base: BaseDocument;
  view: BaseView;
  result: BaseResult;
  renderValue?(row: BaseResultRow, column: string): ReactNode;
  renderImage?(row: BaseResultRow, property: string): ReactNode;
  onOpen?(row: BaseResultRow): void;
  onMove?(row: BaseResultRow, property: string, value: unknown): void | Promise<void>;
  canMove?(row: BaseResultRow, property: string): boolean;
  onCreate?(property: string, value: unknown): void | Promise<void>;
  onReorder?(order: unknown[] | undefined): void | Promise<void>;
  fetchMapResource?: BaseMapFetch;
}

const BaseMap = lazy(() => import('./base-map.js'));

export function hasBaseLink(value: unknown, depth = 0): boolean {
  return !!existingBaseLink(value) || depth < 4 && Array.isArray(value) && value.some((entry) => hasBaseLink(entry, depth + 1));
}

export function BaseLinkedValue({ value, open, external, depth = 0 }: {
  value: unknown;
  open?: (link: BaseLink) => (() => void) | undefined;
  external?: (url: string) => void;
  depth?: number;
}) {
  if (depth < 4 && Array.isArray(value)) return <>{value.map((item, index) => <Fragment key={index}>
    {index > 0 && ', '}<BaseLinkedValue value={item} open={open} external={external} depth={depth + 1} />
  </Fragment>)}</>;
  const link = existingBaseLink(value);
  if (!link) return <>{baseText(value)}</>;
  if (link.type === 'url' && /^https?:\/\//iu.test(link.target)) {
    return external ? <button type="button" className={styles.valueLink} onClick={() => external(link.target)}>{link.label}</button>
      : <a className={styles.valueLink} href={link.target} target="_blank" rel="noopener noreferrer">{link.label}</a>;
  }
  const action = open?.(link);
  return action ? <button type="button" className={styles.valueLink} onClick={action}>{link.label}</button> : <>{link.label}</>;
}

export function AdvancedBaseLayout(props: AdvancedBaseLayoutProps) {
  if (props.view.type === 'map') return <Suspense fallback={<p role="status">正在加载地图…</p>}><BaseMap key={props.view.index} {...props} /></Suspense>;
  return props.view.type === 'kanban' ? <BaseKanban {...props} /> : null;
}

export function BaseLayoutAppearance({ view, set }: { view: BaseView; set: (key: string, value: unknown) => void }) {
  if (view.type === 'map') return <>{([['mapTiles', '浅色底图'], ['mapTilesDark', '深色底图']] as const).map(([key, label]) => {
    const configured = view.options?.get(key);
    const previous = Array.isArray(configured) ? configured.filter((item) => typeof item === 'string').join('\n')
      : typeof configured === 'string' ? configured : '';
    return <label key={key}>{label}<textarea key={previous} defaultValue={previous} rows={2}
      placeholder="瓦片、TileJSON 或样式的 HTTPS 地址" onChange={(event) => event.currentTarget.setCustomValidity('')} onBlur={(event) => {
        const field = event.currentTarget;
        const urls = field.value.split(/\r?\n/u).map((url) => url.trim()).filter(Boolean);
        if (mapSources(urls).length !== urls.length) {
          field.setCustomValidity('每行填写一个有效的 HTTPS 地址');
          field.reportValidity();
        } else if (urls.join('\n') !== previous) set(key, urls.length ? urls : undefined);
      }} /></label>;
  })}</>;
  if (view.type !== 'kanban') return null;
  return <>
    <label>封面缩放<select value={view.imageFit === 'contain' ? 'contain' : 'cover'}
      onChange={(event) => set('imageFit', event.currentTarget.value)}>
      <option value="cover">填满</option><option value="contain">完整显示</option>
    </select></label>
    {([['columnWidth', '列宽（像素）', 1], ['imageAspectRatio', '封面高宽比（0 为原始比例）', 0]] as const).map(([key, label, min]) => {
      const configured = view.options?.get(key) ?? (key === 'columnWidth' ? view.options?.get('cardWidth') : undefined);
      const previous = typeof configured === 'number' ? configured : undefined;
      return <label key={key}>{label}<input key={previous ?? ''} type="number" min={min} step="any" defaultValue={previous}
        onBlur={(event) => {
          const field = event.currentTarget;
          if (!field.validity.valid) { field.reportValidity(); return; }
          const next = field.value === '' ? undefined : field.valueAsNumber;
          if (next !== previous) set(key, next);
        }} /></label>;
    })}
  </>;
}

const sameGroup = (left: unknown, right: unknown) => baseEmpty(left) && baseEmpty(right) || equalBaseValues(left, right);

function orderedGroups(view: BaseView, groups: BaseGroup[]): BaseGroup[] {
  if (!view.groupOrder) return groups;
  const result: BaseGroup[] = [];
  for (const key of view.groupOrder) {
    if (result.some((group) => sameGroup(group.key, key))) continue;
    result.push(groups.find((group) => sameGroup(group.key, key)) ?? { key, rows: [], summary: new Map() });
  }
  return result;
}

type Drag = { row: BaseResultRow; from: number } | { from: number };

function BaseKanban({ base, view, result, renderValue, renderImage, onOpen, onMove, canMove, onCreate, onReorder }: AdvancedBaseLayoutProps) {
  const drag = useRef<Drag | null>(null);
  const working = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [newGroup, setNewGroup] = useState('');
  const [hover, setHover] = useState<number>();
  const property = view.groupBy?.property;
  const writable = !!property && (property === 'file.folder' || !!notePropertyName(property));
  const groups = orderedGroups(view, result.groups);
  if (!property) return <p>在视图设置中选择用于划分看板列的属性。</p>;
  const groupLabel = (value: unknown) => baseEmpty(value) ? property === 'file.folder' ? '根目录' : '未分组' : baseText(value);
  const persistedKey = (key: unknown) => key instanceof BaseLink
    ? key.type === 'link' ? `[[${key.target}|${key.label}]]` : key.target : baseEmpty(key) ? null : key;
  const visibleKeys = groups.map(({ key }) => persistedKey(key));
  const hiddenKeys = onReorder ? (result.availableGroups ?? []).filter((key) => !visibleKeys.some((value) => sameGroup(key, value))) : [];

  const titleProperty = view.options?.get('title');
  const title = typeof titleProperty === 'string' ? titleProperty : view.columns[0] ?? 'file.name';
  const details = view.columns.filter((column) => column !== title);
  const width = view.options?.get('columnWidth') ?? view.options?.get('cardWidth');
  const ratio = view.options?.get('imageAspectRatio');
  const cardStyle = {
    '--base-lane-width': typeof width === 'number' && Number.isFinite(width) && width > 0 ? `${width}px` : undefined,
    '--base-cover-ratio': typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 ? `1 / ${ratio}` : undefined,
  } as CSSProperties;
  const texts = (row: BaseResultRow, column: string) => baseText(row.values.get(column));
  const available = (row: BaseResultRow) => writable && !!onMove && (!canMove || canMove(row, property));

  async function change(action: () => void | Promise<void>) {
    if (working.current) return;
    working.current = true;
    setPending(true);
    setError('');
    try { await action(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '无法保存看板改动'); }
    finally { working.current = false; setPending(false); }
  }

  function reorder(from: number, to: number) {
    if (!onReorder || from === to || !groups[from] || !groups[to]) return;
    const order = [...visibleKeys];
    const [moved] = order.splice(from, 1);
    order.splice(to, 0, moved);
    void change(() => onReorder(order));
  }

  function move(row: BaseResultRow, to: number) {
    const target = groups[to];
    if (!onMove || !target || !available(row)) return;
    void change(() => onMove(row, property!, baseEmpty(target.key) ? property === 'file.folder' ? '' : undefined : target.key));
  }

  const clearDrag = () => { drag.current = null; setHover(undefined); };

  return <section className={styles.board} style={cardStyle} aria-label="Base 看板" aria-busy={pending}>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {onReorder && <details className={styles.groupSettings}>
      <summary>管理看板列</summary>
      <div className={styles.laneActions}>
        <button type="button" disabled={pending || !hiddenKeys.length}
          onClick={() => void change(() => onReorder([...visibleKeys, ...hiddenKeys.map(persistedKey)]))}>显示全部</button>
        <button type="button" disabled={pending || !visibleKeys.length} onClick={() => void change(() => onReorder([]))}>隐藏全部</button>
        <button type="button" disabled={pending || view.groupOrder === undefined}
          onClick={() => void change(() => onReorder(undefined))}>恢复自动顺序</button>
      </div>
      {(visibleKeys.length > 0 || hiddenKeys.length > 0) && <ul>{[...visibleKeys, ...hiddenKeys].map((key, index) => {
        const shown = index < visibleKeys.length;
        return <li key={index}><label><input type="checkbox" disabled={pending} checked={shown}
          onChange={() => void change(() => onReorder(shown ? visibleKeys.filter((_, i) => i !== index) : [...visibleKeys, persistedKey(key)]))} />
          {groupLabel(key)}</label>
          {shown && !writable && <div className={styles.laneActions}>
            <button type="button" disabled={pending || index === 0} aria-label={`左移 ${groupLabel(key)}`} onClick={() => reorder(index, index - 1)}>←</button>
            <button type="button" disabled={pending || index === visibleKeys.length - 1} aria-label={`右移 ${groupLabel(key)}`} onClick={() => reorder(index, index + 1)}>→</button>
          </div>}
        </li>;
      })}</ul>}
      <form className={styles.laneActions} onSubmit={(event) => {
        event.preventDefault();
        void change(async () => {
          const input = newGroup.trim();
          const value = property === 'file.folder' ? input : parseBasePropertyValue(input);
          const key = baseEmpty(value) ? null : value;
          if (visibleKeys.some((existing) => sameGroup(existing, key))) throw new Error('这一列已显示');
          await onReorder([...visibleKeys, key]);
          setNewGroup('');
        });
      }}>
        <label>新列的分组值<input value={newGroup} onChange={(event) => setNewGroup(event.currentTarget.value)} /></label>
        <button type="submit" disabled={pending}>添加列</button>
      </form>
    </details>}
    {!groups.length && <p>当前没有可显示的列。</p>}
    <div className={styles.lanes}>
      {groups.map((group, index) => <section key={index} className={styles.lane} data-drop={hover === index || undefined}
        onDragOver={(event) => {
          if (pending || !drag.current || drag.current.from === index) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          setHover(index);
        }}
        onDrop={(event) => {
          const item = drag.current;
          clearDrag();
          if (!item || pending || item.from === index) return;
          event.preventDefault();
          if ('row' in item) move(item.row, index); else reorder(item.from, index);
        }}>
        <header className={styles.laneHeading} draggable={writable && !!onReorder && !pending} onDragStart={(event) => {
          if (!writable || !onReorder || pending) return;
          event.dataTransfer.setData('text/plain', groupLabel(group.key));
          event.dataTransfer.effectAllowed = 'move';
          drag.current = { from: index };
        }} onDragEnd={clearDrag}>
          <h4>{groupLabel(group.key)}</h4><span className={styles.count}>{group.rows.length}</span>
          <div className={styles.laneActions}>
            {writable && onReorder && <>
              <button type="button" disabled={pending || index === 0} onClick={() => reorder(index, index - 1)} aria-label={`左移 ${groupLabel(group.key)}`}>←</button>
              <button type="button" disabled={pending || index >= groups.length - 1} onClick={() => reorder(index, index + 1)} aria-label={`右移 ${groupLabel(group.key)}`}>→</button>
            </>}
            {writable && onCreate && <button type="button" disabled={pending} aria-label={`在 ${groupLabel(group.key)} 新建笔记`}
              onClick={() => void change(() => onCreate(property, baseEmpty(group.key) ? undefined : group.key))}>＋</button>}
          </div>
        </header>
        <ul className={styles.cards}>{group.rows.map((row) => {
          const label = texts(row, title) || baseText(row.row.file.get('name'));
          const movable = available(row) && groups.length > 1;
          return <li key={row.row.id} className={styles.card}>
            {view.image && renderImage && <div className={styles.cover} data-fit={view.imageFit === 'contain' ? 'contain' : 'cover'}
              data-ratio={typeof ratio === 'number' ? ratio === 0 ? 'natural' : 'fixed' : undefined}>{renderImage(row, view.image)}</div>}
            <div className={styles.cardTitle} draggable={movable && !pending} onDragStart={(event) => {
              if (!movable || pending) return;
              event.dataTransfer.setData('text/plain', label);
              event.dataTransfer.effectAllowed = 'move';
              drag.current = { row, from: index };
            }} onDragEnd={clearDrag}>
              {onOpen ? <button type="button" onClick={() => onOpen(row)}>{label}</button> : <strong>{label}</strong>}
            </div>
            {!!details.length && <dl className={styles.properties}>{details.map((column) => <div key={column}>
              <dt>{baseColumnTitle(base, column)}</dt><dd>{renderValue ? renderValue(row, column) : texts(row, column)}</dd>
            </div>)}</dl>}
            {movable && <select className={styles.move} value={index} disabled={pending} aria-label={`移动 ${label} 到列`}
              onChange={(event) => move(row, Number(event.currentTarget.value))}>
              {groups.map((candidate, to) => <option key={to} value={to}>{groupLabel(candidate.key)}</option>)}
            </select>}
          </li>;
        })}</ul>
      </section>)}
    </div>
  </section>;
}
