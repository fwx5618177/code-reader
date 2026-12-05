import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, stat, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parsePairing } from '../../src/protocol.js';
import { aiAnswer, aiContext, aiQuestion, respondToClipAi } from '../ai-fixture.mjs';

const fixtureHost = 'clipper-fixture.test';
const excerpt = 'Selected Safari excerpt';
const templateAuthor = 'Safari Fixture Writer';
const paragraph = 'A local article for the Code Reader WebKit integration exercise. The article includes headings, paragraphs, a useful source reference, and markup that the extension converts to Markdown directly from the current webpage.';
const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="author" content="${templateAuthor}"><title>Code Reader Safari QA</title></head><body><main><article>
<h1>Code Reader Safari QA</h1><p>${paragraph}</p><p>${paragraph}</p>
<p id="excerpt"><strong>${excerpt}</strong> and <a href="/reference">a reference</a>.</p>
<figure><img data-src="/tracking-image.png" alt="Diagram"><figcaption>Safari diagram</figcaption></figure>
<p>${paragraph}</p></article></main></body></html>`;

const token = randomBytes(32).toString('base64url');
const clips = [];
const aiRequests = [];
const mobileAiRequests = [];
const sockets = new Set();
const interruption = new AbortController();
let imageRequests = 0;

function track(socket) {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
}

const fixture = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${fixtureHost}:${fixture.address().port}`);
  const sourceHost = `${fixtureHost}:${fixture.address().port}`;
  if (request.headers.host === sourceHost && url.host === sourceHost && url.pathname === '/source') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    return;
  }
  if (url.pathname === '/tracking-image.png') imageRequests += 1;
  const provider = request.url === '/v1/chat/completions';
  const desktopAi = request.url === '/v1/safari-clip-ai';
  if ((!provider && !desktopAi && request.url !== '/v1/safari-clips') || request.headers.host !== `127.0.0.1:${fixture.address().port}`) {
    response.writeHead(404).end();
    return;
  }
  if (request.headers.origin !== undefined || (!provider && request.headers['x-code-reader-client'] !== 'safari-app-extension')) {
    response.writeHead(403).end();
    return;
  }
  if (request.method !== 'POST' || request.headers.authorization !== (provider ? undefined : `Bearer ${token}`)) {
    response.writeHead(401).end();
    return;
  }
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 64 * 1024) throw new Error('测试剪藏超过范围');
      chunks.push(chunk);
    }
    const clip = JSON.parse(Buffer.concat(chunks).toString());
    if (desktopAi) return respondToClipAi(response, clip, aiRequests);
    if (provider) {
      mobileAiRequests.push(clip);
      assert.equal(clip.model, 'clip-test');
      assert.deepEqual(clip.messages.map(({ role }) => role), ['system', 'user']);
      assert.deepEqual(JSON.parse(clip.messages[1].content), { context: aiContext, prompts: [{ id: 'p1', question: aiQuestion }] });
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ p1: aiAnswer }) } }],
      }));
    }
    clips.push({ clip, origin: request.headers.origin, client: request.headers['x-code-reader-client'] });
    if (clips.length === 1) response.writeHead(503).end();
    else response.writeHead(clips.length === 2 ? 200 : 201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: clip.id }));
  } catch {
    response.writeHead(400).end();
  }
});

fixture.on('connection', track);
fixture.on('connect', (request, client, head) => {
  const port = fixture.address().port;
  // 不做 DNS 查询，只代理这个合成测试网页。
  if (request.url !== `${fixtureHost}:${port}`) {
    client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  const upstream = connect({ host: '127.0.0.1', port }, () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    client.pipe(upstream).pipe(client);
  });
  track(upstream);
  upstream.on('error', () => client.destroy());
  client.on('error', () => upstream.destroy());
});

function run(executable, args, input) {
  interruption.signal.throwIfAborted();
  return new Promise((finish, fail) => {
    const env = { ...process.env };
    delete env.CODE_READER_CLIP_PAIRING;
    const child = spawn(executable, args, { env, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      timeout: 60_000, signal: interruption.signal });
    let output = '';
    let diagnostic = '';
    child.stdout.setEncoding('utf8').on('data', (text) => { output += text; });
    child.stderr.setEncoding('utf8').on('data', (text) => { diagnostic = (diagnostic + text).slice(-12_000); });
    child.once('error', fail);
    child.once('close', (code, signal) => {
      if (code === 0) finish(output);
      else fail(new Error(`${executable} 退出 ${code ?? signal}\n${diagnostic}\n${output}`));
    });
    if (input) {
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(input));
    }
  });
}

