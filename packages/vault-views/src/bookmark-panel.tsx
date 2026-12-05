import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  bookmarkKey, bookmarkKindNames, bookmarkLabel, bookmarkSearchOrders, bookmarksChanged, bookmarkTarget, moveBookmark, readBookmarks, updateBookmarks,
  type Bookmark, type BookmarkKind, type BookmarkSearchDisplay, type BookmarkTarget,
} from './bookmarks.js';
import type { ObsidianBookmarkImport } from './obsidian-bookmarks.js';

export function BookmarkSearchControls({ className, display, update }: {
  className?: string; display: BookmarkSearchDisplay; update(next: BookmarkSearchDisplay): void;
}) {
  return <details className={className}>
    <summary>结果显示</summary>
    <div>
      <label>排序 <select value={display.order ?? ''} onChange={(event) => {
        const order = event.currentTarget.value as BookmarkSearchDisplay['order'] | '';
        update({ ...display, order: order || undefined });
      }}>
        <option value="">默认排序</option>
        {Object.entries(bookmarkSearchOrders).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label><input type="checkbox" checked={!display.collapsed} onChange={(event) => update({ ...display, collapsed: !event.currentTarget.checked })} />显示摘录</label>
      <label><input type="checkbox" checked={Boolean(display.expandedContext)} disabled={display.collapsed}
        onChange={(event) => update({ ...display, expandedContext: event.currentTarget.checked })} />显示更多上下文</label>
    </div>
  </details>;
}

interface BookmarkPanelProps {
  className?: string;
  scope: string;
  seed?: BookmarkTarget;
  files: readonly string[];
  folders: readonly string[];
  bind(target: BookmarkTarget): BookmarkTarget;
  open(target: BookmarkTarget): boolean | Promise<boolean>;
  listObsidianProfiles?(): Promise<string[]>;
  readObsidian?(profile?: string): Promise<ObsidianBookmarkImport>;
  importObsidian?(entries: ObsidianBookmarkImport['entries']): Promise<{ added: number; duplicates: number }>;
  close(): void;
}

interface BookmarkSyncPanelProps {
  className?: string;
  synchronize(passphrase: string, choice?: 'local' | 'remote'): Promise<{ account: string; conflicts: string[]; count?: number }>;
}

export function BookmarkSyncPanel({ className, synchronize }: BookmarkSyncPanelProps) {
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [conflicts, setConflicts] = useState<string[]>([]);
  const locked = busy || passphrase.trim().length < 12;

  async function sync(choice?: 'local' | 'remote') {
    if (locked) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const result = await synchronize(passphrase, choice);
      setConflicts(result.conflicts);
      if (!result.conflicts.length) setStatus(`${result.account} · 已同步 ${result.count ?? 0} 条书签`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '书签同步失败'); }
    finally { setBusy(false); }
  }

  return <section className={className} aria-label="书签同步">
    <h3>书签同步</h3>
    <p>在使用同一账号和远程知识库的设备上输入同一个书签加密口令。</p>
    <form onSubmit={(event) => { event.preventDefault(); void sync(); }}>
      <label>书签加密口令
        <input type="password" value={passphrase} autoComplete="off" minLength={12} maxLength={256} disabled={busy}
          aria-label="书签加密口令" onChange={(event) => {
            setPassphrase(event.currentTarget.value); setConflicts([]); setError(''); setStatus('');
          }} />
      </label>
      <button type="submit" disabled={locked}>同步书签</button>
    </form>
    {conflicts.length > 0 && <>
      <p role="alert">两端都修改了 {conflicts.join('、')}。</p>
      <div>
        <button type="button" disabled={locked} onClick={() => void sync('local')}>保留本机冲突项</button>
        <button type="button" disabled={locked} onClick={() => void sync('remote')}>采用远端冲突项</button>
      </div>
    </>}
    {error && <p role="alert">{error}</p>}
    {status && <p role="status">{status}</p>}
  </section>;
}

