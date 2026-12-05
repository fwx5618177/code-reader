import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { capturePage, captureTemplateFields, toMarkdown } from '../src/capture.js';

const pageUrl = 'https://example.org/topics/food/index.html?view=wide';
const articleText = 'The feature article explains how a library can collect local writing, research material, and notes. Its purpose is to provide enough distinct language for the reader to identify this text as the main content.';
const fixture = `<!doctype html><html><head><base href="https://example.org/topics/"><title>Food guide</title></head>
  <body><nav>Navigation</nav><main><article>
  <h1>Food guide</h1><p id="selection">Some <strong>bold words</strong> and <a href="more">a reference</a>.</p>
  <p>${articleText}</p><p>${articleText}</p>
  <p><a href="javascript:alert(1)">Bad link</a> &lt;raw-tag&gt; &amp; valid punctuation.</p>
  <figure><img src="images/food.jpg" srcset="one.jpg 1x, two.jpg 2x" alt="Lunch"><figcaption>A plate</figcaption></figure>
  <script>window.unwantedPayload = 'drop this';</script>
  <pre><code class="language-js">const example = "&lt;code&gt;";</code></pre>
  <table><thead><tr><th>First</th><th>Second</th></tr></thead><tbody><tr><td>A | B</td><td>Text</td></tr></tbody></table>
  </article></main><footer>Footer menu</footer></body></html>`;

test('captures live selected formatting, absolute links and Readability article separately', () => {
  const { document } = new JSDOM(fixture, { url: pageUrl }).window;
  const range = document.createRange();
  range.selectNodeContents(document.querySelector('#selection'));
  document.getSelection().addRange(range);
  const result = capturePage(document);
  assert.equal(result.url, pageUrl);
  assert.equal(result.navigation, document.defaultView.performance.timeOrigin);
  assert.equal(result.title, 'Food guide');
  assert.equal('metadata' in result, false);
  assert.equal(result.selection, 'Some **bold words** and [a reference](<https://example.org/topics/more>).');
  assert.match(result.article, /The feature article explains/);
  assert.match(result.article, /!\[Lunch\]\(<https:\/\/example.org\/topics\/images\/food.jpg>\)/);
  assert.match(result.article, /\x60\x60\x60js\nconst example = "<code>";/);
  assert.match(result.article, /\| A \\\| B +\| Text/);
  assert.doesNotMatch(result.article, /javascript:|drop this|<raw-tag>|Footer menu|Navigation/);
  assert.match(result.article, /&lt;raw-tag&gt; &amp; valid/);
  assert.ok(document.querySelector('script'));
  assert.match(document.querySelector('img').getAttribute('srcset'), /one.jpg/);
});

const readFields = (doc, requests) => captureTemplateFields(doc, requests, {
  url: doc.location.href, navigation: doc.defaultView.performance.timeOrigin,
});

test('提取顺序稳定的可见文本和明确指定的公开属性', () => {
  const { document } = new JSDOM(`<head><base href="https://example.org/topics/">
    <meta name="description" content="公开描述">
    <meta name="csrf-token" content="不能读取的令牌">
    <meta http-equiv="refresh" content="0;URL=https://example.org">
    <style>.css-hidden {display:none} .transparent {opacity:0}</style>
    </head><body><article>
    <div class="candidate" data-topic="专题甲">第一篇 <strong>可见文章</strong>
      <span hidden>隐藏甲</span><span class="css-hidden">隐藏乙</span><span class="transparent">隐藏丙</span>
      <aside aria-hidden="true"><em>隐藏丁</em></aside><form><p>表单私密值</p><input value="秘密"></form>
      <details><summary>公开概览</summary>折叠私密值<p>隐藏详情</p></details>
      <div contenteditable>私密编辑器</div><div role="textbox">私密文本框</div>
      <script>私密脚本</script><template>私密模板</template>
    </div><div class="candidate" hidden>不可见项</div>
    <div class="candidate">第二篇</div><div class="css-hidden"><div class="candidate">不可见祖先项</div></div>
    <a class="source" href="more#notes">关联</a><a class="source" href="https://user:secret@example.org/private">凭证</a>
    <a class="source" href="javascript:alert(1)">不安全</a><a class="source" href="more" hidden>隐藏关联</a>
    <a class="source" href="more?access_token=private">登录参数</a>
    <img alt="缩略图" src="images/thumb.png"><time datetime="2026-12-05">今天</time>
    </article></body>`, { url: pageUrl }).window;
  assert.deepEqual(readFields(document, [
    { css: '.candidate', format: 'text' },
    { css: '.candidate', attribute: 'data-topic', format: 'text' },
    { css: 'meta', attribute: 'content', format: 'text' },
    { css: 'a.source', attribute: 'href', format: 'text' },
    { css: 'img', attribute: 'alt', format: 'text' },
    { css: 'img', attribute: 'src', format: 'text' },
    { css: 'time', attribute: 'datetime', format: 'text' },
    { css: '#missing', format: 'text' },
  ]), { items: [['第一篇 可见文章 公开概览', '第二篇'], ['专题甲'], ['公开描述'],
    ['https://example.org/topics/more#notes'], ['缩略图'], ['https://example.org/topics/images/thumb.png'], ['2026-12-05'], []] });
});

