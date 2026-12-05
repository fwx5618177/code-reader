import { createContext } from 'react';
import type { IndexProgress } from '@code-reader/vault-search/engine';
import type { SubscribeQuery } from '@code-reader/vault-search/react';
import type { SearchLocation } from '@code-reader/vault-search/text';
import type { KnowledgeItemType } from '../../types/knowledge';

export interface VaultQueryContextValue {
  subscribe: SubscribeQuery;
  describe: (id: string) => { id: string; title: string; type: KnowledgeItemType } | undefined;
  open: (id: string, location?: SearchLocation) => void;
  progress?: IndexProgress;
  error?: string;
}

export const VaultQueryContext = createContext<VaultQueryContextValue | undefined>(undefined);
