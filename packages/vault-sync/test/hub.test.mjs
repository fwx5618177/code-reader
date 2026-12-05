import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { SyncHubClient, requestSyncHub } from '../dist/hub.js';

const session = 's'.repeat(43);
const token = 't'.repeat(43);
const vaultId = '016b7835-ca27-4765-8a93-4d8329d9d06c';
const deviceId = 'ea39fb89-93d5-4bfa-84f4-475db281777b';
const vault = { id: vaultId, name: '研究资料' };
const device = { id: deviceId, name: '测试设备', createdAt: Date.parse('2026-12-05T00:00:00.000Z') };

async function fixture(t, handle) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('账号请求只发送控制面需要的凭据，连接地址由同源地址和知识库 ID 生成', async (t) => {
  const requests = [];
  const origin = await fixture(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    requests.push({ path: request.url, method: request.method, authorization: request.headers.authorization, body });
    switch (request.url) {
      case '/relay/hub/v1/login': response.end(JSON.stringify({ account: 'researcher', session })); break;
      case '/relay/hub/v1/vaults': response.end(JSON.stringify({ vaults: [vault] })); break;
      case `/relay/hub/v1/vaults/${vaultId}/devices`: response.writeHead(201).end(JSON.stringify({ device, token })); break;
      case `/relay/hub/v1/vaults/${vaultId}/devices/${deviceId}`: response.writeHead(204).end(); break;
      default: response.writeHead(404).end();
    }
  });
  const client = new SyncHubClient(`${origin}/relay/`);
  const login = { account: 'researcher', password: ' password with space ' };
  assert.deepEqual(await client.login(login), { account: 'researcher', session });
  assert.deepEqual(await requestSyncHub(`${origin}/relay`, { action: 'listVaults', session }), [vault]);
  assert.deepEqual(await client.createDevice(session, vaultId, { name: device.name }), { device, token });
  await client.revokeDevice(session, vaultId, deviceId);
  assert.equal(client.vaultEndpoint(vaultId), `${origin}/relay/vaults/${vaultId}`);
  assert.throws(() => client.vaultEndpoint('../another'), /知识库/u);
  assert.deepEqual(requests, [
    { path: '/relay/hub/v1/login', method: 'POST', authorization: undefined, body: login },
    { path: '/relay/hub/v1/vaults', method: 'GET', authorization: `Bearer ${session}`, body: undefined },
    { path: `/relay/hub/v1/vaults/${vaultId}/devices`, method: 'POST', authorization: `Bearer ${session}`, body: { name: device.name } },
    { path: `/relay/hub/v1/vaults/${vaultId}/devices/${deviceId}`, method: 'DELETE', authorization: `Bearer ${session}`, body: undefined },
  ]);
});

test('账号请求拒绝重定向、过大的列表和伪造的跨站知识库地址', async (t) => {
  let redirected = false;
  const other = await fixture(t, (_request, response) => { redirected = true; response.writeHead(200).end(); });
  const origin = await fixture(t, (request, response) => {
    if (request.url.endsWith('/login')) return response.writeHead(307, { location: `${other}/received` }).end();
    if (request.url.endsWith('/devices')) return response.end(' '.repeat(140_000));
    return response.end(JSON.stringify({ vaults: [{ ...vault, id: 'https://cross-origin.test' }] }));
  });
  const client = new SyncHubClient(origin);
  await assert.rejects(client.login({ account: 'researcher', password: 'correct-secure-pass' }), /连接/u);
  assert.equal(redirected, false);
  await assert.rejects(client.listVaults(session), /无效/u);
  await assert.rejects(client.listDevices(session, vaultId), /过大/u);
});

test('跨账号邀请与成员操作使用同一服务，保留共享库拥有者并编码账号路径', async (t) => {
  const invitee = 'partner+notes@example.com';
  const shared = { ...vault, owner: 'researcher' };
  const pending = { account: invitee, status: 'pending' };
  const members = `/hub/v1/vaults/${vaultId}/members`;
  const requests = [];
  const origin = await fixture(t, async (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${session}`);
    requests.push(`${request.method} ${request.url}`);
    if (request.url === members && request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { account: invitee });
      return response.writeHead(201).end(JSON.stringify({ member: pending }));
    }
    if (request.method !== 'GET') return response.writeHead(204).end();
    if (request.url === members) return response.end(JSON.stringify({ members: [pending] }));
    if (request.url === '/hub/v1/invitations') return response.end(JSON.stringify({ invitations: [shared] }));
    if (request.url === `/hub/v1/vaults/${vaultId}/devices`) return response.end(JSON.stringify({ devices: [{ ...device, account: invitee }] }));
    return response.end(JSON.stringify({ vaults: [shared] }));
  });
  const client = new SyncHubClient(origin);
  assert.deepEqual(await requestSyncHub(origin, { action: 'listInvitations', session }), [shared]);
  await client.acceptInvitation(session, vaultId);
  await client.declineInvitation(session, vaultId);
  assert.deepEqual(await client.listVaults(session), [shared]);
  assert.deepEqual(await client.listMembers(session, vaultId), [pending]);
  assert.deepEqual(await client.inviteMember(session, vaultId, { account: invitee.toUpperCase() }), pending);
  assert.deepEqual(await client.listDevices(session, vaultId), [{ ...device, account: invitee }]);
  await assert.rejects(client.removeMember(session, vaultId, '../unrelated'), /账号/u);
  await client.removeMember(session, vaultId, invitee);
  assert.deepEqual(requests, [
    'GET /hub/v1/invitations', `POST /hub/v1/invitations/${vaultId}`, `DELETE /hub/v1/invitations/${vaultId}`,
    'GET /hub/v1/vaults', `GET ${members}`, `POST ${members}`, `GET /hub/v1/vaults/${vaultId}/devices`,
    `DELETE ${members}/partner%2Bnotes%40example.com`,
  ]);
});
