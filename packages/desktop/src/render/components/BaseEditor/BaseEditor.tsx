import React, { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ChevronLeft, ChevronRight, Code, Download, Pencil, Plus, Save, Settings2, Table2, X } from 'lucide-react';
import { baseEmpty, baseFileTarget, baseText, decodeBasePath } from '@code-reader/vault-views/base-expression';
import { AdvancedBaseLayout, BaseLinkedValue, hasBaseLink } from '@code-reader/vault-views/base-layouts';
import {
  baseColumnTitle, baseCsvFileName, baseFileLookup, baseResultCsv, downloadBaseCsv, evaluateBaseView, notePropertyName, parseBase, setBaseViewProperty,
  type BaseDocument, type BaseGroup, type BaseResultRow, type BaseView,
} from '@code-reader/vault-views/base-query';
import { formatBasePropertyInput, parseBasePropertyValue } from '@code-reader/vault-views/base-properties';
import type { BaseNoteEdit } from '../../lib/bases/base-note-write';
import { resolveBaseLayout, useBaseLayoutCatalog, withBaseLayout } from '../../lib/bases/base-layouts';
import type { BaseWorkspaceRow } from '../../lib/bases/base-rows';
import type { CanvasFiles } from '../../lib/canvas/canvas-files';
import { useBlobUrl } from '../ReadingWorkspace/hooks';
import type { RevealRequest } from '../../lib/markdown';
import { BaseSource } from './BaseSource';
import { BaseViewControls } from './BaseViewControls';
import { fetchDesktopMapResource } from './fetch-map-resource';
import InputDialog from '../InputDialog';
import styles from './BaseEditor.module.scss';

export interface BaseBindings {
  files: CanvasFiles;
  getRows: () => readonly BaseWorkspaceRow[];
  openItem: (id: string) => void;
  openFileSection?: (id: string, subpath: string) => void;
  editProperty: (edit: BaseNoteEdit) => Promise<void>;
  createNote?: (title: string, property: string, value: unknown) => Promise<void>;
  moveNote?: (id: string, from: string, to: string) => Promise<void>;
}

interface BaseEditorProps {
  documentId: string;
  source: string;
  revealView?: RevealRequest | null;
  bindings: BaseBindings;
  onChange: (source: string) => void;
  onSave: () => Promise<void>;
}

interface Cell {
  id: string;
  rowTitle: string;
  label: string;
  property: string;
  value: unknown;
}

const PAGE_SIZE = 80;
const COMMON_COLUMNS = ['file.name', 'file.basename', 'file.ext', 'file.folder', 'file.path', 'file.tags', 'file.ctime', 'file.mtime', 'file.size'];
const propertyText = (value: unknown) => baseEmpty(value) ? '—' : baseText(value);

