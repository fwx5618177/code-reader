import type { VaultSyncState } from '@code-reader/vault-sync/engine';
import { historyFromVersions, type HistoryQuery } from '@code-reader/vault-sync/history';
import type { VaultFileVersion, VaultLocalFile, VaultRecord, VaultVersion } from '@code-reader/vault-sync/protocol';
import { createUuid } from '../uuid';
import { folderName } from '../vault-paths';
import { mobileVault } from '../native-vault';

type RowData =
  | { kind: 'file'; id: string; value: VaultLocalFile }
  | { kind: 'event'; id: string; value: VaultVersion & { head: boolean } }
  | { kind: 'cursor'; id: string; value: number }
  | { kind: 'restore'; id: string; value: { path: string; directory: boolean } | boolean }
  | { kind: 'identity'; id: 'self' | 'encryption'; value: string };

type Row = RowData & { scope: string };
type EventRow = Extract<RowData, { kind: 'event' }>['value'];
const STORE = 'rows';
let database: Promise<IDBDatabase> | undefined;

function request<T>(pending: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    pending.onsuccess = () => resolve(pending.result);
    pending.onerror = () => reject(pending.error ?? new Error('无法读取本机同步状态'));
  });
}

function completed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('无法保存本机同步状态'));
  });
}

function openDatabase(): Promise<IDBDatabase> {
  if (!database) {
    const pending = indexedDB.open('code-reader-vault-sync', 1);
    pending.onupgradeneeded = () => {
      const rows = pending.result.createObjectStore(STORE, { keyPath: ['scope', 'kind', 'id'] });
      rows.createIndex('scope', 'scope');
    };
    database = request(pending).catch((error: unknown) => {
      database = undefined;
      throw error;
    });
  }
  return database;
}

