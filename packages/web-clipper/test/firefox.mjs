import assert from 'node:assert/strict';
import { aiAnswer, aiContext, aiQuestion, respondToClipAi } from './ai-fixture.mjs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parsePairing } from '../src/protocol.js';

const addon = fileURLToPath(new URL('../dist/code-reader-web-clipper-firefox.zip', import.meta.url));
const geckodriver = process.env.GECKODRIVER_PATH ?? 'geckodriver';
const externalPairing = process.env.CODE_READER_CLIP_PAIRING;
const fixtureHost = 'clipper-fixture.test';
const token = randomBytes(32).toString('base64url');
const title = 'Firefox selection QA';
const selectedText = 'Selected browser excerpt';
const elementKey = 'element-6066-11e4-a52e-4f735466cecf';
const cancellation = new AbortController();
const signalHandlers = Object.entries({ SIGINT: 130, SIGTERM: 143 }).map(([signal, code]) => [signal, () => {
  if (cancellation.signal.aborted) return;
  process.exitCode = code;
  cancellation.abort();
}]);
const clips = [];
const aiRequests = [];
const origins = [];
let expectedOrigin;
let imageRequests = 0;
const paragraph = 'A local article for the Code Reader browser integration exercise. The article includes headings, paragraphs, a useful source reference, and markup that the extension converts to Markdown directly from the current webpage.';
const html = `<!doctype html>
<html><head><title>Code Reader Firefox QA</title><meta name="channel" content="测试频道">
<script type="application/ld+json">{"@graph":[{"@type":"VideoObject","isFamilyFriendly":false,
  "director":{"@id":"#director"}},{"@id":"#director","@type":"Person","name":"Firefox Director"}]}</script>
</head><body><main><article>
<h1>Code Reader Firefox QA</h1><p>${paragraph}</p><p>${paragraph}</p>
<p id="excerpt"><strong>${selectedText}</strong> and <a href="/reference">a reference</a>.</p>
<div class="clip-summary"><strong>Firefox summary</strong></div>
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
  origins.push(request.headers.origin ?? '<没有 Origin>');
  if (!expectedOrigin || request.headers.origin !== expectedOrigin) {
    response.writeHead(403).end();
    return;
  }
  response.setHeader('Access-Control-Allow-Origin', expectedOrigin);
  response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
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
    request.setEncoding('utf8');
    for await (const bytes of request) body += bytes;
    const clip = JSON.parse(body);
    if (request.url === '/v1/clip-ai') return respondToClipAi(response, clip, aiRequests);
    clips.push(clip);
    if (clips.length === 1) response.writeHead(503).end();
    else response.writeHead(clips.length === 2 ? 200 : 201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: clip.id }));
  } catch {
    response.writeHead(400).end();
  }
});

async function waitFor(operation, description) {
  for (let attempt = 0; attempt < 100; attempt++) {
    cancellation.signal.throwIfAborted();
    const result = await operation();
    if (result) return result;
    await delay(100, undefined, { signal: cancellation.signal });
  }
  throw new Error(`未观察到${description}`);
}

function startDriver(profile) {
  const env = { ...process.env };
  delete env.CODE_READER_CLIP_PAIRING;
  const child = spawn(geckodriver, ['--host', '127.0.0.1', '--port', '0', '--allow-system-access', '--profile-root', profile], {
    env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
  });
  let stdout = '';
  let stderr = '';
  let port;
  let exit;
  child.stdout.setEncoding('utf8').on('data', (part) => {
    stdout = (stdout + part).slice(-3_000);
    port ??= /Listening on 127\.0\.0\.1:(\d+)/.exec(stdout)?.[1];
  });
  child.stderr.setEncoding('utf8').on('data', (part) => { stderr = (stderr + part).slice(-3_000); });
  child.once('error', (error) => { exit = error.message; });
  child.once('exit', (code, signal) => { exit = String(code ?? signal); });
  const closed = new Promise((resolve) => child.once('close', resolve));
  let sessionPath;
  let stopping;
  async function command(method, path, body, signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(25_000)])) {
    if (exit !== undefined) throw new Error(`geckodriver 已退出 (${exit})\n${stderr}`);
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, signal,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const { value } = await response.json();
    if (!response.ok) throw new Error(`WebDriver ${path}: ${value.error} ${value.message}`);
    return value;
  }

  async function terminate(force) {
    if (!child.pid) return;
    if (process.platform === 'win32') {
      if (exit !== undefined) return;
      if (force) {
        const utility = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
        await once(utility, 'exit').catch(() => {});
      }
      if (exit === undefined) child.kill();
    } else {
      // 浏览器启动期间还没有 session ID，也能只关闭本次验收启动的进程组。
      try { process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }

  async function stop() {
    let sessionClosed = false;
    try {
      if (sessionPath && exit === undefined) {
        await command('DELETE', sessionPath, undefined, AbortSignal.timeout(4_000));
        sessionClosed = true;
      }
    } catch (error) {
      if (!cancellation.signal.aborted) throw error;
    } finally {
      await terminate(!sessionClosed);
      if (!(await Promise.race([closed.then(() => true), delay(1_500, false, { ref: false })]))) await terminate(true);
      await closed;
    }
  }

  return {
    async open() {
      await waitFor(() => {
        if (exit !== undefined) throw new Error(`无法启动 geckodriver (${exit})\n${stderr}`);
        return port;
      }, 'geckodriver 侦听地址');
      const { sessionId, capabilities } = await command('POST', '/session', { capabilities: { alwaysMatch: {
        browserName: 'firefox',
        'moz:firefoxOptions': {
          ...(process.env.FIREFOX_PATH ? { binary: process.env.FIREFOX_PATH } : {}),
          args: ['-headless', '-no-remote'],
          prefs: {
            'browser.startup.page': 0,
            'browser.newtabpage.enabled': false,
            'extensions.update.enabled': false,
            'network.dns.localDomains': fixtureHost,
            'network.proxy.type': 0,
          },
        },
      } } });
      sessionPath = `/session/${sessionId}`;
      await command('POST', `${sessionPath}/timeouts`, { script: 6_000, pageLoad: 15_000 });
      return capabilities.browserVersion;
    },
    command(method, path, body) { return command(method, sessionPath + path, body); },
    stop() { return stopping ??= stop(); },
  };
}

let profile;
let driver;
for (const [signal, handler] of signalHandlers) process.on(signal, handler);
try {
  await access(addon);
  if (externalPairing) parsePairing(externalPairing);
  profile = await mkdtemp(join(tmpdir(), 'code-reader-clipper-firefox-'));
  cancellation.signal.throwIfAborted();
  const listening = once(fixture, 'listening', { signal: cancellation.signal });
  fixture.listen(0, '127.0.0.1');
  await listening;
  const port = fixture.address().port;
  const origin = `http://${fixtureHost}:${port}`;
  const url = `${origin}/source`;
  const pairing = externalPairing ?? `codereader-clip-v1:${port}:${token}`;
  driver = startDriver(profile);
  const version = await driver.open();
  const execute = (script, ...args) => driver.command('POST', '/execute/sync', { script, args });

  const id = await driver.command('POST', '/moz/addon/install', { path: addon, temporary: true });
  assert.equal(id, 'web-clipper@code-reader.app');
  // 网页主机与接收端不同，网页没有常驻授权，必须经真实浏览器动作获得 activeTab。
  await driver.command('POST', '/url', { url });
  const selection = await execute(`
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('#excerpt'));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  `);
  assert.match(selection, /^Selected browser excerpt/);
  await driver.command('POST', '/moz/context', { context: 'chrome' });
  const { popupUrl, widget, privateBrowsingAllowed } = await execute(`
    const { ExtensionCommon } = ChromeUtils.importESModule('resource://gre/modules/ExtensionCommon.sys.mjs');
    const id = arguments[0];
    const widget = ExtensionCommon.makeWidgetId(id) + '-browser-action';
    CustomizableUI.addWidgetToArea(widget, CustomizableUI.AREA_NAVBAR);
    const policy = WebExtensionPolicy.getByID(id);
    return { widget, popupUrl: policy.getURL('popup.html'), privateBrowsingAllowed: policy.privateBrowsingAllowed };
  `, id);
  assert.equal(privateBrowsingAllowed, false, 'Firefox 剪藏扩展应在隐私窗口禁用');
  const popupAddress = new URL(popupUrl);
  expectedOrigin = `${popupAddress.protocol}//${popupAddress.hostname}`;
  assert.match(expectedOrigin, /^moz-extension:\/\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
  const button = await driver.command('POST', '/element', { using: 'css selector', value: `#${widget} .unified-extensions-item-action-button` });
  await driver.command('POST', `/element/${button[elementKey]}/click`, {});
  // 预加载的弹窗也有相同地址。等工具栏面板显示后再绑定消息通道，避免读到被替换的浏览器。
  const popupSelector = 'browser[webextension-view-type="popup"]';
  const findPopup = `(url) => [...document.querySelectorAll('${popupSelector}')]
    .find((browser) => browser.currentURI?.spec === url && browser.messageManager &&
      browser.getBoundingClientRect().height > 0 && browser.closest('panel')?.state === 'open')`;
  await waitFor(() => execute(`return Boolean((${findPopup})(arguments[0]));`, popupUrl), 'Firefox 剪藏弹窗');

  // WebDriver 标准 frame 不列出工具栏弹窗。用 Gecko 消息管理器读取已打开的远程弹窗 DOM。
  const inPopup = async (operation, ...values) => {
    const reply = await driver.command('POST', '/execute/async', { script: `
      const [url, operation, values, channel, done] = arguments;
      const popup = (${findPopup})(url);
      if (!popup?.messageManager) { done({ error: 'Firefox 剪藏弹窗已关闭' }); return; }
      const manager = popup.messageManager;
      const finish = (data) => {
        clearTimeout(timer);
        manager.removeMessageListener(channel, receive);
        done(data);
      };
      const receive = (message) => finish(message.data);
      const timer = setTimeout(() => finish({ error: 'Firefox 剪藏弹窗响应超时' }), 3_000);
      manager.addMessageListener(channel, receive);
      const script = '(() => { try { const value = (' + operation + ')(content.document, ...' + JSON.stringify(values)
        + '); sendAsyncMessage(' + JSON.stringify(channel) + ', { value }); } catch (error) { sendAsyncMessage('
        + JSON.stringify(channel) + ', { error: String(error) }); } })();';
      manager.loadFrameScript('data:application/javascript;charset=utf-8,' + encodeURIComponent(script), false);
    `, args: [popupUrl, operation.toString(), values, randomBytes(12).toString('hex')] });
    if (reply.error) throw new Error(reply.error);
    return reply.value;
  };
  await waitFor(() => inPopup((document) => document.querySelector('#pairing-form')?.hidden === false), 'Firefox 配对表单');
  await inPopup((document, code) => {
    document.querySelector('#pairing-code').value = code;
    document.querySelector('#pairing-form').requestSubmit();
  }, pairing);
  await waitFor(() => inPopup((document) => document.querySelector('#capture-form')?.hidden === false), 'Firefox 剪藏预览');
  const preview = await inPopup((document) => ({
    url: document.querySelector('#source-url').textContent,
    mode: document.querySelector('input[name="mode"]:checked').value,
    markdown: document.querySelector('#markdown').value,
  }));
  assert.deepEqual(preview, { url, mode: 'selection', markdown: `**${selectedText}** and [a reference](<${origin}/reference>).` });
  assert.equal(clips.length, 0);
  const markdown = `${preview.markdown}\n\n我在 Firefox 发送前补充的备注。`;
  await inPopup((document, title, markdown) => {
    const editor = document.querySelector('#markdown');
    if (editor.readOnly) throw new Error('剪藏预览无法编辑');
    for (const [field, value] of [[document.querySelector('#clip-title'), title], [editor, markdown]]) {
      field.value = value;
      const event = document.createEvent('Event');
      event.initEvent('input', true, false);
      field.dispatchEvent(event);
    }
  }, title, markdown);

  const send = async () => {
    await inPopup((document) => document.querySelector('#save').click());
    return waitFor(() => inPopup((document) => {
      const status = document.querySelector('#status');
      return !status.hidden && ['success', 'error'].includes(status.dataset.kind) && status.textContent;
    }), 'Firefox 保存确认');
  };
  const first = await send();
  if (!externalPairing) {
    assert.deepEqual([...new Set(origins)], [expectedOrigin], 'Firefox 的 HTTP Origin 应与真实弹窗的扩展地址一致');
    assert.match(first, /暂不可用/);
    assert.match(await send(), /已保存到 Code Reader 收件箱/);
    assert.deepEqual(clips[0], clips[1]);
    assert.equal(clips[1].title, title);
    assert.equal(clips[1].markdown, markdown);

    const choose = (mode) => inPopup((document, mode) => document.querySelector(`input[value="${mode}"]`).click(), mode);
    await choose('article');
    const article = await inPopup((document) => document.querySelector('#markdown').value);
    assert.match(article, /A local article/);
    assert.ok(article.includes(`![Diagram](<${origin}/tracking-image.png>)`));
    assert.match(await send(), /已保存到 Code Reader 收件箱/);
    assert.equal(clips[2].mode, 'article');

    await choose('link');
    assert.match(await send(), /已保存到 Code Reader 收件箱/);
    assert.equal(clips[3].mode, 'link');
    assert.equal(clips[3].markdown, '');
    const fields = {
      '#template-name': 'Firefox 剪藏模板', '#template-mode': 'link', '#template-rules': 'schema:VideoObject',
      '#template-title': 'Firefox 网页字段',
      '#template-markdown': [
        '{{selectorHtml:.clip-summary}} · [来源]({{selector:#excerpt a?href}})',
        '频道：{{meta:name:channel}}',
        '{% if not schema:@VideoObject:isFamilyFriendly %}导演：{{schema:@VideoObject:director.name}}{% endif %}',
        `AI：{{"${aiQuestion}"|prompt}}`,
      ].join('\n'),
      '#template-ai-context': '{{selector:#excerpt}}',
    };
    await inPopup((document, fields) => {
      document.querySelector('#open-templates').click();
      document.querySelector('#template-new').click();
      for (const [selector, value] of Object.entries(fields)) document.querySelector(selector).value = value;
      document.querySelector('#template-editor').requestSubmit();
    }, fields);
    await waitFor(() => inPopup((document) => document.querySelector('#template-editor').hidden
      && document.querySelector('#template-status').textContent.includes('已保存')), 'Firefox 模板保存');
    await inPopup((document) => document.querySelector('#template-return').click());
    await waitFor(() => inPopup((document) => !document.querySelector('#clip-ai').hidden
      && !document.querySelector('#ai-generate').disabled), 'Firefox AI 剪藏预览');
    assert.equal(await inPopup((document) => document.querySelector('#ai-context').value), `${selectedText} and a reference.`);
    assert.deepEqual(aiRequests, [{ action: 'status' }]);
    await inPopup((document, text) => {
      const input = document.querySelector('#ai-context');
      input.value = text;
      const event = document.createEvent('Event');
      event.initEvent('input', false, false);
      input.dispatchEvent(event);
      document.querySelector('#ai-generate').click();
    }, aiContext);
    const selection = await waitFor(() => inPopup((document) => {
      const status = document.querySelector('#ai-status');
      const canSave = !document.querySelector('#save').disabled;
      return (canSave || status.dataset.kind === 'error') && { hint: status.textContent, canSave };
    }), 'Firefox AI 剪藏生成');
    assert.equal(selection.canSave, true, selection.hint);
    assert.equal(aiRequests.length, 2);
    const expected = `**Firefox summary** · [来源](${origin}/reference)\n频道：测试频道\n导演：Firefox Director\nAI：${aiAnswer}`;
    assert.equal(await inPopup((document) => document.querySelector('#markdown').value), expected);
    assert.match(await send(), /已保存到 Code Reader 收件箱/);
    assert.equal(clips[4].markdown, expected);
    assert.equal(new Set(clips.map(({ id }) => id)).size, 4);
  } else {
    assert.match(first, /已保存到 Code Reader 收件箱/);
  }
  assert.equal(imageRequests, 0);
  console.log(`Firefox ${version} ${externalPairing ? '桌面配对、选区剪藏及保存确认' : '真实弹窗、HTTP Origin、三种剪藏、AI 模板确认发送及失败重试'}通过。`);
} catch (error) {
  if (!cancellation.signal.aborted || error?.name !== 'AbortError') throw error;
} finally {
  try { await driver?.stop(); }
  finally {
    fixture.closeAllConnections();
    await new Promise((resolve) => fixture.close(resolve));
    if (profile) await rm(profile, { force: true, recursive: true, maxRetries: 3 });
    for (const [signal, handler] of signalHandlers) process.off(signal, handler);
  }
}
