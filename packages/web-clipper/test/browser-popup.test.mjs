import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

const pairingKey = 'codeReaderClipPairing';
const exampleCode = `codereader-clip-v1:27100:${'a'.repeat(43)}`;

async function popup(t, variant, extension = {}, send = globalThis.fetch, templates = []) {
  const html = await readFile(new URL('../src/popup.html', import.meta.url), 'utf8');
  const { window } = new JSDOM(html, { url: 'https://extension-fixture.test/popup.html' });
  const { document, Event, localStorage } = window;
  t.after(() => window.close());
  localStorage.setItem(pairingKey, exampleCode);
  if (templates.length) localStorage.setItem('codeReaderClipTemplates', JSON.stringify({ version: 1, templates }));
  const page = { url: 'https://fixture.test/page', title: '网页', article: '正文', selection: '选区' };
  const browser = {
    runtime: { getManifest: () => ({}) },
    tabs: { query: async () => [{ id: 8, url: page.url, title: page.title }] },
    scripting: { executeScript: async () => [{ result: page }] },
    ...extension,
  };
  for (const [name, value] of Object.entries({ browser, chrome: undefined, document, localStorage, fetch: send })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
  await import(`../src/popup.js?${variant}`);
  await setImmediate();
  return { document, Event, localStorage };
}

test('Firefox 从扩展页面恢复、更新和清除配对，不依赖 Chromium 的存储 API', async (t) => {
  const { document, Event, localStorage } = await popup(t, 'firefox');
  const pair = document.querySelector('#pairing-form');
  assert.equal(pair.hidden, true);
  assert.equal(document.querySelector('#capture-form').hidden, false);
  assert.equal(document.querySelector('#markdown').value, '选区');
  document.querySelector('#pair-settings').click();
  const newCode = `codereader-clip-v1:27101:${'b'.repeat(43)}`;
  document.querySelector('#pairing-code').value = newCode;
  pair.dispatchEvent(new Event('submit', { cancelable: true }));
  await setImmediate();
  assert.equal(localStorage.getItem(pairingKey), newCode);
  document.querySelector('#pair-settings').click();
  document.querySelector('#unpair').click();
  await setImmediate();
  assert.equal(localStorage.getItem(pairingKey), null);
  assert.equal(document.querySelector('#capture-form').hidden, true);
});

test('Safari 通过原生扩展保存，重试复用同一份剪藏且不用浏览器发请求', async (t) => {
  const sent = [];
  const { document } = await popup(t, 'safari', {
    runtime: {
      getManifest: () => ({ permissions: ['nativeMessaging'] }),
      sendNativeMessage: async (app, message) => {
        sent.push({ app, message });
        return sent.length === 1 ? { status: 503 } : { status: 201, id: JSON.parse(message.body).id };
      },
    },
  }, () => { throw new Error('浏览器不应直接发送 Safari 剪藏'); });
  const save = document.querySelector('#save');
  const status = document.querySelector('#status');
  assert.deepEqual(sent, []);
  save.click();
  await setImmediate();
  assert.equal(sent.length, 1);
  assert.equal(status.dataset.kind, 'error');
  save.click();
  await setImmediate();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(sent[0].app, 'com.codereader.web-clipper');
  assert.equal(sent[0].message.port, 27100);
  assert.equal(sent[0].message.token, 'a'.repeat(43));
  assert.equal(JSON.parse(sent[0].message.body).markdown, '选区');
  assert.equal(status.dataset.kind, 'success');
});

test('Safari 隐私窗口不读取页面内容，也不显示剪藏或保存配对入口', async (t) => {
  let captures = 0;
  const { document } = await popup(t, 'safari-private', {
    runtime: { getManifest: () => ({ permissions: ['nativeMessaging'] }) },
    tabs: { query: async () => [{ id: 8, url: 'https://fixture.test/private', incognito: true }] },
    scripting: { executeScript: async () => { captures++; return []; } },
  });
  assert.equal(captures, 0);
  assert.equal(document.querySelector('#capture-form').hidden, true);
  assert.equal(document.querySelector('#pairing-form').hidden, true);
  assert.equal(document.querySelector('#pair-settings').hidden, true);
  assert.match(document.querySelector('#status').innerText, /普通窗口/u);
});

test('仅提取当前模板的字段，切换时丢弃过期结果，读取失败时可以返回原样剪藏', async (t) => {
  const page = { url: 'https://fixture.test/page', title: '网页', article: '正文', selection: '选区', navigation: 'original-document' };
  const templates = [
    { id: '14141414-1414-4414-8414-141414141414', name: '站点模板', rules: ['fixture.test'],
      title: '{{title}}', markdown: '{{selector:.site}}', mode: 'link' },
    { id: '27272727-2727-4727-8727-272727272727', name: '手选模板', rules: [],
      title: '{{title}}', markdown: '{{selector:.manual}}', mode: 'link' },
  ];
  const requests = [];
  const { document, Event } = await popup(t, 'selector-race', {
    scripting: { executeScript: async (request) => {
      if (request.files) return [{ result: page }];
      const result = Promise.withResolvers();
      requests.push({ request, resolve: result.resolve });
      return result.promise;
    } },
  }, globalThis.fetch, templates);
  const chooser = document.querySelector('#clip-template');
  const editor = document.querySelector('#markdown');
  const save = document.querySelector('#save');
  const select = (value) => { chooser.value = value; chooser.dispatchEvent(new Event('change')); };
  assert.equal(save.disabled, true);
  assert.deepEqual(requests[0].request.target, { tabId: 8 });
  assert.deepEqual(requests[0].request.args, [[{ css: '.site', format: 'text' }], { url: page.url, navigation: page.navigation }]);
  select(templates[1].id);
  assert.deepEqual(requests[1].request.args[0], [{ css: '.manual', format: 'text' }]);
  requests[1].resolve([{ result: { items: [['当前页面字段']] } }]);
  await setImmediate();
  assert.equal(editor.value, '当前页面字段');
  assert.equal(save.disabled, false);
  requests[0].resolve([{ result: { items: [['过期页面字段']] } }]);
  await setImmediate();
  assert.equal(editor.value, '当前页面字段');
  select('auto');
  requests[2].resolve([{ result: { error: '网页已切换，请重新打开剪藏。' } }]);
  await setImmediate();
  assert.equal(save.disabled, true);
  assert.match(document.querySelector('#template-hint').innerText, /网页已切换/u);
  select('raw');
  assert.equal(save.disabled, false);
  assert.equal(editor.value, page.selection);
});

test('自动匹配的模板将所请求的结构化字段整理成实际提交的剪藏', async (t) => {
  const active = { url: 'https://fixture.test/page', title: '网页', article: '正文', selection: '', navigation: 'original-document',
    metadata: { types: ['Product'] } };
  const templates = [{ id: '14141414-1414-4414-8414-141414141414', name: '产品', rules: ['schema:Product'],
    title: '{{meta:property:og:title}}', markdown: '价格：{{schema:@Product:offers.price}}', mode: 'link' }];
  const sent = [];
  const { document } = await popup(t, 'schema-clip', {
    runtime: { getManifest: () => ({ permissions: ['nativeMessaging'] }), sendNativeMessage: async (_, request) => {
      const body = JSON.parse(request.body);
      sent.push(body);
      return { status: 201, id: body.id };
    } },
    scripting: { executeScript: async (request) => {
      if (request.files) return [{ result: active }];
      assert.deepEqual(request.args, [[{ kind: 'meta', attribute: 'property', key: 'og:title' },
        { kind: 'schema', type: 'Product', path: ['offers', 'price'] }], { url: active.url, navigation: active.navigation }]);
      return [{ result: { items: ['标注的商品资料', 8] } }];
    } },
  }, globalThis.fetch, templates);
  assert.equal(document.querySelector('#clip-title').value, '标注的商品资料');
  assert.equal(document.querySelector('#markdown').value, '价格：8');
  document.querySelector('#save').click();
  await setImmediate();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, '标注的商品资料');
  assert.equal(sent[0].markdown, '价格：8');
  assert.equal(sent[0].url, active.url);
  assert.equal(sent[0].items, undefined);
});

