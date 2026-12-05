import assert from 'node:assert/strict';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { request as requestHTTP } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSyncHub } from './hub.mjs';

const INVITE = 'disposable-hub-registration-invite-72e35c';
const PASSWORD = 'disposable account password';
const SERVER_KEY = randomBytes(32);
const DEVICE_PATH = 'devices/' + randomUUID();
const BLOB = 'blobs/' + 'a'.repeat(64);
const OTHER_BLOB = 'blobs/' + 'b'.repeat(64);
const MARKER = DEVICE_PATH + '/missing-blobs/' + 'a'.repeat(64);

function sealed(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', SERVER_KEY, iv);
  const encoded = Buffer.concat([cipher.update(value), cipher.final()]);
  return Buffer.concat([Buffer.from('CRS1'), iv, cipher.getAuthTag(), encoded]);
}

function manifest() {
  return Buffer.from(JSON.stringify({
    format: 2, kind: 'vault', id: randomUUID(), createdAt: new Date().toISOString(),
    encryption: {
      kdf: { algorithm: 'scrypt', salt: randomBytes(16).toString('base64'), N: 32768, r: 8, p: 1 },
      check: sealed('code-reader-sync-passphrase-check').toString('base64'),
    },
  }));
}

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'code-reader-hub-test-'));
  const servers = [];
  t.after(async () => {
    for (const server of servers) if (server.listening) {
      server.close();
      await once(server, 'close');
      await server.disposed;
    }
    await rm(root, { recursive: true, force: true });
  });

  async function start() {
    const server = await createSyncHub({ root, signupToken: INVITE, ...options });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = 'http://127.0.0.1:' + server.address().port;
    return { request: requester(address), server, address };
  }

  return { ...await start(), root, start };
}

function requester(address) {
  return (path, { method = 'GET', token, payload, bytes, headers = {}, query = {} } = {}) => {
    const url = new URL(path, address);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return fetch(url, { method, headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers,
    }, body: payload === undefined ? bytes : JSON.stringify(payload) });
  };
}

async function json(response, status) {
  assert.equal(response.status, status);
  return await response.json();
}

async function register(request, account) {
  return json(await request('/hub/v1/register', { method: 'POST', payload: { account, password: PASSWORD, invite: INVITE } }), 201);
}

async function createVault(request, session, name = '研究库') {
  return (await json(await request('/hub/v1/vaults', { method: 'POST', token: session, payload: { name } }), 201)).vault;
}

function issueDevice(request, session, vault, name) {
  return request('/hub/v1/vaults/' + vault.id + '/devices', { method: 'POST', token: session, payload: { name } })
    .then((response) => json(response, 201));
}

function exchange(request, vault, token) {
  return (part, options = {}) => request('/vaults/' + vault.id + '/v1/' + part, { token, ...options });
}

