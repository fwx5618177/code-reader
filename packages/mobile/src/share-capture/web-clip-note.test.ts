import { describe, expect, it } from 'vitest';
import {
  dailyNoteFileName, dailyNoteHeading, hasWebClip, insertWebClip, localDayKey,
  parseWebClipDestination, resolveWebClipPath, webClipMarkerPrefix,
} from '@code-reader/vault-views/web-clip-note';

const clip = {
  id: 'f15c6e98-fe6f-4f57-85b7-aac98f4abd12', receipt: 'a'.repeat(64), title: '网页 [笔记]',
  url: 'https://example.test/path?q=a&b=2', mode: 'selection' as const, capturedAt: Date.parse('2026-12-05T06:30:00Z'),
  markdown: '## 原始选区\r\n\r\n这段内容有 **格式**。\r\n',
};

describe('剪藏写入共享 Markdown', () => {
  it('文首放在原始 frontmatter 后面并保留 BOM、CRLF 与完整正文', () => {
    const header = '\uFEFF---\r\ntags: [旧标签]\r\n---\r\n';
    const body = '\r\n# 已有笔记\r\n\r\n正文。';
    const result = insertWebClip(header + body, clip, 'top');
    expect(result.startsWith(header)).toBe(true);
    expect(result.endsWith(body)).toBe(true);
    expect(result.slice(header.length, -body.length)).toContain(`\r\n${webClipMarkerPrefix(clip.id)}${clip.receipt} -->\r\n\r\n## 网页 \\[笔记\\]`);
    expect(result).toContain('https://example.test/path?q=a&amp;b=2');
    expect(result).toContain(clip.markdown);
  });

  it('重试识别同一剪藏，内容改变或已有多个同 ID 块时拒绝修改', () => {
    const original = '\uFEFF# 保存前\n\n原内容。';
    const saved = insertWebClip(original, clip, 'bottom');
    expect(saved.startsWith(original)).toBe(true);
    expect(hasWebClip(saved, clip)).toBe(true);
    expect(insertWebClip(saved, clip, 'top')).toBe(saved);
    expect(() => insertWebClip(saved, { ...clip, receipt: 'b'.repeat(64) }, 'bottom')).toThrow(/冲突/u);
    expect(() => hasWebClip(`${saved}\n${saved}`, clip)).toThrow(/多处/u);
  });

  it('日记使用本地日历日期，拒绝溢出日期', () => {
    const key = localDayKey(new Date(2026, 11, 5, 23, 50));
    expect(key).toBe('2026-12-05');
    expect(dailyNoteFileName(key)).toBe('日记 2026-12-05.md');
    expect(dailyNoteHeading(key)).toContain('12月5日');
    expect(() => dailyNoteFileName('2026-02-29')).toThrow(/日期/u);
    expect(() => dailyNoteHeading('../笔记.md')).toThrow(/日期/u);
  });
});

describe('剪藏模板的目标建议', () => {
  it('保留原有可选字段，按规范保留明确的新建、笔记和日记建议', () => {
    expect(parseWebClipDestination(undefined)).toBeUndefined();
    expect(parseWebClipDestination({ kind: 'new' })).toEqual({ kind: 'new' });
    expect(parseWebClipDestination({ kind: 'new', directory: '资料/%2F' })).toEqual({ kind: 'new', directory: '资料/%2F' });
    expect(parseWebClipDestination({ kind: 'note', path: '资料/文章.MARKDOWN', placement: 'top' })).toEqual({
      kind: 'note', path: '资料/文章.MARKDOWN', placement: 'top',
    });
    expect(parseWebClipDestination({ kind: 'daily', placement: 'bottom' })).toEqual({ kind: 'daily', placement: 'bottom' });
  });

  it('拒绝不安全、不能明确解析或带有额外写入指令的建议', () => {
    for (const path of ['/notes.md', 'D:/notes.md', '../notes.md', '.obsidian/notes.md', '资料//notes.md', '资料\\notes.md',
      ' 资料 /notes.md', '资料./notes.md', '资料/notes.txt', '资料/\u0085.md', '资料/\uD800.md', `${'中'.repeat(86)}.md`]) {
      expect(() => parseWebClipDestination({ kind: 'note', path, placement: 'top' }), path).toThrow();
    }
    for (const preset of [null, { kind: 'daily', placement: 'middle' }, { kind: 'daily', placement: 'top', day: '2026-12-06' },
      { kind: 'new', directory: '' }, { kind: 'note', path: '文章.md', placement: 'bottom', workspace: '外部库' }]) {
      expect(() => parseWebClipDestination(preset)).toThrow();
    }
  });

  it('仅匹配准确路径或唯一的 Unicode 等价路径，保留文件实际路径', () => {
    const decomposed = '资料/Cafe\u0301.md';
    const composed = '资料/Café.md';
    expect(resolveWebClipPath([decomposed], composed)).toBe(decomposed);
    expect(resolveWebClipPath([decomposed, composed], composed)).toBe(composed);
    expect(resolveWebClipPath(['其他/Café.md', '资料/café.md'], composed)).toBeUndefined();
    expect(resolveWebClipPath(['a/e\u0301\u0323.md', 'a/e\u0323\u0301.md'], 'a/ẹ́.md')).toBeUndefined();
  });
});
