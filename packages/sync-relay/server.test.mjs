import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSyncRelay } from './server.mjs';

const TOKEN = 'relay-test-token-length-of-at-least-32-characters';
const MAX_CHUNK = 256 * 1024;
const DEVICE = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';
const DEVICE_INFO = `devices/${DEVICE}/device.json`;
const CHANGE = `devices/${DEVICE}/changes/000000001.json`;
const HASH = 'a'.repeat(64);
const BLOB = `blobs/${HASH}`;
const MARKER = `devices/${DEVICE}/missing-blobs/${HASH}`;

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'code-reader-relay-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = createSyncRelay({ root, token: TOKEN, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
  });
  const base = `http://127.0.0.1:${server.address().port}/v1/`;

  const request = (route, { auth = TOKEN, method = 'GET', headers, body, ...query } = {}) => {
    const url = new URL(route, base);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return fetch(url, {
      method,
      headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...headers },
      body,
    });
  };

  async function begin(path, expected) {
    const headers = expected === undefined ? {} : { 'X-Code-Reader-Expected': expected };
    const response = await request('upload', { method: 'POST', path, headers });
    assert.equal(response.status, 200);
    return (await response.json()).uploadId;
  }

  function put(id, offset, body) {
    return request(`upload/${id}`, { method: 'PUT', offset, body });
  }

  function publish(id, length) {
    return request(`upload/${id}`, { method: 'POST', length });
  }

  async function stat(path) {
    const response = await request('stat', { path });
    assert.equal(response.status, 200);
    return (await response.json()).entry;
  }

  async function bytes(path, offset, length) {
    const entry = await stat(path);
    const response = await request('read', { path, stamp: entry.stamp, offset, length });
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  }

  async function save(path, body, expected) {
    const uploadId = await begin(path, expected);
    assert.equal((await put(uploadId, 0, body)).status, 204);
    return publish(uploadId, body.length);
  }

  return { root, request, begin, put, publish, stat, bytes, save };
}

test('requires a bearer token and allows unauthenticated Capacitor preflight', async (t) => {
  const { request } = await setup(t);
  for (const auth of [null, TOKEN.slice(1), `${TOKEN}!`]) {
    assert.equal((await request('list', { path: '', auth })).status, 401);
  }
  for (const origin of ['capacitor://localhost', 'http://localhost', 'https://localhost']) {
    const headers = { origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-code-reader-expected,authorization' };
    const preflight = await request('upload', { method: 'OPTIONS', auth: null, headers });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);
    assert.match(preflight.headers.get('access-control-allow-headers'), /x-code-reader-expected/i);
    const response = await request('stat', { path: 'sync.json', headers: { origin } });
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
  }
  const denied = await request('list', { path: '', headers: { origin: 'https://localhost.invalid' } });
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
});

test('stages chunks privately, requires exact length and removes interrupted uploads', async (t) => {
  const { request, begin, put, publish, stat } = await setup(t);
  const id = await begin(CHANGE);
  assert.equal((await stat('')).name, '.');
  assert.equal(await stat(CHANGE), null);
  assert.equal((await put(id, 1, 'hole')).status, 400);
  assert.equal((await put(id, 0, Buffer.alloc(MAX_CHUNK + 1))).status, 413);
  assert.equal((await put(id, 0, 'new')).status, 204);
  assert.equal((await publish(id, 4)).status, 400);
  assert.equal(await stat(CHANGE), null);
  const list = await request('list', { path: `devices/${DEVICE}/changes` });
  assert.deepEqual(await list.json(), { entries: [] });
  assert.equal((await request(`upload/${id}`, { method: 'DELETE' })).status, 204);
  assert.equal((await request(`upload/${id}`, { method: 'DELETE' })).status, 204);
  assert.equal((await publish(id, 3)).status, 404);
});

test('caps fixed metadata and empty markers without limiting larger protocol objects', async (t) => {
  const { begin, put, publish, stat, save } = await setup(t);
  const metadataLimit = 64 * 1024;
  const tooLarge = Buffer.alloc(metadataLimit + 1);
  for (const path of ['sync.json', `devices/${DEVICE}/device.json`]) {
    const id = await begin(path);
    assert.equal((await put(id, 0, tooLarge)).status, 413);
    assert.equal((await put(id, 0, tooLarge.subarray(0, metadataLimit))).status, 204);
    assert.equal((await put(id, metadataLimit, Buffer.of(0))).status, 413);
    assert.equal((await publish(id, metadataLimit)).status, 204);
    assert.equal((await stat(path)).size, metadataLimit);
  }
  const marker = await begin(MARKER);
  assert.equal((await put(marker, 0, Buffer.of(0))).status, 413);
  assert.equal((await publish(marker, 0)).status, 204);
  assert.equal((await save(BLOB, tooLarge)).status, 204);
  assert.equal((await save(CHANGE, tooLarge)).status, 204);
});

