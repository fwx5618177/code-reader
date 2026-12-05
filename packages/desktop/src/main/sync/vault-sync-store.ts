import type { VaultSyncState } from '@code-reader/vault-sync/engine';
import { historyPage, historyPageSize, type HistoryQuery } from '@code-reader/vault-sync/history';
import type { VaultFileVersion, VaultLocalFile, VaultRecord, VaultVersion } from '@code-reader/vault-sync/protocol';
import type { SyncDb } from './local-store';

type FileRow = { path: string; hash: string | null; parents: string; pending: string | null };

function localVersion(row: FileRow): VaultLocalFile {
  return {
    hash: row.hash, parents: JSON.parse(row.parents) as string[],
    pending: row.pending ? JSON.parse(row.pending) as VaultFileVersion : null,
  };
}

export class VaultSyncStore implements VaultSyncState {
  constructor(private readonly db: SyncDb) {}

  files(): Map<string, VaultLocalFile> {
    return new Map(this.db.all<FileRow>('SELECT path, hash, parents, pending FROM vault_sync_files').map((row) => [row.path, localVersion(row)]));
  }

  localFile(path: string): VaultLocalFile | undefined {
    const row = this.db.get<FileRow>('SELECT path, hash, parents, pending FROM vault_sync_files WHERE path = ?', [path]);
    return row && localVersion(row);
  }

  history({ path, search, deleted, before }: HistoryQuery) {
    const clauses: string[] = [];
    const values: (string | number)[] = [];
    if (path) { clauses.push('path = ?'); values.push(path); }
    if (search) { clauses.push('instr(path, ?) > 0'); values.push(search); }
    if (deleted) clauses.push('hash IS NULL');
    if (before) {
      clauses.push('(clock, id) < (?, ?)');
      values.push(before.clock, before.id);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return historyPage(this.db.all<VaultVersion>(`SELECT id, path, hash, clock, device_id AS deviceId FROM vault_sync_events
      ${where} ORDER BY clock DESC, id DESC LIMIT ?`, [...values, historyPageSize + 1]));
  }

  heads(): VaultVersion[] {
    return this.db.all<VaultVersion>(`SELECT id, path, hash, clock, device_id AS deviceId FROM vault_sync_events
      WHERE head = 1 ORDER BY path, clock DESC, device_id DESC, id DESC`);
  }

  version(id: string): VaultVersion | undefined {
    const row = this.db.get<VaultVersion & { parentsJson: string | null }>(
      'SELECT id, path, hash, clock, device_id AS deviceId, parents AS parentsJson FROM vault_sync_events WHERE id = ?', [id]);
    if (!row) return undefined;
    const { parentsJson, ...version } = row;
    return parentsJson === null ? version : { ...version, parents: JSON.parse(parentsJson) as string[] };
  }

  hasContent(path: string, hash: string): boolean {
    return Boolean(this.db.get('SELECT 1 FROM vault_sync_events WHERE path = ? AND hash = ? LIMIT 1', [path, hash]));
  }

  lastClock(): number {
    return this.db.get<{ clock: number | null }>('SELECT max(clock) AS clock FROM vault_sync_events')?.clock ?? 0;
  }

  cursor(device: string): number {
    return this.db.get<{ last_seq: number }>('SELECT last_seq FROM sync_cursors WHERE device_id = ?', [device])?.last_seq ?? 0;
  }

  applied(path: string, file: VaultFileVersion): void {
    this.db.run(`INSERT INTO vault_sync_files (path, hash, parents) VALUES (?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, parents = excluded.parents, pending = NULL`,
    [path, file.hash, JSON.stringify(file.parents)]);
  }

  writeIntent(path: string, file: VaultFileVersion): void {
    this.db.run(`INSERT INTO vault_sync_files (path, parents, pending) VALUES (?, '[]', ?)
      ON CONFLICT(path) DO UPDATE SET pending = excluded.pending`, [path, JSON.stringify(file)]);
  }

  clearIntent(path: string): void {
    this.db.run('UPDATE vault_sync_files SET pending = NULL WHERE path = ?', [path]);
  }

  /** 先接收所有父版本，再推进设备游标。重新下载同一批时不会重写文件。 */
  accept(device: string, sequence: number, records: readonly VaultRecord[], fromHere: boolean): void {
    this.db.transaction(() => {
      for (const record of records) {
        this.db.run('INSERT INTO vault_sync_events (id, path, hash, clock, device_id, parents) VALUES (?, ?, ?, ?, ?, ?)',
          [record.id, record.path, record.hash, record.clock, record.deviceId, JSON.stringify(record.parents)]);
        for (const parent of record.parents) this.db.run('UPDATE vault_sync_events SET head = 0 WHERE id = ? AND head = 1', [parent]);
        if (fromHere && !record.merged) this.applied(record.path, { hash: record.hash, parents: [record.id] });
      }
      this.db.run(`INSERT INTO sync_cursors (device_id, last_seq) VALUES (?, ?)
        ON CONFLICT(device_id) DO UPDATE SET last_seq = excluded.last_seq`, [device, sequence]);
    });
  }

  reset(): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM vault_sync_events');
      this.db.run('DELETE FROM vault_sync_files');
      this.db.run('DELETE FROM sync_cursors');
    });
  }
}
