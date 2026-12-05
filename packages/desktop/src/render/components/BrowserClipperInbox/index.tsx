import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { dailyNoteFileName, localDayKey } from '@code-reader/vault-views/daily-notes';
import { resolveWebClipPath } from '@code-reader/vault-views/web-clip-note';
import { ArrowRight, ClipboardCopy, Inbox, RefreshCw, X } from 'lucide-react';
import type { BrowserClipReceipt, BrowserClipSummary, BrowserClipperStatus } from '../../../shared/browser-clipper';
import { ipcErrorMessage } from '../../lib/utils/ipc-error';
import styles from './BrowserClipperInbox.module.scss';

const receivedAt = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const modeLabel = { article: '正文', selection: '选区', link: '网页链接' };

type Placement = 'top' | 'bottom';
type SaveMethod = 'create' | 'note' | 'daily';
type Destination = { kind: 'note'; documentId: string; placement: Placement } | { kind: 'daily'; day: string; placement: Placement };
interface ClipNote { id: string; title: string; path?: string }
interface ClipFolder { id: string; path: string; relativePath?: string }
interface SuggestedTarget { kind: 'folder' | 'note'; path: string; workspaceId?: string; id?: string }
interface SaveTarget { workspaceId: string; folderId?: string; title: string; requestAI: boolean; destination?: Destination }
const noNotes: readonly ClipNote[] = [];
const unselectedFolder = 'suggested-folder-unresolved';

function resolveTarget(targets: readonly { id: string; path?: string; relativePath?: string }[], desired: string): string | undefined {
  const pathOf = (target: (typeof targets)[number]) => target.relativePath ?? target.path ?? '';
  const path = resolveWebClipPath(targets.map(pathOf), desired);
  if (path === undefined) return undefined;
  const matches = targets.filter((candidate) => pathOf(candidate) === path);
  return matches.length === 1 ? matches[0].id : undefined;
}

interface Props {
  items: readonly BrowserClipSummary[];
  workspace?: { id: string; name: string };
  folders: readonly ClipFolder[];
  notes?: readonly ClipNote[];
  currentFolderId?: string;
  dailyDestination?: (day: string) => string;
  listError?: string;
  close(): void;
  refresh(): void;
  save(clip: BrowserClipReceipt, target: SaveTarget): Promise<void>;
}

