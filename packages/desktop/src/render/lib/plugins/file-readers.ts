import { useSyncExternalStore } from 'react';
import { pluginService, type FileReaderContributionItem } from '../../services/pluginService';
import type { KnowledgeItem } from '../../types/knowledge';

type Attachment = Partial<Pick<KnowledgeItem, 'type' | 'filePath' | 'mimeType'>>;
const noReaders: readonly FileReaderContributionItem[] = [];
const availableFileReaders = () => pluginService.getSnapshot().contributions.fileTypes ?? noReaders;

export function pluginFileReader(item: Attachment, readers: readonly FileReaderContributionItem[] = availableFileReaders()) {
  if (!item.filePath || (item.type !== 'file' && item.type !== 'document')
      || /^(?:image\/|audio\/|video\/|application\/(?:pdf|epub\+zip)$)/i.test(item.mimeType ?? '')) return undefined;
  const extension = /\.[a-z0-9_-]+$/iu.exec(item.filePath)?.[0].toLowerCase();
  return extension ? readers.find((reader) => reader.extensions.includes(extension)) : undefined;
}

export function usePluginFileReader(item: Attachment | undefined) {
  const readers = useSyncExternalStore(pluginService.subscribe, availableFileReaders);
  return item && pluginFileReader(item, readers);
}
