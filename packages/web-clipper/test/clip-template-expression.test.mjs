import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileClipCondition, compileClipValue } from '../src/clip-template-expression.js';
import { compileClipTemplate } from '../src/clip-template.js';

const variables = new Set(['title', 'description', 'url', 'content', 'mode']);
const values = { title: '  A b A  ', description: '   ', url: 'https://example.test/', content: '第一段\n第二段', mode: 'article' };

function compileFilter(name, args) {
  switch (name) {
    case 'trim':
      assert.deepEqual(args, []);
      return (value) => value.trim();
    case 'upper':
      assert.deepEqual(args, []);
      return (value) => value.toUpperCase();
    case 'truncate':
      assert.equal(typeof args[0], 'number');
      return (value) => value.length > args[0] ? value.slice(0, args[0]) + (args[1] ?? '') : value;
    case 'replace':
      assert.equal(args.length, 2);
      return (value) => value.replaceAll(...args);
    case 'assertBoolean':
      assert.deepEqual(args, [true]);
      return (value) => value;
    case 'unexpected':
      return () => assert.fail('不应执行短路分支中的筛选器');
    default:
      throw new Error('未知的模板筛选器。');
  }
}

const value = (source, scope = values, spend) => compileClipValue(source, variables, compileFilter)(scope, spend);
const condition = (source, scope = values, spend) => compileClipCondition(source, variables, compileFilter)(scope, spend);

test('筛选器参数在编译时解码，并保留处理后变量的来源', () => {
  assert.deepEqual(value(' title | trim | replace:"A":"X" | truncate:(3,"…") '), { value: 'X b…', variable: 'title' });
  assert.deepEqual(value('title|trim|truncate:3'), { value: 'A b', variable: 'title' });
  assert.deepEqual(value('content|assertBoolean:true'), { value: values.content, variable: 'content' });
  assert.deepEqual(value(String.raw`"a\\b\"c\'d\n\r\t\u4e2d\uD83D\uDE00"`), { value: "a\\b\"c'd\n\r\t中😀" });
  assert.deepEqual(value('-12.5e1'), { value: '-12.5e1' });
  assert.deepEqual(value('false'), { value: 'false' });
});

test('空值回退优先执行每条分支自己的筛选器，并短路其余分支', () => {
  assert.deepEqual(value('description|trim ?? url ?? content|unexpected'), { value: values.url, variable: 'url' });
  assert.deepEqual(value('title ?? url|trim'), { value: values.title, variable: 'title' });
  assert.deepEqual(value('(description ?? title)|trim'), { value: 'A b A', variable: 'title' });
  assert.deepEqual(value('description ?? "  备用值  "'), { value: '  备用值  ' });
  assert.deepEqual(value('description ?? false ?? 0 ?? "备用值"'), { value: '备用值' });
  assert.deepEqual(value('description ?? "0" ?? "备用值"'), { value: '0' });
  assert.deepEqual(value('description ?? ""'), { value: '' });
  assert.deepEqual(value('description', Object.create({ description: '继承的字段' })), { value: '', variable: 'description' });
  assert.deepEqual(value('description', { get description() { assert.fail('模板不调用取值器'); } }), { value: '', variable: 'description' });
});

test('嵌套的逻辑条件、比较、否定和筛选器遵循优先级并短路', () => {
  assert.equal(condition('mode == "article" or false && content|unexpected'), true);
  assert.equal(condition('false and content|unexpected or mode == "link"'), false);
  assert.equal(condition('not (mode == "link" || ! (title|trim contains "b"))'), true);
  assert.equal(condition('not title contains "a" && title contains "A"'), true);
  assert.equal(condition('(description ?? "and") == "and"'), true);
  assert.equal(condition('description'), false);
  assert.equal(condition('"   " || false'), false);
  assert.equal(condition('"false" && !false'), true);
  assert.equal(condition('0 or -0.0 or false'), false);
  assert.equal(condition('"0" and 0.25'), true);
  assert.equal(condition('!not false'), false);
});

test('只有明确数字和完整十进制文本参与数值比较，其他比较保留字符串语义', () => {
  const numeric = { ...values, title: ' 2.50 ', description: '10', mode: '0x10' };
  assert.equal(condition('title == 2.5 and title < 10', numeric), true);
  assert.equal(condition('description > 2 && description >= 10', numeric), true);
  assert.equal(condition('mode == 16', numeric), false);
  assert.equal(condition('description < "2"', numeric), true);
  assert.equal(condition('title == "2.5"', numeric), false);
  assert.equal(condition('description != 0', { description: ' ' }), true);
  assert.equal(condition('"Z" > 2', numeric), true);
});

