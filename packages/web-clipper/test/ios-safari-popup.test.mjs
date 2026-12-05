import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { JSDOM } from 'jsdom';

let output;
let manifest;
let html;
let script;
const page = Object.freeze({
  url: 'https://fixture.test/ios', title: 'iOS 测试网页', selection: '选中的正文', article: '完整的模拟文章',
  metadata: { author: '林青', types: ['Article'] },
});
const resourceNames = ['manifest.json', 'popup.html', 'popup.js', 'popup.css', 'capture.js',
  'icon-32.png', 'icon-128.png', 'LICENSE-readability.txt', 'LICENSE-turndown.txt'];

before(async () => {
  output = await mkdtemp(join(tmpdir(), 'code-reader-ios-clipper-test-'));
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../scripts/build.mjs', import.meta.url))], {
    env: { ...process.env, CODE_READER_CLIPPER_OUTPUT: output },
  });
  const ios = join(output, 'ios-safari-unpacked');
  assert.deepEqual((await readdir(ios)).sort(), [...resourceNames].sort());
  manifest = JSON.parse(await readFile(join(ios, 'manifest.json'), 'utf8'));
  [html, script] = await Promise.all(['popup.html', 'popup.js'].map((name) => readFile(join(ios, name), 'utf8')));
});
after(async () => { if (output) await rm(output, { recursive: true, force: true }); });

async function openPopup(t, tab, reply, initialTemplates = [], capturedPage = page) {
  const { window } = new JSDOM(html, { url: 'https://extension-fixture.test/popup.html', runScripts: 'outside-only' });
  t.after(() => window.close());
  const sent = [];
  let injections = 0;
  let network = 0;
  let pairingReads = 0;
  const storage = window.localStorage;
  if (initialTemplates.length) storage.setItem('codeReaderClipTemplates', JSON.stringify({ version: 1, templates: initialTemplates }));
  Object.defineProperty(window, 'localStorage', { value: {
    getItem(key) {
      if (key === 'codeReaderClipPairing') { pairingReads++; throw new Error('移动端不读取配对存储'); }
      return storage.getItem(key);
    },
    setItem(key, value) { storage.setItem(key, value); },
  } });
  Object.assign(window, {
    TextEncoder,
    TextDecoder,
    fetch: async () => { network++; throw new Error('移动端原生交付不会发出浏览器请求'); },
    browser: {
      get storage() { pairingReads++; throw new Error('移动端不读取配对存储'); },
      tabs: { query: async () => [tab] },
      scripting: { executeScript: async () => { injections++; return [{ result: capturedPage }]; } },
      runtime: {
        getManifest: () => manifest,
        sendNativeMessage: async (app, message) => {
          sent.push({ app, message });
          return reply?.(sent.length, message) ?? { status: 201, id: JSON.parse(message.body).id };
        },
      },
    },
  });
  window.eval(script);
  await setImmediate();
  return {
    window, document: window.document, sent,
    get injections() { return injections; }, get network() { return network; }, get pairingReads() { return pairingReads; },
  };
}

test('iOS 打包仅声明三个扩展能力，禁止从弹窗连接网络', () => {
  assert.deepEqual([...manifest.permissions].sort(), ['activeTab', 'nativeMessaging', 'scripting']);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.optional_host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);
  assert.match(manifest.content_security_policy.extension_pages, /connect-src 'none'/u);
  assert.doesNotMatch(manifest.content_security_policy.extension_pages, /https?:|127\.0\.0\.1/u);
  assert.equal(manifest.action.default_popup, 'popup.html');
});

