import type { KnowledgeItem } from '../../types/knowledge';
import { readBinaryFile } from '../../components/ReadingWorkspace/system';
import { documentFormat, type DocumentFormat } from '../reading/article';
import { extractDocumentTextFromBytes } from './document-text';

interface PendingDocument {
  id: string;
  path: string;
  revision: string;
  format: DocumentFormat;
}

const pending = new Map<string, PendingDocument>();
let running = false;
const attempted = new Map<string, string>();

/** 一次只解析一份原目录文档，基础文件浏览无需等待全文提取。 */
export function scheduleVaultDocumentIndex(items: readonly KnowledgeItem[]): void {
  for (const item of items) {
    const format = item.type === 'document' && item.filePath && documentFormat({ name: item.filePath, type: item.mimeType });
    if (!format || !item.filePath || !item.fileRevision || item.content !== undefined) {
      pending.delete(item.id);
      attempted.delete(item.id);
      continue;
    }
    if (attempted.get(item.id) !== item.fileRevision) {
      pending.set(item.id, { id: item.id, path: item.filePath, revision: item.fileRevision, format });
    }
  }
  if (!running && pending.size) void drain();
}

async function drain(): Promise<void> {
  running = true;
  try {
    while (pending.size) {
      await new Promise<void>((resolve) => {
        if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(() => resolve(), { timeout: 1000 });
        else window.setTimeout(resolve, 0);
      });
      const document = pending.values().next().value;
      if (!document) break;
      const { id, path, revision, format } = document;
      pending.delete(id);
      attempted.set(id, revision);
      try {
        const data = await readBinaryFile(path);
        const { text } = await extractDocumentTextFromBytes(data, format);
        await window.electron.workspace.indexAttachment(id, revision, text);
      } catch (error) {
        console.warn('[Vault] 提取原目录文档全文失败:', path, error);
      }
    }
  } finally {
    running = false;
  }
}
