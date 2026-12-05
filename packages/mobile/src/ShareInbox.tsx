import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, FolderOpen, Inbox, RefreshCw, X } from 'lucide-react';
import { localDayKey, type DailyNoteSettings } from '@code-reader/vault-views/daily-notes';
import { parseWebClipDestination, resolveWebClipPath, type WebClipPlacement } from '@code-reader/vault-views/web-clip-note';
import { planDailyFile } from './daily-note-files';
import { mobileShell, mobileVault, type VaultFolder } from './native-vault';
import { VaultDialog } from './organize/VaultDialog';
import { clearSharePlan, importShareCapture, loadSharePlan, shareCaptureTitle, shareClipModeLabel, type ShareCapture, type ShareImportHooks, type ShareImportPlan, type ShareImportTarget } from './share-capture';
import { runVaultOperation } from './vault-operation';
import { formatRecordingDuration } from './recording-time';
import { pathKey } from './vault-paths';
import workspace from './Workspace.module.scss';
import styles from './ShareInbox.module.scss';

const captureDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const errorMessage = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);
const unavailableDirectory = '/';

export function useShareInbox() {
  const [items, setItems] = useState<ShareCapture[]>([]);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const sequence = useRef(0);

  const refresh = useCallback(async () => {
    if (!mobileShell) return;
    const request = ++sequence.current;
    setReading(true);
    setError('');
    try {
      const { items: next } = await mobileVault.shareList();
      if (request === sequence.current) setItems([...next].sort((left, right) => right.createdAt - left.createdAt));
    } catch (failure) {
      if (request === sequence.current) setError(errorMessage(failure));
    } finally {
      if (request === sequence.current) setReading(false);
    }
  }, []);

  useEffect(() => {
    if (!mobileShell) return;
    const resume = () => { if (document.visibilityState !== 'hidden') void refresh(); };
    const registered = mobileVault.addListener('shareInboxChanged', () => { void refresh(); });
    void registered.catch(() => {});
    void refresh();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    return () => {
      sequence.current += 1;
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
      void registered.then((subscription) => subscription.remove()).catch(() => {});
    };
  }, [refresh]);

  const forget = useCallback((id: string) => {
    sequence.current += 1;
    setReading(false);
    setItems((current) => current.filter((item) => item.id !== id));
    void refresh();
  }, [refresh]);

  return { items, reading, error, refresh, forget };
}

export function ShareInboxButton({ count, disabled, open }: { count: number; disabled: boolean; open(): void }) {
  const counter = useId();
  return <button className={`${workspace.secondary} ${styles.entry}`} type="button" aria-label="分享收件箱"
    aria-describedby={count > 0 ? counter : undefined} disabled={disabled} onClick={open}>
    <Inbox size={19} aria-hidden="true" />
    <span>分享收件箱</span>
    {count > 0 && <span className={styles.count} id={counter}>{count} 项</span>}
    <ArrowRight size={15} aria-hidden="true" />
  </button>;
}

interface InboxProps {
  inbox: ReturnType<typeof useShareInbox>;
  folder: VaultFolder | null;
  directories: readonly string[];
  markdownPaths: readonly string[];
  currentDirectory: string;
  dailySettings: DailyNoteSettings;
  initialCaptureId?: string;
  appendTarget?: { path: string; folderId: string; title: string };
  writeHooks: ShareImportHooks;
  loadingFolder: boolean;
  folderError: string;
  close(): void;
  chooseFolder(): Promise<void>;
  imported(path: string): Promise<void>;
}