function compareText(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

export async function recordVaultRestore(vaultId: string, id: string, path: string, directory: boolean): Promise<void> {
  const db = await openDatabase();
  const transaction = db.transaction(STORE, 'readwrite');
  const done = completed(transaction);
  transaction.objectStore(STORE).put({ scope: JSON.stringify([vaultId]), kind: 'restore', id, value: { path, directory } } satisfies Row);
  await done;
}

function hasRestoredParent(path: string, directories: ReadonlySet<string>): boolean {
  for (let parent = folderName(path); parent; parent = folderName(parent)) {
    if (directories.has(parent)) return true;
  }
  return false;
}

export class MobileVaultState implements VaultSyncState {
  private readonly local = new Map<string, VaultLocalFile>();
  private readonly events = new Map<string, EventRow>();
  private readonly cursors = new Map<string, number>();
  private readonly knownContent = new Map<string, Set<string>>();
  private clock = 0;

  private constructor(private readonly db: IDBDatabase, private readonly scope: string, readonly deviceId: string) {}

  static async open(vaultId: string, remoteId: string, encryption: string): Promise<MobileVaultState> {
    const db = await openDatabase();
    const scope = JSON.stringify([vaultId, remoteId]);
    const transaction = db.transaction(STORE, 'readwrite');
    const done = completed(transaction);
    const storage = transaction.objectStore(STORE);
    let rows: Row[];
    let deviceId: string;
    try {
      rows = await request(storage.index('scope').getAll(scope)) as Row[];
      const identity = rows.find((row) => row.kind === 'identity' && row.id === 'self');
      deviceId = identity?.kind === 'identity' ? identity.value : createUuid();
      const knownEncryption = rows.find((row) => row.kind === 'identity' && row.id === 'encryption');
      if (knownEncryption && knownEncryption.value !== encryption) {
        throw new Error('同步目录的加密设置与之前连接时不同');
      }
      if (!knownEncryption) storage.add({ scope, kind: 'identity', id: 'encryption', value: encryption } satisfies Row);
      if (!identity) storage.add({ scope, kind: 'identity', id: 'self', value: deviceId } satisfies Row);
    } catch (error) {
      await done.catch(() => undefined);
      throw error;
    }
    await done;
    const state = new MobileVaultState(db, scope, deviceId);
    for (const row of rows) {
      if (row.kind === 'file') state.local.set(row.id, row.value);
      if (row.kind === 'event') state.remember(row.value);
      if (row.kind === 'cursor') state.cursors.set(row.id, row.value);
    }
    return state;
  }

  files(): Map<string, VaultLocalFile> { return new Map(this.local); }
  localFile(path: string): VaultLocalFile | undefined { return this.local.get(path); }
  history(query: HistoryQuery) { return historyFromVersions(this.events.values(), query); }
  version(id: string): VaultVersion | undefined { return this.events.get(id); }
  hasContent(path: string, hash: string): boolean { return this.knownContent.get(path)?.has(hash) ?? false; }
  lastClock(): number { return this.clock; }
  cursor(device: string): number { return this.cursors.get(device) ?? 0; }

  heads(): VaultVersion[] {
    return [...this.events.values()].filter(({ head }) => head).sort((a, b) =>
      compareText(a.path, b.path) || b.clock - a.clock || compareText(b.deviceId, a.deviceId) || compareText(b.id, a.id));
  }

  applied(path: string, next: VaultFileVersion): Promise<void> {
    return this.setFile(path, { ...next, pending: null });
  }

  writeIntent(path: string, next: VaultFileVersion): Promise<void> {
    return this.setFile(path, { ...this.local.get(path) ?? { hash: null, parents: [] }, pending: next });
  }

  async clearIntent(path: string): Promise<void> {
    const previous = this.local.get(path);
    if (previous?.pending) await this.setFile(path, { ...previous, pending: null });
  }

  async recognizeRestores(vaultId: string): Promise<void> {
    const scope = JSON.stringify([vaultId]);
    const ledger = this.db.transaction(STORE).objectStore(STORE);
    const rows = (await request(ledger.index('scope').getAll(scope)) as Row[]).filter((row) => row.kind === 'restore');
    if (!rows.length) return;
    // 原生恢复可能在应用退出前已经完成。仍在回收站的项目无需作为本地恢复发布。
    const { items } = await mobileVault.listTrash({ folderId: vaultId });
    const remaining = new Set(items.map(({ id }) => id));
    const files = new Set<string>();
    const directories = new Set<string>();
    for (const { id, value } of rows) {
      if (remaining.has(id)) continue;
      const { path, directory } = typeof value === 'boolean' ? { path: id, directory: value } : value;
      (directory ? directories : files).add(path);
    }
    const transaction = this.db.transaction(STORE, 'readwrite');
    const done = completed(transaction);
    const target = transaction.objectStore(STORE);
    const marked = new Map<string, VaultLocalFile>();
    if (files.size || directories.size) {
      for (const [path, previous] of this.local) {
        if (previous.hash === null && !previous.pending) continue;
        if (!files.has(path) && !hasRestoredParent(path, directories)) continue;
        // 即使字节与上次记录相同，已恢复的文件也要发布新版本。
        const value: VaultLocalFile = { ...previous, pending: null, republish: true };
        this.write(target, { kind: 'file', id: path, value });
        marked.set(path, value);
      }
    }
    for (const row of rows) target.delete([scope, row.kind, row.id]);
    await done;
    for (const [path, value] of marked) this.local.set(path, value);
  }

  async accept(device: string, sequence: number, records: readonly VaultRecord[], fromHere: boolean): Promise<void> {
    const events = new Map<string, EventRow>();
    const files = new Map<string, VaultLocalFile>();
    const transaction = this.db.transaction(STORE, 'readwrite');
    const done = completed(transaction);
    const target = transaction.objectStore(STORE);
    for (const record of records) {
      const { merged, ...version } = record;
      const value = { ...version, head: true };
      events.set(version.id, value);
      this.write(target, { kind: 'event', id: version.id, value }, true);
      for (const id of version.parents) {
        const parent = events.get(id) ?? this.events.get(id);
        if (!parent?.head) continue;
        const updated = { ...parent, head: false };
        events.set(id, updated);
        this.write(target, { kind: 'event', id, value: updated });
      }
      if (fromHere && !merged) {
        const file = { hash: version.hash, parents: [version.id], pending: null };
        files.set(version.path, file);
        this.write(target, { kind: 'file', id: version.path, value: file });
      }
    }
    this.write(target, { kind: 'cursor', id: device, value: sequence });
    await done;
    for (const event of events.values()) this.remember(event);
    for (const [path, file] of files) this.local.set(path, file);
    this.cursors.set(device, sequence);
  }

  private async setFile(path: string, value: VaultLocalFile): Promise<void> {
    const transaction = this.db.transaction(STORE, 'readwrite');
    const done = completed(transaction);
    this.write(transaction.objectStore(STORE), { kind: 'file', id: path, value });
    await done;
    this.local.set(path, value);
  }

  private write(target: IDBObjectStore, entry: RowData, exclusive = false): void {
    const row = { ...entry, scope: this.scope };
    if (exclusive) target.add(row);
    else target.put(row);
  }

  private remember(version: EventRow): void {
    this.events.set(version.id, version);
    this.clock = Math.max(this.clock, version.clock);
    if (!version.hash) return;
    const hashes = this.knownContent.get(version.path) ?? new Set<string>();
    hashes.add(version.hash);
    this.knownContent.set(version.path, hashes);
  }
}
