import React, { useEffect, useState, type FormEvent } from 'react';
import type { HistoryEntry, HistoryPage, HistoryPreview, HistoryQuery } from '@code-reader/vault-sync/history';
import type { SyncDevice } from '../../types/electron';
import settings from './SettingsPanel.module.scss';
import styles from './SyncHistory.module.scss';

const empty: HistoryPage = { entries: [], next: null };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function SyncHistory({ devices }: { devices: SyncDevice[] }) {
  const api = window.electron.sync;
  const [query, setQuery] = useState<HistoryQuery>({});
  const [search, setSearch] = useState('');
  const [deleted, setDeleted] = useState(false);
  const [results, setResults] = useState<HistoryPage>(empty);
  const [preview, setPreview] = useState<HistoryPreview | null>(null);
  const [selected, setSelected] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  useEffect(() => {
    let cancelled = false;
    api.listHistory(query).then((page) => { if (!cancelled) setResults(page); },
      (reason: unknown) => { if (!cancelled) setError(message(reason)); })
      .finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [api, query]);

  function show(next: HistoryQuery) {
    setPreview(null);
    setSelected(undefined);
    setError('');
    setStatus('');
    setResults(empty);
    setBusy(true);
    setQuery(next);
  }

  function filter(event: FormEvent) {
    event.preventDefault();
    show({ search, deleted });
  }

  async function operate(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    setStatus('');
    try { await task(); }
    catch (reason) { setError(message(reason)); }
    finally { setBusy(false); }
  }

  function open(entry: HistoryEntry) {
    if (entry.deleted) { show({ path: entry.path }); return; }
    setPreview(null);
    setSelected(entry.id);
    void operate(async () => setPreview(await api.previewHistory(entry.id)));
  }

  async function restore() {
    if (!preview?.ticket) return;
    const restored = await api.restoreHistory(preview.ticket);
    if (restored) {
      setPreview(null);
      setStatus('已恢复到原目录。下次同步时将作为新版本发送。');
    } else setStatus('原文件与选中的版本相同。');
  }

  return (
    <section className={styles.history} aria-label="同步历史">
      <form className={styles.filters} onSubmit={filter}>
        <input className={settings.settingInput} type="search" aria-label="搜索历史文件" maxLength={300}
          placeholder="输入文件名或路径" value={search} onChange={(event) => setSearch(event.target.value)} />
        <label><input type="checkbox" checked={deleted} onChange={(event) => setDeleted(event.target.checked)} /> 只看删除记录</label>
        <button className={settings.actionButton} disabled={busy} type="submit">搜索</button>
      </form>
      {query.path && <div className={styles.filters}><strong>{query.path}</strong>
        <button className={settings.actionButton} type="button" disabled={busy} onClick={() => show({ search, deleted })}>返回全部文件</button>
      </div>}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {status && <p role="status">{status}</p>}
      <div className={styles.layout}>
        <div>
          {!busy && !results.entries.length && <p className={settings.sectionDescription}>暂无同步记录</p>}
          <ul className={styles.entries}>
            {results.entries.map((entry) => <li key={entry.id}>
              <button type="button" disabled={busy} aria-pressed={entry.id === selected} onClick={() => open(entry)}>
                <strong>{entry.path}</strong>
                <span>{new Date(entry.clock).toLocaleString()} · {devices.find(({ deviceId }) => deviceId === entry.deviceId)?.name ?? entry.deviceId.slice(0, 8)}
                  {entry.deleted && ' · 删除'}</span>
              </button>
            </li>)}
          </ul>
          {results.next && <button className={settings.actionButton} type="button" disabled={busy}
            onClick={() => void operate(async () => {
              const next = await api.listHistory({ ...query, before: results.next ?? undefined });
              setResults({ entries: [...results.entries, ...next.entries], next: next.next });
            })}>加载更多</button>}
        </div>
        {preview && <div className={styles.preview} aria-label="历史版本预览">
          {preview.content.kind === 'text' && <pre>{preview.content.text}</pre>}
          {preview.content.kind === 'image' && <img src={`data:${preview.content.mime};base64,${preview.content.data}`} alt={preview.path} />}
          {preview.content.kind === 'large' && <p>文件较大，可恢复完整原件。</p>}
          {preview.content.kind === 'file' && <p>该格式可恢复为完整原件。</p>}
          <div className={styles.filters}>
            {!query.path && <button className={settings.actionButton} type="button" disabled={busy}
              onClick={() => show({ path: preview.path })}>此文件的所有版本</button>}
            {preview.ticket ? <button className={settings.actionButton} type="button" disabled={busy}
              onClick={() => void operate(restore)}>恢复此版本到原目录</button> : <p>原路径被同名文件或文件夹占用。</p>}
          </div>
        </div>}
      </div>
    </section>
  );
}