test('编译时拒绝未知名称、不完整表达式及超限语法', () => {
  for (const source of [
    'missing', 'title.constructor', 'title()', 'title[0].prototype', 'title|invalid', 'title|replace:"a":url',
    'title|truncate:(1,)', 'title|trim|', 'title ??', 'title ?? null', 'title ?? ? "a"',
    '"unterminated', '"x\\q"', '"\\uDFFF"', '"\\u0000"', '1e999', '9007199254740993',
    'a'.repeat(4097), 'title' + ' ?? title'.repeat(140),
  ]) assert.throws(() => compileClipValue(source, variables, compileFilter), /[\p{Script=Han}]/u, source);
  for (const source of [
    'true and missing', 'title = "a"', 'title ==', 'title > 1 < 5',
    'title &&', 'title or or mode', '(title', '(title == "a") == false',
    '(title == "a")|trim', '('.repeat(21) + 'title' + ')'.repeat(21),
  ]) assert.throws(() => compileClipCondition(source, variables, compileFilter), /[\p{Script=Han}]/u, source);
});

test('可选运行预算只记实际访问的分支和字符串工作量，预算耗尽立即停止', () => {
  const charges = [];
  const spend = (length) => charges.push(length);
  assert.equal(condition('false && content|unexpected', values, spend), false);
  assert.deepEqual(charges, []);
  assert.equal(condition('title|trim contains "A"', values, spend), true);
  assert.ok(charges.reduce((total, length) => total + length, 0) >= values.title.length);
  assert.throws(() => value('description ?? title', values, () => { throw new Error('模板计算量过大。'); }), /计算量过大/u);
});

function selectorRegistry(detailed = true) {
  const selectors = [];
  const options = { detailed, registerSelector(selector) { selectors.push(selector); return `@selector${selectors.length - 1}`; } };
  return { options, selectors };
}

test('注册文本、属性和安全 Markdown 选择器，筛选器和回退不误拆 CSS', () => {
  const { options, selectors } = selectorRegistry();
  const extract = compileClipValue('selector:article > .price:nth-child(2n + 1) ?? selector:"article [data-x=\'a|b\']"?data-price|trim ?? selectorHtml:.article', variables, compileFilter, options);
  assert.deepEqual(selectors, [
    { css: 'article > .price:nth-child(2n + 1)', format: 'text' },
    { css: "article [data-x='a|b']", attribute: 'data-price', format: 'text' },
    { css: '.article', format: 'markdown' },
  ]);
  assert.deepEqual(extract({ '@selector1': '  25.00  ' }), { value: '25.00', variable: '@selector1' });
  const html = { value: '**摘录**', variable: 'content', items: [{ value: '**摘录**', variable: 'content' }] };
  assert.equal(extract({ '@selector2': html }), html);
});

test('选择器条件可读取数组，有元素的空白数组优先回退，并以完整元素匹配 contains', () => {
  const { options } = selectorRegistry();
  const check = compileClipCondition('(selector:article [data-x="a||b"] contains "甲") && mode == "article"', variables, compileFilter, options);
  const scope = { ...values, '@selector0': { value: '甲\n乙', items: [{ value: '甲' }, { value: '乙' }] } };
  assert.equal(check(scope), true);
  assert.equal(check({ ...scope, '@selector0': { value: '甲乙', items: [{ value: '甲乙' }] } }), false);
  const truthy = compileClipCondition('selector:.flag and true', variables, compileFilter, selectorRegistry().options);
  const fallback = compileClipValue('selector:.flag ?? title', variables, compileFilter, selectorRegistry().options);
  const blank = { value: '', items: [{ value: ' ' }] };
  assert.equal(truthy({ '@selector0': blank }), true);
  assert.equal(truthy({}), false);
  assert.equal(fallback({ ...values, '@selector0': blank }), blank);
  assert.deepEqual(fallback(values), { value: values.title, variable: 'title' });
  const comparePrice = compileClipCondition('selector:".price" > 10', variables, compileFilter, selectorRegistry().options);
  assert.equal(comparePrice({ '@selector0': { value: '12', items: [{ value: '12' }] } }), true);
});

