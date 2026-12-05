import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Code2, Download, Pencil, Plus, RefreshCw, Settings2, Table2 } from 'lucide-react';
import { BaseLinkedValue, hasBaseLink } from '@code-reader/vault-views/base-layouts';
import {
  addBaseViewFilter, baseColumnTitle, baseCsvFileName, baseFileLookup, baseResultCsv, downloadBaseCsv, evaluateBaseView,
  notePropertyName, parseBase, setBaseViewProperty, withBaseLayout,
  type BaseResultRow,
} from '@code-reader/vault-views/base-query';
import { SourceEditor } from '../SourceEditor';
import { mobileShell, mobileVault, type VaultEntry } from '../native-vault';
import { mobileSyncFiles } from '../sync/mobile-files';
import { VaultPathOccupied } from '@code-reader/vault-sync/protocol';
import { fileName, folderName } from '../vault-paths';
import { BasePropertyEditor, type BaseCell } from './BasePropertyEditor';
import { BaseResults, isAdvancedBaseLayout, isMobileBaseLayout, propertyText, windowBaseGroups } from './BaseResults';
import { BaseViewSettings } from './BaseViewSettings';
import { editBaseNote, type BaseCardSeed, type BaseNoteEdit } from './base-note-write';
import { baseLinkResolver, isBaseTitleColumn } from './base-vault-rows';
import { invalidateBaseNote, useBaseRows } from './use-base-rows';
import { LocalBaseLayoutChooser, useLocalBaseLayout } from './local-base-layout';
import styles from './MobileBase.module.scss';

interface Props {
  source: string;
  path: string;
  folderId: string;
  files: readonly VaultEntry[];
  anchor?: string | null;
  onChange: (source: string) => void;
  onOpen: (path: string, anchor?: string | null) => void;
  onSaved: (path: string, size: number) => void;
  onSave: () => void;
  onNoteEdit?: (edit: BaseNoteEdit) => Promise<void>;
  onMoveFile?: (path: string, directory: string) => Promise<void>;
  onCreateCard?: (seed: BaseCardSeed) => void;
}

