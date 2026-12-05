import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { dailyNotePath, dailyNoteSettingsChanged, dailyNoteSettingsKey, saveDailyNoteSettings } from '@code-reader/vault-views/daily-notes';
import { launch, reloadWithData, waitFor } from './cdp.mjs';

const vault = realpathSync(mkdtempSync(join(tmpdir(), 'code-reader-e2e-browser-')));
const workspaceId = 'clipper-e2e-workspace';
const folder = '剪藏验收';
const originalNote = '来源笔记.md';
const noteHeader = '\uFEFF---\r\ntags: [已有]\r\n---\r\n';
const noteBody = '\r\n# 原始笔记\r\n\r\n原始正文与 CRLF。\r\n';
const browserFixtures = {
  chrome: { script: 'test/chrome.mjs', title: 'Chrome selection QA', excerpt: 'Selected browser excerpt', edit: '我在发送前补充的备注。' },
  firefox: { script: 'test/firefox.mjs', title: 'Firefox selection QA', excerpt: 'Selected browser excerpt', edit: '我在 Firefox 发送前补充的备注。' },
  safari: { script: 'test/safari/run.mjs', title: 'Safari selection QA', excerpt: 'Selected Safari excerpt', edit: 'Safari 弹窗补充的备注。' },
};
const browser = Object.keys(browserFixtures).find((name) => process.argv.includes(`--${name}`));
let clip = {
  version: 1, id: randomUUID(), title: '浏览器验收网页', url: 'https://example.test/articles/source',
  mode: 'selection', markdown: 'ClipSourceAcceptance 保留浏览器传来的 Markdown。\n', capturedAt: Date.now(),
  ...(!browser ? { destination: { kind: 'new', directory: folder } } : {}),
};
const selector = 'dialog[aria-labelledby="browser-clipper-title"]';
let app;

function button(text) {
  return app.click(`${selector} button`, { text });
}

function selectOption(label, value) {
  return app.call((name, optionValue) => {
    const select = [...document.querySelectorAll('dialog select')].find((control) => control.getAttribute('aria-label') === name
      || [...control.labels].some((field) => field.textContent.trim().startsWith(name)));
    if (select && optionValue === null) return select.value;
    const item = select && [...select.options].find((option) => option.value === optionValue || option.textContent.trim() === optionValue);
    if (!item) throw new Error(`选项${name}/${optionValue}未加载`);
    select.value = item.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, label, value ?? null);
}

async function verifyClipAi(port, token) {
  const context = '核对后保留的网页片段。';
  const question = '列出片段的关键点';
  const answer = '已确认的本地 AI 摘录';
  const approved = { context, prompts: [{ id: 'p1', question }] };
  const requests = [];
  const provider = createServer(async (request, response) => {
    if (request.url !== '/v1/chat/completions' || request.method !== 'POST') return response.writeHead(404).end();
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ id: 'clip-ai-e2e', model: 'clip-ai-test', choices: [{ delta: { content: JSON.stringify({ p1: answer }) } }] })}\n\ndata: [DONE]\n\n`);
    } catch {
      response.writeHead(400).end();
    }
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const origin = `http://127.0.0.1:${provider.address().port}`;
    const configured = await app.call((baseUrl) => window.electron.ai.addProvider({
      type: 'ollama', name: '剪藏验收模型', defaultModel: 'clip-ai-test', isEnabled: true, baseUrl,
    }), `${origin}/v1`);
    await app.call((id) => window.electron.ai.setDefaultProvider(id), configured.id);
    const request = (payload) => fetch(`http://127.0.0.1:${port}/v1/clip-ai`, {
      method: 'POST', headers: { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', authorization: `Bearer ${token}`,
        'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(8000),
    });
    const probe = await request({ action: 'status' });
    assert.equal(probe.status, 200);
    const { target } = await probe.json();
    assert.equal(target.origin, origin);
    assert.equal(target.model, 'clip-ai-test');
    assert.equal(requests.length, 0);
    const id = randomUUID();
    const generated = await request({ action: 'generate', id, revision: target.revision, ...approved });
    assert.equal(generated.status, 200);
    assert.deepEqual(await generated.json(), { id, answers: { p1: answer } });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, 'clip-ai-test');
    assert.deepEqual(JSON.parse(requests[0].messages[1].content), approved);
    console.log('真实桌面 AI 剪藏：探测模型、仅发送已核对内容、模型结果通过原生接收端返回。');
    return answer;
  } finally {
    provider.closeAllConnections();
    await new Promise((resolve) => provider.close(resolve));
  }
}