test('详细结果保留赋值的数字、布尔与数组，筛选和 join 转回标量', () => {
  const locals = new Set([...variables, 'stored']);
  const stored = { value: '甲\n乙', variable: 'content', items: [{ value: '甲', variable: 'content' }, { value: '乙', variable: 'content' }] };
  const scope = { stored };
  const compile = (source, detailed = true) => compileClipValue(source, locals, compileFilter, { detailed });
  assert.equal(compile('stored')(scope), stored);
  assert.deepEqual(compile('stored', false)(scope), { value: stored.value, variable: 'content' });
  assert.deepEqual(compile('stored|join')(scope), { value: '甲,乙', variable: 'content' });
  assert.deepEqual(compile('stored|join:(" / ")')(scope), { value: '甲 / 乙', variable: 'content' });
  assert.deepEqual(compile('stored|trim')(scope), { value: '甲\n乙', variable: 'content' });
  assert.deepEqual(compile('false')(scope), { value: 'false', boolean: false });
  assert.deepEqual(compile('2')(scope), { value: '2', numeric: true });
  assert.throws(() => compile('stored|join:2'), /join/u);
  assert.throws(() => compile('stored|join')({ stored: 'a,b' }), /数组/u);
  const missing = compileClipValue('selector:.none|join', variables, compileFilter, selectorRegistry().options);
  assert.deepEqual(missing({}), { value: '' });
});

test('可访问已声明的固定循环值并安全读取数组索引，未知属性和字符串索引不取值', () => {
  const locals = new Set([...variables, 'items', 'loop.index', 'loop.index0', 'loop.first', 'loop.last', 'loop.length']);
  const first = { value: '《第一条》', variable: 'content' };
  const second = { value: '2', numeric: true };
  const scope = { ...values, items: { value: '《第一条》\n2', items: [first, second] },
    'loop.index0': { value: '1', numeric: true }, 'loop.index': { value: '2', numeric: true },
    'loop.first': { value: 'false', boolean: false }, 'loop.last': { value: 'true', boolean: true },
    'loop.length': { value: '2', numeric: true } };
  const result = (source) => compileClipValue(source, locals, compileFilter, { detailed: true })(scope);
  assert.equal(result('items[0]'), first);
  assert.equal(result('items[loop.index0]'), second);
  assert.deepEqual(result('items[999]'), { value: '' });
  assert.deepEqual(result('title[0]'), { value: '' });
  assert.equal(compileClipCondition('not loop.first and loop.last and items[loop.index0] == loop.length', locals, compileFilter)(scope), true);
  for (const source of ['loop.index.foo', 'loop.key', 'items[-1]', 'items["value"]', 'items[title]', 'items[0].__proto__']) {
    assert.throws(() => compileClipValue(source, locals, compileFilter), /模板/u, source);
  }
  assert.throws(() => compileClipValue('loop.index0', variables, compileFilter), /未知/u);
});

test('限制选择器长度和括号，拒绝无效的属性、缺少 CSS 与无收集器的引用', () => {
  for (const source of [
    'selector:', 'selector:.x[missing', 'selector:.x:nth-child(2n]', 'selector:"unterminated', 'selector:.x?',
    'selector:.x?6name', 'selector:.x?' + 'a'.repeat(65), 'selector:.' + 'x'.repeat(512),
    'selectorHtml:.x?' + 'href',
  ]) assert.throws(() => compileClipValue(source, variables, compileFilter, selectorRegistry().options), /模板/u, source);
  assert.throws(() => compileClipValue('selector:.title', variables, compileFilter), /选择器/u);
});

function metadataRegistry(detailed = true) {
  const requests = [];
  const options = { detailed, registerMetadata(request) { requests.push(request); return `@metadata${requests.length - 1}`; } };
  return { options, requests };
}

