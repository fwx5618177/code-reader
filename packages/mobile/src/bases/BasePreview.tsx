import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Table2 } from 'lucide-react';
import { baseColumnTitle, evaluateBaseView, parseBase, withBaseLayout, type BaseResultRow } from '@code-reader/vault-views/base-query';
import { mobileVault, type VaultEntry } from '../native-vault';
import { fileName } from '../vault-paths';
import { BaseResults, isAdvancedBaseLayout, isMobileBaseLayout, propertyText, windowBaseGroups } from './BaseResults';
import type { BaseNoteEdit } from './base-note-write';
import { baseLinkResolver, isBaseTitleColumn } from './base-vault-rows';
import { useBaseRows } from './use-base-rows';
import { LocalBaseLayoutChooser, useLocalBaseLayout } from './local-base-layout';
import styles from './MobileBase.module.scss';

interface Props {
  folderId: string;
  path: string;
  files: readonly VaultEntry[];
  anchor?: string | null;
  origin?: string;
  label?: string;
  source?: string;
  onOpen?: () => void;
  onOpenRow?: (path: string) => void;
  onNoteEdit?: (edit: BaseNoteEdit) => Promise<void>;
  onMoveFile?: (path: string, directory: string) => Promise<void>;
}

export default function BasePreview({ folderId, path, files, anchor, origin, label, source, onOpen, onOpenRow, onNoteEdit, onMoveFile }: Props) {
  const host = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  const [selectedView, setSelectedView] = useState<number>();
  const [read, setRead] = useState<{ key: string; source?: string; error?: string }>();
  const entry = source === undefined ? files.find((candidate) => candidate.path === path) : undefined;
  const key = JSON.stringify([folderId, path, entry?.modified, entry?.size]);
  useEffect(() => {
    if (visible) return;
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    }, { rootMargin: '160px' });
    if (host.current) observer.observe(host.current);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible || source !== undefined) return;
    let active = true;
    void mobileVault.read({ folderId, path }).then(
      ({ content }) => { if (active) setRead({ key, source: content }); },
      (failure: unknown) => { if (active) setRead({ key, error: failure instanceof Error ? failure.message : String(failure) }); },
    );
    return () => { active = false; };
  }, [folderId, key, path, source, visible]);

  const current = source === undefined && read?.key === key ? read : undefined;
  const content = source ?? current?.source;
  const { rows, loaded, total } = useBaseRows(folderId, files, visible && content !== undefined);
  const resolve = useMemo(() => baseLinkResolver(files.map((entry) => entry.path)), [files]);
  const parsed = useMemo(() => {
    if (!visible || content === undefined) return undefined;
    try { return { base: parseBase(content) }; }
    catch (failure) { return { error: failure instanceof Error ? failure.message : String(failure) }; }
  }, [content, visible]);
  const base = parsed?.base;
  const configuredView = (source === undefined ? undefined : base?.views.find(({ index }) => index === selectedView))
    ?? base?.views.find(({ name }) => name === anchor) ?? base?.views[0];
  const localLayout = useLocalBaseLayout(folderId, configuredView);
  const view = localLayout.view;
  const preview = useMemo(() => {
    if (!base || !view) return undefined;
    try {
      const context = rows.find((row) => row.id === (origin ?? path));
      const found = evaluateBaseView(withBaseLayout(base, view), view.index, rows, context);
      const columns = view.columns.filter((column) => !isBaseTitleColumn(column)).slice(0, 3)
        .map((column) => ({ column, label: baseColumnTitle(base, column) }));
      const groups = windowBaseGroups(found.groups, 0, 5);
      return { columns, total: found.shown, groups, found, error: '' };
    } catch (failure) {
      return { error: failure instanceof Error ? failure.message : String(failure) };
    }
  }, [base, origin, path, rows, view]);

  function renderCell(row: BaseResultRow, column: string) {
    const value = propertyText(row.values.get(column));
    return onOpenRow && isBaseTitleColumn(column)
      ? <button type="button" className={styles.rowTitle} onClick={() => onOpenRow(row.row.id)}>{value}</button>
      : value;
  }

  const title = view?.name ?? anchor;
  const displayName = label || (source === undefined ? fileName(path) : '内联 Base');
  const error = current?.error || parsed?.error || preview?.error;
  const advanced = view && isAdvancedBaseLayout(view.type);
  const fallback = view && !isMobileBaseLayout(view.type);
  const useLayout = source !== undefined || advanced || fallback || !!localLayout.alias;
  const heading = <><Table2 size={17} aria-hidden="true" /><span>{displayName}{title ? ` · ${title}` : ''}</span></>;
  return <section ref={host} className={styles.preview} aria-label={source === undefined ? `Base ${fileName(path)}` : displayName}>
    {onOpen ? <button type="button" className={styles.previewHeader} onClick={onOpen}>
      {heading}<ArrowUpRight size={16} aria-hidden="true" />
    </button> : <div className={styles.previewHeader}>{heading}</div>}
    {source !== undefined && base && base.views.length > 1 && <div className={styles.controls}>
      <select className={styles.viewPicker} aria-label="切换内联 Base 视图" value={view?.index ?? 0}
        onChange={(event) => setSelectedView(Number(event.currentTarget.value))}>
        {base.views.map((candidate) => <option key={candidate.index} value={candidate.index}>{candidate.name}</option>)}
      </select>
    </div>}
    {localLayout.customType && <LocalBaseLayoutChooser key={localLayout.customType} type={localLayout.customType}
      value={localLayout.alias} set={localLayout.set} />}
    {visible && error && <p className={styles.error} role="status">{error}</p>}
    {visible && !error && (content === undefined || loaded < total) && <p className={styles.previewStatus}>正在读取视图</p>}
    {useLayout && base && view && preview?.found && <div className={styles.previewAdvanced} data-layout={view.type}>
      <BaseResults base={base} view={view} result={advanced ? preview.found : { ...preview.found, groups: preview.groups }}
        folderId={folderId} cell={renderCell} open={onOpenRow} resolve={resolve} onEdit={onNoteEdit} onMoveFile={onMoveFile} />
    </div>}
    {!useLayout && preview?.groups?.map((group, index) => <div className={styles.previewGroup} key={index}>
      {view?.groupBy && <strong>{propertyText(group.key)}</strong>}
      <ul>{group.rows.map(({ row, values }) => <li key={row.id}>
        <span>{fileName(row.id)}</span>
        {preview.columns?.length ? <dl className={styles.previewValues}>{preview.columns.map(({ column, label }) => <div key={column}>
          <dt>{label}</dt><dd>{propertyText(values.get(column))}</dd>
        </div>)}</dl> : null}
      </li>)}</ul>
    </div>)}
    {preview?.total !== undefined && loaded === total && <p className={styles.previewStatus}>{preview.total ? `${preview.total} 个文件` : '没有符合筛选条件的文件'}</p>}
  </section>;
}
