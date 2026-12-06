import { useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { findQuickNote, quickNoteFileName, rankQuickNotes, type QuickNoteCandidate } from './quick-notes.js';
import styles from '@code-reader/vault-views/quick-note-switcher.module.scss';

export interface QuickNoteSwitcherProps {
  notes: readonly QuickNoteCandidate[];
  recent: readonly string[];
  folder: string;
  loadingAliases?: boolean;
  onOpen(id: string): boolean | void | Promise<boolean | void>;
  onCreate(filename: string): boolean | void | Promise<boolean | void>;
  onClose(): void;
}

const EMPTY_RECENT: readonly string[] = [];
const RECENT_LIMIT = 60;
const recentKey = (scope: string) => `code-reader:quick-notes:${scope}`;

function readRecent(scope: string): readonly string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(recentKey(scope)) ?? 'null');
    if (Array.isArray(value)) return [...new Set(value.filter((id): id is string => typeof id === 'string'))].slice(0, RECENT_LIMIT);
  } catch { /* 当前设备的缓存不可用时保留会话记录。 */ }
  return EMPTY_RECENT;
}

export function useRecentQuickNotes(scope: string | undefined, openId: string | undefined): readonly string[] {
  const [recent, setRecent] = useState<{ scope: string; notes: readonly string[] }>();
  const memory = useRef<{ scope: string; notes: readonly string[] }>();
  useEffect(() => {
    if (!scope) return;
    const key = recentKey(scope);
    const stored = memory.current?.scope === scope ? memory.current.notes : readRecent(scope);
    const notes = openId ? [openId, ...stored.filter((id) => id !== openId)].slice(0, RECENT_LIMIT) : stored;
    if (openId && stored[0] !== openId) {
      try { localStorage.setItem(key, JSON.stringify(notes)); } catch { /* 仍可在当前会话中查看最近打开。 */ }
    }
    function apply(scope: string, notes: readonly string[]) {
      const snapshot = { scope, notes };
      memory.current = snapshot;
      setRecent(snapshot);
    }
    apply(scope, notes);
    function synchronize(event: StorageEvent) {
      if ((event.key === key || event.key === null) && scope !== undefined) apply(scope, readRecent(scope));
    }
    window.addEventListener('storage', synchronize);
    return () => window.removeEventListener('storage', synchronize);
  }, [scope, openId]);
  return recent?.scope === scope ? recent?.notes ?? EMPTY_RECENT : EMPTY_RECENT;
}

export function QuickNoteSwitcher({ notes, recent, folder, loadingAliases, onOpen, onCreate, onClose }: QuickNoteSwitcherProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const running = useRef(false);
  const listId = useId();
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const search = useDeferredValue(query);
  const results = useMemo(() => rankQuickNotes(notes, search, recent), [notes, search, recent]);
  const delayed = search !== query;
  const active = Math.max(0, results.findIndex(({ note }) => note.id === selection));
  const filename = quickNoteFileName(query);
  const exactInFolder = filename && findQuickNote(notes, folder, filename);
  const canCreate = filename && !exactInFolder;

  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    if (typeof modal.showModal === 'function') modal.showModal();
    else modal.setAttribute('open', '');
    input.current?.focus();
    return () => { if (modal.open && typeof modal.close === 'function') modal.close(); };
  }, []);

  useEffect(() => {
    list.current?.children[active]?.scrollIntoView?.({ block: 'nearest' });
  }, [active, results]);

  async function finish(action: () => boolean | void | Promise<boolean | void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      if (await action() === false) setError('操作未完成。请核对文件或处理未保存的草稿后重试。');
      else onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法打开或创建笔记。');
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  function create() {
    if (exactInFolder) void finish(() => onOpen(exactInFolder.id));
    else if (filename) void finish(() => onCreate(filename));
  }

  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const index = Math.max(0, Math.min(active + (event.key === 'ArrowDown' ? 1 : -1), results.length - 1));
      setSelection(results[index]?.note.id);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (event.shiftKey) create();
      else if (!delayed) {
        const selected = results[active];
        if (selected) void finish(() => onOpen(selected.note.id));
        else if (!loadingAliases) create();
      }
    } else if (event.key === 'Escape' && !running.current) {
      event.preventDefault();
      onClose();
    }
  }

  return <dialog ref={dialog} className={styles.dialog} aria-label="快速切换笔记" onCancel={(event) => {
    event.preventDefault();
    if (!running.current) onClose();
  }}>
    <header className={styles.header}><h2>快速切换笔记</h2><button type="button" disabled={busy} onClick={onClose}>关闭</button></header>
    <input ref={input} className={styles.input} role="combobox" aria-label="文件名、路径或别名" placeholder="文件名、路径或别名"
      spellCheck={false} autoComplete="off" disabled={busy} aria-expanded={results.length > 0} aria-controls={listId}
      aria-activedescendant={results[active] && !delayed ? `${listId}-${active}` : undefined}
      value={query} onKeyDown={keyDown} onChange={(event) => { setSelection(undefined); setQuery(event.target.value); setError(''); }} />
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {results.length === 0 && <p className={styles.empty} role="status">
      {delayed || loadingAliases ? '正在匹配笔记…' : query.trim() ? '没有匹配的笔记' : '还没有 Markdown 笔记。输入名称后按回车即可新建。'}
    </p>}
    <ul id={listId} ref={list} role="listbox" aria-label={query.trim() ? '匹配的笔记' : '最近的笔记'} aria-busy={delayed} className={styles.list}>
      {results.map(({ note, title, matchedAlias }, index) => <li key={note.id} role="option" id={`${listId}-${index}`} aria-selected={index === active}
        aria-disabled={busy || delayed} className={styles.item} onMouseEnter={() => setSelection(note.id)} onClick={() => {
          if (!delayed) void finish(() => onOpen(note.id));
        }}>
        <strong>{title}</strong>
        <span>{matchedAlias ? `${note.path} · ${matchedAlias}` : note.path}</span>
      </li>)}
    </ul>
    {canCreate && <footer className={styles.footer}>
      <button type="button" aria-label={`新建 ${filename}`} disabled={busy} onClick={create}>新建 {filename}</button>
      <span>{folder || '知识库根目录'}</span>
    </footer>}
  </dialog>;
}
