// ================================
// 应用远端同步修改后的界面刷新
// 知识库与写作列表整体重新加载；正在编辑的文档在没有未保存修改时换成同步后的内容（不触发保存写回），
// 被远端删除的文档销毁其编辑实例，残留的编辑不会再写入
// ================================

import { getEditorManager } from '../core';
import { documentService, getWritingIntegration } from '../documents';
import { notifyKnowledgeChanged } from '../knowledge/changes';

export async function refreshAfterSync(itemIds: readonly string[], beforeRemoved?: (id: string) => Promise<void>): Promise<void> {
  const manager = getEditorManager();
  const index = itemIds.length ? await getWritingIntegration().catch((error: unknown) => {
    console.warn('[Sync] 无法连接写作索引:', error);
    return null;
  }) : null;
  for (const id of itemIds) {
    const document = await documentService.getDocument(id);
    if (manager.has(id)) {
      if (document) {
        if (!manager.reloadFromStorage(id, document.title, document.content)) continue;
      } else {
        await beforeRemoved?.(id);
        manager.forceDestroy(id);
      }
    }
    // 即使文档没有编辑实例，写作索引中也可能保留它的旧标题。
    const update = document ? index?.updateDocumentIndex(document) : index?.removeDocumentFromIndex(id);
    await update?.catch((error: unknown) => console.warn('[Sync] 刷新写作索引失败:', error));
  }
  notifyKnowledgeChanged();
}
