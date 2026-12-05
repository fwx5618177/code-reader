import { isCanvasFile } from '@code-reader/reading-formats/document-extensions';
import { databaseService } from '../../services/database';
import { flushAll } from '../../services/flushRegistry';
import { FILE_SOURCE_CONFLICT } from '../../../shared/document-write';
import { getEditorManager } from '../core';
import { hashContent } from '../core/delta/content-hasher';
import { knowledgeRepository } from '../knowledge/repository';
import { rewriteCanvasFilePaths } from '@code-reader/vault-views/canvas-document';
import type { CanvasFiles } from './canvas-files';

/** 更新按原路径直接引用文件的卡片；文件内容比较通过后才写回磁盘或数据库。 */
export async function updateCanvasFileMoves(
  before: CanvasFiles, after: CanvasFiles, moved: ReadonlyMap<string, string>
): Promise<{ updated: boolean; failed: number }> {
  const ids = [...after.byId.values()].filter(({ item }) => item.type === 'note' && isCanvasFile(item.title)).map(({ item }) => item.id);
  const result = { updated: false, failed: 0 };
  if (!ids.length) return result;
  const manager = getEditorManager();
  if (ids.some((id) => manager.has(id))) await flushAll();
  const mapPath = (path: string) => {
    const entry = before.resolve(path);
    return entry && moved.get(entry.item.id);
  };
  for (const original of await knowledgeRepository.getByIds(ids)) {
    try {
      let item = original;
      for (let attempt = 0; attempt < 2; attempt++) {
        const editor = manager.get(item.id);
        const content = editor?.model.getContent() ?? item.content ?? '';
        const next = rewriteCanvasFilePaths(content, mapPath);
        if (next === content) break;
        if (editor) {
          editor.model.updateContent(next);
          result.updated = true;
          break;
        }
        try {
          const write = await databaseService.run(
            `UPDATE knowledge_items SET content = ?, updated_at = ? WHERE id = ? AND is_deleted = 0 AND content = ?`,
            [next, new Date().toISOString(), item.id, content],
            { itemId: item.id, baseHash: hashContent(content) }
          );
          if (!write.changes) throw new Error(FILE_SOURCE_CONFLICT);
          result.updated = true;
          break;
        } catch (error) {
          if (attempt || !(error instanceof Error && error.message.includes(FILE_SOURCE_CONFLICT))) throw error;
          const fresh = await knowledgeRepository.getById(item.id);
          if (!fresh) break;
          item = fresh;
        }
      }
    } catch (error) {
      result.failed++;
      console.error('更新画布路径失败:', original.title, error);
    }
  }
  return result;
}