function assertClips(source) {
  const expected = `**${excerpt}** and [a reference](<${source.origin}/reference>).\n\nSafari 弹窗补充的备注。`;
  assert.equal(clips.length, 5, '隐私窗口不能提交，失败时只能重试相同剪藏');
  const [selection, retry, article, link, interpreted] = clips.map(({ clip }) => clip);
  assert.deepEqual(selection, retry);
  assert.equal(selection.title, 'Safari selection QA');
  assert.equal(selection.url, source.href);
  assert.equal(selection.mode, 'selection');
  assert.equal(selection.markdown, expected);
  assert.equal(article.mode, 'article');
  assert(article.markdown.includes(paragraph));
  assert.equal(link.mode, 'link');
  assert.equal(link.markdown, '');
  assert.equal(link.url, source.href);
  assert.equal(interpreted.title, 'Safari AI 验收');
  assert.equal(interpreted.markdown, `AI：${aiAnswer}`);
  assert.equal(new Set([selection.id, article.id, link.id, interpreted.id]).size, 4);
  assert.deepEqual(aiRequests.map(({ action }) => action), ['status', 'generate']);
  assert.equal(mobileAiRequests.length, 1);
  assert.equal(imageRequests, 0);
  assert(clips.every(({ origin, client }) => origin === undefined && client === 'safari-app-extension'));
  console.log('Observed native HTTP · Safari inbox and approved AI input · no Origin');
}

if (process.platform !== 'darwin') throw new Error('Safari WebKit 测试需要 macOS 15.4 或更新版本以及 Xcode。');
const version = (await run('sw_vers', ['-productVersion'])).trim();
const [major, minor] = version.split('.').map(Number);
if (major < 15 || (major === 15 && minor < 4)) throw new Error('此系统缺少 WebKit 网页扩展 API，需要 macOS 15.4 或更新版本。');
if (!['arm64', 'x64'].includes(process.arch)) throw new Error('Safari WebKit 测试需要 Apple 芯片或 Intel Mac。');

const external = process.env.CODE_READER_CLIP_PAIRING;
if (external) parsePairing(external);
const defaultExtension = fileURLToPath(new URL('../../dist/safari-unpacked/', import.meta.url));
const extensionDirectory = pathToFileURL(resolve(process.env.CODE_READER_SAFARI_EXTENSION ?? defaultExtension)).href;
const mobileExtension = new URL('../../dist/ios-safari-unpacked/', import.meta.url).href;
const directory = await mkdtemp(join(tmpdir(), 'code-reader-clipper-webkit-'));
function interrupt(code) {
  process.exitCode = code;
  interruption.abort();
}
const cancel = () => interrupt(130);
const terminate = () => interrupt(143);
process.on('SIGINT', cancel);
process.on('SIGTERM', terminate);
try {
  const binary = join(directory, 'SafariHost');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  await run('xcrun', ['swiftc', '-target', `${arch}-apple-macosx15.4`, '-warnings-as-errors', '-parse-as-library',
    '-framework', 'AppKit', '-framework', 'WebKit', '-framework', 'Network', '-framework', 'Security',
    fileURLToPath(new URL('./Host.swift', import.meta.url)),
    fileURLToPath(new URL('../../safari/ClipperNativeTransport.swift', import.meta.url)),
    fileURLToPath(new URL('../../../mobile/ios/App/App/MobileSharedInbox.swift', import.meta.url)),
    fileURLToPath(new URL('../../../mobile/ios/App/SafariWebExtension/MobileSafariClip.swift', import.meta.url)),
    ...['MobileAiConfig', 'MobileAiClient', 'MobileAiTranscription', 'MobileVaultSyncCredentials', 'MobileSafariAiCredentials']
      .map((name) => fileURLToPath(new URL(`../../../mobile/ios/App/App/${name}.swift`, import.meta.url))),
    fileURLToPath(new URL('../../../mobile/ios/App/SafariWebExtension/MobileSafariAiBridge.swift', import.meta.url)), '-o', binary]);
  fixture.listen({ port: 0, host: '127.0.0.1', signal: interruption.signal });
  await once(fixture, 'listening', { signal: interruption.signal });
  const port = fixture.address().port;
  const sourceURL = new URL(`http://${fixtureHost}:${port}/source`);
  const pairing = external ?? `codereader-clip-v1:${port}:${token}`;
  const options = { extensionDirectory, sourceURL: sourceURL.href, proxyPort: port,
    receiverPort: parsePairing(pairing).port, pairing, externalReceiver: Boolean(external), aiContext, aiQuestion, aiAnswer };
  const output = await run(binary, [], { ...options, privateWindow: false });
  console.log(`macOS ${version} · ${output.trim()}`);
  if (!external) {
    const privateWindow = await run(binary, [], { ...options, privateWindow: true });
    console.log(privateWindow.trim());
    const mobile = { ...options, extensionDirectory: mobileExtension };
    const mobileInbox = pathToFileURL(join(directory, 'mobile-inbox')).href;
    console.log((await run(binary, [], { ...mobile, privateWindow: false, mobileInbox, templateAuthor })).trim());
    const privateInbox = join(directory, 'private-inbox');
    console.log((await run(binary, [], { ...mobile, privateWindow: true, mobileInbox: pathToFileURL(privateInbox).href })).trim());
    await assert.rejects(stat(privateInbox), { code: 'ENOENT' });
    assertClips(sourceURL);
  } else assert.equal(clips.length, 0);
} catch (error) {
  if (!interruption.signal.aborted) throw error;
} finally {
  for (const socket of sockets) socket.destroy();
  if (fixture.listening) await new Promise((done) => fixture.close(done));
  await rm(directory, { recursive: true, force: true });
  process.off('SIGINT', cancel);
  process.off('SIGTERM', terminate);
}