test('checks exclusive and exact stamps at publication, including competing commits', async (t) => {
  const { request, begin, put, publish, stat, bytes, save } = await setup(t);
  const first = await begin(DEVICE_INFO, 'missing');
  const second = await begin(DEVICE_INFO, 'missing');
  assert.equal((await put(first, 0, 'first')).status, 204);
  assert.equal((await put(second, 0, 'other')).status, 204);
  const statuses = (await Promise.all([publish(first, 5), publish(second, 5)])).map((response) => response.status);
  assert.deepEqual(statuses.toSorted(), [204, 409]);
  const initial = await stat(DEVICE_INFO);
  const content = await bytes(DEVICE_INFO, 0, 5);
  assert.equal(content.toString(), statuses[0] === 204 ? 'first' : 'other');

  const left = await begin(DEVICE_INFO, initial.stamp);
  const right = await begin(DEVICE_INFO, initial.stamp);
  assert.equal((await put(left, 0, 'left')).status, 204);
  assert.equal((await put(right, 0, 'rght')).status, 204);
  const changes = (await Promise.all([publish(left, 4), publish(right, 4)])).map((response) => response.status);
  assert.deepEqual(changes.toSorted(), [204, 412]);
  assert.equal((await request('read', { path: DEVICE_INFO, stamp: initial.stamp, offset: 0, length: 1 })).status, 412);
  assert.equal((await save(DEVICE_INFO, 'bad', 'an-exact-stamp-from-an-old-version')).status, 412);
  assert.equal((await save(BLOB, 'bad', initial.stamp)).status, 412);
  assert.equal(await stat('blobs'), null);
  assert.equal((await save(DEVICE_INFO, 'replacement')).status, 204);
  assert.equal((await bytes(DEVICE_INFO, 0, 11)).toString(), 'replacement');
});

test('keeps manifests and changesets immutable even when the expected header is missing', async (t) => {
  const { begin, put, publish, stat, bytes, save } = await setup(t);
  for (const path of ['sync.json', CHANGE]) {
    assert.equal((await save(path, 'original', 'prior-version')).status, 412);
    assert.equal(await stat(path), null);
    const first = await begin(path);
    const second = await begin(path);
    assert.equal((await put(first, 0, 'original')).status, 204);
    assert.equal((await put(second, 0, 'rewrites')).status, 204);
    const [firstResult, secondResult] = await Promise.all([publish(first, 8), publish(second, 8)]);
    assert.deepEqual([firstResult.status, secondResult.status].toSorted(), [204, 409]);
    const winning = firstResult.status === 204 ? 'original' : 'rewrites';
    const { stamp } = await stat(path);
    assert.equal((await save(path, 'overwrite', stamp)).status, 409);
    assert.equal((await bytes(path, 0, winning.length)).toString(), winning);
    assert.equal((await stat(path)).stamp, stamp);
  }
});

test('publishes a large encrypted object with an overwritten header and reads exact binary ranges', async (t) => {
  const { request, begin, put, publish, stat, bytes } = await setup(t);
  const id = await begin(BLOB);
  const first = Buffer.alloc(MAX_CHUNK, 0x8d);
  const second = Buffer.alloc(MAX_CHUNK, 0x01);
  const last = Buffer.from([0xff, 0x00, 0x99]);
  const tag = Buffer.from('1234567890ABCDEF');
  assert.equal((await put(id, 0, first)).status, 204);
  assert.equal((await put(id, first.length, second)).status, 204);
  assert.equal((await put(id, first.length + second.length, last)).status, 204);
  assert.equal((await put(id, 16, tag)).status, 204);
  assert.equal((await publish(id, first.length + second.length + last.length)).status, 204);
  assert.equal((await stat(BLOB)).size, first.length + second.length + last.length);
  assert.deepEqual(await bytes(BLOB, 16, tag.length), tag);
  assert.deepEqual(await bytes(BLOB, MAX_CHUNK - 1, 3), Buffer.from([0x8d, 0x01, 0x01]));
  assert.deepEqual(await bytes(BLOB, first.length + second.length, 3), last);
  const { stamp } = await stat(BLOB);
  assert.equal((await request('read', { path: BLOB, stamp, offset: 0, length: MAX_CHUNK + 1 })).status, 400);
  assert.equal((await request('read', { path: BLOB, stamp, offset: MAX_CHUNK * 2, length: 4 })).status, 416);
  assert.equal((await request('read', { path: CHANGE, stamp, offset: 0, length: 1 })).status, 404);
});

