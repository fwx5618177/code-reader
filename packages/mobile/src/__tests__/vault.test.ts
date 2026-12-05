import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { applySourceChanges } from '../source-text';
import { resolveNoteLink, titleAsPath } from '../vault-paths';
import { markdownReferences, previewMarkdown } from '../markdown';
import { makeExcerpt, resolveAttachmentLink } from '../reading-links';
import { canvasEntryLookup, canvasReferences } from '../canvas-links';

describe('移动端原目录编辑', () => {
  it('编辑时保留原文件的 BOM、CRLF、混合换行和未编辑的 YAML', () => {
    const source = '\uFEFF---\r\nstatus: 正在读\n---\r\n正文\r脚注';
    const state = EditorState.create({ doc: source });
    const position = state.doc.line(4).to;
    const change = state.changes({ from: position, insert: '。\n下一行' });
    expect(applySourceChanges(source, change)).toBe('\uFEFF---\r\nstatus: 正在读\n---\r\n正文。\r\n下一行\r脚注');
  });

  it('双链优先匹配同目录，支持相对路径，对歧义和越界目标都不猜测', () => {
    const paths = ['日记/今天.md', '笔记/今天.md', '归档/周记.md', '随笔.txt'];
    expect(resolveNoteLink('今天', '日记/索引.md', paths)).toBe('日记/今天.md');
    expect(resolveNoteLink('../归档/周记', '日记/索引.md', paths)).toBe('归档/周记.md');
    expect(resolveNoteLink('今天', '索引.md', paths)).toBeUndefined();
    expect(resolveNoteLink('../../归档/周记', '日记/索引.md', paths)).toBeUndefined();
    expect(titleAsPath('复盘.md', '日记/索引.md')).toBe('日记/复盘.md');
    expect(titleAsPath('../复盘', '')).toBeUndefined();
  });

  it('画布和 Base 使用各自原扩展名，并走同一套授权库内链接解析', () => {
    const paths = ['项目/需求.canvas', '项目/计划.base', '归档/计划.base', '项目/计划.md'];
    expect(resolveNoteLink('需求.canvas', '项目/索引.md', paths)).toBe('项目/需求.canvas');
    expect(resolveNoteLink('../归档/计划.base', '项目/索引.md', paths)).toBe('归档/计划.base');
    expect(resolveNoteLink('计划.base', '索引.md', paths)).toBeUndefined();
    expect(titleAsPath('需求', '项目/索引.md', '.canvas')).toBe('项目/需求.canvas');
    expect(titleAsPath('计划.BASE', '项目/索引.md', '.base')).toBe('项目/计划.BASE');
  });

  it('画布文件卡片和 Markdown 文本卡片都进入反向链接解析', () => {
    const geometry = { x: 0, y: 0, width: 180, height: 120 };
    const layout = JSON.stringify({ nodes: [
      { ...geometry, id: 'a', type: 'file', file: '记录/A%20B.md', subpath: '#页' },
      { ...geometry, id: 'b', type: 'text', text: '[[../资料/提纲]] 以及 `[[假的]]`' },
      { ...geometry, id: 'c', type: 'file', file: '../../假的.md' },
    ], edges: [] });
    const paths = ['画布/当天.canvas', '记录/A%20B.md', '记录/A B.md', '资料/提纲.md', '假的.md'];
    const resolveFile = canvasEntryLookup(paths);
    const refs = canvasReferences(layout);
    expect([...refs.files].map(resolveFile)).toEqual(['记录/A%20B.md']);
    expect([...refs.notes].map((target) => resolveNoteLink(target, '画布/当天.canvas', paths))).toEqual(['资料/提纲.md']);
    expect(canvasReferences('{')).toEqual({ files: new Set(), notes: new Set() });
  });

  it('预览正确呈现双链，反链忽略代码和转义，并把原文 HTML 显示为文本', () => {
    const source = '\uFEFF---\n标签: [私人]\n---\n# 正文\n\n[[笔记#某节|查看]] `[[代码]]` \\[[转义]]\n\n![[摘录]]\n\n<script>alert(1)</script>';
    const html = previewMarkdown(source);
    expect(html).toContain('data-wiki-target="笔记" data-wiki-heading="某节">查看</a>');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('私人');
    expect(markdownReferences(source)).toEqual(new Set(['笔记', '摘录']));
  });

  it('仅在启用嵌入的预览中识别 query 围栏，并安全保留查询文字', () => {
    const source = '```query\nfile:"笔记 & <img onerror=x>"\n```\n\n```text\ntag:示例\n```';
    const html = previewMarkdown(source, true);
    expect(html).toContain('data-vault-query="file:&quot;笔记 &amp; &lt;img onerror=x&gt;&quot;"');
    expect(html).not.toContain('<img onerror');
    expect(html).toContain('tag:示例');
    expect(previewMarkdown(source)).not.toContain('data-vault-query');
  });

  it('附件引用优先同目录并校验越界，摘录与包含保留字符的原文件保持关联', () => {
    const files = ['报告/资料/录音.wav', '旧稿/录音.wav', '报告/图 #1.png', '报告/合同.pdf'];
    expect(resolveAttachmentLink('./资料/录音.wav', '报告/正文.md', files)).toBe('报告/资料/录音.wav');
    expect(resolveAttachmentLink('录音.wav', '索引.md', files)).toBeUndefined();
    expect(resolveAttachmentLink('../../旧稿/录音.wav', '报告/正文.md', files)).toBeUndefined();
    expect(resolveAttachmentLink('https://sample.invalid/录音.wav', '报告/正文.md', files)).toBeUndefined();
    expect(resolveAttachmentLink('图%20%231.png', '报告/正文.md', files)).toBe('报告/图 #1.png');
    expect(makeExcerpt('报告/图 #1.png', '片段一\n片段二', 'page=2')).toContain('[[/报告/图 %231.png#page=2|图 #1.png]]\n\n> 片段一\n> 片段二');
  });

  it('标准图片和库内嵌入保留源地址供授权解析，HTML 不直接加载文件地址', () => {
    const html = previewMarkdown('![图](图%20A.png)\n\n正文 ![[片段.webm]]。\n\n![[书.pdf#page=2]]');
    expect(html).toContain('data-vault-media="图%20A.png"');
    expect(html).toContain('data-vault-embed="片段.webm"');
    expect(html).toContain('data-vault-embed="书.pdf" data-vault-location="page=2"');
    expect(html).not.toMatch(/<img[^>]+src=/i);
  });
});
