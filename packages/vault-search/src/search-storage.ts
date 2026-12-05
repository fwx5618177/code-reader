import type { CachedNote, CachedSource, IndexStore, SearchMetadata } from './vault-search.js';

const RECORDS = 'records';
const SOURCES = 'sources';

function request<T>(pending: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    pending.onsuccess = () => resolve(pending.result);
    pending.onerror = () => reject(pending.error ?? new Error('无法读取本机搜索索引'));
  });
}

function complete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('无法保存本机搜索索引'));
  });
}

function asSource(value: string | CachedSource | undefined): CachedSource | undefined {
  return typeof value === 'string' ? { content: value } : value;
}

export function openSearchStore(folderId: string): IndexStore {
  let database: Promise<IDBDatabase> | undefined;
  const open = (): Promise<IDBDatabase> => {
    if (!database) {
      const pending = indexedDB.open('code-reader-vault-search', 1);
      pending.onupgradeneeded = () => {
        pending.result.createObjectStore(RECORDS, { keyPath: ['folderId', 'path'] }).createIndex('folder', 'folderId');
        pending.result.createObjectStore(SOURCES);
      };
      database = request(pending).then((db) => {
        db.onversionchange = () => { db.close(); database = undefined; };
        return db;
      }).catch((failure: unknown) => {
        database = undefined;
        throw failure;
      });
    }
    return database;
  };
  const address = (path: string) => [folderId, path];
  return {
    async metadata() {
      const db = await open();
      const rows = await request(db.transaction(RECORDS).objectStore(RECORDS).index('folder').getAll(folderId)) as SearchMetadata[];
      return rows.map(({ path, modified, size, revision, signature, markdownFields }) => ({ path, modified, size, revision, signature, markdownFields }));
    },
    async get(paths) {
      const db = await open();
      const store = db.transaction(SOURCES).objectStore(SOURCES);
      return Promise.all(paths.map(async (path) => asSource(await request(store.get(address(path))))));
    },
    async write(rows: readonly CachedNote[]) {
      const db = await open();
      const tx = db.transaction([RECORDS, SOURCES], 'readwrite');
      const records = tx.objectStore(RECORDS);
      const sources = tx.objectStore(SOURCES);
      const done = complete(tx);
      for (const { content, ...metadata } of rows) {
        records.put({ folderId, ...metadata });
        sources.put(content, address(metadata.path));
      }
      await done;
    },
    async writeMarkdown(rows) {
      const db = await open();
      const tx = db.transaction([RECORDS, SOURCES], 'readwrite');
      const done = complete(tx);
      const records = tx.objectStore(RECORDS);
      const sources = tx.objectStore(SOURCES);
      const written = new Set<string>();
      for (const { path, content, markdown } of rows) {
        const key = address(path);
        const body = sources.get(key);
        body.onsuccess = () => {
          // 同一个事务确认正文版本，旧查询不能把解析结果写到更新后的原文上。
          if (asSource(body.result)?.content !== content) return;
          const row = records.get(key);
          row.onsuccess = () => {
            if (!row.result) return;
            records.put({ ...row.result, markdownFields: markdown.fields });
            sources.put({ content, markdown }, key);
            written.add(path);
          };
        };
      }
      await done;
      return written;
    },
    async remove(paths) {
      const db = await open();
      const tx = db.transaction([RECORDS, SOURCES], 'readwrite');
      const records = tx.objectStore(RECORDS);
      const sources = tx.objectStore(SOURCES);
      const done = complete(tx);
      for (const path of paths) {
        records.delete(address(path));
        sources.delete(address(path));
      }
      await done;
    },
  };
}