test('keeps the same vault’s private bookmark profiles separate by account and checks revisions and device revocation', async (t) => {
  const { request, server, start } = await setup(t);
  const owner = await register(request, 'bookmark-owner');
  const member = await register(request, 'bookmark-member');
  const vault = await createVault(request, owner.session);
  const other = await createVault(request, owner.session, '另一知识库');
  const a = await issueDevice(request, owner.session, vault, '桌面');
  const b = await issueDevice(request, owner.session, vault, '手机');
  const path = `/hub/v1/vaults/${vault.id}/bookmarks`;
  assert.deepEqual(await json(await request(path, { token: a.token }), 200), { account: owner.account, profile: null });
  assert.equal((await request(`/hub/v1/vaults/${other.id}/bookmarks`, { token: a.token })).status, 401);
  assert.equal((await request(path, { token: owner.session })).status, 401);
  assert.equal((await request(path, { method: 'POST', token: a.token, payload: { account: owner.account, revision: null, payload: 'plaintext' } })).status, 400);
  const payload = Buffer.concat([Buffer.from('BKM1'), randomBytes(16), sealed('private bookmark')]).toString('base64');
  const saved = await json(await request(path, { method: 'POST', token: a.token, payload: { account: owner.account, revision: null, payload } }), 200);
  assert.deepEqual(await json(await request(path, { token: b.token }), 200), saved);
  assert.equal((await request(path, { method: 'POST', token: b.token, payload: { account: owner.account, revision: null, payload } })).status, 409);
  const members = `/hub/v1/vaults/${vault.id}/members`;
  assert.equal((await request(members, { method: 'POST', token: owner.session, payload: { account: member.account } })).status, 201);
  assert.equal((await request(`/hub/v1/invitations/${vault.id}`, { method: 'POST', token: member.session })).status, 204);
  const guest = await issueDevice(request, member.session, vault, '协作者');
  assert.deepEqual(await json(await request(path, { token: guest.token }), 200), { account: member.account, profile: null });
  assert.equal((await request(path, { method: 'POST', token: guest.token, payload: { account: owner.account, revision: null, payload } })).status, 401);
  await json(await request(path, { method: 'POST', token: guest.token, payload: { account: member.account, revision: null, payload } }), 200);
  assert.equal((await request(`${members}/${member.account}`, { method: 'DELETE', token: owner.session })).status, 204);
  assert.equal((await request(path, { token: guest.token })).status, 401);
  server.close();
  await once(server, 'close');
  await server.disposed;
  const { request: restarted } = await start();
  assert.deepEqual(await json(await restarted(path, { token: b.token }), 200), saved);
});

async function begin(data, path) {
  return (await json(await data('upload', { method: 'POST', query: { path } }), 200)).uploadId;
}

function put(data, id, bytes, offset = 0) {
  return data('upload/' + id, { method: 'PUT', query: { offset }, bytes });
}

function commit(data, id, length) {
  return data('upload/' + id, { method: 'POST', query: { length } });
}

async function publish(data, path, bytes) {
  const id = await begin(data, path);
  assert.equal((await put(data, id, bytes)).status, 204);
  return commit(data, id, bytes.length);
}

test('registers and signs in, isolates account management and scopes separate bearers', async (t) => {
  const { request, root } = await setup(t);
  assert.equal((await request('/hub/v1/register', {
    method: 'POST', payload: { account: 'local-user', password: PASSWORD, invite: 'wrong' },
  })).status, 403);
  const owner = await register(request, 'Local-User');
  assert.equal(owner.account, 'local-user');
  assert.match(owner.session, /^[A-Za-z0-9_-]{43}$/u);
  const login = await json(await request('/hub/v1/login', {
    method: 'POST', payload: { account: 'LOCAL-USER', password: PASSWORD },
  }), 200);
  assert.equal(login.account, owner.account);
  assert.notEqual(login.session, owner.session);
  const other = await register(request, 'other-user');
  const vault = await createVault(request, owner.session);
  const grant = await issueDevice(request, owner.session, vault, '桌面');
  const roster = await json(await request('/hub/v1/vaults/' + vault.id + '/devices', { token: owner.session }), 200);
  assert.deepEqual(roster.devices, [grant.device]);
  assert.deepEqual(await json(await request('/hub/v1/vaults', { token: other.session }), 200), { vaults: [] });
  assert.equal((await request('/hub/v1/vaults/' + vault.id + '/devices', { token: other.session })).status, 404);
  assert.equal((await request('/hub/v1/vaults', { token: grant.token })).status, 401);
  assert.equal((await exchange(request, vault, owner.session)('list', { query: { path: '' } })).status, 401);
  assert.equal((await lstat(join(root, 'vaults', vault.id)).catch(() => null)), null);
  assert.equal((await request('/hub/v1/logout', { method: 'POST', token: login.session })).status, 204);
  assert.equal((await request('/hub/v1/vaults', { token: login.session })).status, 401);
  assert.equal((await request('/hub/v1/vaults', { token: owner.session })).status, 200);
});