export function BrowserClipperInbox({ items, workspace, folders, notes = noNotes, currentFolderId,
  dailyDestination = dailyNoteFileName, listError, close, refresh, save }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const statusRequest = useRef(0);
  const [status, setStatus] = useState<BrowserClipperStatus>();
  const [selected, setClip] = useState<BrowserClipReceipt>();
  const [folderId, setFolderId] = useState('');
  const [method, setMethod] = useState<SaveMethod>('create');
  const [noteQuery, setNoteQuery] = useState('');
  const [noteTarget, setNoteTarget] = useState<{ workspaceId: string; documentId: string }>();
  const [suggestedTarget, setSuggestedTarget] = useState<SuggestedTarget>();
  const [placement, setPlacement] = useState<Placement>('bottom');
  const [dailyDay, setDailyDay] = useState<string>();
  const [title, setTitle] = useState('');
  const [requestAI, setRequestAI] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pairVisible, setPairVisible] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const clip = selected && items.some(({ id }) => selected.id === id) ? selected : undefined;
  const missingFolder = Boolean(folderId && !folders.some(({ id }) => id === folderId));
  const unresolvedSuggestion = useMemo(() => {
    if (!suggestedTarget) return undefined;
    const { kind, id, path, workspaceId } = suggestedTarget;
    if (!id || workspaceId !== workspace?.id || resolveTarget(kind === 'folder' ? folders : notes, path) !== id) return suggestedTarget;
    return undefined;
  }, [folders, notes, suggestedTarget, workspace?.id]);
  const invalidFolder = unresolvedSuggestion?.kind === 'folder';
  const invalidNote = unresolvedSuggestion?.kind === 'note';
  const filteredNotes = useMemo(() => {
    const query = noteQuery.trim().normalize().toLowerCase();
    return query ? notes.filter(({ title: noteTitle, path }) =>
      noteTitle.normalize().toLowerCase().includes(query) || path?.normalize().toLowerCase().includes(query)) : notes;
  }, [notes, noteQuery]);
  const selectedNote = !invalidNote && noteTarget && noteTarget.workspaceId === workspace?.id
    ? filteredNotes.find(({ id }) => id === noteTarget.documentId) : undefined;
  const dailyTarget = useMemo(() => {
    if (method !== 'daily' || !dailyDay) return {};
    try { return { path: dailyDestination(dailyDay) }; }
    catch (failure) { return { error: ipcErrorMessage(failure) }; }
  }, [dailyDay, dailyDestination, method]);
  const destination: Destination | undefined = method === 'note' && selectedNote
    ? { kind: 'note', documentId: selectedNote.id, placement }
    : method === 'daily' && dailyDay && dailyTarget.path ? { kind: 'daily', day: dailyDay, placement } : undefined;
  const canSave = Boolean(workspace && !busy && title.trim() && (method === 'create' ? !missingFolder && !invalidFolder : destination));

  useLayoutEffect(() => {
    const current = dialog.current;
    current?.showModal();
    return () => current?.close();
  }, []);

  const refreshStatus = useCallback(() => {
    const request = ++statusRequest.current;
    void window.electron.browserClipper.status().then((value) => {
      if (statusRequest.current === request) setStatus(value);
    }, (failure: unknown) => { if (statusRequest.current === request) setError(ipcErrorMessage(failure)); });
  }, []);

  useEffect(() => {
    refreshStatus();
    const unsubscribe = window.electron.browserClipper.onChanged(refreshStatus);
    return () => { statusRequest.current += 1; unsubscribe(); };
  }, [refreshStatus]);

  async function perform(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try { await action(); }
    catch (failure) { setError(ipcErrorMessage(failure)); }
    finally { setBusy(false); }
  }

  function select(item: BrowserClipSummary) {
    void perform(async () => {
      const source = await window.electron.browserClipper.read(item.id);
      if (!source) { refresh(); throw new Error('此剪藏已在其他窗口处理'); }
      setClip(source);
      setTitle(source.title);
      const suggested = source.destination;
      const defaultFolder = folders.some(({ id }) => currentFolderId === id) ? currentFolderId ?? '' : '';
      setFolderId(suggested?.kind === 'new' ? '' : defaultFolder);
      setMethod(suggested?.kind === 'note' ? 'note' : suggested?.kind === 'daily' ? 'daily' : 'create');
      setNoteQuery('');
      setNoteTarget(undefined);
      setSuggestedTarget(undefined);
      setPlacement(suggested && suggested.kind !== 'new' ? suggested.placement : 'bottom');
      setDailyDay(suggested?.kind === 'daily' ? localDayKey(new Date()) : undefined);
      setRequestAI(false);
      setDiscarding(false);
      if (suggested?.kind === 'new' && suggested.directory) {
        const id = resolveTarget(folders, suggested.directory);
        setFolderId(id ?? '');
        setSuggestedTarget({ kind: 'folder', path: suggested.directory, id, workspaceId: workspace?.id });
      } else if (suggested?.kind === 'note') {
        const id = resolveTarget(notes, suggested.path);
        if (id && workspace) setNoteTarget({ workspaceId: workspace.id, documentId: id });
        setSuggestedTarget({ kind: 'note', path: suggested.path, id, workspaceId: workspace?.id });
      }
    });
  }

  function changeMethod(next: SaveMethod) {
    // 同一条剪藏首次选定日记时固定本地日期，确保失败重试不会跨日。
    if (next === 'daily' && !dailyDay) setDailyDay(localDayKey(new Date()));
    setMethod(next);
  }

  function store(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!clip || !workspace || !canSave || discarding) return;
    const target = { workspaceId: workspace.id, title };
    void perform(() => save(clip, destination ? { ...target, destination, requestAI: false }
      : { ...target, ...(folderId ? { folderId } : {}), requestAI }));
  }

  function discard() {
    if (!clip) return;
    void perform(async () => {
      await window.electron.browserClipper.remove(clip.id, clip.receipt);
      setClip(undefined);
      setDiscarding(false);
      refresh();
    });
  }

  const pairingCode = status?.pairingCode;
  return <dialog ref={dialog} className={styles.dialog} aria-labelledby="browser-clipper-title" onCancel={(event) => {
    event.preventDefault();
    if (!busy) close();
  }}>
    <header className={styles.header}>
      <h2 id="browser-clipper-title">网页剪藏</h2>
      <div className={styles.actions}>
        <button type="button" className={styles.icon} onClick={() => { refresh(); refreshStatus(); }} disabled={busy} aria-label="刷新剪藏收件箱"><RefreshCw size={16} /></button>
        <button type="button" className={styles.icon} onClick={close} disabled={busy} aria-label="关闭网页剪藏"><X size={20} /></button>
      </div>
    </header>
    <div className={styles.content}>
      <details className={styles.pairing} open={!status?.listening || items.length === 0 ? true : undefined}>
        <summary>浏览器连接 <span>{status?.listening ? '可以接收' : '未开启'}</span></summary>
        <div className={styles.settingBody}>
          {status?.error && <p className={styles.error} role="alert">{status.error}</p>}
          {status && !status.enabled && <>
            <p>启用后，在 Code Reader 浏览器扩展中填写配对码。</p>
            <button type="button" className={styles.primary} disabled={busy} onClick={() => void perform(async () => {
              setStatus(await window.electron.browserClipper.setEnabled(true));
            })}>启用浏览器接收</button>
          </>}
          {status?.enabled && <div className={styles.actions}>
            {pairingCode && <>
              <button type="button" className={styles.control} disabled={busy} onClick={() => void perform(async () => {
                await navigator.clipboard.writeText(pairingCode);
                setNotice('配对码已复制');
              })}><ClipboardCopy size={15} />复制配对码</button>
              <button type="button" className={styles.control} disabled={busy} aria-pressed={pairVisible}
                onClick={() => setPairVisible(!pairVisible)}>{pairVisible ? '隐藏配对码' : '显示配对码'}</button>
            </>}
            <button type="button" className={styles.control} disabled={busy} onClick={() => void perform(async () => {
              setStatus(await window.electron.browserClipper.resetPairing());
              setPairVisible(false);
              setNotice('请使用新配对码重新连接浏览器');
            })}>重置配对码</button>
            <button type="button" className={styles.control} disabled={busy} onClick={() => void perform(async () => {
              setStatus(await window.electron.browserClipper.setEnabled(false));
              setPairVisible(false);
            })}>停用接收</button>
          </div>}
          {pairVisible && pairingCode && <input className={styles.pairCode} aria-label="配对码" readOnly value={pairingCode}
            onFocus={(event) => event.currentTarget.select()} />}
        </div>
      </details>
      <div className={styles.workspace}>{workspace ? `保存到「${workspace.name}」` : '正在读取当前知识库'}</div>
      <div className={styles.inbox}>
        <section aria-label="待处理的剪藏">
          <h3><Inbox size={16} />收件箱</h3>
          {items.length > 0 ? <ul className={styles.items}>{items.map((item) => <li key={item.id}>
            <button type="button" className={styles.item} aria-label={item.title} aria-pressed={clip?.id === item.id} disabled={busy}
              onClick={() => select(item)}>
              <strong>{item.title}</strong><ArrowRight size={14} />
              <span>{modeLabel[item.mode]} · {receivedAt.format(item.capturedAt)}</span>
            </button>
          </li>)}</ul> : <p className={styles.empty}>{listError ? '暂时无法读取收件箱' : '收件箱为空'}</p>}
        </section>
        {clip && <form className={styles.review} onSubmit={store}>
          <div className={styles.source}>{clip.url}</div>
          {clip.markdown && <pre className={styles.preview} aria-label="剪藏正文">{clip.markdown}</pre>}
          {discarding ? <>
            <p>丢弃这条剪藏？</p>
            <div className={styles.actions}>
              <button type="button" className={styles.control} disabled={busy} onClick={() => setDiscarding(false)}>取消</button>
              <button type="button" className={styles.danger} disabled={busy} onClick={discard}>确认丢弃</button>
            </div>
          </> : <>
            <label>{method === 'create' ? '笔记标题' : '剪藏标题'}<input value={title} disabled={busy} maxLength={512}
              onChange={(event) => setTitle(event.currentTarget.value)} /></label>
            <label>保存方式<select value={method} disabled={busy} onChange={(event) => changeMethod(event.currentTarget.value as SaveMethod)}>
              <option value="create">新建笔记</option>
              <option value="note">添加到已有笔记</option>
              <option value="daily">添加到今日日记</option>
            </select></label>
            {method === 'create' && <>
              <label>保存位置<select value={invalidFolder ? unselectedFolder : folderId} disabled={busy} aria-invalid={invalidFolder || undefined}
                onChange={(event) => {
                  setFolderId(event.currentTarget.value);
                  if (suggestedTarget?.kind === 'folder') setSuggestedTarget(undefined);
                }}>
                {invalidFolder ? <option value={unselectedFolder} disabled>请选择保存位置</option>
                  : missingFolder && <option value={folderId} disabled>原文件夹已移除，请重新选择</option>}
                <option value="">知识库根目录</option>
                {folders.map(({ id, path }) => <option key={id} value={id}>{path}</option>)}
              </select></label>
              {invalidFolder && <p className={styles.error} role="alert">无法唯一匹配建议的文件夹「{unresolvedSuggestion.path}」，请选择保存位置。</p>}
              <label className={styles.checkbox}><input type="checkbox" checked={requestAI} disabled={busy}
                onChange={(event) => setRequestAI(event.currentTarget.checked)} />按当前 AI 设置处理</label>
            </>}
            {method === 'note' && <>
              <label>搜索笔记<input type="search" value={noteQuery} disabled={busy} placeholder="输入笔记标题或路径"
                onChange={(event) => { setNoteQuery(event.currentTarget.value); setNoteTarget(undefined); }} /></label>
              <label>目标笔记<select value={selectedNote?.id ?? ''} disabled={busy || !workspace || filteredNotes.length === 0} aria-invalid={invalidNote || undefined}
                onChange={(event) => {
                  const documentId = event.currentTarget.value;
                  setNoteTarget(workspace && documentId ? { workspaceId: workspace.id, documentId } : undefined);
                  if (documentId && suggestedTarget?.kind === 'note') setSuggestedTarget(undefined);
                }}>
                <option value="">{filteredNotes.length ? '选择一篇 Markdown 笔记' : notes.length ? '没有匹配的笔记' : '没有可写入的 Markdown 笔记'}</option>
                {filteredNotes.map(({ id, title: noteTitle, path }) => <option key={id} value={id}>
                  {path ? `${noteTitle} · ${path}` : noteTitle}
                </option>)}
              </select></label>
              {invalidNote && <p className={styles.error} role="alert">无法唯一匹配建议的笔记「{unresolvedSuggestion.path}」，请重新选择。</p>}
            </>}
            {method === 'daily' && <>
              <label>日记日期<output className={styles.destinationDate}>{dailyDay}</output></label>
              {dailyTarget.path && <label>日记路径<output className={styles.destinationDate}>{dailyTarget.path}</output></label>}
              {dailyTarget.error && <p className={styles.error} role="alert">{dailyTarget.error}</p>}
            </>}
            {method !== 'create' && <label>写入位置<select value={placement} disabled={busy}
              onChange={(event) => setPlacement(event.currentTarget.value as Placement)}>
              <option value="top">文首</option>
              <option value="bottom">文末</option>
            </select></label>}
            <div className={styles.actions}>
              <button type="button" className={styles.control} disabled={busy} onClick={() => setDiscarding(true)}>丢弃</button>
              <button type="submit" className={styles.primary} disabled={!canSave}>保存到知识库</button>
            </div>
          </>}
        </form>}
      </div>
      {(error || listError) && <p className={styles.error} role="alert">{error || listError}</p>}
      {notice && <p className={styles.notice} role="status">{notice}</p>}
    </div>
  </dialog>;
}