test('AI 模板先显示目标和发送预览，点击后才发送用户确认的文字，并可编辑生成结果', async (t) => {
  const templates = [{ id: '14141414-1414-4414-8414-141414141414', name: 'AI 摘录', rules: ['fixture.test'],
    title: '{{title}}', markdown: '要点\n{{prompt:"只整理提供的文字"}}', mode: 'selection' }];
  const target = { revision: 'revision-local', label: '本机模型', model: 'clip-fixture', origin: 'http://127.0.0.1:11434' };
  const sent = [];
  const { document, Event } = await popup(t, 'ai-consent', {
    runtime: { getManifest: () => ({ permissions: ['nativeMessaging'] }), sendNativeMessage: async (_, request) => {
      const body = JSON.parse(request.body);
      sent.push({ operation: request.operation, body });
      if (body.action === 'status') return { status: 200, target };
      if (body.action === 'generate') return { status: 200, id: body.id, answers: { p1: '第一点\n{{title}}' } };
      return { status: 201, id: body.id };
    } },
  }, globalThis.fetch, templates);
  const context = document.querySelector('#ai-context');
  const button = document.querySelector('#ai-generate');
  const save = document.querySelector('#save');
  assert.equal(document.querySelector('#clip-ai').hidden, false);
  assert.match(document.querySelector('#ai-target').textContent, /clip-fixture/u);
  assert.equal(context.value, '选区');
  assert.equal(save.disabled, true);
  assert.deepEqual(sent, [{ operation: 'ai', body: { action: 'status' } }]);
  context.value = '只发送我保留的内容';
  context.dispatchEvent(new Event('input'));
  button.click();
  await setImmediate();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].body, { action: 'generate', id: sent[1].body.id, revision: target.revision,
    context: '只发送我保留的内容', prompts: [{ id: 'p1', question: '只整理提供的文字' }] });
  assert.equal(document.querySelector('#markdown').value, '要点\n第一点\n\\{\\{title\\}\\}');
  assert.equal(save.disabled, false);
  document.querySelector('#markdown').value = '我确认的最终笔记';
  document.querySelector('#markdown').dispatchEvent(new Event('input'));
  save.click();
  await setImmediate();
  assert.equal(sent[2].body.markdown, '我确认的最终笔记');
  assert.equal(sent[2].body.context, undefined);
  assert.equal(sent[2].body.prompts, undefined);
});

