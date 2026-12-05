import { useEffect, useState } from 'react';
import type { HistoryEntry, HistoryPage, HistoryPreview, HistoryQuery, HistoryTicket } from '@code-reader/vault-sync/history';
import type { DeviceInfo } from '@code-reader/vault-sync/protocol';
import type { VaultSyncScope } from '@code-reader/vault-sync/scope';
import type { MobileSyncSession } from './mobile-session';
import workspace from '../Workspace.module.scss';
import styles from './SyncPanel.module.scss';

interface SyncHistoryProps {
  session: MobileSyncSession;
  scope: VaultSyncScope;
  devices: readonly DeviceInfo[];
  canRestore: boolean;
  restore(ticket: HistoryTicket): Promise<boolean>;
}

export function SyncHistory({ session, scope, devices, canRestore, restore }: SyncHistoryProps) {
  const [filters, setFilters] = useState<HistoryQuery>({});
  const [search, setSearch] = useState('');
  const [deletions, setDeletions] = useState(false);
  const [page, setPage] = useState<HistoryPage>({ entries: [], next: null });
  const [preview, setPreview] = useState<HistoryPreview | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  useEffect(() => {
    let current = true;
    session.listHistory(filters).then((value) => { if (current) setPage(value); },
      (reason: unknown) => { if (current) setError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [session, filters]);

  async function act(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    setStatus('');
    try { await operation(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }

  function list(filters: HistoryQuery) {
    setPreview(null);
    setPage({ entries: [], next: null });
    setError('');
    setStatus('');
    setBusy(true);
    setFilters(filters);
  }

  function open(entry: HistoryEntry) {
    if (entry.deleted) { list({ path: entry.path }); return; }
    void act(async () => setPreview(await session.previewHistory(entry.id, scope)));
  }

  return (
    <>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {status && <p className={styles.description} role="status">{status}</p>}
      {preview ? <div className={styles.form} aria-label="历史版本预览">
        <strong className={styles.historyPath}>{preview.path}</strong>
        {preview.content.kind === 'text' && <pre className={styles.historyText}>{preview.content.text}</pre>}
        {preview.content.kind === 'image' && <img className={styles.historyImage}
          src={`data:${preview.content.mime};base64,${preview.content.data}`} alt={preview.path} />}
        {preview.content.kind === 'large' && <p className={styles.description}>文件较大，可恢复完整原件。</p>}
        {preview.content.kind === 'file' && <p className={styles.description}>该格式可恢复为完整原件。</p>}
        {!preview.ticket && <p className={styles.description}>原路径被同名文件或文件夹占用。</p>}
        {!canRestore && <p className={styles.description}>返回知识库列表后可恢复。</p>}
        <div className={styles.actions}>
          <button className={workspace.secondary} type="button" disabled={busy} onClick={() => setPreview(null)}>返回记录</button>
          {!filters.path && <button className={workspace.secondary} type="button" disabled={busy}
            onClick={() => list({ path: preview.path })}>此文件的所有版本</button>}
          {preview.ticket && <button className={workspace.primary} type="button" disabled={busy || !canRestore}
            onClick={() => void act(async () => {
              const changed = await restore(preview.ticket!);
              if (changed) setPreview(null);
              setStatus(changed ? '已恢复到原目录。下次同步时将作为新版本发送。' : '原文件与选中的版本相同。');
            })}>恢复此版本到原目录</button>}
        </div>
      </div> : <>
        <form className={styles.form} onSubmit={(event) => { event.preventDefault(); list({ search, deleted: deletions }); }}>
          <label className={styles.password}>历史文件
            <input type="search" aria-label="搜索历史文件" placeholder="输入文件名或路径" maxLength={300}
              value={search} onChange={(event) => setSearch(event.currentTarget.value)} />
          </label>
          <div className={styles.actions}>
            <label className={styles.toggle}><input type="checkbox" checked={deletions}
              onChange={(event) => setDeletions(event.currentTarget.checked)} />只看删除记录</label>
            <button className={workspace.secondary} type="submit" disabled={busy}>搜索</button>
          </div>
        </form>
        {filters.path && <div className={styles.form}>
          <strong className={styles.historyPath}>{filters.path}</strong>
          <button className={workspace.secondary} type="button" disabled={busy}
            onClick={() => list({ search, deleted: deletions })}>返回全部文件</button>
        </div>}
        {!busy && !page.entries.length && <p className={styles.description}>暂无同步记录</p>}
        <ul className={styles.historyList}>{page.entries.map((entry) => <li key={entry.id}>
          <button className={workspace.secondary} type="button" disabled={busy} onClick={() => open(entry)}>
            <strong>{entry.path}</strong>
            <span>{new Date(entry.clock).toLocaleString()} · {devices.find(({ deviceId }) => deviceId === entry.deviceId)?.name ?? entry.deviceId.slice(0, 8)}
              {entry.deleted && ' · 删除'}</span>
          </button>
        </li>)}</ul>
        {page.next && <button className={workspace.secondary} type="button" disabled={busy} onClick={() => void act(async () => {
          const next = await session.listHistory({ ...filters, before: page.next ?? undefined });
          setPage({ entries: [...page.entries, ...next.entries], next: next.next });
        })}>加载更多</button>}
      </>}
    </>
  );
}