test('元数据引用按已校验的名称、Schema 类型和多层静态路径注册', () => {
  const { options, requests } = metadataRegistry();
  const read = compileClipValue(
    'schema:@Product:offers.price|trim ?? schema:author[0].name ?? schema:books[0][*].author[*].name ?? meta:property:og:title',
    variables, compileFilter, options,
  );
  assert.deepEqual(requests, [
    { kind: 'schema', type: 'Product', path: ['offers', 'price'] },
    { kind: 'schema', path: ['author', 0, 'name'] },
    { kind: 'schema', path: ['books', 0, null, 'author', null, 'name'] },
    { kind: 'meta', attribute: 'property', key: 'og:title' },
  ]);
  assert.deepEqual(read({ '@metadata0': { value: ' 25 ', numeric: true } }), { value: '25' });
  const projected = { value: '甲作者\n乙作者', items: [{ value: '甲作者' }, { value: '乙作者' }] };
  assert.equal(read({ '@metadata2': projected }), projected);
  assert.deepEqual(read({}), { value: '' });

  const compare = compileClipCondition('meta:name:description contains "摘要" and meta:itemprop:price > 10', variables, compileFilter, options);
  assert.deepEqual(requests.slice(-2), [{ kind: 'meta', attribute: 'name', key: 'description' }, { kind: 'meta', attribute: 'itemprop', key: 'price' }]);
  assert.equal(compare({ '@metadata4': { value: '文章摘要' }, '@metadata5': { value: '25', numeric: true } }), true);
});

test('只读记录的自有 Map 字段和数组条目，支持链式路径、循环索引及原始来源', () => {
  const locals = new Set([...variables, 'author', 'articles', 'offers', 'loop.index0']);
  const uri = { value: 'https://example.org/item', variable: 'url' };
  const articleType = { value: '确定', items: [{ value: '确定' }] };
  const author = { value: '{"name":"Ada"}', fields: new Map([['name', { value: 'Ada' }], ['profile-url', uri], ['types', articleType]]) };
  const row = { value: '{}', fields: new Map([['author', author]]) };
  const price = { value: '19', numeric: true };
  const offer = { value: '{}', fields: new Map([['price', price]]) };
  const scope = { ...values, author, articles: { value: '[]', items: [{ value: '[]', items: [row] }] },
    offers: { value: '[]', items: [offer] }, 'loop.index0': { value: '0', numeric: true } };
  const read = (source, current = scope) => compileClipValue(source, locals, compileFilter, { detailed: true })(current);
  assert.deepEqual(read('articles[0][0].author.name'), { value: 'Ada' });
  assert.equal(read('author.profile-url'), uri);
  assert.equal(read('offers[loop.index0].price'), price);
  assert.equal(read('author.types'), articleType);
  assert.deepEqual(read('articles[1].author.name ?? "备用"'), { value: '备用' });
  assert.deepEqual(read('title.length'), { value: '' });
  assert.deepEqual(read('articles.length'), { value: '' });
  assert.deepEqual(read('articles[0].value'), { value: '' });
  assert.deepEqual(read('author.name', { ...scope, author: { value: '', get fields() { assert.fail('不调用取值器'); } } }), { value: '' });
  assert.deepEqual(read('author.name', { ...scope, author: { value: '', fields: { name: { value: '忽略普通对象' } } } }), { value: '' });
  assert.equal(compileClipCondition('author and offers[loop.index0].price > 10', locals, compileFilter)(scope), true);
});

test('拒绝越界或异常元数据语法、对象原型字段及过长成员路径', () => {
  const { options, requests } = metadataRegistry();
  for (const source of [
    'schema:', 'schema:@Product', 'schema:@-Product:name', 'schema:author..name', 'schema:author[-1]', 'schema:author[1.0]',
    'schema:author[9007199254740993]', 'schema:author[loop.index0]', 'schema:author[*1]', 'schema:__proto__',
    'schema:author.constructor.name', 'schema:author' + '.name'.repeat(12), 'schema:' + 'x'.repeat(65),
    'meta:content:description', 'meta:property:og:', 'meta:property:og::title', 'meta:name:' + 'x'.repeat(129),
    'author.constructor', 'author.prototype', 'author.toString', 'author' + '.name'.repeat(17),
  ]) assert.throws(() => compileClipValue(source, new Set([...variables, 'author']), compileFilter, options), /模板/u, source);
  assert.deepEqual(requests, []);
  assert.throws(() => compileClipValue('meta:name:description', variables, compileFilter), /元数据/u);
});

function promptRegistry(implicitPrompts = false) {
  const questions = [];
  const options = { implicitPrompts, registerPrompt(question) { questions.push(question); return `@prompt${questions.length - 1}`; } };
  return { questions, options };
}

