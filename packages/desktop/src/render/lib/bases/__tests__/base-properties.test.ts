import { describe, expect, it } from 'vitest';
import { parseBasePropertyValue, readBaseProperties, writeBaseProperty } from '@code-reader/vault-views/base-properties';

describe('画表的笔记属性', () => {
  it('读取原始类型，包括带引号的数字文本、整数、复选框和列表', () => {
    const source = '---\nstatus: "007"\nscore: 8\nread: false\nlabels: [book, fiction]\n---\n# 内容\n';
    const data = readBaseProperties(source);
    expect([...data]).toEqual([['status', '007'], ['score', 8], ['read', false], ['labels', ['book', 'fiction']]]);
  });

  it('只改动目标属性，保留 BOM、CRLF、行尾注释、精确数值和正文', () => {
    const source = '\uFEFF---\r\nstatus: planned   # keep\r\nlarge: 9007199254740993\r\n---\r\n# 内容\r\n';
    expect(writeBaseProperty(source, 'status', 'done')).toBe(source.replace('planned', 'done'));
    expect(readBaseProperties(source).get('large')).toBe(9007199254740993n);
  });

  it('可添加、替换块列表或清除属性，未闭合头部拒绝写入', () => {
    const source = '---\nlabels:\n  - first\n  - second\nscore: 2\n---\n正文';
    const next = writeBaseProperty(source, 'labels', parseBasePropertyValue('[new, next]'));
    expect(readBaseProperties(next).get('labels')).toEqual(['new', 'next']);
    expect(writeBaseProperty(next, 'labels', undefined)).toBe('---\nscore: 2\n---\n正文');
    expect(writeBaseProperty('# 内容\n', '状态', '完成')).toBe('---\n状态: 完成\n---\n# 内容\n');
    expect(() => writeBaseProperty('---\n没闭合', '状态', '完成')).toThrow(/未闭合/);
    expect(() => writeBaseProperty('---\nstatus: &state planned\ncopy: *state\n---\n', 'status', 'done')).toThrow(/锚点/);
  });

  it('保留合法顶层缩进、流式映射的原样，以及字面分隔线后的备注', () => {
    const map = '---\n  existing: keep\n  other: preserve\n---\n正文';
    expect(writeBaseProperty(map, 'new', 'ok')).toBe(map.replace('  other: preserve\n', '  other: preserve\n  new: ok\n'));
    const literal = '---\nstatus: old # 保留备注\n---\n正文';
    const next = writeBaseProperty(literal, 'status', '---');
    expect(next).toContain('status: "---" # 保留备注');
    expect(readBaseProperties(next).get('status')).toBe('---');
    const flow = '---\n{status: old , unchanged: [true, false] } # 保留\n---\n正文';
    const edited = writeBaseProperty(flow, 'status', '---');
    expect(readBaseProperties(edited).get('status')).toBe('---');
    expect(edited).toContain(' , unchanged: [true, false] } # 保留');
    expect(writeBaseProperty(flow, 'status', undefined)).toContain(' unchanged: [true, false] } # 保留');
    expect(() => writeBaseProperty('---\n&key status: old\nother: *key\n---\n', 'status', undefined)).toThrow(/锚点/);
  });

  it('不重写未变更的块标量，支持无缩进列表转换及长多行值', () => {
    const block = '---\ntext: | # 原备注\n  内容\n---\n正文';
    expect(writeBaseProperty(block, 'text', '内容\n')).toBe(block);
    const value = '第一行'.repeat(28) + '\n下一行';
    const changed = writeBaseProperty(block, 'text', value);
    expect(changed).toContain('# 原备注');
    expect(readBaseProperties(changed).get('text')).toBe(value);
    const list = '---\nstatus:\n- option\n---\n正文';
    expect(readBaseProperties(writeBaseProperty(list, 'status', 'updated')).get('status')).toBe('updated');
  });
});
