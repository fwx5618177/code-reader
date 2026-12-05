import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createPageTemplateMetadata, pageMetadata } from '../src/page-metadata.js';

const url = 'https://example.test/issues/current';
const schema = (path, type) => ({ kind: 'schema', path, ...(type ? { type } : {}) });
const meta = (attribute, key) => ({ kind: 'meta', attribute, key });

function documentOf(data, tags = '') {
  const script = JSON.stringify(data).replaceAll('<', '\\u003c');
  return new JSDOM(`<head>${tags}<script type="application/ld+json">${script}</script></head><body></body>`, { url }).window.document;
}

test('按页面队列匹配 JSON-LD 类型和首个有值字段，保留 JSON 标量或容器', () => {
  const doc = documentOf([{ '@type': 'WebSite', name: '刊物标题' }, { '@graph': [
    { '@type': 'Article', name: '初篇', value: null },
    { '@type': ['https://schema.org/Article', 'schema:NewsArticle'], name: '次篇', public: false, income: 0,
      publicFields: { status: '校正完成', pages: [7, null, 3] }, value: '不应覆盖前一篇的 null' },
  ] }]);
  const resolve = createPageTemplateMetadata(doc);
  assert.equal(resolve(schema(['name'])), '刊物标题');
  assert.equal(resolve(schema(['name'], 'https://schema.org/Article')), '初篇');
  assert.equal(resolve(schema(['name'], 'NewsArticle')), '次篇');
  assert.equal(resolve(schema(['value'], 'Article')), null);
  assert.equal(resolve(schema(['public'], 'Article')), false);
  assert.equal(resolve(schema(['income'], 'Article')), 0);
  assert.equal(resolve(schema(['income'], 'Organization')), null);
  const result = resolve(schema(['publicFields'], 'Article'));
  assert.deepEqual(result, { status: '校正完成', pages: [7, null, 3] });
  result.pages[0] = -1;
  assert.deepEqual(resolve(schema(['publicFields', 'pages'], 'Article')), [7, null, 3]);
});

test('索引和通配符支持复合路径，数组投影保留源顺序和空数组', () => {
  const resolve = createPageTemplateMetadata(documentOf({ '@type': 'Recipe',
    authors: [{ name: '甲', books: [{ title: '第一册' }] }, {}, { name: '丙', books: [{ missing: true }] }, { name: null }],
    single: { name: '作者' }, empty: [],
  }));
  assert.equal(resolve(schema(['authors', 0, 'name'], 'Recipe')), '甲');
  assert.equal(resolve(schema(['authors', 4, 'name'])), null);
  assert.equal(resolve(schema(['authors', -1])), null);
  assert.deepEqual(resolve(schema(['authors', null, 'name'])), ['甲', '丙']);
  assert.deepEqual(resolve(schema(['authors', null, 'books', null, 'title'])), [['第一册'], []]);
  assert.deepEqual(resolve(schema(['empty', null, 'name'])), []);
  assert.equal(resolve(schema(['single', null, 'name'])), null);
});

test('路径可读取同一页面的图 ID，循环和未定义的跨站 URI 不会解析', () => {
  const doc = documentOf({ '@context': 'https://schema.org', '@graph': [
    { '@type': 'Article', name: '报道', author: { '@id': '#author' }, editor: { '@id': `${url}#editor` },
      credits: [{ '@id': '#author' }, { '@id': '#author', name: '编辑署名' }],
      citation: { '@id': 'https://outside.example.test/page#blocked' }, loop: { '@id': '#loop-a' } },
    { '@id': `${url}#author`, '@type': 'Person', name: '作者' },
    { '@id': '#editor', name: '编辑' },
    { '@id': 'https://outside.example.test/page#blocked', name: '禁止跨站查找' },
    { '@id': '#loop-a', next: { '@id': '#loop-b' } }, { '@id': '#loop-b', next: { '@id': '#loop-a' } },
  ] });
  const resolve = createPageTemplateMetadata(doc);
  assert.equal(resolve(schema(['author', 'name'], 'Article')), '作者');
  assert.equal(resolve(schema(['editor', 'name'], 'Article')), '编辑');
  assert.deepEqual(resolve(schema(['credits'], 'Article')), [
    { '@id': `${url}#author`, '@type': 'Person', name: '作者' }, { '@id': '#author', name: '编辑署名' },
  ]);
  assert.equal(resolve(schema(['citation', 'name'], 'Article')), null);
  assert.deepEqual(resolve(schema(['citation'], 'Article')), { '@id': 'https://outside.example.test/page#blocked' });
  assert.equal(resolve(schema(['loop', 'next', 'next', 'next'], 'Article')), null);
  assert.deepEqual(resolve(schema(['loop'], 'Article')), { '@id': '#loop-a', next: { '@id': '#loop-b', next: { '@id': '#loop-a' } } });
});