const pageSize = 40;
const fileFields = ['name', 'basename', 'ext', 'folder', 'path', 'tags', 'ctime', 'mtime', 'size', 'links', 'embeds', 'backlinks'];
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export default function MobileBase({
  source, path, folderId, files, anchor, onChange, onOpen, onSaved, onSave, onNoteEdit, onMoveFile, onCreateCard,
}: Props) {
  const [viewIndex, setViewIndex] = useState(0);
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState('');
  const [sourceMode, setSourceMode] = useState(false);
  const [settings, setSettings] = useState(false);
  const [error, setError] = useState('');
  const [cell, setCell] = useState<BaseCell | null>(null);
  const cellTrigger = useRef<HTMLElement | null>(null);
  const shownAnchor = useRef<string>();
  const results = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const scope = useRef({ folderId, path });
  scope.current = { folderId, path };
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const parsed = useMemo(() => {
    try { return { base: parseBase(source), error: '' }; }
    catch (failure) { return { base: undefined, error: message(failure) }; }
  }, [source]);
  const base = parsed.base;
  const configuredView = base?.views[viewIndex] ?? base?.views[0];
  const localLayout = useLocalBaseLayout(folderId, configuredView);
  const view = localLayout.view;
  const { rows, loaded, total, failed, refresh } = useBaseRows(folderId, files, !sourceMode);
  const rowsByPath = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const resolveFile = useMemo(() => baseFileLookup(rows), [rows]);
  const resolve = useMemo(() => baseLinkResolver(files.map((entry) => entry.path)), [files]);
  const loading = !sourceMode && loaded < total;

  useEffect(() => {
    if (!anchor) { shownAnchor.current = undefined; return; }
    const key = JSON.stringify([folderId, path, anchor]);
    if (!base || shownAnchor.current === key) return;
    const target = base.views.find((candidate) => candidate.name === anchor);
    if (target) {
      shownAnchor.current = key;
      setViewIndex(target.index);
      setPage(0);
      setSearch('');
      setExported('');
      setSourceMode(false);
    }
  }, [anchor, base, folderId, path]);

  const evaluation = useMemo(() => {
    if (!base || !view || sourceMode) return { result: undefined, error: '' };
    try { return { result: evaluateBaseView(withBaseLayout(base, view), view.index, rows, rowsByPath.get(path), search), error: '' }; }
    catch (failure) { return { result: undefined, error: message(failure) }; }
  }, [base, path, rows, rowsByPath, search, sourceMode, view]);

  const fields = useMemo(() => {
    const choices = new Set(fileFields.map((field) => 'file.' + field));
    for (const formula of base?.formulaNames ?? []) choices.add('formula.' + formula);
    for (const row of rows) for (const property of row.note.keys()) choices.add('note.' + property);
    for (const column of view?.columns ?? []) choices.add(column);
    for (const item of view?.sort ?? []) choices.add(item.property);
    for (const column of view?.summaries.keys() ?? []) choices.add(column);
    if (view?.groupBy) choices.add(view.groupBy.property);
    if (view?.image) choices.add(view.image);
    return [...choices];
  }, [base, rows, view]);

  function change(action: () => string): boolean {
    try {
      onChange(action());
      setError('');
      setPage(0);
      setExported('');
      return true;
    } catch (failure) {
      setError(message(failure));
      return false;
    }
  }

  function setViewProperty(key: string, value: unknown) {
    if (view) change(() => setBaseViewProperty(source, view.index, key, value));
  }

  function sort(column: string) {
    const first = view?.sort.find(({ property }) => property === column);
    setViewProperty('sort', [{ property: column, direction: first?.direction === 'ASC' ? 'DESC' : 'ASC' }]);
  }

  function renderCell(result: BaseResultRow, column: string) {
    const value = result.values.get(column);
    const linked = hasBaseLink(value);
    const row = rowsByPath.get(result.row.id);
    const content = linked ? <BaseLinkedValue value={value} open={(link) => {
      const target = resolveFile(link, result.row);
      if (!target) return undefined;
      const anchor = link.target.indexOf('#');
      return () => onOpen(target.id, anchor < 0 ? undefined : link.target.slice(anchor + 1));
    }} external={mobileShell ? (url) => void mobileVault.openExternal({ url }).catch((failure: unknown) => setError(message(failure))) : undefined} />
      : propertyText(value);
    if (!row || !base) return content;
    if (isBaseTitleColumn(column)) {
      return <button type="button" className={styles.rowTitle} onClick={() => onOpen(row.id)}>{propertyText(value)}</button>;
    }
    const property = notePropertyName(column);
    if (!row.editable || !property) return content;
    const label = baseColumnTitle(base, column);
    const edit = <button type="button" className={linked ? styles.editLink : styles.cell} aria-label={`编辑${label} · ${fileName(row.id)}`} onClick={(event) => {
      cellTrigger.current = event.currentTarget;
      setCell({ path: row.id, property, label, present: row.note.has(property), original: row.note.get(property) });
    }}>{linked ? <Pencil size={14} aria-hidden="true" /> : content}</button>;
    return linked ? <span className={styles.linkedProperty}>{content}{edit}</span> : edit;
  }

  async function editProperty(edit: BaseNoteEdit) {
    const size = await editBaseNote(mobileVault, edit);
    if (size === null) return;
    invalidateBaseNote(folderId, edit.path);
    if (mounted.current && scope.current.folderId === folderId && scope.current.path === path) onSaved(edit.path, size);
  }

  async function saveProperty(value: unknown) {
    if (!cell) return;
    const edit = { ...cell, folderId, value };
    if (view && isAdvancedBaseLayout(view.type) && onNoteEdit) await onNoteEdit(edit);
    else await editProperty(edit);
  }

  function turn(next: number) {
    setPage(next);
    results.current?.scrollTo({ top: 0 });
  }

  async function exportCsv() {
    if (!base || !view || !evaluation.result || loading || exporting) return;
    setExporting(true);
    setExported('');
    setError('');
    const current = () => mounted.current && scope.current.folderId === folderId && scope.current.path === path;
    try {
      const name = baseCsvFileName(view);
      const csv = baseResultCsv(base, view, evaluation.result);
      if (!mobileShell) { downloadBaseCsv(name, csv); return; }
      const directory = folderName(path);
      const io = mobileSyncFiles(folderId, 'vault');
      const bytes = new TextEncoder().encode(csv);
      for (let copy = 1; copy <= 100; copy++) {
        const candidate = copy === 1 ? name : `${name.slice(0, -4)} (${copy}).csv`;
        const destination = directory ? `${directory}/${candidate}` : candidate;
        try {
          await io.write(destination, (write) => write(bytes, 0), null);
          if (current()) setExported(`已导出到知识库 · ${destination}`);
          return;
        } catch (failure) {
          if (!(failure instanceof VaultPathOccupied)) throw failure;
        }
      }
      throw new Error('同名 CSV 文件过多，请清理后重试');
    } catch (failure) {
      if (current()) setError(message(failure));
    } finally {
      if (mounted.current) setExporting(false);
    }
  }

  const result = evaluation.result;
  const advanced = view && isAdvancedBaseLayout(view.type);
  const lastPage = advanced ? 0 : Math.max(0, Math.ceil((result?.shown ?? 0) / pageSize) - 1);
  const currentPage = Math.min(page, lastPage);
  const displayed = result && (advanced ? result : { ...result, groups: windowBaseGroups(result.groups, currentPage * pageSize, pageSize) });
  const displayedError = error || parsed.error || evaluation.error;
  return <section className={styles.base} aria-label="Base 属性视图">
    <header className={styles.toolbar}>
      <div className={styles.controls}>
        <button type="button" aria-pressed={!sourceMode} onClick={() => setSourceMode(false)}><Table2 size={16} />视图</button>
        <button type="button" aria-pressed={sourceMode} onClick={() => setSourceMode(true)}><Code2 size={16} />YAML 源码</button>
        {!sourceMode && base && <button type="button" className={styles.icon} aria-label="视图设置" aria-pressed={settings}
          onClick={() => setSettings(!settings)}><Settings2 size={18} /></button>}
        {!sourceMode && <button type="button" className={styles.icon} aria-label="刷新 Base" onClick={refresh}><RefreshCw size={16} /></button>}
      </div>
      {!sourceMode && base && view && <div className={styles.controls}>
        <select className={styles.viewPicker} aria-label="切换 Base 视图" value={view.index} onChange={(event) => {
          setViewIndex(Number(event.currentTarget.value));
          setError('');
          setSearch('');
          setExported('');
          turn(0);
        }}>
          {base.views.map((candidate) => <option key={candidate.index} value={candidate.index}>{candidate.name}</option>)}
        </select>
        <button type="button" className={styles.icon} aria-label="添加视图" onClick={() => {
          const index = base.views.length;
          if (change(() => setBaseViewProperty(source, index, null, { type: 'table', name: `视图 ${index + 1}`, order: ['file.name'] }))) setViewIndex(index);
        }}><Plus size={18} /></button>
      </div>}
      {!sourceMode && evaluation.result && <div className={styles.controls}>
        <input className={styles.search} type="search" aria-label="搜索当前视图" placeholder="搜索当前视图" value={search} onChange={(event) => {
          setSearch(event.currentTarget.value);
          setExported('');
          turn(0);
        }} />
        <button type="button" disabled={loading || exporting} onClick={() => void exportCsv()}><Download size={16} aria-hidden="true" />
          {exporting ? '正在导出…' : '导出 CSV'}
        </button>
      </div>}
    </header>
    {!sourceMode && localLayout.customType && <LocalBaseLayoutChooser key={localLayout.customType} type={localLayout.customType}
      value={localLayout.alias} set={(value) => { localLayout.set(value); turn(0); }} />}
    {displayedError && <p className={styles.error} role="alert">{displayedError}</p>}
    {exported && !sourceMode && <p className={styles.status} role="status">{exported}</p>}
    {sourceMode ? <div className={styles.source}>
      <SourceEditor source={source} markdownMode={false} active onEdit={(next) => {
        setError('');
        onChange(next);
      }} onSave={onSave} />
    </div> : <>
      {base && view && settings && <BaseViewSettings key={view.index} base={base} view={view} configuredType={configuredView?.type}
        fields={fields} set={setViewProperty}
        filter={(expression) => change(() => addBaseViewFilter(source, view.index, expression))} />}
      {base && view && result && displayed && <>
        <div className={styles.status} role="status">
          {loading ? `正在读取笔记 ${loaded}/${total}` : `${result.shown} 个文件${result.matched === result.shown ? '' : `（匹配 ${result.matched} 个）`}`}
          {!loading && failed > 0 && ` · ${failed} 篇笔记无法读取`}
        </div>
        <div ref={results} className={styles.results}>
          {(advanced || displayed.groups.length > 0 || !isMobileBaseLayout(view.type)) &&
            <BaseResults base={base} view={view} result={displayed} folderId={folderId} open={onOpen}
              cell={renderCell} sort={sort} resolve={resolve} onEdit={onNoteEdit ?? editProperty} onMoveFile={onMoveFile}
              onCreateCard={onCreateCard} onReorder={(order) => setViewProperty('groupOrder', order)} />}
          {!advanced && !displayed.groups.length && !loading && <p className={styles.empty}>没有符合筛选条件的文件</p>}
        </div>
        {lastPage > 0 && <footer className={styles.pagination} aria-label="Base 分页">
          <button type="button" className={styles.icon} aria-label="上一页" disabled={currentPage === 0} onClick={() => turn(currentPage - 1)}><ChevronLeft size={18} /></button>
          <span>{currentPage + 1} / {lastPage + 1}</span>
          <button type="button" className={styles.icon} aria-label="下一页" disabled={currentPage === lastPage} onClick={() => turn(currentPage + 1)}><ChevronRight size={18} /></button>
        </footer>}
      </>}
    </>}
    {cell && <BasePropertyEditor cell={cell} save={saveProperty} close={() => {
      setCell(null);
      cellTrigger.current?.focus();
    }} />}
  </section>;
}
