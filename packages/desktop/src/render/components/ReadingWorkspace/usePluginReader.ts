import { useEffect, useState } from 'react';
import type { ArticleSource } from '../../lib/reading/article';
import { usePluginFileReader } from '../../lib/plugins/file-readers';
import type { KnowledgeItem } from '../../types/knowledge';

type ReaderLoad = { key: string; source: ArticleSource } | { key: string; error: string };

export function usePluginReader(item: KnowledgeItem) {
  const reader = usePluginFileReader(item);
  const [loaded, setLoaded] = useState<ReaderLoad>();
  const format = reader?.reader;
  const key = format ? JSON.stringify([item.id, item.filePath, item.fileRevision, reader?.pluginId, reader?.id, format]) : undefined;

  useEffect(() => {
    if (!key || !format) return;
    let active = true;
    void window.electron.ipcRenderer.invoke('read-plugin-reader-text', item.id).then((value) => {
      if (!active) return;
      if (typeof value !== 'string') throw new Error('无法读取文本附件。');
      if (format === 'json') {
        try { JSON.parse(value); }
        catch { throw new Error('此附件没有有效的 JSON 内容。'); }
      }
      setLoaded({ key, source: { content: value, format: format === 'markdown' ? 'markdown' : 'plain' } });
    }).catch((failure: unknown) => {
      if (active) setLoaded({ key, error: failure instanceof Error ? failure.message : String(failure) });
    });
    return () => { active = false; };
  }, [format, item.id, key]);

  return { reader, state: key && loaded?.key === key ? loaded : undefined };
}