test('lists only protocol entries and deletes only missing-blob markers', async (t) => {
  const { root, request, stat, save } = await setup(t);
  assert.equal((await save(CHANGE, 'sealed batch', 'missing')).status, 204);
  assert.equal((await save(MARKER, '')).status, 204);
  await writeFile(join(root, 'passwords.txt'), 'not a relay object');
  await writeFile(join(root, 'devices', DEVICE, 'changes', 'other.md'), 'not a changeset');
  const contents = await request('list', { path: `devices/${DEVICE}/changes` });
  assert.deepEqual(await contents.json(), { entries: [await stat(CHANGE)] });
  const devices = await request('list', { path: 'devices' });
  assert.deepEqual(await devices.json(), { entries: [await stat(`devices/${DEVICE}`)] });
  const rootEntries = await request('list', { path: '' });
  assert.deepEqual(await rootEntries.json(), { entries: [await stat('devices')] });

  assert.equal((await request('object', { method: 'DELETE', path: CHANGE })).status, 400);
  assert.equal((await request('object', { method: 'DELETE', path: MARKER })).status, 204);
  assert.equal((await request('object', { method: 'DELETE', path: MARKER })).status, 204);
  assert.equal(await stat(MARKER), null);
});

test('leaves paths outside the object namespace and symbolic links inaccessible', async (t) => {
  const { root, request, save } = await setup(t);
  for (const path of ['../sync.json', 'devices//device.json', `blobs/${HASH.toUpperCase()}`, `devices/${DEVICE}/changes/12.json`]) {
    assert.equal((await request('stat', { path })).status, 400);
  }
  const outside = await mkdtemp(join(tmpdir(), 'code-reader-relay-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, HASH), 'outside');
  await symlink(outside, join(root, 'blobs'), 'dir');
  await symlink(join(outside, HASH), join(root, 'sync.json'));

  assert.equal((await request('read', { path: BLOB, stamp: 'anything', offset: 0, length: 1 })).status, 404);
  assert.equal((await save(BLOB, 'new')).status, 409);
  assert.equal((await save('sync.json', 'new')).status, 409);
  assert.equal((await readFile(join(outside, HASH), 'utf8')), 'outside');
  assert.equal((await lstat(join(root, 'sync.json'))).isSymbolicLink(), true);
});

test('limits and expires abandoned stages without publishing content', async (t) => {
  const { root, request, begin, put, publish, stat } = await setup(t, { maxUploads: 1, uploadTtlMs: 300, maxStagedBytes: 3 });
  const id = await begin(CHANGE);
  assert.equal((await request('upload', { method: 'POST', path: CHANGE })).status, 503);
  assert.equal((await put(id, 0, 'four')).status, 413);
  assert.equal((await put(id, 0, 'yes')).status, 204);
  const staging = (await readdir(root)).find((name) => name.startsWith('.'));
  assert.equal((await lstat(join(root, staging))).mode & 0o077, 0);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await publish(id, 3)).status, 404);
  assert.equal(await stat(CHANGE), null);
  await begin(CHANGE);
});

test('rejects a second live relay for the same root', async (t) => {
  const { root } = await setup(t);
  assert.throws(() => createSyncRelay({ root, token: TOKEN }), /already in use/i);
});

test('starts the CLI on loopback and reclaims a crashed service’s stage on restart', { timeout: 8000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'code-reader-relay-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const { port } = reserve.address();
  const released = once(reserve, 'close');
  reserve.close();
  await released;

  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { CODE_READER_RELAY_ROOT: root, CODE_READER_RELAY_TOKEN: TOKEN, CODE_READER_RELAY_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const [output] = await Promise.race([
    once(child.stdout, 'data'),
    exited.then(([code]) => { throw new Error(`Relay exited before listening (${code})`); }),
  ]);
  assert.match(output.toString(), new RegExp(`127\\.0\\.0\\.1:${port}`));
  const base = `http://127.0.0.1:${port}/v1/`;
  const headers = { Authorization: `Bearer ${TOKEN}` };
  const begin = await fetch(base + 'upload?path=sync.json', { method: 'POST', headers });
  assert.equal(begin.status, 200);
  const { uploadId } = await begin.json();
  const put = await fetch(base + `upload/${uploadId}?offset=0`, { method: 'PUT', headers, body: 'staged' });
  assert.equal(put.status, 204);
  assert.equal((await readdir(root)).length, 1);
  child.kill('SIGKILL');
  await exited;

  const restarted = createSyncRelay({ root, token: TOKEN });
  restarted.listen(0, '127.0.0.1');
  await once(restarted, 'listening');
  const stat = await fetch(`http://127.0.0.1:${restarted.address().port}/v1/stat?path=sync.json`, { headers });
  assert.deepEqual(await stat.json(), { entry: null });
  assert.equal((await readdir(root)).length, 1);
  const stopped = once(restarted, 'close');
  restarted.close();
  await stopped;
  assert.deepEqual(await readdir(root), []);
});
