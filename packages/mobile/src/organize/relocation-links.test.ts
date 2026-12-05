import { describe, expect, it } from 'vitest';
import { createRelocationRewriter } from './relocation-links';

describe('移动知识库链接改写', () => {
  it('移动多层目录时保留仍有效的内链字节，改写跨目录链接及绝对内链', () => {
    const note = 'Work/Old/Note.md';
    const topic = 'Work/Old/Topics/Topic.md';
    const paths = [note, topic, 'Work/Shared/Guide.md', 'Work/Oldish/Note.md', 'Else/Topic.md', 'Outside/Index.md'];
    const moves = new Map([[note, 'Archive/Bundle/Note.md'], [topic, 'Archive/Bundle/Topics/Topic.md']]);
    const rewrite = createRelocationRewriter(paths, moves);
    const source = '\uFEFF[[ ./Topics/Topic #章 | 展示名 ]] [预览](Topics/Topic.md#第1页 "标题")\r\n\r\n[引用][intro] [[原别名#节|保留别名]]\r\n\r\n[intro]: <Topics/Topic.md#节> "原引用标题"\r\n\r\n[目录外](../Shared/Guide.md#外 "外部标题") [[../Shared/Guide#起点|外]]\r\n\r\n[[/Work/Old/Topics/Topic.md#章|旧绝对]]\r\n';
    const aliasRewrite = createRelocationRewriter(paths, moves, (target) => target === '原别名' ? topic : undefined);
    expect(aliasRewrite(source, note)).toBe(source.replace('(../Shared/Guide.md#外', '(../../Work/Shared/Guide.md#外')
      .replace('[[../Shared/Guide#起点', '[[/Work/Shared/Guide.md#起点').replace('/Work/Old/Topics/', '/Archive/Bundle/Topics/'));

    const incoming = '[[/Work/Old/Topics/Topic.md#章 | 入链]] [入口](<../Work/Old/Note.md#锚> "入链标题")\n[[/Work/Oldish/Note.md]] [[Topic]]';
    expect(rewrite(incoming, 'Outside/Index.md')).toBe(incoming.replace('/Work/Old/Topics/', '/Archive/Bundle/Topics/')
      .replace('../Work/Old/Note.md', '../Archive/Bundle/Note.md'));
  });

  it('按目录映射更新 Canvas 根引用，文本卡随源位置变化并保留精确未知字段', () => {
    const board = 'Work/Old/Board.canvas';
    const image = 'Work/Old/Media/image.png';
    const base = 'Work/Old/Overview.base';
    const plain = 'Work/Old/history.txt';
    const paths = [board, image, base, plain, 'Work/Shared/Else.md', 'Work/Oldish/image.png'];
    const moves = new Map([[board, 'Archive/Bundle/Board.canvas'], [image, 'Archive/Bundle/Media/image.png'],
      [base, 'Archive/Bundle/Overview.base'], [plain, 'Archive/Bundle/history.txt']]);
    const rewrite = createRelocationRewriter(paths, moves);
    const source = String.raw`{"nodes":[{"id":"f","type":"file","x":0e+0,"y":0,"width":1,"height":1,"subpath":"#^b","file":"Work\/Old/Media/image.png"},
{"id":"g","type":"group","x":1,"y":1,"width":1,"height":1,"background":"Work/Old/Media/image.png"},
{"id":"s","type":"file","x":2,"y":2,"width":1,"height":1,"file":"Work/Oldish/image.png"},
{"id":"t","type":"text","x":3,"y":3,"width":1,"height":1,"text":"\u4F60\r\n![[./Media/image.png|图]] and ![图](./Media/image.png \"原样\")\n[[../Shared/Else#段|外]] [外](../Shared/Else.md#段)"}],
"extensions":{"file":"Work/Old/Media/image.png","id":90071992547409931234,"order":[3,  1]}}`;
    const canvas = '\uFEFF' + source.replaceAll('\n', '\r\n') + '\r\n';
    expect(rewrite(canvas, board)).toBe(canvas.replace('"file":"Work\\/Old/Media/image.png"', '"file":"Archive/Bundle/Media/image.png"')
      .replace('"background":"Work/Old/Media/image.png"', '"background":"Archive/Bundle/Media/image.png"')
      .replace('[[../Shared/Else#段', '[[/Work/Shared/Else.md#段').replace('](../Shared/Else.md#段', '](../../Work/Shared/Else.md#段'));
    const other = '[[/Work/Old/Media/image.png|字面文本]] [外](../Shared/Else.md#段)';
    expect(rewrite(other, base)).toBe(other);
    expect(rewrite(other, plain)).toBe(other);
  });

  it('保留 Wiki 别名、定位和被转义的文字，只改指向移动目标的引用', () => {
    const rewrite = createRelocationRewriter(['Docs/Old.md', 'Else/Old.md', 'Docs/Index.md'], new Map([['Docs/Old.md', 'Archive/Fresh.md']]));
    const source = '\uFEFF# 欢迎\r\n\r\n[[  Old #标题 | 别名 ]]\r\n\r\n> ![[./Old.md#^block]]\r\n\r\n[[/Else/Old.md]] `[[Old]]` \\[[Old]]\r\n\r\n```md\r\n[[Old]]\r\n```\r\n';
    expect(rewrite(source, 'Docs/Index.md')).toBe(source
      .replace('  Old #标题', '  /Archive/Fresh.md #标题')
      .replace('./Old.md#^block', '/Archive/Fresh.md#^block'));
  });

  it('相对 Markdown 链接和嵌套的图片都保留标题与片段，在源路径变化时重新计算', () => {
    const from = 'Docs/Old.md';
    const to = 'Archive/Fresh.md';
    const rewrite = createRelocationRewriter([from, 'Docs/Index.md', 'Docs/Guide#v2.md', 'Docs/Assets/look & see(1).png'], new Map([[from, to]]));
    const source = '🧭 [![图](<Assets/look & see(1).png#p> "图标题")](Guide%23v2.md#头 \'引导\')\r\n\r\n> [**回到原文**](./Old.md#段 "标题")\r\n\r\n[本站](#本段) [网页](https://example.com/Docs/Old.md)\r\n';
    const next = source.replace('Assets/look & see(1).png', '../Docs/Assets/look%20%26%20see%281%29.png')
      .replace('](Guide%23v2.md', '](../Docs/Guide%23v2.md').replace('./Old.md#段', './Fresh.md#段');
    expect(rewrite(source, from)).toBe(next);
    expect(rewrite(source, 'Docs/Index.md')).toBe(source.replace('./Old.md#段', '../Archive/Fresh.md#段'));
  });

  it('支持别名解析，移动到重名目录时保留其他已定位的引用', () => {
    const from = 'Docs/原稿.md';
    const archive = 'Archive/重名.md';
    const rewrite = createRelocationRewriter([from, archive, 'Docs/重名.md', 'Docs/地图.md'], new Map([[from, 'Archive/新[稿].md']]),
      (address) => address === '写作项目' ? from : undefined);
    expect(rewrite('[[写作项目|别名]] [[目录不存在]]', 'Docs/地图.md')).toBe('[[/Archive/新%5B稿%5D.md|别名]] [[目录不存在]]');
    expect(rewrite('[[重名]] [[#本段]]', from)).toBe('[[/Docs/重名.md]] [[#本段]]');
  });

  it('只改写有效引用式定义，并定位引用块内的多行链接目标', () => {
    const rewrite = createRelocationRewriter(['Docs/Old.md', 'Docs/Index.md'], new Map([['Docs/Old.md', 'Archive/Fresh.md']]));
    const source = '> [内联](\r\n>   <./Old.md#段> "链接标题")\r\n>\r\n> [正文][共享] ![图片][共享]\r\n>\r\n> [共享]:\r\n>   <Old.md#节> \'引用标题\'\r\n> [共享]: Old.md#重复定义\r\n\r\n```md\r\n[伪造]: Old.md\r\n```\r\n';
    expect(rewrite(source, 'Docs/Index.md')).toBe(source.replace('./Old.md#段', '../Archive/Fresh.md#段')
      .replace('<Old.md#节>', '<../Archive/Fresh.md#节>'));
  });

  it('表格中保留分隔符转义，移动后可能改变解析的同名链接仍指向原条目', () => {
    const rewrite = createRelocationRewriter(['Docs/Old.md', 'Else/Old.md', 'Archive/Index.md'], new Map([['Docs/Old.md', 'Archive/Old.md']]));
    const source = '| 指向移动目标 | 原有同名引用 |\n| --- | --- |\n| [[/Docs/Old.md\\|甲]] | [[../Else/Old.md\\|乙]] |\n';
    expect(rewrite(source, 'Archive/Index.md')).toBe(source.replace('/Docs/Old.md', '/Archive/Old.md'));
    const shadow = createRelocationRewriter(['Docs/Fresh.md', 'Else/Old.md', 'Archive/Index.md'], new Map([['Docs/Fresh.md', 'Archive/Old.md']]));
    expect(shadow('[[Old]]', 'Archive/Index.md')).toBe('[[/Else/Old.md]]');
  });

  it('只修改 Canvas 节点引用目标以及文本卡片中的具体 Markdown 区间', () => {
    const path = 'Notes/Board.canvas';
    const from = 'Notes/picture.png';
    const rewrite = createRelocationRewriter([from, path], new Map([[from, 'Archive/image.png']]));
    const source = String.raw`{"nodes":[{"id":"f","type":"file","x":0e+0,"y":0,"width":1,"height":1,"subpath":"#^b","file":"Notes\/picture.png"},
{"id":"g","type":"group","x":1,"y":1,"width":1,"height":1,"background":"Notes/picture.png"},
{"id":"p","type":"text","x":2,"y":2,"width":1,"height":1,"text":"\u4F60\r\n![[picture.png|别名]] and ![图](./picture.png \"标题\")\n"}],
"plugin":{"file":"Notes/picture.png","precise":90071992547409931234,"order":[3,  1]}}`;
    const canvas = '\uFEFF' + source.replaceAll('\n', '\r\n') + '\r\n';
    expect(rewrite(canvas, path)).toBe(canvas.replace('"file":"Notes\\/picture.png"', '"file":"Archive/image.png"')
      .replace('"background":"Notes/picture.png"', '"background":"Archive/image.png"')
      .replace('![[picture.png', '![[/Archive/image.png').replace('](./picture.png', '](../Archive/image.png'));
    expect(rewrite(source.slice(0, -1), path)).toBe(source.slice(0, -1));
  });
});