export function BookmarkPanel({ className, scope, seed, files, folders, bind, open, close, listObsidianProfiles,
  readObsidian, importObsidian }: BookmarkPanelProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const choices = useId();
  const groupChoices = useId();
  const [items, setItems] = useState(() => readBookmarks(scope));
  const [kind, setKind] = useState<BookmarkKind>(seed?.kind ?? 'file');
  const [value, setValue] = useState(seed?.value ?? '');
  const [anchor, setAnchor] = useState(seed?.kind === 'file' ? seed.anchor ?? '' : '');
  const [label, setLabel] = useState('');
  const [group, setGroup] = useState('');
  const [editing, setEditing] = useState<Bookmark>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [migration, setMigration] = useState<ObsidianBookmarkImport>();
  const [profiles, setProfiles] = useState<string[]>([]);
  const [profile, setProfile] = useState<string>();
  const [status, setStatus] = useState('');
  const groups = [...new Set(items.map((item) => item.group))];
  const suggestions = (kind === 'file' ? files : kind === 'folder' ? folders : [])
    .filter((path) => path.toLocaleLowerCase().includes(value.toLocaleLowerCase())).slice(0, 100);

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    function sync(event: StorageEvent) {
      if (event.key === bookmarkKey(scope) || event.key === null) setItems(readBookmarks(scope));
    }
    function local(event: Event) {
      if ((event as CustomEvent<string>).detail === scope) setItems(readBookmarks(scope));
    }
    window.addEventListener('storage', sync);
    window.addEventListener(bookmarksChanged, local);
    return () => { modal?.close(); window.removeEventListener('storage', sync); window.removeEventListener(bookmarksChanged, local); };
  }, [scope]);

  function change(fn: (stored: Bookmark[]) => Bookmark[]) {
    setError('');
    try { updateBookmarks(scope, fn); setItems(readBookmarks(scope)); return true; }
    catch (reason) { setError(reason instanceof Error ? reason.message : '无法保存书签'); return false; }
  }

  function select(target: BookmarkTarget) {
    setKind(target.kind);
    setValue(target.value);
    setAnchor(target.kind === 'file' ? target.anchor ?? '' : '');
  }

  function edit(item?: Bookmark) {
    setEditing(item);
    setLabel(item?.label ?? '');
    setGroup(item?.group ?? '');
    if (item) select(item.target);
    else { setValue(''); setAnchor(''); }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    try {
      const old = editing?.target;
      const seedTarget = old ?? seed;
      const identity = seedTarget && (seedTarget.kind === 'file' || seedTarget.kind === 'folder') &&
        seedTarget.kind === kind && seedTarget.value === value ? seedTarget.identity : undefined;
      let target = bookmarkTarget(kind, value, anchor, identity);
      if (target.kind === 'graph' && seedTarget?.kind === 'graph') target = { ...target, options: seedTarget.options };
      if (target.kind === 'search' && seedTarget?.kind === 'search') target = { ...target, display: seedTarget.display };
      target = bind(target);
      const entry = { id: editing?.id ?? Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(36)).join('-'),
        label: label.trim(), group: group.trim(), target };
      if (change((stored) => editing ? stored.map((item) => item.id === editing.id ? entry : item) : [...stored, entry])) edit();
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法添加书签'); }
  }

  async function follow(target: BookmarkTarget) {
    setBusy(true);
    setError('');
    try {
      if (await open(target)) close();
      else setError('找不到或无法打开该书签目标');
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法打开书签'); }
    finally { setBusy(false); }
  }

  async function previewObsidian() {
    if (!readObsidian || busy) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      if (!profiles.length && listObsidianProfiles) {
        const names = await listObsidianProfiles();
        if (names.length > 1) { setProfiles(names); return; }
      }
      setMigration(await readObsidian(profile));
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : '无法读取 Obsidian 书签'); }
    finally { setBusy(false); }
  }

  async function confirmObsidian() {
    if (!importObsidian || !migration?.entries.length || busy) return;
    setBusy(true);
    setError('');
    try {
      const { added, duplicates } = await importObsidian(migration.entries);
      setItems(readBookmarks(scope));
      setMigration(undefined);
      setStatus(`已导入 ${added} 条书签，跳过 ${duplicates} 条重复书签。`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法导入 Obsidian 书签'); }
    finally { setBusy(false); }
  }

  return <dialog className={className} ref={dialog} aria-label="知识库书签" onCancel={(event) => { event.preventDefault(); close(); }}>
    <section>
      <header><h2>知识库书签</h2><button type="button" onClick={close}>关闭</button></header>
      {error && <p role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
      {readObsidian && importObsidian && !migration && <>
        {profiles.length > 1 && <label>Obsidian 配置目录<select value={profile ?? ''} disabled={busy}
          onChange={(event) => setProfile(event.currentTarget.value || undefined)}>
          <option value="" disabled>请选择配置目录</option>
          {profiles.map((name) => <option key={name}>{name}</option>)}
        </select></label>}
        <button type="button" disabled={busy || (profiles.length > 1 && !profile)} onClick={() => void previewObsidian()}>
          {profiles.length > 1 ? '预览 Obsidian 书签' : '导入 Obsidian 书签'}
        </button>
      </>}
      {migration && <section aria-label="Obsidian 书签导入预览">
        <p>可导入 {migration.entries.length} 条书签。</p>
        {migration.issues.length > 0 && <ul>{migration.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>}
        <button type="button" disabled={busy || !migration.entries.length} onClick={() => void confirmObsidian()}>导入书签</button>
        <button type="button" disabled={busy} onClick={() => setMigration(undefined)}>取消导入</button>
      </section>}
      <form onSubmit={save}>
        <label>类型
          <select aria-label="书签类型" value={kind} onChange={(event) => {
            setKind(event.target.value as BookmarkKind); setValue(''); setAnchor('');
          }}>
            {Object.entries(bookmarkKindNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </label>
        <label>{kind === 'graph' ? '图谱筛选条件（可选）' : kind === 'search' ? '搜索表达式' : kind === 'web' ? '网址' : '知识库内路径'}
          <input aria-label="书签目标" value={value} maxLength={2048} list={suggestions.length ? choices : undefined}
            onChange={(event) => setValue(event.target.value)} required={kind !== 'graph'} />
          <datalist id={choices}>{suggestions.map((path) => <option key={path} value={path} />)}</datalist>
        </label>
        {kind === 'file' && <label>标题或块 ID
          <input aria-label="标题或块 ID" placeholder="可选，例如 ^阅读摘录" maxLength={300} value={anchor} onChange={(event) => setAnchor(event.target.value)} />
        </label>}
        <label>显示名称
          <input aria-label="书签显示名称" placeholder="可选" maxLength={200} value={label} onChange={(event) => setLabel(event.target.value)} />
        </label>
        <label>分组
          <input aria-label="书签分组" placeholder="可选" maxLength={80} value={group} list={groupChoices} onChange={(event) => setGroup(event.target.value)} />
          <datalist id={groupChoices}>{groups.filter(Boolean).map((name) => <option key={name} value={name} />)}</datalist>
        </label>
        <div><button type="submit">{editing ? '保存修改' : '添加书签'}</button>
          {editing && <button type="button" onClick={() => edit()}>取消编辑</button>}</div>
      </form>
      {!items.length && <p>暂无书签</p>}
      {groups.map((name) => {
        const entries = items.filter((item) => item.group === name);
        return <details key={name} open>
          <summary>{name || '未分组'}</summary>
          <ul>{entries.map((item, index) => {
            const display = item.label || bookmarkLabel(item.target);
            return <li key={item.id}>
              <button type="button" disabled={busy} title={item.target.value || bookmarkKindNames[item.target.kind]}
                onClick={() => void follow(item.target)}>{display}</button>
              <span>{bookmarkKindNames[item.target.kind]}</span>
              <div>
                <button type="button" aria-label={`上移 ${display}`} disabled={index === 0}
                  onClick={() => change((stored) => moveBookmark(stored, item.id, -1))}>↑</button>
                <button type="button" aria-label={`下移 ${display}`} disabled={index === entries.length - 1}
                  onClick={() => change((stored) => moveBookmark(stored, item.id, 1))}>↓</button>
                <button type="button" aria-label={`编辑 ${display}`} onClick={() => edit(item)}>编辑</button>
                <button type="button" aria-label={`移除 ${display}`}
                  onClick={() => { if (change((stored) => stored.filter(({ id }) => id !== item.id)) && editing?.id === item.id) edit(); }}>移除</button>
              </div>
            </li>;
          })}</ul>
        </details>;
      })}
    </section>
  </dialog>;
}