test('shares encrypted exchange bytes between approved devices and isolates upload ownership, tenant and revocation', async (t) => {
  const { request, address } = await setup(t);
  const account = await register(request, 'vault-owner');
  const vault = await createVault(request, account.session);
  const anotherAccount = await register(request, 'other-vault-owner');
  const another = await createVault(request, anotherAccount.session, '另一知识库');
  const a = await issueDevice(request, account.session, vault, '桌面');
  const b = await issueDevice(request, account.session, vault, '移动端');
  const c = await issueDevice(request, anotherAccount.session, another, '其他');
  const left = exchange(request, vault, a.token);
  const right = exchange(request, vault, b.token);
  const separate = exchange(request, another, c.token);
  assert.equal((await publish(left, 'sync.json', manifest())).status, 204);
  const bytes = sealed('参考文献仅是测试内容。');
  const id = await begin(left, BLOB);
  assert.equal((await put(left, id, bytes)).status, 204);
  assert.equal((await put(right, id, sealed('不能接管同库另一台设备的暂存'))).status, 404);
  assert.equal((await commit(right, id, bytes.length)).status, 404);
  assert.equal((await right('upload/' + id, { method: 'DELETE' })).status, 204);
  assert.equal((await commit(separate, id, bytes.length)).status, 404);
  assert.equal((await exchange(request, another, a.token)('list', { query: { path: '' } })).status, 401);
  assert.equal((await commit(left, id, bytes.length)).status, 204);
  const { entry } = await json(await right('stat', { query: { path: BLOB } }), 200);
  const read = await right('read', { query: { path: BLOB, offset: 0, length: bytes.length, stamp: entry.stamp } });
  assert.equal(read.status, 200);
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), bytes);
  assert.deepEqual(await json(await separate('stat', { query: { path: BLOB } }), 200), { entry: null });
  const abandoned = await begin(left, OTHER_BLOB);
  const pending = requestHTTP(address + '/vaults/' + vault.id + '/v1/upload/' + abandoned + '?offset=0', {
    method: 'PUT', headers: { Authorization: 'Bearer ' + a.token, Expect: '100-continue', 'Content-Length': bytes.length },
  });
  t.after(() => pending.destroy());
  const response = once(pending, 'response');
  pending.flushHeaders();
  await once(pending, 'continue');
  pending.write(bytes.subarray(0, 1));
  const revoke = '/hub/v1/vaults/' + vault.id + '/devices/' + a.device.id;
  assert.equal((await request(revoke, { method: 'DELETE', token: account.session })).status, 204);
  pending.end(bytes.subarray(1));
  const [deniedUpload] = await response;
  deniedUpload.resume();
  assert.equal(deniedUpload.statusCode, 401);
  assert.equal((await commit(left, abandoned, bytes.length)).status, 401);
  assert.equal((await left('stat', { query: { path: BLOB } })).status, 401);
  assert.equal((await commit(right, abandoned, bytes.length)).status, 404);
  assert.deepEqual(await json(await right('stat', { query: { path: OTHER_BLOB } }), 200), { entry: null });
});

test('shares limits for staged upload count and bytes across vaults', async (t) => {
  const { request } = await setup(t, { maxTotalUploads: 2, maxTotalStagedBytes: 64, maxStagedBytes: 96 });
  const owner = await register(request, 'budget-user');
  const first = await createVault(request, owner.session, '第一库');
  const second = await createVault(request, owner.session, '第二库');
  const left = exchange(request, first, (await issueDevice(request, owner.session, first, '本机')).token);
  const right = exchange(request, second, (await issueDevice(request, owner.session, second, '本机')).token);
  const a = await begin(left, BLOB);
  const b = await begin(right, BLOB);
  assert.equal((await right('upload', { method: 'POST', query: { path: OTHER_BLOB } })).status, 503);
  assert.equal((await put(left, a, Buffer.alloc(40))).status, 204);
  assert.equal((await put(right, b, Buffer.alloc(25))).status, 413);
  assert.equal((await put(right, b, Buffer.alloc(24))).status, 204);
  assert.equal((await left('upload/' + a, { method: 'DELETE' })).status, 204);
  assert.equal((await put(right, b, Buffer.alloc(40), 24)).status, 204);
});

