import React, { useEffect, useRef, useState, type FormEvent } from 'react';
import { APP_MODE_CONFIGS } from '../../types/app-modes';
import {
  layoutNameKey, normalizeLayoutName, readWorkspaceLayouts, updateWorkspaceLayouts, workspaceLayoutKey,
  type WorkspaceLayout, type WorkspaceLayoutSnapshot,
} from '../../lib/layout/workspace-layouts';
import styles from './WorkspaceLayouts.module.scss';

interface WorkspaceLayoutsProps {
  scope: string;
  ready: boolean;
  capture(): WorkspaceLayoutSnapshot;
  restore(snapshot: WorkspaceLayoutSnapshot): Promise<void>;
  close(): void;
}

export function WorkspaceLayouts({ scope, ready, capture, restore, close }: WorkspaceLayoutsProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const working = useRef(false);
  const [entries, setEntries] = useState(() => readWorkspaceLayouts(scope));
  const [name, setName] = useState('');
  const [renaming, setRenaming] = useState<WorkspaceLayout>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const existing = entries.find((entry) => layoutNameKey(entry.name) === layoutNameKey(name));

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    function sync(event: StorageEvent) {
      if (event.key === workspaceLayoutKey(scope) || event.key === null) setEntries(readWorkspaceLayouts(scope));
    }
    window.addEventListener('storage', sync);
    return () => { modal?.close(); window.removeEventListener('storage', sync); };
  }, [scope]);

  function change(operation: (layouts: WorkspaceLayout[]) => WorkspaceLayout[], success: string) {
    setError('');
    setMessage('');
    try {
      setEntries(updateWorkspaceLayouts(scope, operation));
      setName('');
      setRenaming(undefined);
      setMessage(success);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法保存布局'); }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!ready && !renaming) return;
    change((stored) => {
      const clean = normalizeLayoutName(name);
      const prior = stored.find((entry) => layoutNameKey(entry.name) === layoutNameKey(clean));
      if (renaming) {
        if (prior && prior.id !== renaming.id) throw new Error('已存在同名布局');
        if (!stored.some(({ id }) => id === renaming.id)) throw new Error('此布局已移除');
        return stored.map((entry) => entry.id === renaming.id ? { ...entry, name: clean } : entry);
      }
      const snapshot = capture();
      if (prior) return stored.map((entry) => entry.id === prior.id ? { ...entry, name: clean, snapshot } : entry);
      const id = crypto.randomUUID();
      return [...stored, { id, name: clean, snapshot }];
    }, renaming ? '已重命名布局' : '已保存布局');
  }

  async function load(entry: WorkspaceLayout) {
    if (!ready || working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try { await restore(entry.snapshot); close(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : '无法加载布局'); }
    finally { working.current = false; setBusy(false); }
  }

  return <dialog className={styles.dialog} aria-label="工作区布局" ref={dialog} onCancel={(event) => {
    event.preventDefault();
    if (!working.current) close();
  }}>
    <section>
      <header><h2>工作区布局</h2><button type="button" onClick={close} disabled={busy}>关闭</button></header>
      <form onSubmit={save}>
        <label>布局名称<input aria-label="布局名称" type="text" required maxLength={80} value={name} disabled={busy}
          placeholder="例如 论文校对" onChange={(event) => setName(event.target.value)} /></label>
        <button type="submit" disabled={busy || (!ready && !renaming)}>
          {renaming ? '保存新名称' : existing ? '更新同名布局' : '保存当前布局'}
        </button>
        {renaming && <button type="button" disabled={busy} onClick={() => { setRenaming(undefined); setName(''); }}>取消改名</button>}
      </form>
      {error && <p role="alert">{error}</p>}
      {(busy || message || !ready) && <p role="status">{busy ? '正在保存当前编辑并切换…' : !ready ? '正在加载知识库…' : message}</p>}
      {!entries.length && <p className={styles.empty}>暂无保存的布局</p>}
      <ul>{entries.map((entry) => {
        const { navigation, editor } = entry.snapshot;
        return <li key={entry.id}>
          <div><strong>{entry.name}</strong>
            <span>{APP_MODE_CONFIGS[navigation.mode].nameCN}{navigation.mode === 'writing' && ` · ${editor.panes.length} 栏`}</span></div>
          <button type="button" aria-label={`加载 ${entry.name}`} disabled={busy || !ready} onClick={() => void load(entry)}>加载</button>
          <button type="button" aria-label={`改名 ${entry.name}`} disabled={busy} onClick={() => {
            setRenaming(entry);
            setName(entry.name);
          }}>改名</button>
          <button type="button" aria-label={`删除 ${entry.name}`} disabled={busy}
            onClick={() => change((stored) => stored.filter(({ id }) => id !== entry.id), '已删除布局')}>删除</button>
        </li>;
      })}</ul>
    </section>
  </dialog>;
}