test('移除传输不支持的空字符和孤立代理，保留有效 Unicode 字形', () => {
  const resolve = createPageTemplateMetadata(documentOf({ '@type': 'Article', description: '甲\0乙\ud800丙\udfff🇨🇳' }));
  assert.equal(resolve(schema(['description'], 'Article')), '甲 乙�丙�🇨🇳');
});

test('命名 meta 可读取常见标签，原型和敏感字段不会进入直接结构或投影结果', () => {
  const data = JSON.parse(`{"@type":"Article","details":{"__proto__":{"secret":"污染"},"constructor":"内置",
    "prototype":"内置","@context":{"name":"别名"},"accessToken":"内部令牌","credential":"口令",
    "items":[{"csrf_token":"令牌","title":"可用"}],"url":"https://me:password@example.test/private","link":"https://example.test/?session_id=private"}}`);
  const resolve = createPageTemplateMetadata(documentOf(data, `
    <meta property="OG:TITLE" content="  页面说明  "><meta name="og:title" content="另一属性">
    <meta itemprop="headline" content="结构化标题"><meta property="og:title" content="后声明">
    <meta name="csrf-token" content="令牌"><meta name="author" content="不能经此读取" property="accessToken">
    <meta name="google-site-verification" content="验证材料">
    <meta name="refresh" http-equiv="refresh" content="0; URL=https://example.test">
    <meta name="private" content="隐藏" hidden>`));
  assert.equal(resolve(meta('property', 'og:title')), '页面说明');
  assert.equal(resolve(meta('name', 'og:title')), '另一属性');
  assert.equal(resolve(meta('itemprop', 'headline')), '结构化标题');
  for (const key of ['csrf-token', 'author', 'refresh', 'private', 'google-site-verification', 'missing']) assert.equal(resolve(meta('name', key)), null);
  for (const key of ['__proto__', 'constructor', 'prototype', '@context', 'accessToken', 'toString']) {
    assert.equal(resolve(schema(['details', key])), null);
  }
  assert.deepEqual(resolve(schema(['details'])), { items: [{ title: '可用' }], url: null, link: null });
  assert.deepEqual(resolve(schema(['details', 'items', null, 'csrf_token'])), null);
});

test('返回体积的预算适用于同一次模板提取的所有请求', () => {
  const description = '字'.repeat(16_000);
  const resolve = createPageTemplateMetadata(documentOf({ '@type': 'Article', description }));
  for (let attempt = 0; attempt < 8; attempt++) assert.equal(resolve(schema(['description'])), description);
  assert.throws(() => resolve(schema(['description'])), /结果过大/u);
});

test('普通页面和模板共享解析，脚本文本更新后重建索引，拒绝超量字段', () => {
  const doc = documentOf({ '@type': 'Article', author: { name: '缓存测试作者' }, description: '原始结构描述' },
    '<meta property="og:description" content="显式页面描述">');
  const originalParse = JSON.parse;
  let observations = 0;
  JSON.parse = (source, reviver) => {
    if (source.includes('缓存测试作者')) observations++;
    return originalParse(source, reviver);
  };
  try {
    assert.deepEqual(pageMetadata(doc), { description: '显式页面描述', author: '缓存测试作者', types: ['Article'] });
    assert.equal(createPageTemplateMetadata(doc)(schema(['description'])), '原始结构描述');
    assert.equal(observations, 1);
    const script = doc.querySelector('script');
    script.textContent = JSON.stringify({ '@type': 'Article', author: { name: '缓存测试作者的新版本' }, description: 'x'.repeat(17_000) });
    const changed = createPageTemplateMetadata(doc);
    assert.throws(() => changed(schema(['description'])), /过大|上限/u);
    assert.equal(changed(schema(['author', 'name'])), '缓存测试作者的新版本');
    assert.equal(observations, 2);
  } finally { JSON.parse = originalParse; }
});