test('an account stores private encrypted preferences with atomic revision checks', async (t) => {
  const { request, server, start } = await setup(t);
  const a = await register(request, 'preferences-owner');
  const b = await register(request, 'preferences-other');
  const vault = await createVault(request, a.session);
  const device = await issueDevice(request, a.session, vault, '设备令牌');
  const endpoint = '/hub/v1/preferences';
  const payload = Buffer.concat([Buffer.from('PRF1'), randomBytes(16), sealed('opaque preferences')]).toString('base64');
  const read = (token) => request(endpoint, { token });
  const save = (revision, body) => request(endpoint, { method: 'POST', token: a.session, payload: { revision, payload: body } });
  assert.deepEqual(await json(await read(a.session), 200), { preferences: null });
  assert.equal((await read(device.token)).status, 401);
  assert.equal((await save(null, 'plain unencrypted text')).status, 400);
  const first = (await json(await save(null, payload), 200)).preferences;
  assert.deepEqual(await json(await read(a.session), 200), { preferences: first });
  assert.equal(first.payload, payload);
  assert.deepEqual(await json(await read(b.session), 200), { preferences: null });
  assert.equal((await save(null, payload)).status, 409);
  const large = Buffer.concat([Buffer.from('PRF1'), randomBytes(16), sealed(randomBytes(14_000))]).toString('base64');
  const concurrent = await Promise.all([save(first.revision, large), save(first.revision, large)]);
  assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 409]);
  const kept = await json(await read(a.session), 200);
  assert.notEqual(kept.preferences.revision, first.revision);
  assert.equal(kept.preferences.payload, large);
  server.close();
  await once(server, 'close');
  await server.disposed;
  const { request: restarted } = await start();
  assert.deepEqual(await json(await restarted(endpoint, { token: a.session }), 200), kept);
});

