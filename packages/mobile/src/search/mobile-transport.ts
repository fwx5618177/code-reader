import type { SearchTransport } from '@code-reader/vault-search/react';
import { mobileVault } from '../native-vault';

export const mobileSearchTransport: SearchTransport = {
  createWorker: () => new Worker(new URL('./search.worker.ts', import.meta.url), { type: 'module' }),
  read: (folderId, paths) => mobileVault.readSearchBatch({ folderId, paths }),
};
