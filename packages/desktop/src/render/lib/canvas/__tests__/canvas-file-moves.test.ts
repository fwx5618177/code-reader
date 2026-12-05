import { describe, expect, it, vi } from 'vitest';
import { FILE_SOURCE_CONFLICT } from '../../../../shared/document-write';
import type { KnowledgeItem } from '../../../types/knowledge';
import { updateCanvasFileMoves } from '../canvas-file-moves';
import { createCanvasFiles } from '../canvas-files';

const stubs = vi.hoisted(() => ({
  getByIds: vi.fn(),
  getById: vi.fn(),
  run: vi.fn(),
}));
vi.mock('../../../services/database', () => ({ databaseService: { run: stubs.run } }));
vi.mock('../../knowledge/repository', () => ({ knowledgeRepository: stubs }));
vi.mock('../../core', () => ({ getEditorManager: () => ({ has: () => false, get: () => undefined }) }));

function item(id: string, title: string, relativeFilePath: string, content?: string): KnowledgeItem {
  return {
    id, title, relativeFilePath, content, type: 'note', status: 'ready',
    tagIds: [], isFavorite: false, isPinned: false, isIndexed: false, viewCount: 0,
    createdAt: new Date(0), updatedAt: new Date(0),
  };
}

describe('文件移动后的画布写回', () => {
  it('有一张画布持续冲突时仍更新其他画布，并报告失败数量', async () => {
    const content = '{"nodes":[{"id":"card","type":"file","file":"旧.md","x":0,"y":0,"width":200,"height":100}]}';
    const conflicting = item('one', '甲.canvas', '甲.canvas', content);
    const ready = item('two', '乙.canvas', '乙.canvas', content);
    const source = item('file', '旧.md', '旧.md', '内容');
    const before = createCanvasFiles([conflicting, ready, source], () => []);
    const after = createCanvasFiles([conflicting, ready, { ...source, title: '新.md', relativeFilePath: '新.md' }], () => []);
    stubs.getByIds.mockResolvedValue([conflicting, ready]);
    stubs.getById.mockResolvedValue(conflicting);
    stubs.run.mockImplementation(async (_sql, params: unknown[]) => {
      if (params[2] === 'one') throw new Error(FILE_SOURCE_CONFLICT);
      return { changes: 1 };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await updateCanvasFileMoves(before, after, new Map([['file', '新.md']]));
      expect(result).toEqual({ updated: true, failed: 1 });
      expect(stubs.run).toHaveBeenCalledTimes(3);
      expect(stubs.run.mock.calls[2]?.[1]).toEqual([expect.stringContaining('"file": "新.md"'), expect.any(String), 'two', content]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
