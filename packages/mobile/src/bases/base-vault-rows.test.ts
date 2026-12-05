import { describe, expect, it, vi } from 'vitest';
import { addBaseViewFilter, evaluateBaseView, parseBase, setBaseViewProperty } from '@code-reader/vault-views/base-query';
import { editBaseNote } from './base-note-write';
import { buildBaseVaultRows, parseBaseNote } from './base-vault-rows';

describe('原目录 Base 行', () => {
  it('读取真实文件元数据、属性、双链、嵌入和标签，并排除代码', () => {
    const source = '\uFEFF---\r\nstatus: 草稿\r\ntags: ["#计划"]\r\nrelated: "[[B]]"\r\n---\r\n#正文 #研究/实验 `#代码 [[Other]]`\n![[pic.png]]\n[附件](pic.png)';
    const notes = new Map([['资料/A.md', parseBaseNote(source)]]);
    const rows = buildBaseVaultRows([
      { path: '资料/A.md', size: 991, modified: 123000, created: 100000 },
      { path: '资料/B.md', size: 5, modified: 0 },
      { path: '资料/pic.png', size: 640000, modified: 0 },
    ], notes);
    const first = rows.find(({ id }) => id === '资料/A.md')!;
    expect(first.note.get('status')).toBe('草稿');
    expect(first.file.get('tags')).toEqual(['#计划', '#正文', '#研究/实验']);
    expect(first.file.get('links')).toEqual(['资料/B.md', '资料/pic.png']);
    expect(first.file.get('embeds')).toEqual(['资料/pic.png']);
    expect(first.file.get('size')).toBe(991);
    expect(first.file.get('mtime')).toBe(new Date(123000).toISOString());
    expect(first.file.get('ctime')).toBe(new Date(100000).toISOString());
    expect(rows.find(({ id }) => id === '资料/B.md')?.file.get('backlinks')).toEqual(['资料/A.md']);
    expect(rows[2]?.file.get('ctime')).toBeUndefined();
  });

  it('按外层笔记上下文和已保存的范围筛选、排序及汇总', () => {
    const files = ['项目/主页.md', '项目/一.md', '项目/二.md', '项目/草稿.md', '别处/一.md'].map((path) => ({
      path, size: 20, modified: 1000,
    }));
    const notes = new Map([
      ['项目/一.md', parseBaseNote('---\nstatus: ready\npoints: 2\n---\n')],
      ['项目/二.md', parseBaseNote('---\nstatus: ready\npoints: 6\n---\n')],
      ['项目/草稿.md', parseBaseNote('---\nstatus: draft\npoints: 100\n---\n')],
      ['别处/一.md', parseBaseNote('---\nstatus: ready\npoints: 70\n---\n')],
    ]);
    const rows = buildBaseVaultRows(files, notes);
    const source = 'filters: file.folder == this.file.folder\nmetadata: keep # 保留\nviews:\n  - type: table\n    name: 完成\n    order: [file.name, note.points]\n    groupBy: {property: file.folder}\n    summaries: {note.points: Sum}\n';
    const filtered = addBaseViewFilter(source, 0, 'note.status == "ready"');
    const sorted = setBaseViewProperty(filtered, 0, 'sort', [{ property: 'note.points', direction: 'DESC' }]);
    expect(sorted).toContain('metadata: keep # 保留');
    const result = evaluateBaseView(parseBase(sorted), 0, rows, rows[0]);
    expect(result.matched).toBe(2);
    expect(result.groups[0]?.rows.map(({ row }) => row.id)).toEqual(['项目/二.md', '项目/一.md']);
    expect(result.groups[0]?.summary.get('note.points')).toBe(8);
  });
});

describe('文件属性条件写入', () => {
  const address = { folderId: 'vault', path: '资料/A.md' };
  const content = '\uFEFF---\r\nstatus: old # 保留注释\r\nunknown: {thing: 2}\r\n---\r\n# 正文\r\n';

  it('基于最新修订号写入当前属性，保留原文中的其他更改', async () => {
    const fresh = content.replace('thing: 2', 'thing: 9');
    const write = vi.fn().mockResolvedValue({ outcome: 'saved', revision: 'next' });
    const gateway = { read: vi.fn().mockResolvedValue({ content: fresh, revision: 'current' }), write };

    const saved = await editBaseNote(gateway, { ...address, property: 'status', present: true, original: 'old', value: 'done' });
    expect(write).toHaveBeenCalledWith({ ...address, content: fresh.replace('status: old', 'status: done'), expected: 'current' });
    expect(saved).toBe(new TextEncoder().encode(fresh.replace('status: old', 'status: done')).length);
  });

  it('显示时缺失的属性后来变成 null 时也阻止覆盖', async () => {
    const write = vi.fn();
    const gateway = { read: vi.fn().mockResolvedValue({ content: content.replace('old', 'null'), revision: 'current' }), write };
    await expect(editBaseNote(gateway, { ...address, property: 'status', present: false, original: undefined, value: 'done' }))
      .rejects.toThrow('属性已在其他位置修改');
    expect(write).not.toHaveBeenCalled();
  });

  it('报告读取与写入之间发生的文件版本冲突', async () => {
    const gateway = {
      read: vi.fn().mockResolvedValue({ content, revision: 'current' }),
      write: vi.fn().mockResolvedValue({ outcome: 'conflict', current: { content, revision: 'external' } }),
    };
    await expect(editBaseNote(gateway, { ...address, property: 'status', present: true, original: 'old', value: 'done' }))
      .rejects.toThrow('原文件已变化');
  });
});