test('iOS 弹窗从编辑过的选区保存到移动端，收据校验失败后重试同一份内容', async (t) => {
  const popup = await openPopup(t, { id: 8, url: page.url, title: page.title, incognito: false }, (count, message) => {
    const { id } = JSON.parse(message.body);
    if (count === 1) return { status: 503 };
    if (count === 2) return { status: 201, id: 'other-receipt' };
    return { status: 200, id };
  });
  const { document, sent, window: { Event } } = popup;
  for (const selector of ['#pairing-form', '#pair-settings', '#unpair', '#cancel-pair']) {
    const element = document.querySelector(selector);
    assert(!element || element.hidden, `${selector} 在 iOS 不可见`);
  }
  assert.equal(document.querySelector('#capture-form').hidden, false);
  assert.equal(document.querySelector('input[name=mode]:checked').value, 'selection');
  const editor = document.querySelector('#markdown');
  assert.equal(editor.value, page.selection);
  editor.value = '用户在 iOS 弹窗编辑的选区';
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  const save = document.querySelector('#save');
  const status = document.querySelector('#status');
  assert.equal(sent.length, 0);
  save.click();
  await setImmediate();
  assert.equal(status.dataset.kind, 'error');
  assert.doesNotMatch(status.innerText, /配对|桌面/u);
  save.click();
  await setImmediate();
  assert.equal(status.dataset.kind, 'error');
  assert.match(status.innerText, /确认/u);
  save.click();
  await setImmediate();
  assert.equal(status.dataset.kind, 'success');
  assert.equal(save.disabled, true);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent, [sent[0], sent[0], sent[0]]);
  assert.equal(sent[0].app, 'com.codereader.mobile');
  assert.deepEqual(Object.keys(sent[0].message), ['body']);
  const clip = JSON.parse(sent[0].message.body);
  assert.equal(clip.version, 1);
  assert.equal(clip.markdown, editor.value);
  assert.equal(clip.mode, 'selection');
  assert.equal(clip.url, page.url);
  assert.equal(clip.title, page.title);
  assert(Number.isSafeInteger(clip.capturedAt));

  for (const mode of ['article', 'link']) {
    document.querySelector(`input[name=mode][value=${mode}]`).click();
    save.click();
    await setImmediate();
    assert.equal(status.dataset.kind, 'success');
    const payload = JSON.parse(sent.at(-1).message.body);
    assert.equal(payload.mode, mode);
    assert.equal(payload.markdown, mode === 'article' ? page.article : '');
    assert.notEqual(payload.id, clip.id);
  }
  assert.equal(popup.injections, 1);
  assert.equal(popup.network, 0);
  assert.equal(popup.pairingReads, 0);
});

test('iOS 自动套用站点模板，手动切换后保留编辑过的链接草稿', async (t) => {
  const site = { id: '3011e7bb-8489-4e72-b25b-4d945b0565f2', name: '站点引文', rules: ['fixture.test/ios'],
    title: '{{title}} - {{author}}', markdown: '作者：{{author}}\n\n{{content}}', mode: 'link' };
  const article = { id: 'd39480ae-bf98-4f10-b2ba-902b8ffb62fa', name: '手动全文', rules: [],
    title: '全文：{{title}}', markdown: '## 全文\n\n{{content}}', mode: 'article' };
  const popup = await openPopup(t, { id: 8, url: page.url, title: page.title, incognito: false }, undefined, [site, article]);
  const { document, sent, window } = popup;
  const title = document.querySelector('#clip-title');
  const editor = document.querySelector('#markdown');
  const chooser = document.querySelector('#clip-template');
  const swap = (value) => { chooser.value = value; chooser.dispatchEvent(new window.Event('change', { bubbles: true })); };
  assert.equal(document.querySelector('#open-templates').hidden, false);
  assert.match(document.querySelector('#template-hint').innerText, /站点引文/u);
  assert.equal(document.querySelector('input[name=mode]:checked').value, 'link');
  assert.equal(title.value, 'iOS 测试网页 - 林青');
  assert.match(editor.value, /作者：林青/u);
  assert.equal(document.querySelector('#preview').hidden, false);
  assert.doesNotMatch(editor.value, /完整的模拟文章|选中的正文/u);
  editor.value = '保留用户修订的引文';
  editor.dispatchEvent(new window.Event('input', { bubbles: true }));
  swap(article.id);
  assert.equal(document.querySelector('input[name=mode]:checked').value, 'article');
  assert.match(editor.value, /完整的模拟文章/u);
  swap('auto');
  assert.equal(document.querySelector('input[name=mode]:checked').value, 'link');
  assert.equal(editor.value, '保留用户修订的引文');
  assert.equal(sent.length, 0);
  document.querySelector('#save').click();
  await setImmediate();
  assert.equal(sent.length, 1);
  const { title: clippedTitle, mode, markdown, url } = JSON.parse(sent[0].message.body);
  assert.deepEqual({ title: clippedTitle, mode, markdown, url }, {
    title: 'iOS 测试网页 - 林青', mode: 'link', markdown: '保留用户修订的引文', url: page.url,
  });
  assert.equal(popup.network, 0);
});

test('模板生成超长内容时阻止发送，可切回原样剪藏当前选区', async (t) => {
  const template = { id: '51a70ce5-524c-4b01-af5a-5b8520bb3f50', name: '全文复制', rules: ['fixture.test'],
    title: '{{title}}', markdown: '{{content}}{{content}}{{content}}', mode: 'article' };
  const { document, window, sent } = await openPopup(t, { id: 8, url: page.url, incognito: false }, undefined,
    [template], { ...page, article: 'A'.repeat(1_500_000) });
  assert.match(document.querySelector('#template-hint').innerText, /大小限制|过大/u);
  const save = document.querySelector('#save');
  assert.equal(save.disabled, true);
  save.click();
  assert.equal(sent.length, 0);
  const chooser = document.querySelector('#clip-template');
  chooser.value = 'raw';
  chooser.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(document.querySelector('input[name=mode]:checked').value, 'selection');
  assert.equal(save.disabled, false);
  assert.equal(document.querySelector('#markdown').value, page.selection);
});

