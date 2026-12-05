import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

const html = await readFile(new URL('../src/popup.html', import.meta.url), 'utf8');
const FIRST = '06e5db04-be79-44b9-88c0-71d05e20ab21';
const SECOND = 'a20d0312-780e-4efa-a62d-2eef8f7d2a25';

function template(id, name) {
  return { id, name, rules: [], title: '{{title}}', markdown: '{{content}}', mode: 'auto' };
}

async function open(t, templates, persist = () => {}) {
  const { window } = new JSDOM(html, { url: 'https://extension-fixture.test/popup.html' });
  t.after(() => window.close());
  const { document } = window;
  const get = (id) => document.getElementById(id);
  const panel = get('template-panel');
  assert(panel?.hidden, '弹窗应含默认隐藏的模板管理区');
  assert.equal(get('open-templates').textContent.trim(), '模板管理');
  assert.equal(get('clip-template').labels[0].textContent.trim(), '模板');
  const { createTemplateSettings } = await import('../src/template-settings.js');
  const saved = [];
  let closed = 0;
  const settings = createTemplateSettings({ panel, onSave(value) { persist(value); saved.push(value); }, onClose() { closed++; } });
  settings.open(templates);
  assert.equal(panel.hidden, false);
  return { get, panel, saved, settings, closures: () => closed };
}

test('模板编辑取消时保留原有配置，保存写入规范化模板', async (t) => {
  const original = template(FIRST, '日常剪藏');
  const { get, saved, panel, closures } = await open(t, [original]);
  get('template-edit').click();
  assert.equal(get('template-name').value, original.name);
  get('template-name').value = '未保存';
  get('template-cancel').click();
  assert.deepEqual(saved, []);
  assert.equal(get('template-list').selectedOptions[0].textContent, original.name);

  get('template-new').click();
  assert.equal(get('template-title').value, '{{title}}');
  get('template-name').value = '  出版记录  ';
  get('template-rules').value = '\nexample.com/papers\nschema:Article\n';
  get('template-title').value = '阅读 {{title}}';
  get('template-markdown').value = '{{publishedAt}}\n\n{{content}}';
  get('template-mode').value = 'article';
  get('template-save').click();
  assert.equal(saved.length, 1);
  const [previous, created] = saved[0];
  assert.deepEqual(previous, original);
  assert.match(created.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assert.deepEqual({ ...created, id: undefined }, {
    id: undefined, name: '出版记录', rules: ['example.com/papers', 'schema:Article'],
    title: '阅读 {{title}}', markdown: '{{publishedAt}}\n\n{{content}}', mode: 'article',
  });
  assert.equal(get('template-list').value, created.id);
  assert.equal(panel.hidden, false);
  get('template-return').click();
  assert.equal(panel.hidden, true);
  assert.equal(closures(), 1);
});

test('模板优先级可调整，删除经确认且能取消', async (t) => {
  const { get, saved } = await open(t, [template(FIRST, '正文'), template(SECOND, '选区')]);
  assert.equal(get('template-up').disabled, true);
  get('template-down').click();
  assert.deepEqual(saved[0].map(({ id }) => id), [SECOND, FIRST]);
  assert.equal(get('template-list').value, FIRST);
  assert.equal(get('template-down').disabled, true);

  get('template-delete').click();
  assert.match(get('template-delete-message').textContent, /正文/u);
  get('template-cancel-delete').click();
  assert.equal(saved.length, 1);
  assert.equal(get('template-delete-confirmation').hidden, true);
  get('template-delete').click();
  get('template-confirm-delete').click();
  assert.deepEqual(saved[1].map(({ id }) => id), [SECOND]);
  assert.equal(get('template-list').value, SECOND);
});

test('改名保留导入模板的正文换行，并允许沿用网页标题', async (t) => {
  const original = { ...template(FIRST, '导入模板'), title: '', markdown: '引述\r\n\r\n{{content}}\r\n' };
  const { get, saved } = await open(t, [original]);
  get('template-edit').click();
  assert.equal(get('template-title').value, '');
  get('template-name').value = '仅修改名称';
  get('template-save').click();
  assert.deepEqual(saved, [[{ ...original, name: '仅修改名称' }]]);
});

test('编辑保存目标区分根目录、笔记和日记，拒绝越界笔记路径', async (t) => {
  const original = { ...template(FIRST, '导入模板'), destination: { kind: 'note', path: ' 旧记录.MD', placement: 'top' } };
  const { get, saved } = await open(t, [original]);
  get('template-edit').click();
  const target = get('template-destination');
  const note = get('template-note-path');
  const placement = get('template-placement');
  const setTarget = (value) => {
    target.value = value;
    target.dispatchEvent(new target.ownerDocument.defaultView.Event('change', { bubbles: true }));
  };
  assert.equal(target.value, 'note');
  assert.equal(note.value, original.destination.path);
  assert.equal(placement.value, 'top');
  get('template-name').value = '修订资料';
  get('template-save').click();
  assert.deepEqual(saved[0][0].destination, original.destination);

  get('template-edit').click();
  note.value = '../越界.md';
  get('template-save').click();
  assert.equal(saved.length, 1);
  assert.match(get('template-status').textContent, /路径/u);
  assert.equal(get('template-editor').hidden, false);
  note.value = ' 个人/摘录.md ';
  get('template-save').click();
  assert.deepEqual(saved[1][0].destination, { kind: 'note', path: '个人/摘录.md', placement: 'top' });

  for (const [value, expected] of [['new', { kind: 'new' }], ['daily', { kind: 'daily', placement: 'bottom' }], ['', undefined]]) {
    get('template-edit').click();
    setTarget(value);
    get('template-save').click();
    assert.deepEqual(saved.at(-1)[0].destination, expected);
  }
  assert.equal(Object.hasOwn(saved.at(-1)[0], 'destination'), false);
});

test('JSON 可以导出和追加，重复模板或保存失败不会覆盖原配置', async (t) => {
  const original = template(FIRST, '我的剪藏');
  const incoming = template(SECOND, '另一个模板');
  const { serializeTemplates } = await import('../src/templates.js');
  const persist = (items) => {
    if (items.some(({ name }) => name === '写入失败')) throw new Error('存储空间不足');
  };
  const { get, saved, settings } = await open(t, [original], persist);
  get('template-export').click();
  assert.equal(get('template-json').value, serializeTemplates([original]));
  get('template-json').value = '{';
  get('template-import').click();
  assert.equal(saved.length, 0);
  assert.equal(get('template-status').dataset.kind, 'error');

  get('template-json').value = serializeTemplates([{ ...original, name: '覆盖旧模板' }, incoming]);
  get('template-import').click();
  assert.equal(saved.length, 0);
  assert.equal(get('template-list').selectedOptions[0].textContent, original.name);
  assert.match(get('template-status').textContent, /已存在/u);

  get('template-json').value = serializeTemplates([incoming]);
  get('template-import').click();
  assert.deepEqual(saved[0], [original, incoming]);
  get('template-edit').click();
  get('template-name').value = '写入失败';
  get('template-save').click();
  assert.equal(saved.length, 1);
  assert.match(get('template-status').textContent, /存储空间不足/u);
  assert.equal(get('template-name').value, '写入失败');
  assert.equal(get('template-editor').hidden, false);
  settings.close();
  settings.open([original, incoming]);
  assert.equal(get('template-editor').hidden, true);
  assert.equal(get('template-status').hidden, true);
});
