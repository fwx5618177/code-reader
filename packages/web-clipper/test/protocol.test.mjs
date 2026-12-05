import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { clipPayload, parsePairing, sendClip } from '../src/protocol.js';

const token = 'A'.repeat(43);
const clip = { title: '一个标题', url: 'https://example.org/read#section', mode: 'article', markdown: '# 阅读' };

test('accepts only a pairing code for a valid IPv4 loopback endpoint', () => {
  assert.deepEqual(parsePairing(`  codereader-clip-v1:65535:${token}\n`), { port: 65535, token });
  for (const code of [
    `codereader-clip-v1:0:${token}`,
    `codereader-clip-v1:65536:${token}`,
    `codereader-clip-v1:80@remote.test:${token}`,
    `codereader-clip-v1:80:${token}=`,
    `https://127.0.0.1:80/v1/clips`,
  ]) assert.throws(() => parsePairing(code), /配对码/);
});

test('keeps an unchanged edited capture ID and renews it when the payload changes', () => {
  const first = clipPayload(clip);
  assert.equal(first.version, 1);
  assert.match(first.id, /^[0-9a-f-]{36}$/);
  assert.equal(clipPayload(clip, first), first);
  const edited = clipPayload({ ...clip, title: '修改后的标题' }, first);
  assert.notEqual(edited.id, first.id);
  assert.equal(clipPayload({ ...clip, mode: 'link', markdown: '' }, edited).markdown, '');
});

test('链接剪藏保留用户确认过的模板 Markdown', () => {
  const input = { ...clip, mode: 'link', markdown: '来源：<https://example.org/read#section>\r\n' };
  const payload = clipPayload(input);
  assert.equal(payload.markdown, input.markdown);
  assert.equal(clipPayload(input, payload), payload);
});

test('保存预设随剪藏原样传送，单独更改预设会生成新 ID', () => {
  const legacy = clipPayload(clip);
  assert.equal(Object.hasOwn(legacy, 'destination'), false);
  const root = clipPayload({ ...clip, destination: { kind: 'new' } }, legacy);
  assert.deepEqual(root.destination, { kind: 'new' });
  assert.notEqual(root.id, legacy.id);
  const note = { kind: 'note', path: '资料/e\u0301%20和🧪.MDOWN', placement: 'bottom' };
  const first = clipPayload({ ...clip, destination: note }, root);
  assert.deepEqual(first.destination, note);
  assert.notEqual(first.id, root.id);
  assert.equal(clipPayload({ ...clip, destination: { placement: 'bottom', path: note.path, kind: 'note' } }, first), first);
  assert.notEqual(clipPayload({ ...clip, destination: { ...note, path: note.path.normalize('NFC') } }, first).id, first.id);
  assert.notEqual(clipPayload({ ...clip, destination: { ...note, placement: 'top' } }, first).id, first.id);
  const daily = clipPayload({ ...clip, destination: { kind: 'daily', placement: 'top' } }, first);
  assert.deepEqual(daily.destination, { kind: 'daily', placement: 'top' });
  assert.notEqual(daily.id, first.id);
  assert.notEqual(clipPayload(clip, daily).id, daily.id);
});

test('预设拒绝非可移植路径、错误扩展名和附加字段', () => {
  for (const path of ['/资料/A.md', './A.md', '资料/../A.md', '资料/.隐藏/A.md', '资料//A.md',
    '资料./A.md', '资料 /A.md', '目录/A.md ', '目录/A.md.', '目录/A.txt', '目录/A.md/正文',
    '目录/A\u001f.md', '目录/A\u0081.md', '目录/A\ud800.md', '目录/A\udc00.md', `${'界'.repeat(86)}/A.md`,
    `${'x'.repeat(255)}/`.repeat(8) + 'A.md', ...['\\', ':', '<', '>', '"', '|', '?', '*'].map((character) => `A${character}.md`),
  ]) assert.throws(() => clipPayload({ ...clip, destination: { kind: 'note', path, placement: 'top' } }), /路径|笔记/u, path);
  for (const destination of [null, { kind: 'new', directory: '' }, { kind: 'new', directory: '资料/' },
    { kind: 'new', workspaceId: 'vault' }, { kind: 'note', path: 'A.md' }, { kind: 'note', path: 'A.md', placement: 'center' },
    { kind: 'daily', placement: 'bottom', day: '2026-12-05' }, { kind: 'other' },
  ]) assert.throws(() => clipPayload({ ...clip, destination }), /保存目标|路径|位置/u);
  const directory = `${'界'.repeat(85)}/字面%2E%2E`;
  assert.equal(clipPayload({ ...clip, destination: { kind: 'new', directory } }).destination.directory, directory);
});

test('checks the UTF-8 body limit before attempting a network request', async () => {
  const pairing = { port: 1, token };
  await assert.rejects(sendClip(pairing, clipPayload({ ...clip, markdown: '剪'.repeat(1_398_102) })), /过大/);
});

test('sends only to the paired loopback endpoint and requires the same saved ID', async (t) => {
  const sent = [];
  let response = () => {};
  const server = createServer(async (request, reply) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    sent.push({ method: request.method, path: request.url, authorization: request.headers.authorization, body });
    response(reply);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const pairing = { port: server.address().port, token };
  const payload = clipPayload(clip);
  response = (reply) => reply.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: payload.id }));
  assert.equal(await sendClip(pairing, payload), payload.id);
  assert.deepEqual(sent[0], { method: 'POST', path: '/v1/clips', authorization: `Bearer ${token}`, body: JSON.stringify(payload) });
  response = (reply) => reply.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":"unexpected"}');
  await assert.rejects(sendClip(pairing, payload), /确认/);
  response = (reply) => reply.writeHead(302, { Location: '/other' }).end();
  await assert.rejects(sendClip(pairing, payload), /无法连接/);
  assert.equal(sent.length, 3);
  response = (reply) => reply.writeHead(401).end();
  await assert.rejects(sendClip(pairing, payload), /重新配对/);
  response = (reply) => reply.writeHead(413).end();
  await assert.rejects(sendClip(pairing, payload), /过大/);
});
