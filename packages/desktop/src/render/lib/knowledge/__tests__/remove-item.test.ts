// ================================
// 删除条目测试：删除成功后关闭编辑实例并清理 OCR；磁盘拒绝删除时保留编辑中的草稿
// ================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeKnowledgeItem } from '../service';
import { knowledgeRepository } from '../repository';

vi.mock('../repository', () => ({
  knowledgeRepository: { remove: vi.fn() },
}));
const forceDestroy = vi.hoisted(() => vi.fn());
vi.mock('../../core', () => ({ getEditorManager: () => ({ forceDestroy }) }));

describe('removeKnowledgeItem', () => {
  const removeResults = vi.fn();
  const remove = vi.mocked(knowledgeRepository.remove);

  beforeEach(() => {
    remove.mockReset().mockResolvedValue(undefined);
    forceDestroy.mockReset();
    removeResults.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('electron', { ocr: { removeResults } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('删除成功后关闭编辑实例并清理识别缓存', async () => {
    await removeKnowledgeItem('item-1');

    expect(forceDestroy).toHaveBeenCalledWith('item-1');
    expect(remove.mock.invocationCallOrder[0]).toBeLessThan(forceDestroy.mock.invocationCallOrder[0]);
    expect(remove).toHaveBeenCalledWith('item-1');
    expect(removeResults).toHaveBeenCalledWith('item-1');
    expect(remove.mock.invocationCallOrder[0]).toBeLessThan(removeResults.mock.invocationCallOrder[0]);
  });

  it('删除失败时保留编辑实例与缓存，错误交给调用方', async () => {
    remove.mockRejectedValue(new Error('数据库不可用'));

    await expect(removeKnowledgeItem('item-1')).rejects.toThrow('数据库不可用');
    expect(forceDestroy).not.toHaveBeenCalled();
    expect(removeResults).not.toHaveBeenCalled();
  });

  it('清理缓存失败只记录错误，删除仍视为成功', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    removeResults.mockRejectedValue(new Error('权限不足'));

    await expect(removeKnowledgeItem('item-1')).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith('[Knowledge] 清理文字识别缓存失败:', 'item-1', expect.any(Error));
  });
});