try {
  mkdirSync(join(vault, folder));
  writeFileSync(join(vault, folder, originalNote), noteHeader + noteBody);
  app = await launch({ debugPort: 0, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: workspaceId,
      workspaces: [{ id: workspaceId, name: '浏览器验收库', color: 'accent', folderPath: vault, createdAt: now, lastOpenedAt: now }],
    }));
  } });
  await reloadWithData(app);
  assert.equal((await app.call(() => window.electron.browserClipper.status())).enabled, false);
  await app.click('button[aria-label="网页剪藏"]');
  await waitFor(() => app.call(() => document.querySelector('dialog')?.textContent?.includes('启用浏览器接收')));
  await button('启用浏览器接收');
  const pairing = await waitFor(async () => (await app.call(() => window.electron.browserClipper.status())).pairingCode);
  const [, port, token] = /^codereader-clip-v1:(\d+):([\w-]{43})$/.exec(pairing) ?? [];
  assert(port && token, '应由桌面端生成本机配对码');

  const receive = (data, credential = token) => fetch(`http://127.0.0.1:${port}/v1/clips`, {
    method: 'POST',
    headers: { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', authorization: `Bearer ${credential}`,
      'content-type': 'application/json' },
    body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
  });
  assert.equal((await receive(clip, 'z'.repeat(43))).status, 401);
  if (browser) {
    const { script, title, excerpt, edit } = browserFixtures[browser];
    const { stdout } = await promisify(execFile)(process.execPath, [script], {
      cwd: new URL('../../web-clipper/', import.meta.url),
      env: { ...process.env, CODE_READER_CLIP_PAIRING: pairing },
      timeout: 60_000,
    });
    console.log(stdout.trim());
    const incoming = await waitFor(async () => (await app.call(() => window.electron.browserClipper.list()))
      .find((item) => item.title === title));
    clip = await app.call((id) => window.electron.browserClipper.read(id), incoming.id);
    assert.equal(clip.mode, 'selection');
    assert(clip.markdown.startsWith(`**${excerpt}**`));
    assert(clip.markdown.endsWith(edit));
  } else {
    clip.markdown += `\n${await verifyClipAi(port, token)}\n`;
    const accepted = await receive(clip);
    assert.equal(accepted.status, 201);
    assert.deepEqual(await accepted.json(), { id: clip.id });
    assert.equal((await receive(clip)).status, 200);
    assert.equal((await receive({ ...clip, markdown: '不同正文' })).status, 409);
    assert.equal((await receive({ ...clip, destination: { kind: 'daily', placement: 'top' } })).status, 409);
  }

  await waitFor(() => app.exists(`${selector} button[aria-label="${clip.title}"]`), { message: '主应用未收到剪藏提醒' });
  await app.click(`${selector} button[aria-label="${clip.title}"]`);
  await waitFor(() => app.text(`${selector} pre[aria-label="剪藏正文"]`), { message: '无法从收件箱查阅原剪藏' });
  const addedFolder = '外部新建的空目录';
  mkdirSync(join(vault, addedFolder));
  await waitFor(() => app.call((name) => [...document.querySelectorAll('dialog select')].flatMap((select) => [...select.options])
    .some((option) => option.textContent === name), addedFolder), { message: '外部新建的空目录没有出现在保存位置' });
  if (browser) await selectOption('保存位置', folder);
  else {
    const expectedFolder = await app.row('SELECT id FROM folders WHERE name = ?', [folder]);
    assert(expectedFolder?.id);
    assert.equal(await selectOption('保存位置'), expectedFolder.id);
    assert.deepEqual((await app.call((id) => window.electron.browserClipper.read(id), clip.id)).destination, clip.destination);
  }
  await button('保存到知识库');
  const saved = await waitFor(() => readdirSync(join(vault, folder)).find((path) => path.endsWith(` - ${clip.id}.md`)),
    { message: '剪藏未写入选择的真实知识库子目录' });
  const contents = readFileSync(join(vault, folder, saved), 'utf8');
  assert(contents.includes(clip.url) && contents.includes(clip.id) && contents.includes(clip.markdown.trim()));
  assert(contents.includes(new Date(clip.capturedAt).toISOString()));
  await waitFor(async () => (await app.call(() => window.electron.browserClipper.list())).length === 0);
  const row = await app.row('SELECT source_url, content FROM knowledge_items WHERE title = ?', [saved]);
  assert.equal(row?.source_url, clip.url);
  assert.equal(row?.content, contents);
  await assert.rejects(app.invoke('db:run', 'UPDATE knowledge_items SET source_url = NULL WHERE title = ?', [saved],
    { itemId: `browser-clip-${clip.id}`, expectedWorkspaceId: 'another-workspace' }), /知识库已切换/);
  await assert.rejects(app.invoke('db:run', 'UPDATE knowledge_items SET source_url = NULL WHERE title = ?', [saved],
    { itemId: `browser-clip-${clip.id}`, expectedWorkspaceId: workspaceId, expectedFolderId: 'missing-folder' }), /所选文件夹已不存在/);
  assert.equal((await app.row('SELECT source_url FROM knowledge_items WHERE title = ?', [saved])).source_url, clip.url);
  assert.equal(readFileSync(join(vault, folder, saved), 'utf8'), contents);
  console.log('浏览器剪藏：本机配对、拒绝未授权写入、收件箱实时更新、子目录 Markdown、来源保留和工作区校验通过。');

  if (!browser) {
    const review = async (title, markdown, destination) => {
      const entry = { ...clip, id: randomUUID(), title, markdown, destination };
      assert.equal((await receive(entry)).status, 201);
      await waitFor(async () => !(await app.exists(selector)));
      if (!(await app.exists('button[aria-label="网页剪藏"]'))) await app.click('header button', { text: '知识库' });
      await waitFor(() => app.exists('button[aria-label="网页剪藏"]'));
      await app.click('button[aria-label="网页剪藏"]');
      await waitFor(() => app.exists(`${selector} button[aria-label="${title}"]`));
      await app.click(`${selector} button[aria-label="${title}"]`);
      await waitFor(() => app.text(`${selector} pre[aria-label="剪藏正文"]`));
      return entry;
    };
    const savedQueue = () => waitFor(async () => (await app.call(() => window.electron.browserClipper.list())).length === 0);
    const path = join(vault, folder, originalNote);
    const target = await app.row('SELECT id FROM knowledge_items WHERE title = ?', [originalNote]);
    assert(target?.id);
    const appendix = await review('文首剪藏验收', '这是放在笔记文首的 **原始选区**。\n',
      { kind: 'note', path: `${folder}/${originalNote}`, placement: 'top' });
    assert.equal(await selectOption('保存方式'), 'note');
    assert.equal(await selectOption('目标笔记'), target.id);
    assert.equal(await selectOption('写入位置'), 'top');
    assert.equal(readFileSync(path, 'utf8'), noteHeader + noteBody);
    await button('保存到知识库');
    await savedQueue();
    const appended = readFileSync(path, 'utf8');
    assert(appended.startsWith(noteHeader) && appended.endsWith(noteBody));
    assert(appended.includes(appendix.markdown) && appended.indexOf(appendix.markdown) < appended.indexOf(noteBody));
    assert(appended.includes(appendix.url) && appended.includes(appendix.id));

    const dailyFirst = await review('当天剪藏一', '这是当天日记的第一条剪藏。', { kind: 'daily', placement: 'bottom' });
    assert.equal(await selectOption('保存方式'), 'daily');
    assert.equal(await selectOption('写入位置'), 'bottom');
    await button('保存到知识库');
    await savedQueue();
    const diaries = () => readdirSync(vault).filter((name) => /^日记 \d{4}-\d{2}-\d{2}.*\.md$/u.test(name));
    assert.equal(diaries().length, 1);
    const diaryPath = join(vault, diaries()[0]);
    assert(readFileSync(diaryPath, 'utf8').includes(dailyFirst.markdown));
    const dailySecond = await review('当天剪藏二', '这是当天日记的第二条剪藏。', { kind: 'daily', placement: 'top' });
    assert.equal(await selectOption('保存方式'), 'daily');
    assert.equal(await selectOption('写入位置'), 'top');
    await selectOption('写入位置', 'bottom');
    await button('保存到知识库');
    await savedQueue();
    assert.deepEqual(diaries(), [diaryPath.slice(vault.length + 1)]);
    const diary = readFileSync(diaryPath, 'utf8');
    assert(diary.includes(dailyFirst.markdown) && diary.includes(dailySecond.markdown)
      && diary.indexOf(dailyFirst.markdown) < diary.indexOf(dailySecond.markdown));

    const settings = { directory: '项目日志', format: 'YYYY/MM/YYYY-MM-DD', template: '' };
    const day = /\d{4}-\d{2}-\d{2}/u.exec(diaries()[0])[0];
    const configuredPath = dailyNotePath(day, settings);
    const configuredDir = configuredPath.slice(0, configuredPath.lastIndexOf('/'));
    mkdirSync(join(vault, configuredDir), { recursive: true });
    writeFileSync(join(vault, configuredPath), '# 已有项目日记\n\n日历中保存的原文。\n');
    await waitFor(() => app.row('SELECT item_id FROM vault_documents WHERE relative_path = ?', [configuredPath]));
    const stored = new Map();
    saveDailyNoteSettings(workspaceId, settings, { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) });
    const settingsKey = dailyNoteSettingsKey(workspaceId);
    await app.call((key, value, eventName, scope) => {
      localStorage.setItem(key, value);
      window.dispatchEvent(new CustomEvent(eventName, { detail: scope }));
    }, settingsKey, stored.get(settingsKey), dailyNoteSettingsChanged, workspaceId);
    const customDaily = await review('配置目录的日记剪藏', '原有项目日记中的新增剪藏。\n', { kind: 'daily', placement: 'bottom' });
    assert.equal(await selectOption('保存方式'), 'daily');
    await waitFor(async () => (await app.call(() => Array.from(document.querySelectorAll('dialog output'), (item) => item.textContent)))
      .includes(configuredPath), { message: '收件箱未显示当前日记路径' });
    await button('保存到知识库');
    await savedQueue();
    const configuredSource = readFileSync(join(vault, configuredPath), 'utf8');
    assert(configuredSource.includes('日历中保存的原文。') && configuredSource.includes(customDaily.markdown));
    assert.equal(readFileSync(diaryPath, 'utf8'), diary);

    const orphan = await review('目标缺失剪藏', '必须先明确重新选择保存位置。',
      { kind: 'note', path: '不存在的笔记.md', placement: 'bottom' });
    assert.equal(await selectOption('保存方式'), 'note');
    assert.equal(await app.call(() => document.querySelector('dialog button[type=submit]')?.disabled), true);
    assert.equal(await app.call((id) => window.electron.browserClipper.read(id).then(Boolean), orphan.id), true);
    await selectOption('保存方式', 'create');
    await selectOption('保存位置', folder);
    await button('保存到知识库');
    await savedQueue();
    const confirmedFile = readdirSync(join(vault, folder)).find((name) => name.endsWith(` - ${orphan.id}.md`));
    assert(confirmedFile);
    assert(readFileSync(join(vault, folder, confirmedFile), 'utf8').includes(orphan.markdown));
    console.log('网页剪藏：模板目标目录、原笔记文首、BOM 与 CRLF、默认与自定义日记、缺失目标确认均通过。');
  }
} catch (error) {
  if (app) {
    const failures = new URL('../test-results/e2e/', import.meta.url);
    mkdirSync(failures, { recursive: true });
    await app.screenshot(new URL('browser-clipper.png', failures)).catch(() => {});
  }
  throw error;
} finally {
  await app?.close();
  rmSync(vault, { recursive: true, force: true });
}
