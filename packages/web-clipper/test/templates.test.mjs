import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  TEMPLATE_STORAGE_KEY, matchTemplate, parseTemplateJSON, prepareClipTemplate, readTemplates, renderTemplate,
  serializeTemplates, validateTemplate, writeTemplates,
} from '../src/templates.js';

const FIRST = '06e5db04-be79-44b9-88c0-71d05e20ab21';
const SECOND = 'a20d0312-780e-4efa-a62d-2eef8f7d2a25';
const now = new Date('2026-12-05T00:10:00+08:00');
const page = {
  title: '[网页] & 标题',
  url: 'https://example.com/library/(index)?label=&copy;',
  article: '# 剪藏\r\n\r\n- **原正文**\n\n`{{author}}`  \n',
  selection: ' **选中内容** \r\n',
  metadata: { author: '*作者*\n<iframe>', description: '空格 & 描述', publishedAt: '2026-10-22', siteName: '资料站', types: ['NewsArticle'] },
};

function template(fields = {}) {
  return { id: FIRST, name: '资料', rules: [], title: '{{title}}', markdown: '{{content}}', mode: 'auto', ...fields };
}

test('规范化模板字段并往返导入导出，保存原始正文模板和优先顺序', () => {
  const raw = template({ id: FIRST.toUpperCase(), name: '  资料 ', rules: [' ', ' example.com/library ', 'schema:NewsArticle'], markdown: '\n{{content}}\r\n' });
  const expected = template({ rules: ['example.com/library', 'schema:NewsArticle'], markdown: '\n{{content}}\r\n' });
  const other = template({ id: SECOND, mode: 'article' });
  assert.deepEqual(validateTemplate(raw), expected);
  const json = serializeTemplates([raw, other]);
  assert.deepEqual(JSON.parse(json), { version: 1, templates: [expected, other] });
  assert.deepEqual(parseTemplateJSON(json), [expected, other]);
});

test('模板 JSON 往返保留保存目标，并继续读取没有目标的旧模板', () => {
  const old = template();
  const current = template({ id: SECOND, destination: { kind: 'note', path: '研究/🧪 记录.MARKDOWN', placement: 'top' } });
  assert.deepEqual(parseTemplateJSON(serializeTemplates([old, current])), [old, current]);
  assert.equal(Object.hasOwn(validateTemplate(old), 'destination'), false);
  const invalid = template({ destination: { kind: 'note', path: '研究/.obsidian/记录.md', placement: 'top' } });
  assert.throws(() => parseTemplateJSON(JSON.stringify({ version: 1, templates: [invalid] })), /路径/u);
  assert.throws(() => serializeTemplates([invalid]), /路径/u);
});

test('拒绝未知变量、非规范字段、重复标识和超限集合', () => {
  for (const fields of [
    { id: `${FIRST}\n` }, { name: ' ' }, { name: '字'.repeat(81) }, { mode: 'anything' },
    { rules: 'example.com' }, { rules: [17] }, { rules: Array(21).fill('example.com') },
    { title: '{{password}}' }, { title: '{{title' }, { markdown: '{{title {{author}}}}' },
    { title: 'x'.repeat(4097) }, { markdown: 'x'.repeat(65_537) },
  ]) assert.throws(() => validateTemplate(template(fields)), undefined, JSON.stringify(Object.keys(fields)));
  assert.throws(() => serializeTemplates([template(), template({ id: FIRST.toUpperCase() })]));
  assert.throws(() => serializeTemplates(Array(51).fill(template())));
  assert.throws(() => serializeTemplates(Array.from({ length: 17 }, (_, n) => template({
    id: `${FIRST.slice(0, -2)}${n.toString(16).padStart(2, '0')}`, markdown: 'x'.repeat(65_536),
  }))));
  assert.throws(() => parseTemplateJSON(' '.repeat(1_048_577)));
  for (const json of ['{', '[]', '{"version":2,"templates":[]}', '{"version":1}', '{"version":"1","templates":[]}']) {
    assert.throws(() => parseTemplateJSON(json));
  }
});

