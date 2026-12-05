import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AdvancedBaseLayout } from '@code-reader/vault-views/base-layouts';
import { baseEmpty, baseFileTarget, baseText } from '@code-reader/vault-views/base-expression';
import { baseColumnTitle, notePropertyName, type BaseDocument, type BaseGroup, type BaseResult, type BaseResultRow, type BaseView } from '@code-reader/vault-views/base-query';
import { attachmentMimeType } from '@code-reader/reading-formats/attachments';
import { parseWikiLinkInner } from '@code-reader/markdown-parser';
import { useAttachment } from '../use-attachment';
import { fileName } from '../vault-paths';
import { isBaseTitleColumn } from './base-vault-rows';
import type { BaseCardSeed, BaseNoteEdit } from './base-note-write';
import styles from './MobileBase.module.scss';

export const propertyText = (value: unknown): string => baseEmpty(value) ? '—' : baseText(value);
export const mobileBaseLayouts = [['table', '表格'], ['cards', '卡片'], ['list', '列表'], ['map', '地图'], ['kanban', '看板']] as const;
export const isAdvancedBaseLayout = (type: string): boolean => type === 'map' || type === 'kanban';
export const isMobileBaseLayout = (type: string): boolean => mobileBaseLayouts.some(([layout]) => layout === type);

function laneDirectory(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  throw new Error('目标列没有有效的文件夹路径。');
}

export function windowBaseGroups(groups: readonly BaseGroup[], offset: number, size: number): BaseGroup[] {
  const end = offset + size;
  const visible: BaseGroup[] = [];
  let used = 0;
  for (const group of groups) {
    const rows = group.rows.slice(Math.max(0, offset - used), Math.max(0, end - used));
    if (rows.length) visible.push({ ...group, rows });
    used += group.rows.length;
    if (used >= end) break;
  }
  return visible;
}