test('HTML 选择器在非活动文档将可见结构转换为安全 Markdown', () => {
  const { document } = new JSDOM(`<section id="good"><strong>摘要</strong><script type="application/json">私有数据</script>
    <span style="visibility: hidden">隐藏字符串</span><form><p>秘密表单</p></form><input value="表单值" />
    <a href="#chapter" onclick="send()">资料</a><a href="file:///private-a">本地链接</a>
    <img alt="普通文件" src="data:image/png;base64,AB"><pre><code class="language-js extra">let ok = 1;</code></pre>
    </section><strong id="heading">独立格式</strong>`, { url: pageUrl }).window;
  const { items } = readFields(document, [{ css: '#good', format: 'markdown' }, { css: '#heading', format: 'markdown' }]);
  const markdown = items[0][0];
  assert.match(markdown, /\*\*摘要\*\*/u);
  assert.match(markdown, /https:\/\/example\.org\/topics\/food\/index\.html\?view=wide#chapter/u);
  assert.match(markdown, /```js\nlet ok = 1;/u);
  assert.match(markdown, /普通文件/u);
  assert.doesNotMatch(markdown, /私有数据|隐藏字符串|秘密表单|表单值|onclick|file:|data:image/u);
  assert.equal(items[1][0], '**独立格式**');
  assert.equal(document.querySelector('#good script').textContent, '私有数据');
});

test('无效或私密的查询、文档改变和超出资源限制均返回错误', () => {
  const { document, history: nav } = new JSDOM(`<main><a class="item">初始</a><div data-csrf-token="密钥"></div></main>`, { url: pageUrl }).window;
  const initial = capturePage(document);
  for (const request of [
    { css: '[bad=', format: 'text' }, { css: 'input', attribute: 'value', format: 'text' },
    { css: 'div', attribute: 'data-csrf-token', format: 'text' }, { css: 'a', attribute: 'onclick', format: 'text' },
    { css: 'main:has(input[value])', format: 'text' }, { css: '[value] + .item', format: 'text' },
    { css: 'meta[content^="private"] + meta', attribute: 'content', format: 'text' },
  ]) assert.match(readFields(document, [request]).error, /选择器|属性/u);
  assert.match(captureTemplateFields(document, [{ css: '.item', format: 'text' }], { ...initial, navigation: initial.navigation + 1 }).error, /页面/u);
  nav.replaceState({}, '', '/another');
  assert.match(captureTemplateFields(document, [{ css: '.item', format: 'text' }], initial).error, /页面/u);
  assert.match(captureTemplateFields(document.implementation.createHTMLDocument('Detached'), [], initial).error, /页面/u);
  assert.match(readFields(document, Array(300).fill({ css: '.item', format: 'text' })).error, /过多|上限/u);
  document.querySelector('main').insertAdjacentHTML('beforeend', '<i class="match">匹配</i>'.repeat(129));
  assert.match(readFields(document, [{ css: '.match', format: 'text' }]).error, /过多|上限/u);
  document.querySelector('.item').textContent = '资料'.repeat(200_000);
  assert.match(readFields(document, [{ css: '.item', format: 'text' }]).error, /过大|上限/u);
});

test('同一次隔离读取按请求顺序返回 CSS、JSON-LD 和页面元数据', () => {
  const { document, history } = new JSDOM(`<head><meta property="og:title" content="摘录标题">
    <script type="application/ld+json">{"@graph":[{"@type":"Product","offers":{"@id":"#offer"}},
      {"@id":"#offer","@type":"Offer","price":9,"secret":"内部资料"}]}</script></head>
    <body><span class="label">公开标题</span></body>`, { url: pageUrl }).window;
  const requests = [{ css: '.label', format: 'text' }, { kind: 'schema', type: 'Product', path: ['offers', 'price'] },
    { kind: 'schema', type: 'Product', path: ['stock'] }, { kind: 'meta', attribute: 'property', key: 'og:title' }];
  assert.deepEqual(readFields(document, requests), { items: [['公开标题'], 9, null, '摘录标题'] });
  const expected = { url: document.location.href, navigation: document.defaultView.performance.timeOrigin };
  history.replaceState({}, '', '/changed');
  assert.match(captureTemplateFields(document, requests, expected).error, /页面/u);
});

test('extracts explicit metadata and takes structured fallbacks from the first meaningful article', () => {
  const { document } = new JSDOM(`<head><title>Food guide</title>
    <meta property="OG:DESCRIPTION" content="  A &lt;literal&gt; description  ">
    <meta name="description" content="Lower priority description">
    <meta property="og:site_name" content="Example Press">
    <meta property="article:published_time" content="   ">
    <script type="application/ld+json">{
      "@graph": [{"@type":"WebSite", "description":"Whole site"},
        {"@type":"Article", "author": [{"@id":"https://example.org/people/id-only"}]},
        [{"@type":["https://schema.org/NewsArticle","schema:Article"],
          "author":[{}, {"@type":"Person","name":" First Author "}],
          "datePublished":"2025-11-21T10:30:00+08:00", "description":"Alternate article description"}],
        {"@type":"BlogPosting","author":"Second Author","datePublished":"2025-11-22"}]
    }</script>
  </head><body><article><p>${articleText}</p></article></body>`, { url: pageUrl }).window;
  assert.deepEqual(capturePage(document).metadata, {
    description: 'A <literal> description', author: 'First Author', publishedAt: '2025-11-21T10:30:00+08:00',
    siteName: 'Example Press', types: ['WebSite', 'Article', 'NewsArticle', 'BlogPosting'],
  });
});

test('skips oversized and malformed JSON-LD while accepting a later inert array', () => {
  const { document, window } = new JSDOM(`<head>
    <meta name="author" content="Author from HTML">
    <meta name="date" content="2025-11-20">
    <script type="application/ld+json">{"@type":"Article","description":"${'x'.repeat(140_000)}"}</script>
    <script type="application/ld+json">window.metadataWasExecuted = true;</script>
  </head><body><article><p>${articleText}</p></article>
    <script type="application/ld+json">[{"@type":"Recipe"},{"@type":"Article","description":"Structured & raw",
      "author":{"name":"Structured author"}, "datePublished":"2025-11-21"}]</script>
  </body>`, { url: pageUrl, runScripts: 'dangerously' }).window;
  assert.deepEqual(capturePage(document).metadata, {
    description: 'Structured & raw', author: 'Author from HTML', publishedAt: '2025-11-20', types: ['Recipe', 'Article'],
  });
  assert.equal(window.metadataWasExecuted, undefined);
});

test('drops unsupported destinations and active elements without losing visible text', () => {
  const { document } = new JSDOM(`<main>
    <a href="file:///secret">Visible text</a><a href="//example.org/a?param=&amp;copy;">Query</a>
    <img src="data:image/svg+xml,opaque" alt="Image description">
    <svg><text>ignored vector</text></svg><iframe src="https://example.org/frame"></iframe>
    <p>&lt;img src=x&gt; and &amp;copy;</p>
  </main>`, { url: pageUrl }).window;
  const result = toMarkdown(document.querySelector('main'), pageUrl);
  assert.match(result, /Visible text/);
  assert.match(result, /\[Query\]\(<https:\/\/example.org\/a\?param=&amp;copy;>\)/);
  assert.match(result, /Image description/);
  assert.match(result, /&lt;img src=x&gt; and &amp;copy;/);
  assert.doesNotMatch(result, /file:\/|data:image|ignored vector|iframe|<img /);
});