test('preference sync devices remain usable after account logout and cannot manage vaults', async (t) => {
  const { request, server, start } = await setup(t);
  const owner = await register(request, 'automatic-preferences-owner');
  const base = '/hub/v1/preferences';
  const issued = await json(await request(`${base}/device`, { method: 'POST', token: owner.session }), 201);
  assert.match(issued.token, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal((await request('/hub/v1/vaults', { token: issued.token })).status, 401);
  assert.equal((await request(`${base}/device`, { method: 'POST', token: issued.token })).status, 401);
  assert.equal((await request('/hub/v1/logout', { method: 'POST', token: owner.session })).status, 204);
  const payload = Buffer.concat([Buffer.from('PRF1'), randomBytes(16), sealed('automatic profile')]).toString('base64');
  const saved = await json(await request(base, { method: 'POST', token: issued.token, payload: { revision: null, payload } }), 200);
  server.close();
  await once(server, 'close');
  await server.disposed;
  const { request: restarted } = await start();
  assert.deepEqual(await json(await restarted(base, { token: issued.token }), 200), saved);
  assert.equal((await restarted(`${base}/device`, { method: 'DELETE', token: issued.token })).status, 204);
  assert.equal((await restarted(base, { token: issued.token })).status, 401);
  assert.equal((await restarted(base, { method: 'POST', token: issued.token, payload: { revision: saved.preferences.revision, payload } })).status, 401);
});

test('invites an account to an encrypted vault and revokes all its devices without affecting the owner', async (t) => {
  const { request, server, start } = await setup(t);
  const owner = await register(request, 'shared-vault-owner');
  const member = await register(request, 'member+shared');
  const outsider = await register(request, 'outside-account');
  const vault = await createVault(request, owner.session, '协作资料');
  const ownersDevice = await issueDevice(request, owner.session, vault, '库主设备');
  const membersUrl = `/hub/v1/vaults/${vault.id}/members`;
  const invitationsUrl = '/hub/v1/invitations';
  const devicesUrl = `/hub/v1/vaults/${vault.id}/devices`;
  assert.equal((await request(membersUrl, { method: 'POST', token: owner.session, payload: { account: member.account } })).status, 201);
  assert.equal((await request(membersUrl, { method: 'POST', token: owner.session, payload: { account: member.account } })).status, 409);
  assert.deepEqual(await json(await request(membersUrl, { token: owner.session }), 200), { members: [{ account: member.account, status: 'pending' }] });
  assert.deepEqual(await json(await request(invitationsUrl, { token: member.session }), 200), { invitations: [{ ...vault, owner: owner.account }] });
  assert.deepEqual(await json(await request(invitationsUrl, { token: outsider.session }), 200), { invitations: [] });
  assert.deepEqual(await json(await request('/hub/v1/vaults', { token: member.session }), 200), { vaults: [] });
  assert.equal((await request(devicesUrl, { token: member.session })).status, 404);
  assert.equal((await request(`${invitationsUrl}/${vault.id}`, { method: 'POST', token: outsider.session })).status, 404);
  assert.equal((await request(`${invitationsUrl}/${vault.id}`, { method: 'DELETE', token: member.session })).status, 204);
  assert.deepEqual(await json(await request(membersUrl, { token: owner.session }), 200), { members: [] });
  assert.equal((await request(`${invitationsUrl}/${vault.id}`, { method: 'POST', token: member.session })).status, 404);
  assert.equal((await request(membersUrl, { method: 'POST', token: owner.session, payload: { account: member.account } })).status, 201);
  assert.equal((await request(`${invitationsUrl}/${vault.id}`, { method: 'POST', token: member.session })).status, 204);
  assert.deepEqual(await json(await request(invitationsUrl, { token: member.session }), 200), { invitations: [] });
  assert.deepEqual(await json(await request('/hub/v1/vaults', { token: member.session }), 200), { vaults: [{ ...vault, owner: owner.account }] });
  assert.equal((await request(membersUrl, { token: member.session })).status, 404);
  assert.equal((await request(membersUrl, { method: 'POST', token: member.session, payload: { account: outsider.account } })).status, 404);
  assert.equal((await request(`${devicesUrl}/${ownersDevice.device.id}`, { method: 'DELETE', token: member.session })).status, 404);
  const first = await issueDevice(request, member.session, vault, '成员笔记本');
  const second = await issueDevice(request, member.session, vault, '成员手机');
  assert.deepEqual((await json(await request(devicesUrl, { token: member.session }), 200)).devices, [first.device, second.device]);
  assert.deepEqual((await json(await request(devicesUrl, { token: owner.session }), 200)).devices,
    [ownersDevice.device, { ...first.device, account: member.account }, { ...second.device, account: member.account }]);
  const owned = exchange(request, vault, ownersDevice.token);
  const joined = exchange(request, vault, first.token);
  assert.equal((await publish(owned, 'sync.json', manifest())).status, 204);
  const published = sealed('协作资料');
  assert.equal((await publish(joined, BLOB, published)).status, 204);
  const { entry } = await json(await owned('stat', { query: { path: BLOB } }), 200);
  const read = await owned('read', { query: { path: BLOB, offset: 0, length: published.length, stamp: entry.stamp } });
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), published);
  const stage = await begin(joined, OTHER_BLOB);
  assert.equal((await put(joined, stage, published)).status, 204);
  const remove = `${membersUrl}/${encodeURIComponent(member.account)}`;
  assert.equal((await request(remove, { method: 'DELETE', token: outsider.session })).status, 404);
  assert.equal((await request(remove, { method: 'DELETE', token: owner.session })).status, 204);
  assert.equal((await commit(joined, stage, published.length)).status, 401);
  assert.equal((await exchange(request, vault, second.token)('stat', { query: { path: BLOB } })).status, 401);
  assert.equal((await commit(owned, stage, published.length)).status, 404);
  assert.equal((await owned('stat', { query: { path: BLOB } })).status, 200);
  server.close();
  await once(server, 'close');
  await server.disposed;
  const { request: restarted } = await start();
  assert.deepEqual(await json(await restarted('/hub/v1/vaults', { token: member.session }), 200), { vaults: [] });
  assert.equal((await exchange(restarted, vault, second.token)('stat', { query: { path: BLOB } })).status, 401);
  assert.equal((await exchange(restarted, vault, ownersDevice.token)('stat', { query: { path: BLOB } })).status, 200);
});

