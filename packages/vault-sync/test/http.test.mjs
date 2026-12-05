import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpExchangeIO, normalizeRelayEndpoint } from '../dist/http.js';
import { VaultObjectExchange } from '../dist/exchange.js';
import { VaultPathOccupied } from '../dist/protocol.js';

test('网络同步地址只使用 HTTPS 或本机回环地址，保留反向代理前缀', () => {
  assert.equal(normalizeRelayEndpoint(' https://sync.example.net/exchange/ '), 'https://sync.example.net/exchange');
  assert.equal(normalizeRelayEndpoint('http://127.0.0.1:3000'), 'http://127.0.0.1:3000');
  for (const value of ['http://sync.example.net', 'https://secret:x@sync.example.net', 'https://sync.example.net?key=x', 'file:///tmp']) {
    assert.throws(() => normalizeRelayEndpoint(value));
  }
});

test('固定元数据超出协议范围时，在读取内容前拒绝连接', async () => {
  const oversized = { name: 'sync.json', kind: 'file', stamp: 'revision', size: 65_537 };
  let reading = false;
  let closed = false;
  const io = {
    async stat() { return { ...oversized, size: 120 }; },
    async open(_path, expected) { assert.equal(expected, oversized.stamp); return { size: oversized.size, async *stream() {
      reading = true;
      yield new TextEncoder().encode('{}');
    }, async close() { closed = true; } }; },
  };
  await assert.rejects(VaultObjectExchange.inspect(io), /元数据过大/);
  assert.equal(reading, false);
  assert.equal(closed, true);
  await assert.rejects(VaultObjectExchange.inspect({ async stat() { return oversized; } }), /元数据过大/);
});

test('网络写入按块保存密文、回填认证头并在冲突时清理暂存', async (t) => {
  const chunks = [];
  const route = '/relay/v1/upload';
  const token = 'x'.repeat(48);
  const id = 'f632e919-f43f-4cd0-a5c1-0313896b4ca5';
  let released = false;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    if (request.method === 'POST' && url.pathname === route) {
      assert.equal(request.headers['x-code-reader-expected'], 'missing');
      assert.equal(url.searchParams.get('path'), 'sync.json');
      response.end(JSON.stringify({ uploadId: id }));
      return;
    }
    assert.equal(url.pathname, `${route}/${id}`);
    if (request.method === 'PUT') {
      let length = 0;
      for await (const part of request) length += part.length;
      chunks.push([Number(url.searchParams.get('offset')), length]);
      response.writeHead(204).end();
    } else if (request.method === 'POST') {
      assert.equal(Number(url.searchParams.get('length')), 288_000);
      response.writeHead(409).end();
    } else {
      assert.equal(request.method, 'DELETE');
      released = true;
      response.writeHead(204).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const exchange = new HttpExchangeIO(`http://127.0.0.1:${server.address().port}/relay`, token);
  await assert.rejects(exchange.write('sync.json', async (write) => {
    await write(new Uint8Array(288_000), 0);
    await write(new Uint8Array(16), 16);
  }, null), VaultPathOccupied);
  assert.deepEqual(chunks, [[0, 262_144], [262_144, 25_856], [16, 16]]);
  assert.equal(released, true);
});

test('取消同步会中止正在等待的请求并释放服务端暂存', async (t) => {
  const token = 'x'.repeat(48);
  const id = 'f632e919-f43f-4cd0-a5c1-0313896b4ca5';
  let startChunk;
  let released = false;
  const uploading = new Promise((resolve) => { startChunk = resolve; });
  const server = createServer((request, response) => {
    if (request.method === 'POST') {
      response.end(JSON.stringify({ uploadId: id }));
      return;
    }
    if (request.method === 'PUT') {
      request.resume();
      startChunk();
      return;
    }
    assert.equal(request.method, 'DELETE');
    released = true;
    response.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const abort = new AbortController();
  const io = new HttpExchangeIO(`http://127.0.0.1:${server.address().port}`, token, { signal: abort.signal });
  const write = io.write('sync.json', (put) => put(new Uint8Array([1]), 0));
  await uploading;
  abort.abort();
  const expired = new Promise((resolve) => setTimeout(resolve, 500, 'still waiting').unref());
  assert.equal(await Promise.race([write.catch((error) => error.message), expired]), '网络同步已中止');
  assert.equal(released, true);
});
