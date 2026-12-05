import { listDrafts } from '../drafts';
import { mobileVault } from '../native-vault';
import type { RelocationIO, RelocationJob } from './relocation';

const STORE = 'moves';
let database: Promise<IDBDatabase> | undefined;

function openJournal(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('code-reader-mobile-relocations', 1);
    open.onupgradeneeded = () => { open.result.createObjectStore(STORE, { keyPath: 'folderId' }); };
    open.onsuccess = () => {
      open.result.onversionchange = () => { open.result.close(); database = undefined; };
      resolve(open.result);
    };
    open.onerror = () => reject(open.error);
  }).catch((error: unknown) => { database = undefined; throw error; });
  return database;
}

export async function readRelocation(folderId: string): Promise<RelocationJob | undefined> {
  const db = await openJournal();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).get(folderId);
    request.onsuccess = () => resolve(request.result as RelocationJob | undefined);
    request.onerror = () => reject(request.error);
  });
}

async function updateJournal(update: (store: IDBObjectStore) => void): Promise<void> {
  const db = await openJournal();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('无法保存文件整理进度'));
    update(transaction.objectStore(STORE));
  });
}

export const relocationIO: RelocationIO = {
  list: (input) => mobileVault.list(input),
  read: (input) => mobileVault.read(input),
  revision: (input) => mobileVault.fileRevision(input),
  directoryIdentity: (input) => mobileVault.directoryIdentity(input),
  write: (input) => mobileVault.write(input),
  relocate: (input) => mobileVault.relocate(input),
  relocateDirectory: (input) => mobileVault.relocateDirectory(input),
  async drafts(id) { return (await listDrafts(id)).map(({ path }) => path); },
  store: (job) => updateJournal((store) => { store.put(job); }),
  clear: (folderId) => updateJournal((store) => { store.delete(folderId); }),
};