function Cover({ value, fit, folderId, rowId, resolve, defer = false }: {
  value: unknown;
  fit?: string;
  folderId: string;
  rowId: string;
  resolve: (target: string, origin: string) => string | undefined;
  defer?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const raw = baseFileTarget(value) || baseText(value);
  const wiki = /^!?\[\[(.+)\]\]$/.exec(raw)?.[1];
  const target = wiki ? parseWikiLinkInner(wiki)?.target ?? '' : raw.split('#', 1)[0]!;
  const path = resolve(target, rowId);
  const enabled = Boolean(path && attachmentMimeType(path)?.startsWith('image/'));
  const lease = useAttachment(folderId, path ?? '', enabled && (!defer || visible));
  useEffect(() => {
    if (!defer || !enabled || !host.current) return;
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const observer = new IntersectionObserver(([entry]) => setVisible(Boolean(entry?.isIntersecting)), { rootMargin: '160px' });
    observer.observe(host.current);
    return () => observer.disconnect();
  }, [defer, enabled]);
  const url = lease?.asset?.url;
  const image = url ? <img className={styles.cover} data-contain={fit === 'contain'} loading="lazy" src={url} alt="" /> : null;
  return defer && enabled ? <div ref={host} className={styles.coverFrame}>{image}</div> : image;
}

function Summary({ base, values }: { base: BaseDocument; values: Map<string, unknown> }) {
  return <dl className={styles.summary}>{[...values].map(([field, value]) => <div key={field}>
    <dt>{baseColumnTitle(base, field)}</dt><dd>{propertyText(value)}</dd>
  </div>)}</dl>;
}

interface ResultsProps {
  base: BaseDocument;
  view: BaseView;
  result: BaseResult;
  folderId: string;
  open?: (path: string) => void;
  sort?: (column: string) => void;
  cell: (row: BaseResultRow, column: string) => ReactNode;
  resolve: (target: string, origin: string) => string | undefined;
  onEdit?: (edit: BaseNoteEdit) => Promise<void>;
  onMoveFile?: (path: string, directory: string) => Promise<void>;
  onReorder?: (order: unknown[] | undefined) => void;
  onCreateCard?: (seed: BaseCardSeed) => void;
}

export function BaseResults({ base, view, result, folderId, open, sort, cell, resolve, onEdit, onMoveFile, onReorder, onCreateCard }: ResultsProps) {
  const { groups } = result;
  const rowTitle = (path: string) => open
    ? <button className={styles.rowTitle} type="button" onClick={() => open(path)}>{fileName(path)}</button>
    : fileName(path);
  if (isAdvancedBaseLayout(view.type)) {
    return <div className={styles.advancedLayout} data-layout={view.type}><AdvancedBaseLayout base={base} view={view} result={result} renderValue={cell}
      onOpen={open ? ({ row }) => open(row.id) : undefined}
      renderImage={({ row, values }, property) => <Cover value={values.get(property)} fit={view.imageFit}
        folderId={folderId} rowId={row.id} resolve={resolve} defer />}
      onReorder={onReorder}
      onCreate={onCreateCard ? (field, value) => {
        if (field === 'file.folder') {
          onCreateCard({ directory: laneDirectory(value) });
        } else {
          const property = notePropertyName(field);
          if (property) onCreateCard({ property, value });
        }
      } : undefined}
      canMove={({ row }, field) => field === 'file.folder' ? Boolean(onMoveFile)
        : Boolean(onEdit && 'editable' in row && row.editable === true && notePropertyName(field))}
      onMove={onEdit || onMoveFile ? async ({ row }, field, value) => {
        if (field === 'file.folder') {
          await onMoveFile?.(row.id, laneDirectory(value));
          return;
        }
        const property = notePropertyName(field);
        if (!onEdit || !property || !('editable' in row) || row.editable !== true) return;
        await onEdit({ folderId, path: row.id, property, present: row.note.has(property), original: row.note.get(property), value });
      } : undefined} /></div>;
  }
  const fallback = !isMobileBaseLayout(view.type);
  if (view.type === 'table' || fallback) {
    const extraTitle = !view.columns.some(isBaseTitleColumn);
    const count = view.columns.length + Number(extraTitle);
    return <>
    {fallback && <p className={styles.empty}>当前设备以表格显示布局「{view.type}」。</p>}
    {groups.length > 0 && <table className={styles.table} aria-label={view.name}>
      <thead><tr>
        {extraTitle && <th scope="col">文件</th>}
        {view.columns.map((column) => {
          const direction = view.sort.find(({ property }) => property === column)?.direction;
          return <th key={column} scope="col" aria-sort={direction === 'ASC' ? 'ascending' : direction === 'DESC' ? 'descending' : undefined}>
            {sort ? <button type="button" onClick={() => sort(column)}>
              {baseColumnTitle(base, column)} {direction === 'ASC' ? '↑' : direction === 'DESC' ? '↓' : ''}
            </button> : baseColumnTitle(base, column)}
          </th>;
        })}
      </tr></thead>
      {groups.map((group, index) => <tbody key={index}>
        {view.groupBy && <tr className={styles.groupTitle}><th scope="rowgroup" colSpan={count}>{propertyText(group.key)}</th></tr>}
        {group.rows.map((result) => <tr key={result.row.id}>
          {extraTitle && <td>{rowTitle(result.row.id)}</td>}
          {view.columns.map((column) => <td key={column}>{cell(result, column)}</td>)}
        </tr>)}
        {group.summary.size > 0 && <tr><td colSpan={count}><Summary base={base} values={group.summary} /></td></tr>}
      </tbody>)}
    </table>}
    </>;
  }
  const title = view.options?.get('title');
  const titleProperty = typeof title === 'string' && title ? title : undefined;
  return <>{groups.map((group, index) => <section className={styles.group} key={index}>
    {view.groupBy && <h2>{propertyText(group.key)}</h2>}
    <ul className={styles.cards} data-layout={view.type}>
      {group.rows.map((result) => <li className={styles.card} key={result.row.id}>
        {view.type === 'cards' && view.image && <Cover value={result.values.get(view.image)} fit={view.imageFit}
          folderId={folderId} rowId={result.row.id} resolve={resolve} />}
        {titleProperty && !baseEmpty(result.values.get(titleProperty)) ? open
          ? <button className={styles.rowTitle} type="button" onClick={() => open(result.row.id)}>{propertyText(result.values.get(titleProperty))}</button>
          : propertyText(result.values.get(titleProperty)) : rowTitle(result.row.id)}
        {view.columns.some((column) => !isBaseTitleColumn(column) && column !== titleProperty) && <dl className={styles.properties}>
          {view.columns.filter((column) => !isBaseTitleColumn(column) && column !== titleProperty).map((column) => <div key={column}>
            <dt>{baseColumnTitle(base, column)}</dt><dd>{cell(result, column)}</dd>
          </div>)}
        </dl>}
      </li>)}
    </ul>
    {group.summary.size > 0 && <Summary base={base} values={group.summary} />}
  </section>)}</>;
}
