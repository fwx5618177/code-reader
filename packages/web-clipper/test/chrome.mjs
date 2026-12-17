import assert from 'node:assert/strict';
import { aiAnswer, aiContext, aiQuestion, respondToClipAi } from './ai-fixture.mjs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parsePairing } from '../src/protocol.js';

const extension = fileURLToPath(new URL('../dist/unpacked/', import.meta.url));
const chrome = process.env.CHROME_PATH ?? (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : 'chromium');
const externalPairing = process.env.CODE_READER_CLIP_PAIRING;
const interrupted = new AbortController();
const token = randomBytes(32).toString('base64url');
const clips = [];
const aiRequests = [];
let imageRequests = 0;
const selection = 'Selected browser excerpt';
const paragraph = 'A local article for the Code Reader browser integration exercise. The article includes headings, paragraphs, a useful source reference, and markup that the extension converts to Markdown directly from the current webpage.';
const html = `<!doctype html>
<html><head><title>Code Reader browser QA</title><meta property="og:title" content="Chrome 标注标题">
<script type="application/ld+json">{"@type":"Product","name":"Browser book","offers":[{"price":9},{"price":12}]}</script>
</head><body><main><article>
<h1>Code Reader browser QA</h1><p>${paragraph}</p><p>${paragraph}</p>
<p id="excerpt"><strong>${selection}</strong> and <a href="/reference">a reference</a>.</p>
<ul class="clip-points"><li>First Chrome point</li><li>Second Chrome point</li></ul>
<figure><img data-src="/tracking-image.png" alt="Diagram"><figcaption>Browser diagram</figcaption></figure>
<p>${paragraph}</p></article></main></body></html>`;

