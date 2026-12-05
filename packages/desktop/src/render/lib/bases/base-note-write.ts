import { FILE_SOURCE_CONFLICT } from '../../../shared/document-write';
import { databaseService } from '../../services/database';
import { flushDocument } from '../../services/flushRegistry';
import { getEditorManager } from '../core';
import { hashContent } from '../core/delta/content-hasher';
import { syncTagsFromFrontMatter } from '../knowledge/front-matter-tags';
import { knowledgeRepository } from '../knowledge/repository';
import { equalBaseValues } from '@code-reader/vault-views/base-expression';
import { isBaseMarkdown } from './base-rows';
import { readBaseProperties, writeBaseProperty } from '@code-reader/vault-views/base-properties';

export interface BaseNoteEdit {
  itemId: string;
  property: string;
  original: unknown;
  value: unknown;
}

/** 同时打开的笔记使用原编辑会话；关闭的笔记用原文条件写回。 */
export async function applyBaseNoteEdit(edit: BaseNoteEdit): Promise<void> {
  const manager = getEditorManager();
  await flushDocument(edit.itemId);
  const resident = manager.get(edit.itemId);
  if (resident?.model.hasUnsavedChanges()) {
    const result = await resident.saveEngine.saveNow();
    if (!result.success) throw new Error(result.error ?? '无法保存笔记中的编辑');
  }
  const item = await knowledgeRepository.getById(edit.itemId);
  if (!item || item.type !== 'note' || !isBaseMarkdown(item.title)) throw new Error('目标笔记已移动或不可编辑');
  const source = item.content ?? '';
  if (!equalBaseValues(readBaseProperties(source).get(edit.property), edit.original)) {
    throw new Error('属性已在其他位置修改，请按最新值重新编辑');
  }
  const next = writeBaseProperty(source, edit.property, edit.value);
  if (next === source) return;
  const written = await databaseService.run(
    "UPDATE knowledge_items SET content = ?, updated_at = ? WHERE id = ? AND type = 'note' AND title = ? AND is_deleted = 0 AND COALESCE(content, '') = ?",
    [next, new Date().toISOString(), item.id, item.title, source],
    { itemId: item.id, baseHash: hashContent(source) }
  );
  if (!written.changes) throw new Error(FILE_SOURCE_CONFLICT);
  manager.reloadFromStorage(item.id, item.title, next);
  if (edit.property === 'tags' || edit.property === 'tag') await syncTagsFromFrontMatter(item.id, next);
}