test('enforces encryption, same filesystem quotas, exact CORS and managed request limits', async (t) => {
  const { request } = await setup(t, { maxVaultObjects: 2 });
  const owner = await register(request, 'limits-user');
  const vault = await createVault(request, owner.session);
  const { token } = await issueDevice(request, owner.session, vault, '本机');
  const data = exchange(request, vault, token);
  const invalidManifest = Buffer.from(JSON.stringify({ format: 2, kind: 'vault', id: randomUUID(), encryption: null }));
  assert.equal((await publish(data, 'sync.json', invalidManifest)).status, 400);
  assert.equal((await publish(data, 'sync.json', manifest())).status, 204);
  assert.equal((await publish(data, BLOB, Buffer.from('plaintext'))).status, 400);
  assert.equal((await publish(data, BLOB, sealed('encrypted'))).status, 204);
  assert.equal((await publish(data, MARKER, Buffer.alloc(0))).status, 507);
  const origin = 'https://localhost';
  const pre = await request('/hub/v1/vaults', { method: 'OPTIONS', headers: { Origin: origin } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), origin);
  const denied = await request('/hub/v1/vaults', { token: owner.session, headers: { Origin: origin + '.invalid' } });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal((await request('/hub/v1/vaults?extra=1', { token: owner.session })).status, 404);
  assert.equal((await request('/hub/v1/login', { method: 'POST', payload: { account: 'x'.repeat(8193), password: PASSWORD } })).status, 413);
});

test('opens managed roots exclusively and restores encrypted exchange after server restart', async (t) => {
  const { request, start, root, server } = await setup(t);
  await assert.rejects(createSyncHub({ root, signupToken: INVITE }), /already in use/iu);
  const owner = await register(request, 'restart-user');
  const vault = await createVault(request, owner.session);
  const { token } = await issueDevice(request, owner.session, vault, '本机');
  assert.equal((await publish(exchange(request, vault, token), 'sync.json', manifest())).status, 204);
  server.close();
  await once(server, 'close');
  await server.disposed;
  const reopened = await start();
  assert.ok((await json(await exchange(reopened.request, vault, token)('stat', { query: { path: 'sync.json' } }), 200)).entry);
  assert.equal((await readdir(root)).filter((name) => name.startsWith('.relay-uploads-')).length, 1);
  const folder = await createVault(reopened.request, (await json(await reopened.request('/hub/v1/login', {
    method: 'POST', payload: { account: owner.account, password: PASSWORD },
  }), 200)).session);
  const secondLogin = await json(await reopened.request('/hub/v1/login', {
    method: 'POST', payload: { account: owner.account, password: PASSWORD },
  }), 200);
  const forbidden = await issueDevice(reopened.request, secondLogin.session, folder, '链接目录');
  await symlink(root, join(root, 'vaults', folder.id), 'junction');
  assert.equal((await exchange(reopened.request, folder, forbidden.token)('list', { query: { path: '' } })).status, 500);
});