export function ShareInbox({
  inbox, folder, directories, markdownPaths, currentDirectory, dailySettings, initialCaptureId, appendTarget, writeHooks, loadingFolder, folderError, close, chooseFolder, imported,
}: InboxProps) {
  const [selectedId, setSelectedId] = useState<string>();
  const [title, setTitle] = useState('');
  const [directory, setDirectory] = useState('');
  const [requiresDirectory, setRequiresDirectory] = useState(false);
  const [append, setAppend] = useState(false);
  const [destination, setDestination] = useState<'new' | 'note' | 'diary'>('new');
  const [diaryDay, setDiaryDay] = useState(() => localDayKey(new Date()));
  const [placement, setPlacement] = useState<WebClipPlacement>('bottom');
  const [notePath, setNotePath] = useState('');
  const [noteQuery, setNoteQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [error, setError] = useState('');
  const [destinationError, setDestinationError] = useState('');
  const openedCapture = useRef<string>();
  const saving = useRef(false);
  const selected = inbox.items.find((item) => item.id === selectedId);
  const webClip = selected?.origin === 'web-clipper';
  const clipMode = selected && shareClipModeLabel(selected);
  const selectedTitle = selected?.origin === 'recording' ? '保存录音' : selected?.origin === 'web-clipper' ? '保存网页剪藏' : '保存分享';
  let plan: ShareImportPlan | undefined;
  let planError = '';
  if (selected) {
    try { plan = loadSharePlan(selected.id); }
    catch (failure) { planError = errorMessage(failure); }
  }
  const matchingFolder = folder && (!plan || plan.folderId === folder.id) ? folder : null;
  const canAppend = selected?.origin === 'recording' && appendTarget !== undefined && appendTarget.folderId === matchingFolder?.id;
  const appendTo = plan ? plan.existingNote ? plan.path : undefined : append && canAppend ? appendTarget?.path : undefined;
  const appendAvailable = Boolean(appendTarget);
  const choosingClipTarget = webClip && !plan && Boolean(matchingFolder);
  const resolvedDirectory = directories.includes(directory) || !directory ? directory
    : webClip ? resolveWebClipPath(directories, directory) : undefined;
  const target = plan?.directory ?? resolvedDirectory ?? '';
  const missingDirectory = choosingClipTarget && destination === 'new' && requiresDirectory && resolvedDirectory === undefined;
  const resolvedNote = choosingClipTarget && destination === 'note' && notePath ? resolveWebClipPath(markdownPaths, notePath) : undefined;
  const diary = useMemo(() => {
    if (!choosingClipTarget || destination !== 'diary') return undefined;
    try { return { path: planDailyFile(diaryDay, dailySettings, markdownPaths, directories).path }; }
    catch (failure) { return { error: errorMessage(failure) }; }
  }, [choosingClipTarget, dailySettings, destination, diaryDay, directories, markdownPaths]);
  let clipDestination: ShareImportTarget['clipDestination'];
  if (resolvedNote) clipDestination = { kind: 'note', path: resolvedNote, placement };
  if (diary?.path) clipDestination = { kind: 'diary', day: diaryDay, placement };
  const wantsClipTarget = choosingClipTarget && destination !== 'new';
  const saveDisabled = !matchingFolder || loadingFolder || busy || Boolean(planError || destinationError) || !title.trim() || missingDirectory ||
    (wantsClipTarget && !clipDestination);
  const notes = choosingClipTarget && destination === 'note'
    ? markdownPaths.filter((path) => path === resolvedNote || pathKey(path).includes(pathKey(noteQuery.trim()))) : [];
  const destinationKind = plan?.webClip?.kind ?? clipDestination?.kind ?? (choosingClipTarget ? destination : 'new');
  const pendingSuggestion = webClip && !matchingFolder && !plan ? selected.clipDestination : undefined;

  const select = useCallback((item: ShareCapture) => {
    let suggested;
    setDestinationError('');
    if (item.origin === 'web-clipper') {
      try { suggested = parseWebClipDestination(item.clipDestination); }
      catch (failure) { setDestinationError(errorMessage(failure)); }
    }
    setSelectedId(item.id);
    setTitle(shareCaptureTitle(item));
    setDirectory(suggested?.kind === 'new' ? suggested.directory ?? '' : currentDirectory);
    setRequiresDirectory(suggested?.kind === 'new' && suggested.directory !== undefined);
    setAppend(appendAvailable && item.origin === 'recording' && item.id === initialCaptureId);
    setDestination(suggested?.kind === 'note' ? 'note' : suggested?.kind === 'daily' ? 'diary' : 'new');
    setDiaryDay(localDayKey(new Date()));
    setPlacement(suggested && suggested.kind !== 'new' ? suggested.placement : 'bottom');
    setNotePath(suggested?.kind === 'note' ? suggested.path : '');
    setNoteQuery('');
    setDiscarding(false);
    setError('');
  }, [appendAvailable, currentDirectory, initialCaptureId]);

  useEffect(() => {
    if (!initialCaptureId || openedCapture.current === initialCaptureId) return;
    const item = inbox.items.find(({ id }) => id === initialCaptureId);
    if (!item) return;
    openedCapture.current = initialCaptureId;
    select(item);
  }, [initialCaptureId, inbox.items, select]);

  function back() {
    setSelectedId(undefined);
    setDiscarding(false);
    setError('');
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !matchingFolder || saveDisabled || discarding || saving.current) return;
    const folderId = matchingFolder.id;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await runVaultOperation(folderId, async () => {
        let capture = selected;
        if (selected.origin === 'web-clipper') {
          const { item } = await mobileVault.shareRead({ id: selected.id });
          if (!item || item.id !== selected.id || item.origin !== 'web-clipper' || item.clipMode !== selected.clipMode ||
              item.url !== selected.url || item.createdAt !== selected.createdAt || item.title !== selected.title ||
              JSON.stringify(parseWebClipDestination(item.clipDestination)) !== JSON.stringify(parseWebClipDestination(selected.clipDestination)) ||
              (selected.textTruncated ? !(item.text ?? '').startsWith(selected.text ?? '') : item.text !== selected.text)) {
            throw new Error('网页剪藏已变化，请刷新收件箱后重试。');
          }
          capture = item;
        }
        return importShareCapture(capture, { folderId, folderName: matchingFolder.name, directory: target, title, appendTo, clipDestination, dailySettings },
          mobileVault, undefined, writeHooks);
      });
      inbox.forget(selected.id);
      await imported(result.path);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  async function discard() {
    if (!selected || busy) return;
    setBusy(true);
    setError('');
    try {
      await mobileVault.shareRemove({ id: selected.id });
      clearSharePlan(selected.id);
      inbox.forget(selected.id);
      back();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function pickDestination() {
    setBusy(true);
    setError('');
    try { await chooseFolder(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }

  return <VaultDialog title="分享收件箱" busy={busy} close={close} initialFocus="button[aria-label='关闭分享收件箱']">
    <div className={`${workspace.create} ${styles.panel}`}>
      <div className={workspace.createHeader}>
        <h2>{selected ? selectedTitle : '分享收件箱'}</h2>
        <div className={styles.actions}>
          {!selected && <button type="button" className={workspace.iconButton} aria-label="刷新收件箱" disabled={inbox.reading}
            onClick={() => void inbox.refresh()}><RefreshCw size={18} aria-hidden="true" /></button>}
          <button type="button" className={workspace.iconButton} aria-label="关闭分享收件箱" disabled={busy}
            onClick={close}><X size={20} aria-hidden="true" /></button>
        </div>
      </div>
      {selected ? <form className={styles.detail} onSubmit={(event) => void save(event)}>
        <div className={styles.preview}>
          {clipMode && <p className={styles.hint}>{clipMode}</p>}
          {selected.url && <p className={styles.url}>{selected.url}</p>}
          {selected.text && selected.text !== selected.url && <p className={styles.sharedText}>{selected.text}</p>}
          {selected.textTruncated && <p className={styles.hint}>此处显示开头，保存时会保留全文。</p>}
          {selected.origin === 'recording' && selected.durationMs !== undefined && Number.isFinite(selected.durationMs) &&
            <p className={styles.hint}>录音时长 {formatRecordingDuration(selected.durationMs)}</p>}
          {selected.files.length > 0 && <ul aria-label="原始附件">
            {selected.files.map((file) => <li key={file.id}>{file.name}</li>)}
          </ul>}
        </div>
        {discarding ? <>
          <p className={styles.hint}>{plan ? '丢弃收件箱记录前，请检查知识库目录中已经写入的文件。'
            : selected.origin === 'recording' ? '要从收件箱丢弃这段录音吗？' : '要从收件箱丢弃这份分享吗？'}</p>
          <div className={styles.actions}>
            <button className={workspace.secondary} type="button" disabled={busy} onClick={() => { setDiscarding(false); setError(''); }}>取消丢弃</button>
            <button className={styles.discard} type="button" disabled={busy} onClick={() => void discard()}>确认丢弃</button>
          </div>
        </> : <>
          <label>{wantsClipTarget || plan?.webClip ? '剪藏标题' : '笔记标题'}<input value={plan?.title ?? title}
            aria-label={wantsClipTarget || plan?.webClip ? '剪藏标题' : '笔记标题'} disabled={busy || Boolean(plan) || Boolean(planError)}
            onChange={(event) => { setTitle(event.currentTarget.value); setError(''); }} /></label>
          {canAppend && appendTarget && !plan && <label className={styles.appendChoice}>
            <input type="checkbox" checked={append} disabled={busy}
              onChange={(event) => { setAppend(event.currentTarget.checked); setError(''); }} />
            添加到当前笔记 <strong>{appendTarget.title}</strong>
          </label>}
          {choosingClipTarget && <div className={styles.clipTarget}>
            <label>剪藏保存到<select aria-label="剪藏保存到" value={destination} disabled={busy || loadingFolder || Boolean(planError)}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setDestination(value === 'note' || value === 'diary' ? value : 'new');
                if (value === 'new' && destination !== 'new') {
                  setDirectory(currentDirectory);
                  setRequiresDirectory(false);
                }
                setError('');
              }}>
              <option value="new">新建笔记</option>
              <option value="note">现有笔记</option>
              <option value="diary">今日日记</option>
            </select></label>
            {destination === 'note' && <>
              <label>查找笔记<input type="search" aria-label="查找笔记" placeholder="笔记名称或路径" value={noteQuery} disabled={busy}
                onChange={(event) => setNoteQuery(event.currentTarget.value)} /></label>
              <label>现有 Markdown 笔记<select aria-label="现有 Markdown 笔记" value={resolvedNote ?? ''} disabled={busy || loadingFolder}
                onChange={(event) => { setNotePath(event.currentTarget.value); setError(''); }}>
                <option value="">选择笔记</option>
                {notes.map((path) => <option key={path} value={path}>{path}</option>)}
              </select></label>
              {notePath && !resolvedNote && <p className={styles.hint}>当前知识库无法匹配建议的笔记「{notePath}」，请选择目标笔记。</p>}
              {!notes.length && <p className={styles.hint}>{noteQuery.trim() ? '没有匹配的 Markdown 笔记。' : '知识库中没有可选的 Markdown 笔记。'}</p>}
            </>}
            {diary && <p className={styles.hint}>{diary.error || diary.path}</p>}
            {destination !== 'new' && <label>插入位置<select aria-label="插入位置" value={placement} disabled={busy}
              onChange={(event) => { setPlacement(event.currentTarget.value === 'top' ? 'top' : 'bottom'); setError(''); }}>
              <option value="bottom">笔记末尾</option>
              <option value="top">笔记开头</option>
            </select></label>}
          </div>}
          {plan && <p className={styles.hint}>{plan.webClip ? `继续保存到 ${plan.path} · ${plan.webClip.placement === 'top' ? '笔记开头' : '笔记末尾'}`
            : plan.existingNote ? `继续添加到 ${plan.path}`
            : `继续保存到 ${plan.folderName ?? matchingFolder?.name ?? '最初选择的知识库'} · ${plan.directory || '根目录'}`}</p>}
          {pendingSuggestion && <p className={styles.hint}>模板建议：{pendingSuggestion.kind === 'note' ? pendingSuggestion.path
            : pendingSuggestion.kind === 'daily' ? '今日日记' : `在${pendingSuggestion.directory ?? '根目录'}新建笔记`}</p>}
          {matchingFolder && !appendTo && !wantsClipTarget && !plan?.webClip && <label>保存位置<span className={styles.hint}>{matchingFolder.name}</span>
            <select aria-label="保存位置" disabled={busy || loadingFolder || Boolean(plan) || Boolean(planError)} value={missingDirectory ? unavailableDirectory : target}
              onChange={(event) => { setDirectory(event.currentTarget.value); setRequiresDirectory(Boolean(webClip)); setError(''); }}>
              {missingDirectory && <option value={unavailableDirectory} disabled>请选择保存位置</option>}
              <option value="">根目录</option>
              {plan && target && !directories.includes(target) && <option value={target}>{target}</option>}
              {directories.map((path) => <option key={path} value={path}>{path}</option>)}
            </select>
            {missingDirectory && <span className={styles.hint}>当前知识库无法匹配建议的文件夹「{directory}」，请选择保存位置。</span>}
          </label>}
          {!matchingFolder && <button className={workspace.secondary} type="button" disabled={busy || loadingFolder}
            onClick={() => void pickDestination()}><FolderOpen size={17} aria-hidden="true" />选择知识库文件夹</button>}
          <div className={styles.actions}>
            <button className={workspace.secondary} type="button" disabled={busy} onClick={back}>返回</button>
            <button className={styles.discard} type="button" disabled={busy} onClick={() => { setDiscarding(true); setError(''); }}>丢弃</button>
            <button className={workspace.primary} type="submit" disabled={saveDisabled}>
              {busy && matchingFolder ? '正在保存' : destinationKind === 'diary' ? '保存到日记' : appendTo || destinationKind === 'note' ? '保存到笔记' : '保存到知识库'}
            </button>
          </div>
        </>}
        {(error || planError || destinationError || folderError) && <p className={workspace.formError} role="alert">{error || planError || destinationError || folderError}</p>}
      </form> : <>
        {inbox.error && <p className={workspace.formError} role="alert">{inbox.error}</p>}
        {!inbox.items.length && (inbox.reading ? <p className={styles.hint} role="status">正在读取分享</p>
          : !inbox.error && <p className={styles.hint}>收件箱为空。用系统分享菜单发送网页、文字或文件。</p>)}
        {inbox.items.length > 0 && <ul className={styles.items} aria-label="待保存的分享">{inbox.items.map((item) => {
          const itemTitle = shareCaptureTitle(item);
          const time = new Date(item.createdAt);
          return <li key={item.id}><button type="button" className={workspace.noteRow} aria-label={itemTitle} onClick={() => select(item)}>
            <span className={workspace.noteIcon}><Inbox size={19} aria-hidden="true" /></span>
            <span className={workspace.noteSummary}>
              <strong>{itemTitle}</strong>
              <span>{item.origin === 'recording' ? '录音' : shareClipModeLabel(item)
                ?? (item.files.length > 0 ? `${item.files.length} 个附件` : item.url || '共享文字')}</span>
            </span>
            {!Number.isNaN(time.getTime()) && <time dateTime={time.toISOString()}>{captureDate.format(time)}</time>}
            <ArrowRight size={15} className={workspace.rowArrow} aria-hidden="true" />
          </button></li>;
        })}</ul>}
      </>}
    </div>
  </VaultDialog>;
}