test('AI 目标变化后保留用户核对的输入，重新确认前不会自动重试', async (t) => {
  const templates = [{ id: '14141414-1414-4414-8414-141414141414', name: '换模型', rules: ['fixture.test'],
    title: '{{title}}', markdown: '保留正文\n{{prompt:"分析"}}', mode: 'selection' }];
  const calls = [];
  let revision = 0;
  const { document, Event } = await popup(t, 'ai-target-change', {
    runtime: { getManifest: () => ({ permissions: ['nativeMessaging'] }), sendNativeMessage: async (_, request) => {
      const body = JSON.parse(request.body);
      calls.push(body);
      if (body.action === 'status') return { status: 200, target: { revision: `revision-${++revision}`,
        label: '本机服务', model: `模型${revision}`, origin: 'http://127.0.0.1:11434' } };
      if (body.action === 'generate') return { status: 409 };
      return { status: 201, id: body.id };
    } },
  }, globalThis.fetch, templates);
  const context = document.querySelector('#ai-context');
  context.value = '仍需保留的审核输入';
  context.dispatchEvent(new Event('input'));
  document.querySelector('#ai-generate').click();
  await setImmediate();
  assert.deepEqual(calls.map(({ action }) => action), ['status', 'generate', 'status']);
  assert.equal(context.value, '仍需保留的审核输入');
  assert.match(document.querySelector('#ai-target').textContent, /模型2/u);
  assert.equal(document.querySelector('#save').disabled, true);
  document.querySelector('#ai-skip').click();
  document.querySelector('#save').click();
  await setImmediate();
  assert.equal(calls.length, 4);
  assert.equal(calls[3].markdown, '保留正文\n');
});
