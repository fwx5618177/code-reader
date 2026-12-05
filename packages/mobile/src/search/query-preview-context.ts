import { createContext } from 'react';
import type { SearchLocation } from '@code-reader/vault-search/text';
import type { IndexProgress } from '@code-reader/vault-search/engine';
import type { SubscribeQuery } from '@code-reader/vault-search/react';

export const QueryPreviewContext = createContext<{
  subscribe: SubscribeQuery;
  open: (path: string, location?: SearchLocation) => void;
  progress?: IndexProgress;
  error?: string;
} | null>(null);