test('存储同步往返，校验失败不会替换原有资料', () => {
  const storage = new Map();
  const local = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  assert.equal(TEMPLATE_STORAGE_KEY, 'codeReaderClipTemplates');
  assert.deepEqual(readTemplates(local), []);
  writeTemplates(local, [template()]);
  assert.equal(storage.get(TEMPLATE_STORAGE_KEY), serializeTemplates([template()]));
  assert.throws(() => writeTemplates(local, [template({ markdown: '{{secret}}' })]));
  assert.deepEqual(readTemplates(local), [template()]);
  local.setItem(TEMPLATE_STORAGE_KEY, '');
  assert.throws(() => readTemplates(local));
});

test('匹配优先顺序、同一模板的任一规则，以及 URL 路径段边界', () => {
  const manual = validateTemplate(template({ rules: [' '] }));
  const exact = validateTemplate(template({ rules: ['https://example.com:8443/library/'] }));
  const local = validateTemplate(template({ rules: ['http://127.0.0.1:8787/library/'] }));
  const broad = validateTemplate(template({ id: SECOND, rules: ['example.com/library', 'schema:NewsARTICLE'] }));
  assert.equal(matchTemplate([manual, exact, broad], { ...page, url: 'https://example.com:8443/library?query=1' }), exact);
  assert.equal(matchTemplate([broad, exact], { ...page, url: 'https://example.com:8443/library/book/2' }), broad);
  assert.equal(matchTemplate([exact], { url: page.url }), undefined);
  assert.equal(matchTemplate([local], { url: 'http://127.0.0.1:8787/library/story' }), local);
  assert.equal(matchTemplate([local], { url: 'https://127.0.0.1:8787/library/story' }), undefined);
  assert.equal(matchTemplate([local], { url: 'http://127.0.0.1:8788/library/story' }), undefined);
  assert.equal(matchTemplate([broad], { url: 'http://example.com:8080/library' }), broad);
  assert.equal(matchTemplate([broad], { url: 'http://example.com/library-index' }), undefined);
  assert.equal(matchTemplate([broad], { url: 'https://example.com/library%2Fprivate' }), undefined);
  assert.equal(matchTemplate([broad], { url: 'https://sub.example.com/library' }), undefined);
  assert.equal(matchTemplate([manual], page), undefined);
  assert.equal(matchTemplate([broad], { ...page, url: 'https://unrelated.test/' }), broad);
  assert.equal(matchTemplate([broad], { url: 'https://unrelated.test/', metadata: { types: ['Article', 'NewsArticleOther'] } }), undefined);
});

test('通配符只匹配真实子域，拒绝混淆网址和规则', () => {
  const wildcard = validateTemplate(template({ rules: ['*.example.com/library'] }));
  for (const url of ['https://mobile.example.com/library', 'http://a.b.example.com/library/item']) {
    assert.equal(matchTemplate([wildcard], { url }), wildcard);
  }
  for (const url of [
    'https://example.com/library', 'https://notexample.com/library', 'https://example.com.evil.test/library',
    'https://user@mobile.example.com/library', 'https://@mobile.example.com/library',
    'https://.example.com/library', 'https://m..example.com/library', 'https://%6D.example.com/library',
    'ftp://mobile.example.com/library', 'https:\\mobile.example.com/library',
  ]) assert.equal(matchTemplate([wildcard], { url }), undefined, url);

  for (const rule of [
    'ftp://example.com/x', '//example.com/x', 'javascript:alert(1)', 'https://u:p@example.com/x',
    'https://@example.com/x', 'https://example.com%2Fevil.test/library', 'https://example.com:65536/',
    'https://example.com:/x', 'https://example.com\\evil.test/a', 'http://*.example.com/x',
    'https://*.example.com/x', 'ex..ample.com/x', 'example.com/path/../secret', 'example.com/a/%2e%2e/x',
    'example.com/a%2fb', 'example.com/a%5cb', 'example.com/%zz', 'example.com/a?x=1', 'example.com/#x',
    'schema:', 'schema:.*', '127.1/x', 'example.com/' + 'x'.repeat(2049),
  ]) assert.throws(() => validateTemplate(template({ rules: [rule] })), undefined, rule);
});