test('两种显式 AI 提问语法编译为固定问题，先读取安全文本答案再执行筛选', () => {
  const { questions, options } = promptRegistry();
  const render = compileClipTemplate('{{prompt:" 总结 {{title}} "|trim}} · {{"key point"|prompt|upper}}', variables, compileFilter, options);
  assert.deepEqual(questions, [' 总结 {{title}} ', 'key point']);
  const parts = [...render({ ...values, '@prompt0': { value: ' **答案** ', variable: 'content' }, '@prompt1': { value: 'short' } })];
  assert.deepEqual(parts, [{ value: '**答案**', variable: '@prompt' }, { literal: ' · ' }, { value: 'SHORT', variable: '@prompt' }]);
});

test('带引号的插值默认是字面值，启用后仅将首个输出字符串作为隐式提问', () => {
  const disabled = promptRegistry();
  const ordinary = compileClipTemplate('{{"普通文本"}} / {{description ?? "后备文本"}}', variables, compileFilter, disabled.options);
  assert.deepEqual([...ordinary(values)], [{ value: '普通文本' }, { literal: ' / ' }, { value: '后备文本' }]);
  assert.deepEqual(disabled.questions, []);

  const enabled = promptRegistry(true);
  const render = compileClipTemplate([
    '{{"问题"|trim ?? "没有答案"}}', '{{description ?? "后备保持字面值"}}',
    '{{"第二个问题"}}', '{{title ?? "显式后备问题"|prompt}}',
  ].join('\n'), variables, compileFilter, enabled.options);
  assert.deepEqual(enabled.questions, ['问题', '第二个问题', '显式后备问题']);
  assert.deepEqual([...render({ ...values, '@prompt0': { value: '  ' }, '@prompt1': '答复' })], [
    { value: '没有答案' }, { literal: '\n' }, { value: '后备保持字面值' }, { literal: '\n' },
    { value: '答复', variable: '@prompt' }, { literal: '\n' }, { value: values.title, variable: 'title' },
  ]);
});

test('赋值、条件及循环不注册提问，启用隐式提问也保留逻辑中的普通字符串', () => {
  const { questions, options } = promptRegistry(true);
  for (const template of [
    '{% if prompt:"条件问题" %}x{% endif %}', '{% if false %}x{% elseif "第二分支"|prompt %}y{% endif %}',
    '{% set answer = prompt:"赋值问题" %}{{answer}}', '{% for item in "循环问题"|prompt %}{{item}}{% endfor %}',
  ]) assert.throws(() => compileClipTemplate(template, variables, compileFilter, options), /提问/u, template);
  assert.throws(() => compileClipCondition('false and prompt:"不可执行"', variables, compileFilter, options), /提问/u);
  const render = compileClipTemplate('{% set label = "标签" %}{% if title != "其他标题" %}{{label}}{% endif %}', variables, compileFilter, options);
  assert.deepEqual([...render(values)], [{ value: '标签' }]);
  assert.deepEqual(questions, []);
});

test('拒绝空白、超限和动态问题，答案读取只接受自有值且不会重新解释模板', () => {
  const { questions, options } = promptRegistry();
  for (const source of ['prompt:title', 'title|prompt', '"问题"|trim|prompt', '"问题"|prompt:"多余"', 'prompt:""', '" "|prompt', `prompt:"${'😀'.repeat(513)}"`]) {
    assert.throws(() => compileClipValue(source, variables, compileFilter, options), /提问/u, source);
  }
  assert.throws(() => compileClipValue('prompt:"测试"', variables, compileFilter), /提问/u);
  assert.deepEqual(questions, []);
  const read = compileClipValue('prompt:"测试" ?? "后备"', variables, compileFilter, { ...options, detailed: true });
  const longest = '😀'.repeat(512);
  compileClipValue(`prompt:"${longest}"`, variables, compileFilter, options);
  assert.deepEqual(questions, ['测试', longest]);
  assert.deepEqual(read(Object.create({ '@prompt0': { value: '继承的值' } })), { value: '后备' });
  assert.deepEqual(read({ get '@prompt0'() { assert.fail('不调用答案取值器'); } }), { value: '后备' });
  assert.deepEqual(read({ '@prompt0': { value: '{{content}}<img>', variable: 'content', items: [] } }), { value: '{{content}}<img>', variable: '@prompt' });
});