function parseConfiguration(source: string) {
  try {
    return { base: parseBase(source), error: '' };
  } catch (error) {
    return { base: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function BaseCellEditor({ cell, save, close }: { cell: Cell; save: (edit: BaseNoteEdit) => Promise<void>; close: () => void }) {
  const [value, setValue] = useState(() => formatBasePropertyInput(cell.value));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { input.current?.focus(); input.current?.select(); }, []);
  const submit = async (event: FormEvent<HTMLFormElement> | undefined, remove = false) => {
    event?.preventDefault();
    if (pending) return;
    setPending(true);
    setError('');
    try {
      const next = remove ? undefined : parseBasePropertyValue(value);
      await save({ itemId: cell.id, property: cell.property, original: cell.value, value: next });
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setPending(false);
    }
  };
  return <div className={styles.overlay} onKeyDown={(event) => {
    if (!pending && event.key === 'Escape') {
      event.stopPropagation();
      close();
    }
  }}>
    <form className={styles.cellEditor} aria-label="编辑笔记属性" onSubmit={(event) => void submit(event)}>
      <div className={styles.controlRow}>
        <strong>{cell.label} · {cell.rowTitle}</strong>
        <button type="button" aria-label="关闭属性编辑" disabled={pending} onClick={close}><X size={16} /></button>
      </div>
      <label>属性值（YAML）
        <textarea ref={input} rows={4} value={value} disabled={pending} onChange={(event) => setValue(event.currentTarget.value)} />
      </label>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.controlRow}>
        <button type="submit" disabled={pending}>{pending ? '保存中' : '保存属性'}</button>
        <button type="button" disabled={pending || cell.value === undefined} onClick={() => void submit(undefined, true)}>清除属性</button>
      </div>
    </form>
  </div>;
}

function LocalCover({ path, mimeType, fit }: { path: string; mimeType?: string; fit?: string }) {
  const { url } = useBlobUrl(path, mimeType);
  return url ? <img className={styles.cover} data-contain={fit === 'contain'} src={url} alt="" /> : null;
}

function CardCover({ value, fit, files, allowRemote }: { value: unknown; fit?: string; files: CanvasFiles; allowRemote: boolean }) {
  const raw = baseFileTarget(value) || baseText(value);
  if (/^#[\da-f]{3}(?:[\da-f]{3})?$/i.test(raw)) return <div className={styles.cover} style={{ backgroundColor: raw }} aria-hidden="true" />;
  const target = raw.replace(/^!?\[\[|\]\]$/g, '').split('|')[0]!;
  if (allowRemote && /^https?:\/\//i.test(target)) return <img loading="lazy" className={styles.cover} data-contain={fit === 'contain'} src={target} alt="" />;
  const entry = files.resolve(decodeBasePath(target.split('#')[0]!));
  if (entry?.item.type === 'image' && entry.item.filePath) {
    return <LocalCover key={entry.item.fileRevision} path={entry.item.filePath} mimeType={entry.item.mimeType} fit={fit} />;
  }
  return null;
}

function visibleGroups(groups: readonly BaseGroup[], page: number, keepEmpty = false): BaseGroup[] {
  const visible: BaseGroup[] = [];
  const first = page * PAGE_SIZE;
  const end = first + PAGE_SIZE;
  let offset = 0;
  for (const group of groups) {
    const rows = group.rows.slice(Math.max(0, first - offset), Math.max(0, end - offset));
    if (rows.length || keepEmpty) visible.push({ ...group, rows });
    offset += group.rows.length;
    if (!keepEmpty && offset >= end) break;
  }
  return visible;
}

function BaseTable({ config, view, groups, onSort, cell }: {
  config: BaseDocument;
  view: BaseView;
  groups: readonly BaseGroup[];
  onSort: (column: string, append: boolean) => void;
  cell: (row: BaseResultRow, column: string) => React.ReactNode;
}) {
  return <table className={styles.table} aria-label={view.name}>
    <thead><tr>{view.columns.map((column) => {
      const direction = view.sort.find((sort) => sort.property === column)?.direction;
      return <th key={column} scope="col" aria-sort={direction === 'ASC' ? 'ascending' : direction === 'DESC' ? 'descending' : undefined}>
        <button type="button" onClick={(event) => onSort(column, event.shiftKey)}>
          {baseColumnTitle(config, column)} {direction === 'ASC' ? '↑' : direction === 'DESC' ? '↓' : ''}
        </button>
      </th>;
    })}</tr></thead>
    {groups.map((group, index) => <tbody key={index}>
      {view.groupBy && <tr className={styles.group}><th scope="rowgroup" colSpan={view.columns.length}>{propertyText(group.key)}</th></tr>}
      {group.rows.map((result) => <tr key={result.row.id}>{view.columns.map((column) => <td key={column}>{cell(result, column)}</td>)}</tr>)}
      {group.summary.size > 0 && <tr className={styles.summary}>{view.columns.map((column) => <td key={column}>
        {group.summary.has(column) ? propertyText(group.summary.get(column)) : ''}
      </td>)}</tr>}
    </tbody>)}
  </table>;
}

export default function BaseEditor({ documentId, source, revealView, bindings, onChange, onSave }: BaseEditorProps) {
  const [content, setContent] = useState(source);
  const [sourceMode, setSourceMode] = useState(false);
  const [sourceOpened, setSourceOpened] = useState(false);
  const [viewIndex, setViewIndex] = useState(0);
  const [settings, setSettings] = useState(false);
  const [fallback, setFallback] = useState<string>();
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [cell, setCell] = useState<Cell | null>(null);
  const [newNote, setNewNote] = useState<{ property: string; value: unknown }>();
  const inputRef = useRef<HTMLElement | null>(null);
  const shownRequest = useRef<RevealRequest | null>(null);
  useEffect(() => { setContent(source); }, [source]);
  useEffect(() => { setSearch(''); setPage(0); }, [documentId]);

  const configuration = useMemo(() => parseConfiguration(content), [content]);
  const config = configuration.base;
  const view = config?.views[viewIndex] ?? config?.views[0];
  const plugins = useBaseLayoutCatalog();
  const layout = useMemo(() => view ? resolveBaseLayout(view, plugins) : undefined, [view, plugins]);
  const displayView = layout?.view;
  const displayBase = useMemo(() => config && displayView ? withBaseLayout(config, displayView) : null, [config, displayView]);
  const fallbackId = view ? `${view.index}:${view.type}` : '';
  const needsFallback = layout?.unavailable && fallback !== fallbackId;
  useEffect(() => {
    if (!config || !revealView || shownRequest.current === revealView || !revealView.heading) return;
    const match = config.views.find(({ name }) => name === revealView.heading);
    if (match) {
      setViewIndex(match.index);
      setPage(0);
      setSearch('');
      setSourceMode(false);
      shownRequest.current = revealView;
    }
  }, [config, revealView]);
  const rows = bindings.getRows();
  const rowsById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const resolveFile = useMemo(() => baseFileLookup(rows), [rows]);
  const fields = useMemo(() => {
    const fields = new Set([...COMMON_COLUMNS, ...(view?.columns ?? []), ...(config?.formulaNames.map((name) => `formula.${name}`) ?? [])]);
    for (const row of rows) for (const field of row.note.keys()) fields.add(`note.${field}`);
    if (displayView?.groupBy) fields.add(displayView.groupBy.property);
    for (const sort of view?.sort ?? []) fields.add(sort.property);
    if (displayView?.image) fields.add(displayView.image);
    for (const key of ['coordinates', 'markerIcon', 'markerColor', 'markerSize']) {
      const field = displayView?.options?.get(key);
      if (typeof field === 'string' && field) fields.add(field);
    }
    return [...fields];
  }, [rows, config, view, displayView]);
  const evaluation = useMemo(() => {
    if (!displayBase || !displayView || needsFallback || sourceMode) return { result: null, error: '' };
    try {
      return { result: evaluateBaseView(displayBase, displayView.index, rows, rowsById.get(documentId), search), error: '' };
    } catch (failure) {
      return { result: null, error: failure instanceof Error ? failure.message : String(failure) };
    }
  }, [displayBase, displayView, needsFallback, rows, rowsById, documentId, sourceMode, search]);

  function publish(next: string) {
    setError('');
    setContent(next);
    setPage(0);
    onChange(next);
  }

  const doChange = (action: () => string) => {
    try {
      publish(action());
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return false;
    }
  };

  function sort(column: string, append: boolean) {
    if (!view) return;
    const previous = view.sort.find(({ property }) => property === column);
    const others = append ? view.sort.filter(({ property }) => property !== column) : [];
    const direction = previous?.direction === 'ASC' ? 'DESC' : 'ASC';
    const order = [...others, { property: column, direction }];
    doChange(() => setBaseViewProperty(content, view.index, 'sort', order));
  }

  function addView() {
    if (!config) return;
    const index = config.views.length;
    if (doChange(() => setBaseViewProperty(content, index, null, { type: 'table', name: `视图 ${index + 1}`, order: ['file.name'] }))) {
      setViewIndex(index);
      setSearch('');
    }
  }

  function save() {
    setError('');
    void onSave().catch((failure: unknown) => setError(failure instanceof Error ? failure.message : '保存 Base 失败'));
  }

  function renderCell(result: BaseResultRow, column: string) {
    const file = rowsById.get(result.row.id);
    if (!file || !config) return null;
    const raw = result.values.get(column);
    const property = notePropertyName(column);
    const linked = hasBaseLink(raw);
    if (!linked && (column === 'file.name' || column === 'file.basename' || column === 'file.path' || column === layout?.titleProperty)) {
      return <button type="button" className={styles.fileLink} onClick={() => bindings.openItem(result.row.id)}>{propertyText(raw)}</button>;
    }
    const value = linked ? <BaseLinkedValue value={raw} open={(link) => {
      const target = resolveFile(link, result.row);
      if (!target) return undefined;
      const anchor = link.target.indexOf('#');
      return () => {
        if (anchor >= 0 && bindings.openFileSection) bindings.openFileSection(target.id, link.target.slice(anchor));
        else bindings.openItem(target.id);
      };
    }} /> : propertyText(raw);
    if (!file.editable || property === null) return value;
    const label = baseColumnTitle(config, column);
    const edit = <button type="button" className={styles.property} aria-label={`编辑${label} · ${file.item.title}`}
      onClick={(event) => {
        inputRef.current = event.currentTarget;
        setCell({ id: file.id, rowTitle: file.item.title, label, property, value: raw });
      }}>{linked ? <Pencil size={13} aria-hidden="true" /> : value}</button>;
    return linked ? <span className={styles.linkedProperty}>{value}{edit}</span> : edit;
  }

  const result = evaluation.result;
  const lastPage = displayView?.type === 'map' ? 0 : Math.max(0, Math.ceil((result?.shown ?? 0) / PAGE_SIZE) - 1);
  const currentPage = Math.min(page, lastPage);
  const advanced = displayView?.type === 'map' || displayView?.type === 'kanban';
  const groups = result ? displayView?.type === 'map' ? result.groups : visibleGroups(
    result.groups, currentPage, displayView?.type === 'kanban') : [];
  return <section className={styles.editor} aria-label="Base 属性视图" onKeyDown={(event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's' && !cell) {
      event.preventDefault();
      event.stopPropagation();
      save();
    }
  }}>
    <header className={styles.toolbar} aria-label="Base 工具">
      <div className={styles.controlRow}>
        {config && view && <select aria-label="切换 Base 视图" value={view.index} onChange={(event) => {
          setViewIndex(Number(event.currentTarget.value));
          setPage(0);
          setSearch('');
        }}>
          {config.views.map((candidate) => <option key={candidate.index} value={candidate.index}>{candidate.name}</option>)}
        </select>}
        {!sourceMode && config && <button type="button" onClick={addView}><Plus size={15} aria-hidden="true" /> 添加视图</button>}
        {!sourceMode && result && displayBase && displayView && <>
          <input type="search" aria-label="搜索当前视图" placeholder="搜索当前视图" value={search} onChange={(event) => {
            setSearch(event.currentTarget.value);
            setPage(0);
          }} />
          <button type="button" onClick={() => downloadBaseCsv(baseCsvFileName(displayView), baseResultCsv(displayBase, displayView, result))}>
            <Download size={15} aria-hidden="true" />导出 CSV
          </button>
        </>}
      </div>
      <div className={styles.controlRow}>
        <button type="button" aria-pressed={!sourceMode} onClick={() => setSourceMode(false)}><Table2 size={15} aria-hidden="true" />视图</button>
        <button type="button" aria-pressed={sourceMode} onClick={() => { setSourceOpened(true); setSourceMode(true); }}>
          <Code size={15} aria-hidden="true" />源码
        </button>
        {!sourceMode && config && <button type="button" aria-pressed={settings} onClick={() => setSettings(!settings)}>
          <Settings2 size={15} aria-hidden="true" />视图设置
        </button>}
        <button type="button" title="保存 Base" aria-label="保存 Base" onClick={save}><Save size={15} /></button>
      </div>
    </header>
    {(error || configuration.error || evaluation.error) && <p className={styles.error} role="alert">{error || configuration.error || evaluation.error}</p>}
    {sourceOpened && <div className={styles.sourcePane} hidden={!sourceMode}><BaseSource content={content} onChange={publish} /></div>}
    {!sourceMode && config && view && settings && <BaseViewControls key={`${view.index}:${view.name}`} configuration={config}
      view={view} displayView={displayView ?? view} plugins={plugins} columns={fields} source={content} update={publish} onError={setError} />}
    {!sourceMode && view && layout?.unavailable && <p className={styles.empty} role="status">
      布局「{view.type}」不可用。{needsFallback
        ? <button type="button" onClick={() => setFallback(fallbackId)}>以表格查看</button>
        : '正在以表格查看。'}
    </p>}
    {!sourceMode && displayView && displayBase && result && <>
      <div className={styles.results}>
        {advanced ? <AdvancedBaseLayout
          key={documentId}
          base={displayBase}
          view={displayView}
          result={{ ...result, groups }}
          fetchMapResource={fetchDesktopMapResource}
          renderValue={renderCell}
          renderImage={(entry, property) => <CardCover value={entry.values.get(property)} fit={displayView.imageFit}
            files={bindings.files} allowRemote={!plugins.has(view?.type ?? '')} />}
          onOpen={({ row }) => bindings.openItem(row.id)}
          canMove={({ row }, column) => {
            const file = rowsById.get(row.id);
            return column === 'file.folder' ? Boolean(bindings.moveNote && (file?.editable || file?.item.relativeFilePath && file.item.filePath))
              : Boolean(file?.editable && notePropertyName(column));
          }}
          onMove={async ({ row }, column, value) => {
            if (column === 'file.folder' && typeof value === 'string' && bindings.moveNote) {
              await bindings.moveNote(row.id, baseText(row.file.get('folder')), value);
              return;
            }
            const property = notePropertyName(column);
            if (!property || !rowsById.get(row.id)?.editable) throw new Error('该属性不可编辑');
            await bindings.editProperty({ itemId: row.id, property, original: row.note.get(property), value });
          }}
          onCreate={bindings.createNote && (displayView.groupBy?.property === 'file.folder' || notePropertyName(displayView.groupBy?.property ?? '')) ? (column, value) => {
            const property = column === 'file.folder' ? column : notePropertyName(column);
            if (property) setNewNote({ property, value });
          } : undefined}
          onReorder={(order) => publish(setBaseViewProperty(content, displayView.index, 'groupOrder', order))}
        /> : groups.length === 0 ? <p className={styles.empty}>没有符合筛选条件的文件</p>
          : displayView.type === 'table'
          ? <BaseTable config={displayBase} view={displayView} groups={groups} onSort={sort} cell={renderCell} />
          : groups.map((group, index) => <section key={index} className={styles.cardGroup}>
            {displayView.groupBy && <h2>{propertyText(group.key)}</h2>}
            <div data-type={displayView.type} className={styles.cards}>
              {group.rows.map((entry) => <article key={entry.row.id} className={styles.card}>
                {displayView.type === 'cards' && displayView.image && <CardCover value={entry.values.get(displayView.image)}
                  fit={displayView.imageFit} files={bindings.files} allowRemote={!plugins.has(view?.type ?? '')} />}
                <button type="button" className={styles.fileLink} onClick={() => bindings.openItem(entry.row.id)}>
                  {baseText(layout?.titleProperty ? entry.values.get(layout.titleProperty) : entry.row.file.get('basename'))}
                </button>
                <dl>{displayView.columns.filter((column) => column !== 'file.name' && column !== 'file.basename' && column !== displayView.image
                  && column !== layout?.titleProperty)
                  .map((column) => <React.Fragment key={column}><dt>{baseColumnTitle(displayBase, column)}</dt>
                    <dd>{renderCell(entry, column)}</dd></React.Fragment>)}</dl>
              </article>)}
            </div>
          </section>)}
      </div>
      <footer className={styles.footer}>
        <span>{result.shown === result.matched ? `${result.shown} 个文件` : `${result.shown} / ${result.matched} 个文件`}</span>
        {lastPage > 0 && <div className={styles.controlRow}>
          <button type="button" aria-label="上一页" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}><ChevronLeft size={15} /></button>
          <span>{currentPage + 1} / {lastPage + 1}</span>
          <button type="button" aria-label="下一页" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}><ChevronRight size={15} /></button>
        </div>}
      </footer>
    </>}
    {cell && <BaseCellEditor cell={cell} save={bindings.editProperty} close={() => {
      setCell(null);
      inputRef.current?.focus();
    }} />}
    {newNote && <InputDialog isOpen title="在看板列中新建笔记" placeholder="笔记名称" confirmText="新建"
      onCancel={() => setNewNote(undefined)} onConfirm={(title) => {
        const create = bindings.createNote;
        if (!create) return;
        setNewNote(undefined);
        setError('');
        void create(title, newNote.property, newNote.value).catch((failure: unknown) =>
          setError(failure instanceof Error ? failure.message : '无法新建笔记'));
      }} />}
  </section>;
}