test('文本变量使用 Markdown 转义和原样正文插槽，链接目标及日期稳定', () => {
  const supplied = template({
    title: '{{title}} · {{ author }}',
    markdown: [
      '# {{title}}', '{{description}}', '{{author}}', '{{publishedAt}} · {{siteName}}',
      '[来源]({{url}})', '{{hostname}} · {{date}} · {{mode}}', '{{content}}',
    ].join('\n'),
  });
  const result = renderTemplate(supplied, { page, mode: 'article', now });
  assert.equal(result.title, '[网页] & 标题 · *作者* <iframe>');
  assert.match(result.markdown, /^# \\\[网页\\\] &amp; 标题\n空格 &amp; 描述\n\\\*作者\\\* &lt;iframe&gt;\n/u);
  assert.match(result.markdown, /2026\\?-10\\?-22 · 资料站/u);
  assert.match(result.markdown, /\[来源\]\(https:\/\/example\.com\/library\/%28index%29\?label=&amp;copy;\)/u);
  assert.match(result.markdown, /example\\?\.com · 2026-12-04 · article/u);
  assert.ok(result.markdown.endsWith(`\n${page.article}`));
  assert.deepEqual(renderTemplate(template(), { page, mode: 'selection', now }), { title: page.title, markdown: page.selection });
  assert.deepEqual(renderTemplate(template(), { page, mode: 'link', now }), { title: page.title, markdown: '' });
  assert.equal(renderTemplate(template({ markdown: '{{url}}' }), { page: { url: 'file:///private' }, mode: 'link', now }).markdown, '');
  const quoted = { ...page, metadata: { author: `O'Reilly "Guide"` } };
  assert.equal(renderTemplate(template({ markdown: '{{author}}' }), { page: quoted, mode: 'link', now }).markdown, 'O&#39;Reilly &quot;Guide&quot;');
});

test('标题回退且截取时不拆分代理对，并限制正文模板的重复展开', () => {
  assert.equal(renderTemplate(template({ title: '  {{author}} ' }), { page: { title: ' 原网页标题 ' }, mode: 'link', now }).title, '原网页标题');
  assert.equal(renderTemplate(template({ title: '\ud83d' }), { page, mode: 'link', now }).title, page.title);
  const title = '甲'.repeat(511) + '😀' + '尾';
  assert.equal(renderTemplate(template(), { page: { title }, mode: 'link', now }).title, '甲'.repeat(511));
  assert.throws(() => renderTemplate(template({ markdown: '{{content}}'.repeat(80) }), {
    page: { ...page, article: 'x'.repeat(60_000) }, mode: 'article', now,
  }), /模板输出过大/u);
});

test('模板在标题和正文处理嵌套条件、筛选器及空值回退，保留 CRLF', () => {
  const page = { title: '日报', url: 'https://example.test/notes', article: '**原样**', metadata: { author: '  Ada  ' } };
  const title = '{% if author and not siteName %}{{author|trim|upper}} · {{title}}{% else %}{{title}}{% endif %}';
  const markdown = ['{% if author %}', '作者：{{author|trim|upper}}',
    '  {% if description %} ', '简介：{{description}}', '\t{% elseif siteName contains "学院" %}', '{{siteName}}',
    '{% else %}', '简介：{{description ?? "暂无"}}', '{% endif %}', '{% endif %}', '{{content}}'].join('\r\n');
  const compiled = validateTemplate(template({ title, markdown }));
  assert.deepEqual(renderTemplate(compiled, { page, mode: 'article' }), {
    title: 'ADA · 日报', markdown: '作者：ADA\r\n简介：暂无\r\n**原样**',
  });
  assert.equal(renderTemplate(compiled, { page: { ...page, metadata: {} }, mode: 'article' }).markdown, '**原样**');
});

test('引号中的结束符按数据处理，网页字段不作为第二层模板解释', () => {
  const compiled = validateTemplate(template({
    title: '{% if title contains "%}" %}有分隔符{% else %}无{% endif %}',
    markdown: '{{description ?? "结束符 }}"}}\n{{content|trim}}',
  }));
  const page = { title: '网页 %}', url: 'https://example.test', article: '  {{title}}  ' };
  const result = renderTemplate(compiled, { page, mode: 'article' });
  assert.equal(result.title, '有分隔符');
  assert.equal(result.markdown, '结束符 \\}\\}\n{{title}}');
});

test('在保存模板前拒绝缺失结束的条件、重复 else 和未知筛选器', () => {
  for (const markdown of ['{% if title %}x', '{% else %}x', '{% if title %}a{% else %}b{% else %}c{% endif %}',
    '{{title|undefined_filter}}', '{{title ?? }}', `${'{% if title %}'.repeat(40)}x${'{% endif %}'.repeat(40)}`]) {
    assert.throws(() => validateTemplate(template({ markdown })), /模板|条件|表达式|筛选器/u, markdown);
  }
});

test('限制反复处理大段正文的工作量，跳过未选择的条件分支', () => {
  const article = ' '.repeat(2_000_000);
  const repeated = '{{content|trim}}'.repeat(36);
  const page = { url: 'https://example.test', article };
  assert.throws(() => renderTemplate(template({ markdown: repeated }), { page, mode: 'article' }), /模板运算量过大/u);
  assert.equal(renderTemplate(template({ markdown: `{% if author %}${repeated}{% else %}略{% endif %}` }), {
    page, mode: 'article',
  }).markdown, '略');
});

test('剪藏模板复用选择器结果，按顺序遍历并保留正文片段的 Markdown', () => {
  const title = '{% set label = selector:.name|trim %}{{label ?? title}}';
  const markdown = ['{% set rows = selector:.row %}', '{% for row in rows %}',
    '{{loop.index}}. {{row}}{% if not loop.last %} · 待续{% endif %}', '{% endfor %}',
    '{% for absent in selector:.missing %}不应显示{{absent}}{% endfor %}',
    '{% if rows contains "二" %}{{selectorHtml:#details}}{% endif %}', '{{selector:.name}}'].join('\n');
  const rendered = renderTemplate(validateTemplate(template({ title, markdown })), {
    page, mode: 'link', now, fieldItems: [['  目录  '], ['[一]', '二'], [], ['**摘要**']],
  });
  assert.deepEqual(rendered, { title: '目录', markdown: '1. \\[一\\] · 待续\n2. 二\n\n**摘要**\n  目录  ' });
});

test('循环可以嵌套，变量在参与循环的字段内生效，跳过无值分支', () => {
  const markdown = ['{% set cells = selector:.cell %}', '{% for row in selector:.row %}', '{% set prefix = row|upper %}',
    '{% for cell in cells %}', '{{prefix}}/{{cells[loop.index0]}} ({{row_index}},{{cell_index}}){% if loop.first %}＊{% endif %}', '{% endfor %}',
    '{% endfor %}'].join('\n');
  const result = renderTemplate(validateTemplate(template({ markdown })), { page, mode: 'link', now,
    fieldItems: [['x', 'y'], ['a', 'b']] });
  assert.equal(result.markdown, 'A/x (0,0)＊\nA/y (0,1)\nB/x (1,0)＊\nB/y (1,1)\n');

  for (const invalid of ['{% for row in selector:.row %}{{row}}', '{% endfor %}',
    '{% for row in selector:.row %}{% endif %}', '{% for row in selector:.row %}{% endfor %}{{row}}',
    '{% set broken %}', '{{loop.index}}']) {
    assert.throws(() => validateTemplate(template({ markdown: invalid })), /模板|循环|条件/u, invalid);
  }
});

test('标题和正文共用去重后的提取请求，并限制选择器数量和嵌套循环工作量', () => {
  assert.deepEqual(prepareClipTemplate(template({ title: '{{selector:a?HREF}}', markdown: '{{selector:a?href}}' })).requests,
    [{ css: 'a', attribute: 'href', format: 'text' }]);
  const tooMany = Array.from({ length: 21 }, (_, index) => `{{selector:.entry${index}}}`).join('');
  assert.throws(() => validateTemplate(template({ markdown: tooMany })), /20 个网页字段/u);
  const nested = '{% for row in selector:.row %}{% for cell in selector:.row %}{% endfor %}{% endfor %}';
  assert.throws(() => renderTemplate(template({ markdown: nested }), {
    page, mode: 'link', now, fieldItems: [Array(65).fill('匹配')],
  }), /模板循环次数过多/u);
});

test('JSON-LD 字段、公开元数据和 CSS 可共用一个剪藏模板', () => {
  const title = '{{meta:property:og:title}} · {{schema:@Product:name}}';
  const markdown = ['{% if schema:@Product:offers.price < 10 %}折扣价：{{schema:@Product:offers.price}}{% endif %}',
    '{% for author in schema:@Article:author %}', '- {{author.name}}{% if author.verified %} ✓{% endif %}', '{% endfor %}',
    '{{schema:author[*].name|join:" / "}}', '{{selector:.caption}}', '{{meta:property:OG:TITLE}}',
    '{{schema:@Product:brand.name ?? "品牌未标注"}}'].join('\n');
  const supplied = validateTemplate(template({ title, markdown }));
  const compiled = prepareClipTemplate(supplied);
  assert.equal(compiled.requests.length, 7);
  assert.deepEqual(compiled.requests[0], { kind: 'meta', attribute: 'property', key: 'og:title' });
  assert.deepEqual(compiled.requests[2], { kind: 'schema', type: 'Product', path: ['offers', 'price'] });
  const result = compiled.render({ page, mode: 'link', now, fieldItems: [
    '网页资料', '原始商品', 9, [{ name: 'Ada', verified: true }, { name: 'Lin [编辑]', verified: false }],
    ['Ada', 'Lin [编辑]'], ['页面说明'], null,
  ] });
  assert.deepEqual(result, {
    title: '网页资料 · 原始商品',
    markdown: '折扣价：9\n- Ada ✓\n- Lin \\[编辑\\]\nAda / Lin \\[编辑\\]\n页面说明\n网页资料\n品牌未标注',
  });
});

test('结构化数据保持数值、布尔和来源文本，不执行网页中的模板或 HTML', () => {
  const markdown = ['{% set data = schema:offers %}', '{{data.price ?? "缺少价格"}}',
    '{{data.enabled ?? "未开启"}}', '{{data.name}}', '[来源]({{data.url}})'].join('\n');
  const result = renderTemplate(template({ markdown }), { page, mode: 'link', now, fieldItems: [{
    price: 0, enabled: false, name: '<b>{{title}}</b>', url: 'https://example.test/(details)',
  }] });
  assert.equal(result.markdown, '缺少价格\n未开启\n&lt;b&gt;\\{\\{title\\}\\}&lt;/b&gt;\n[来源](https://example.test/%28details%29)');
});

test('AI 提示词在标题与正文之间去重，模型返回的内容保留换行并按普通文本处理', () => {
  const selected = validateTemplate(template({ title: '{{prompt:"总结此页"|trim}}',
    markdown: '{{"总结此页"|prompt|trim}}\n{{prompt:"提炼论点"}}', aiContext: '{{selector:.abstract}}' }));
  const program = prepareClipTemplate(selected);
  assert.deepEqual(program.prompts, [{ id: 'p1', question: '总结此页' }, { id: 'p2', question: '提炼论点' }]);
  const input = { page, mode: 'link', now, fieldItems: [['片段 [原样]']] };
  assert.deepEqual(program.aiContext(input), { text: '片段 [原样]', shortened: false });
  const output = program.render({ ...input, aiAnswers: {
    p1: '  单行结果  ', p2: '- 甲\n**乙** {{title}} <img src=x>',
  } });
  assert.deepEqual(output, { title: '单行结果', markdown: '单行结果\n\\- 甲\n\\*\\*乙\\*\\* \\{\\{title\\}\\} &lt;img src\\=x&gt;' });
  assert.deepEqual(parseTemplateJSON(serializeTemplates([selected])), [selected]);
});

test('默认 AI 上下文跟随当前剪藏范围，并保留完整 UTF-8 字符', () => {
  const selected = validateTemplate(template({ markdown: '{{"提炼论点"}}', implicitPrompts: true }));
  const program = prepareClipTemplate(selected);
  assert.equal(program.aiContext({ page, mode: 'selection', now }).text, page.selection);
  const longPage = { ...page, article: '甲'.repeat(21_845) + '😀' + '余' };
  assert.deepEqual(program.aiContext({ page: longPage, mode: 'article', now }), { text: '甲'.repeat(21_845), shortened: true });
  assert.throws(() => validateTemplate(template({ markdown: '{{prompt:"正文"}}', aiContext: '{{prompt:"嵌套"}}' })), /提问/u);
});
