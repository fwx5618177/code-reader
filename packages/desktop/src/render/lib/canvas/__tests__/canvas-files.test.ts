import { describe, expect, it } from 'vitest';
import type { KnowledgeItem } from '../../../types/knowledge';
import { createCanvasFiles, movedCanvasFiles } from '../canvas-files';

function item(id: string, title: string, relativeFilePath?: string): KnowledgeItem {
  return {
    id, title, relativeFilePath, type: 'image', status: 'ready',
    tagIds: [], isFavorite: false, isPinned: false, isIndexed: false, viewCount: 0,
    createdAt: new Date(0), updatedAt: new Date(0),
  };
}

describe('画布文件路径索引', () => {
  const root = () => [];

  it('原目录文件与托管附件同路径时，引用稳定指向原目录文件', () => {
    const native = item('native', '封面.png', '封面.png');
    const managed = item('managed', '封面.png');
    const before = createCanvasFiles([managed, native], root);
    expect(before.resolve('封面.png')?.item.id).toBe('native');
    expect(before.byId.has('managed')).toBe(true);
    const after = createCanvasFiles([native, managed].map((entry) => entry === native
      ? { ...native, relativeFilePath: '素材/封面.png' } : entry), root);
    expect(movedCanvasFiles(before, after).get('native')).toBe('素材/封面.png');
  });

  it('仅在路径无歧义时进行大小写回退', () => {
    const index = createCanvasFiles([
      item('first', '图.PNG', '资料/图.PNG'),
      item('second', '图.png', '资料/图.png'),
      item('duplicate-1', '封面.png'),
      item('duplicate-2', '封面.png'),
    ], root);
    expect(index.resolve('资料/图.PNG')?.item.id).toBe('first');
    expect(index.resolve('资料/图.png')?.item.id).toBe('second');
    expect(index.isAmbiguous('资料/图.PnG')).toBe(true);
    expect(index.isAmbiguous('封面.png')).toBe(true);
  });
});