test('已构建弹窗预览并发送预设，按目标改变 ID，原样剪藏省略目标', async (t) => {
  const note = { kind: 'note', path: '资料/选段.md', placement: 'top' };
  const daily = { kind: 'daily', placement: 'bottom' };
  const matching = { id: '3011e7bb-8489-4e72-b25b-4d945b0565f2', name: '资料笔记', rules: ['fixture.test/ios'],
    title: '{{title}}', markdown: '{{content}}', mode: 'selection', destination: note };
  const diary = { ...matching, id: 'd39480ae-bf98-4f10-b2ba-902b8ffb62fa', name: '日记', rules: [], destination: daily };
  const reply = (count, message) => count === 1 ? { status: 503 } : { status: 201, id: JSON.parse(message.body).id };
  const { document, window, sent } = await openPopup(t, { id: 8, url: page.url, incognito: false }, reply, [matching, diary]);
  const chooser = document.querySelector('#clip-template');
  const save = document.querySelector('#save');
  const destination = document.querySelector('#destination-hint');
  const change = (value) => {
    chooser.value = value;
    chooser.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  assert.equal(destination.hidden, false);
  assert.match(destination.textContent, /资料\/选段\.md.*文首/u);
  assert.equal(sent.length, 0);
  save.click();
  await setImmediate();
  assert.equal(save.disabled, false);
  save.click();
  await setImmediate();
  assert.equal(sent[0].message.body, sent[1].message.body);
  const first = JSON.parse(sent[1].message.body);
  assert.deepEqual(first.destination, note);
  assert.equal(save.disabled, true);

  change(diary.id);
  assert.match(destination.textContent, /今日日记.*文末/u);
  assert.equal(save.disabled, false);
  save.click();
  await setImmediate();
  const second = JSON.parse(sent[2].message.body);
  assert.deepEqual(second.destination, daily);
  assert.notEqual(second.id, first.id);
  assert.equal(second.markdown, first.markdown);

  change('raw');
  assert.equal(destination.hidden, true);
  assert.equal(save.disabled, false);
  save.click();
  await setImmediate();
  const raw = JSON.parse(sent[3].message.body);
  assert.equal(Object.hasOwn(raw, 'destination'), false);
  assert.notEqual(raw.id, second.id);
  assert.equal(raw.markdown, first.markdown);
});

for (const incognito of [true, undefined]) {
  test(`iOS 在私密浏览或无法判断标签状态时不捕获也不发送（${incognito}）`, async (t) => {
    const popup = await openPopup(t, { id: 8, url: page.url, title: page.title, incognito });
    assert.equal(popup.document.querySelector('#capture-form').hidden, true);
    assert.equal(popup.document.querySelector('#source-url').textContent, '');
    assert.match(popup.document.querySelector('#status').innerText, /普通窗口/u);
    popup.document.querySelector('#capture-form').dispatchEvent(new popup.window.Event('submit', { cancelable: true }));
    await setImmediate();
    assert.equal(popup.injections, 0);
    assert.deepEqual(popup.sent, []);
    assert.equal(popup.network, 0);
    assert.equal(popup.pairingReads, 0);
  });
}

test('iOS 弹窗确认后只发送已应用条件和过滤器的模板结果', async (t) => {
  const template = { id: 'b0e7829e-07fd-49dd-98ee-e39e84a4565e', name: '条件引文', rules: ['fixture.test'], mode: 'link',
    title: '{{author|trim|upper}} 的笔记',
    markdown: '{% if author and not description %}\n作者：{{author|trim|upper}}\n{% else %}\n保留原文\n{% endif %}\n{{content ?? "仅收录引文"}}',
  };
  const current = { ...page, metadata: { author: '  Ada  ' } };
  const popup = await openPopup(t, { id: 8, url: page.url, title: page.title, incognito: false }, undefined, [template], current);
  assert.equal(popup.document.querySelector('#clip-title').value, 'ADA 的笔记');
  assert.equal(popup.document.querySelector('#markdown').value, '作者：ADA\n仅收录引文');
  assert.equal(popup.sent.length, 0);
  popup.document.querySelector('#save').click();
  await setImmediate();
  const clip = JSON.parse(popup.sent[0].message.body);
  assert.equal(clip.markdown, '作者：ADA\n仅收录引文');
  assert.equal(clip.mode, 'link');
  assert.equal(popup.network, 0);
});