const fixture = createServer(async (request, response) => {
  if (request.url === '/source') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    return;
  }
  if (request.url === '/tracking-image.png') imageRequests += 1;
  if (request.url !== '/v1/clips' && request.url !== '/v1/clip-ai') {
    response.writeHead(404).end();
    return;
  }
  if (request.headers.origin?.startsWith('chrome-extension://')) {
    response.setHeader('Access-Control-Allow-Origin', request.headers.origin);
    response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  }
  if (request.method === 'OPTIONS') {
    response.writeHead(204).end();
    return;
  }
  if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${token}`) {
    response.writeHead(401).end();
    return;
  }
  try {
    let body = '';
    for await (const bytes of request) body += bytes;
    const clip = JSON.parse(body);
    if (request.url === '/v1/clip-ai') return respondToClipAi(response, clip, aiRequests);
    clips.push({ clip, origin: request.headers.origin });
    if (clips.length === 1) response.writeHead(503).end();
    else response.writeHead(clips.length === 2 ? 200 : 201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: clip.id }));
  } catch {
    response.writeHead(400).end();
  }
});

async function waitFor(operation, description) {
  for (let attempt = 0; attempt < 80; attempt++) {
    interrupted.signal.throwIfAborted();
    const result = await operation();
    if (result) return result;
    await delay(125, undefined, { signal: interrupted.signal });
  }
  throw new Error(`未观察到${description}`);
}

function spawnBrowser(profile) {
  const env = { ...process.env };
  delete env.CODE_READER_CLIP_PAIRING;
  const child = spawn(chrome, [
    `--user-data-dir=${profile}`,
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--no-proxy-server',
    '--host-resolver-rules=MAP clipper-fixture.test 127.0.0.1',
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging',
    'about:blank',
  ], { env, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (part) => { stderr = (stderr + part).slice(-3_000); });
  let id = 0;
  let buffer = '';
  const pending = new Map();

  child.stdio[4].setEncoding('utf8').on('data', (part) => {
    buffer += part;
    let boundary;
    while ((boundary = buffer.indexOf('\0')) >= 0) {
      const reply = JSON.parse(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 1);
      const current = pending.get(reply.id);
      if (!current) continue;
      if (reply.error) current.fail(new Error(`${current.method}: ${reply.error.message}`));
      else current.finish(reply.result);
    }
  });

  const exited = new Promise((resolve) => {
    child.once('error', resolve);
    child.once('exit', resolve);
  });

  function send(method, params = {}, sessionId) {
    interrupted.signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const requestId = ++id;
      const timeout = setTimeout(() => fail(new Error(`Chrome 响应超时 ${method}\n${stderr}`)), 12_000);
      const abort = () => fail(interrupted.signal.reason);
      function complete(callback, value) {
        clearTimeout(timeout);
        interrupted.signal.removeEventListener('abort', abort);
        pending.delete(requestId);
        callback(value);
      }
      function fail(error) { complete(reject, error); }
      interrupted.signal.addEventListener('abort', abort, { once: true });
      pending.set(requestId, { method, fail, finish: (value) => complete(resolve, value) });
      child.stdio[3].write(JSON.stringify({ id: requestId, method, params, sessionId }) + '\0', (error) => {
        if (error) fail(error);
      });
    });
  }

  void exited.then((code) => {
    for (const request of pending.values()) request.fail(new Error(`Chrome 退出 ${code}\n${stderr}`));
  });
  return { child, send, exited };
}

async function evaluate(browser, session, expression) {
  const { result, exceptionDetails } = await browser.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, userGesture: true,
  }, session);
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}

const profile = await mkdtemp(join(tmpdir(), 'code-reader-clipper-chrome-'));
function interrupt(code) {
  process.exitCode = code;
  interrupted.abort();
}
const terminate = () => interrupt(143);
const cancel = () => interrupt(130);
process.on('SIGTERM', terminate);
process.on('SIGINT', cancel);
let browser;
try {
  if (externalPairing) parsePairing(externalPairing);
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening', { signal: interrupted.signal });
  const origin = `http://clipper-fixture.test:${fixture.address().port}`;
  const url = `${origin}/source`;
  const pairing = externalPairing ?? `codereader-clip-v1:${fixture.address().port}:${token}`;
  browser = spawnBrowser(profile);
  const version = await browser.send('Browser.getVersion');
  const { id: extensionId } = await browser.send('Extensions.loadUnpacked', { path: extension });
  const extensionUrl = `chrome-extension://${extensionId}/popup.html`;
  const { targetId } = await browser.send('Target.createTarget', { url });
  const { sessionId: source } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const sourceEval = (expression) => evaluate(browser, source, expression);
  await waitFor(() => sourceEval('document.querySelector("#excerpt")?.innerText'), '测试网页');
  await sourceEval(`(() => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('#excerpt'));
    window.getSelection().addRange(range);
    return window.getSelection().toString();
  })()`);

  const tab = await waitFor(async () => {
    const { targetInfos } = await browser.send('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] });
    return targetInfos.find((target) => target.url === url);
  }, '浏览器标签页');
  await browser.send('Extensions.triggerAction', { id: extensionId, targetId: tab.targetId });
  const popup = await waitFor(async () => {
    const { targetInfos } = await browser.send('Target.getTargets');
    return targetInfos.find((target) => target.url === extensionUrl);
  }, '网页剪藏弹窗');
  const { sessionId: display } = await browser.send('Target.attachToTarget', { targetId: popup.targetId, flatten: true });
  const popupEval = (expression) => evaluate(browser, display, expression);
  await waitFor(() => popupEval('document.querySelector("#pairing-form")?.hidden === false'), '配对表单');
  await popupEval(`(() => {
    document.getElementById('pairing-code').value = ${JSON.stringify(pairing)};
    document.getElementById('pairing-form').requestSubmit();
  })()`);
  await waitFor(() => popupEval('document.querySelector("#capture-form")?.hidden === false'), '剪藏预览');
  const preview = await popupEval(`({
    url: document.querySelector('#source-url').textContent,
    mode: document.querySelector('input[name="mode"]:checked').value,
    contents: document.querySelector('#markdown').value
  })`);
  assert.equal(preview.url, url);
  assert.equal(preview.mode, 'selection');
  assert.equal(preview.contents, `**${selection}** and [a reference](<${origin}/reference>).`);
  assert.equal(clips.length, 0);

  const save = () => popupEval('document.querySelector("#save").click()');
  const status = (kind) => waitFor(() => popupEval(`document.querySelector('#status').dataset.kind === '${kind}'
    && !document.querySelector('#status').hidden && document.querySelector('#status').innerText`), `剪藏状态 ${kind}`);
  const choose = (mode) => popupEval(`document.querySelector('input[value="${mode}"]').click()`);
  await popupEval(`(() => {
    const input = document.querySelector('#clip-title');
    input.value = 'Chrome selection QA';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const editedMarkdown = `${preview.contents}\n\n我在发送前补充的备注。`;
  await popupEval(`(() => {
    const input = document.querySelector('#markdown');
    assertEditable(input);
    input.value = ${JSON.stringify(editedMarkdown)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    function assertEditable(editor) { if (editor.readOnly) throw Error('剪藏预览无法编辑'); }
  })()`);
  await save();
  if (!externalPairing) {
    assert.match(await status('error'), /暂不可用/);
    await save();
  }
  assert.match(await status('success'), /已保存到 Code Reader 收件箱/);

  if (!externalPairing) {
    assert.equal(clips[0].origin, `chrome-extension://${extensionId}`);
    assert.deepEqual(clips[0].clip, clips[1].clip);
    assert.equal(clips[1].clip.title, 'Chrome selection QA');
    assert.equal(clips[1].clip.markdown, editedMarkdown);
    await choose('article');
    assert.match(await popupEval('document.querySelector("#markdown").value'), /A local article/);
    assert.ok((await popupEval('document.querySelector("#markdown").value')).includes(
      `![Diagram](<${origin}/tracking-image.png>)`));
    await save();
    await status('success');
    assert.equal(clips[2].clip.mode, 'article');
    await choose('link');
    await save();
    await status('success');
    assert.equal(clips[3].clip.mode, 'link');
    assert.equal(clips[3].clip.markdown, '');

    const templateSource = [
      '{% if mode == "link" and not author %}来源：[{{author ?? 0 ?? "网页"}}]({{selector:#excerpt a?href}}){% else %}{{content}}{% endif %}',
      '{% for point in selector:.clip-points li %}{{loop.index}}. {{point}}',
      '{% endfor %}',
      '网页标注：{{meta:property:og:title}}',
      '{% if schema:@Product:offers[0].price < 10 %}报价：{{schema:@Product:offers[*].price|join:" / "}}{% endif %}',
      `AI：{{prompt:"${aiQuestion}"}}`,
    ].join('\n');
    const fields = {
      '#template-name': 'Chrome 剪藏模板',
      '#template-mode': 'link',
      '#template-rules': url,
      '#template-title': '{{meta:property:og:title|replace:"标注":"模板"|upper}}',
      '#template-markdown': templateSource,
      '#template-ai-context': '{{selector:#excerpt}}',
    };
    await popupEval(`(() => {
      document.querySelector('#open-templates').click();
      document.querySelector('#template-new').click();
      for (const [selector, value] of Object.entries(${JSON.stringify(fields)})) {
        document.querySelector(selector).value = value;
      }
      document.querySelector('#template-editor').requestSubmit();
    })()`);
    await waitFor(() => popupEval(`document.querySelector('#template-editor').hidden
      && document.querySelector('#template-status').textContent.includes('已保存')`), '模板保存');
    await popupEval(`document.querySelector('#template-return').click()`);
    await waitFor(() => popupEval(`!document.querySelector('#clip-ai').hidden && !document.querySelector('#ai-generate').disabled`), 'AI 剪藏预览');
    assert.equal(await popupEval(`document.querySelector('#ai-context').value`), `${selection} and a reference.`);
    assert.equal(await popupEval(`document.querySelector('#save').disabled`), true);
    assert.deepEqual(aiRequests, [{ action: 'status' }]);
    await popupEval(`(() => {
      const input = document.querySelector('#ai-context');
      input.value = ${JSON.stringify(aiContext)};
      input.dispatchEvent(new Event('input'));
      document.querySelector('#ai-generate').click();
    })()`);
    await waitFor(() => popupEval(`!document.querySelector('#save').disabled`), 'AI 剪藏生成');
    assert.equal(aiRequests.length, 2);
    const expected = `来源：[网页](${origin}/reference)\n1. First Chrome point\n2. Second Chrome point\n网页标注：Chrome 标注标题\n报价：9 / 12\nAI：${aiAnswer}`;
    assert.equal(await popupEval(`document.querySelector('#clip-title').value`), 'CHROME 模板标题');
    assert.equal(await popupEval(`document.querySelector('#markdown').value`), expected);
    await save();
    await status('success');
    assert.equal(clips[4].clip.markdown, expected);
    assert.equal(clips[4].clip.title, 'CHROME 模板标题');
    assert.equal(new Set(clips.map(({ clip }) => clip.id)).size, 4);
  }
  assert.equal(imageRequests, 0);
  console.log(`${version.product} ${externalPairing ? '桌面配对、选区剪藏和接收确认' : '真实弹窗、三种剪藏、AI 模板确认发送、保存及失败重试'}通过。`);
} catch (error) {
  if (!interrupted.signal.aborted) throw error;
} finally {
  try {
    if (browser) {
      browser.child.kill();
      await browser.exited;
    }
    fixture.closeAllConnections();
    await new Promise((resolve) => fixture.close(resolve));
    // Chrome 主进程退出后，辅助进程仍可能短暂写入 Default 目录。
    await rm(profile, { force: true, recursive: true, maxRetries: 5, retryDelay: 200 });
  } finally {
    process.off('SIGTERM', terminate);
    process.off('SIGINT', cancel);
  }
}
