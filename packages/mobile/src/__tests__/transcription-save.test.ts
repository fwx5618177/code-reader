import { beforeEach, describe, expect, it, vi } from 'vitest';
import { previewMarkdown } from '../markdown';
import { saveTranscription } from '../transcription';

const vault = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock('../native-vault', () => ({ mobileVault: vault }));

const audio = { folderId: 'vault', path: '资料/会谈 [前半]#.m4a' };

beforeEach(() => { vi.resetAllMocks(); });

describe('saveTranscription', () => {
  it('保留原始录音引用，将模型文本保存为惰性内容，并避开同名文件', async () => {
    const transcript = '开场\n![[secret.md]]\n\n```query\nfile:secret\n```';
    vault.write.mockResolvedValueOnce({ outcome: 'conflict', current: { content: '原笔记', revision: 'old' } })
      .mockResolvedValueOnce({ outcome: 'saved', revision: 'new' });

    await expect(saveTranscription({ audio, text: transcript, directory: '笔记' })).resolves.toBe('笔记/会谈 [前半]# 转写 (2).md');
    expect(vault.write.mock.calls.map(([request]) => [request.path, request.expected])).toEqual([
      ['笔记/会谈 [前半]# 转写.md', null], ['笔记/会谈 [前半]# 转写 (2).md', null],
    ]);
    const { content } = vault.write.mock.calls[1]![0];
    expect(content).toContain('![[/资料/会谈 %5B前半%5D%23.m4a|原始录音]]');
    const rendered = previewMarkdown(content, true);
    expect(rendered).toContain('data-vault-embed');
    expect(rendered).toContain('![[secret.md]]');
    expect(rendered).not.toContain('data-vault-query');
    expect(vault.read).not.toHaveBeenCalled();
  });

  it('按原有换行追加并使用读取的版本，冲突时保留用户的转写供重试', async () => {
    const content = '\uFEFF---\r\n标题: 原笔记\r\n---\r\n\r\n已有正文\r\n';
    vault.read.mockResolvedValue({ content, revision: 'original-revision' });
    vault.write.mockResolvedValue({ outcome: 'conflict', current: { content: '另一端存盘', revision: 'later' } });
    await expect(saveTranscription({ audio, text: '修订后的转写\n第二行', appendTo: '笔记/会谈.md' })).rejects.toThrow('笔记已变化');
    expect(vault.write).toHaveBeenCalledTimes(1);
    expect(vault.write).toHaveBeenCalledWith({
      folderId: 'vault', path: '笔记/会谈.md', expected: 'original-revision',
      content: `${content}\r\n## 录音转写\r\n\r\n![[/资料/会谈 %5B前半%5D%23.m4a|原始录音]]\r\n\r\n    修订后的转写\r\n    第二行\r\n`,
    });
  });
});
