export interface StoredDraft {
  folderId: string;
  path: string;
  content: string;
  revision: string;
}

const STORE = 'notes';
let database: Promise<IDBDatabase> | undefined;

function openDrafts(): Promise<IDBDatabase> {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('code-reader-mobile-drafts', 2);
    request.onupgradeneeded = () => {
      const store = request.result.objectStoreNames.contains(STORE)
        ? request.transaction!.objectStore(STORE)
        : request.result.createObjectStore(STORE, { keyPath: ['folderId', 'path'] });
      store.createIndex('folder', 'folderId');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('本机草稿数据库正被占用'));
  });
  return database;
}

export async function listDrafts(folderId: string): Promise<StoredDraft[]> {
  const db = await openDrafts();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).index('folder').getAll(folderId);
    request.onsuccess = () => resolve(request.result as StoredDraft[]);
    request.onerror = () => reject(request.error);
  });
}

export async function readDraft(folderId: string, path: string): Promise<StoredDraft | undefined> {
  const db = await openDrafts();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).get([folderId, path]);
    request.onsuccess = () => resolve(request.result as StoredDraft | undefined);
    request.onerror = () => reject(request.error);
  });
}

export async function persistDraft(folderId: string, path: string, draft: StoredDraft | null): Promise<void> {
  const db = await openDrafts();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
    const store = transaction.objectStore(STORE);
    if (draft) store.put(draft);
    else store.delete([folderId, path]);
  });
}
