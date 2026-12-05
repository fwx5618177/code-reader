import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openHubAccounts } from './accounts.mjs';
import { RelayError } from './storage.mjs';

const invite = 'local-fixture-only-invitation';
const password = '  synthetic password 测试  ';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;
const status = (expected) => (error) => error instanceof RelayError && error.status === expected;

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'code-reader-hub-accounts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: await openHubAccounts({ root, signupToken: invite, ...options }) };
}

test('账户和设备相互隔离，重启保留授予与撤销且没有保存原始秘密', async (t) => {
  const { root, store } = await setup(t);
  const alice = await store.register({ account: ' Alice ', password, invite });
  assert.equal(alice.account, 'alice');
  assert.match(alice.session, tokenPattern);
  const bob = await store.register({ account: 'bob', password, invite });
  const vault = await store.createVault(alice.session, { name: ' 读书笔记 ' });
  assert.deepEqual(store.listVaults(alice.session), [{ id: vault.id, name: '读书笔记' }]);
  assert.deepEqual(store.listVaults(bob.session), []);
  const first = await store.createDevice(alice.session, vault.id, { name: '笔记本' });
  const second = await store.createDevice(alice.session, vault.id, { name: '手机' });
  assert.match(first.token, tokenPattern);
  assert.equal(store.authorizeDevice(vault.id, first.token), first.device.id);
  assert.throws(() => store.listDevices(bob.session, vault.id), status(404));
  await assert.rejects(store.createDevice(bob.session, vault.id, { name: '非所有者' }), status(404));
  await assert.rejects(store.revokeDevice(bob.session, vault.id, first.device.id), status(404));
  assert.throws(() => store.authorizeDevice(vault.id, alice.session), status(401));
  assert.throws(() => store.listVaults(first.token), status(401));
  const personalVault = await store.createVault(bob.session, { name: '个人库' });
  assert.throws(() => store.authorizeDevice(personalVault.id, first.token), status(401));

  assert.deepEqual(await readdir(root), ['.hub-accounts.json']);
  const path = join(root, '.hub-accounts.json');
  const source = await readFile(path, 'utf8');
  for (const secret of [password, invite, alice.session, bob.session, first.token, second.token]) assert(!source.includes(secret));
  const accounts = JSON.parse(source).accounts;
  assert.notEqual(accounts[0].salt, accounts[1].salt);
  assert.notEqual(accounts[0].passwordDigest, accounts[1].passwordDigest);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);

  const restarted = await openHubAccounts({ root });
  assert.deepEqual(restarted.listDevices(alice.session, vault.id), [first.device, second.device]);
  await assert.rejects(restarted.register({ account: 'third', password, invite }), status(403));
  await assert.rejects(restarted.login({ account: 'alice', password: password.trim() }), status(401));
  const fresh = await restarted.login({ account: 'ALICE', password });
  await restarted.revokeDevice(fresh.session, vault.id, first.device.id);
  await restarted.logout(alice.session);

  const afterRevocation = await openHubAccounts({ root });
  assert.throws(() => afterRevocation.authorizeDevice(vault.id, first.token), status(401));
  assert.equal(afterRevocation.authorizeDevice(vault.id, second.token), second.device.id);
  assert.throws(() => afterRevocation.listVaults(alice.session), status(401));
  assert.deepEqual(afterRevocation.listDevices(fresh.session, vault.id), [second.device]);
});

test('校验注册字段，错误凭据统一失败，并发注册不会重复占用账号', async (t) => {
  const { store } = await setup(t);
  await assert.rejects(store.register({ account: 'alice', password, invite: 'other' }), status(403));
  await assert.rejects(store.register({ account: '../alice', password, invite }), status(400));
  await assert.rejects(store.register({ account: 'Kate', password, invite }), status(400));
  await assert.rejects(store.register({ account: 'alice', password: 'short', invite }), status(400));
  await assert.rejects(store.register({ account: 'alice', password, invite, role: 'owner' }), status(400));
  const registration = await Promise.allSettled([
    store.register({ account: 'alice', password, invite }), store.register({ account: ' ALICE ', password, invite }),
  ]);
  assert.equal(registration.filter(({ status }) => status === 'fulfilled').length, 1);
  assert(status(409)(registration.find(({ status }) => status === 'rejected').reason));

  const invalid = await Promise.allSettled([
    store.login({ account: 'alice', password: 'Wrong synthetic password' }),
    store.login({ account: 'other', password: 'Wrong synthetic password' }),
  ]);
  assert.deepEqual(invalid.map(({ reason }) => [reason.status, reason.message]), [
    [401, 'Invalid credentials'], [401, 'Invalid credentials'],
  ]);
});

test('旧版账号账本升级时保留远程知识库、会话和已经发放的设备令牌', async (t) => {
  const { root, store } = await setup(t);
  const owner = await store.register({ account: 'owner', password, invite });
  const partner = await store.register({ account: 'partner', password, invite });
  const vault = await store.createVault(owner.session, { name: '旧资料库' });
  const granted = await store.createDevice(owner.session, vault.id, { name: '迁移前电脑' });
  await store.close();
  const path = join(root, '.hub-accounts.json');
  const state = JSON.parse(await readFile(path, 'utf8'));
  state.version = 1;
  for (const account of state.accounts) {
    delete account.preferences;
    delete account.preferenceDevices;
    for (const remote of account.vaults) {
      delete remote.members;
      for (const device of remote.devices) delete device.account;
    }
  }
  await writeFile(path, JSON.stringify(state));

  const reopened = await openHubAccounts({ root });
  assert.equal(reopened.authorizeDevice(vault.id, granted.token), granted.device.id);
  assert.deepEqual(reopened.listVaults(owner.session), [vault]);
  assert.deepEqual(reopened.listDevices(owner.session, vault.id), [granted.device]);
  await reopened.inviteMember(owner.session, vault.id, { account: partner.account });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).version, 4);
  await reopened.close();

  const upgraded = await openHubAccounts({ root });
  assert.deepEqual(upgraded.listInvitations(partner.session), [{ ...vault, owner: owner.account }]);
  assert.equal(upgraded.authorizeDevice(vault.id, granted.token), granted.device.id);
  await upgraded.close();
});

test('限制并发口令计算、账户与设备配额，过期会话立即失效', async (t) => {
  let time = 10_000;
  const { root, store } = await setup(t, { now: () => time, limits: {
    accounts: 1, vaultsPerAccount: 1, devicesPerVault: 1, sessionsPerAccount: 2, passwordJobs: 1, sessionTtlMs: 100,
  } });
  const pending = store.register({ account: 'alice', password, invite });
  await assert.rejects(store.register({ account: 'other', password, invite }), status(429));
  const alice = await pending;
  await assert.rejects(store.register({ account: 'other', password, invite }), status(429));
  const vault = await store.createVault(alice.session, { name: '第一个库' });
  await assert.rejects(store.createVault(alice.session, { name: '第二个库' }), status(429));
  await store.createDevice(alice.session, vault.id, { name: '第一个设备' });
  await assert.rejects(store.createDevice(alice.session, vault.id, { name: '第二个设备' }), status(429));
  time += 5;
  const second = await store.login({ account: 'alice', password });
  time += 5;
  const third = await store.login({ account: 'alice', password });
  assert.throws(() => store.listVaults(alice.session), status(401));
  assert.deepEqual(store.listVaults(second.session), [vault]);

  time = 10_105;
  const reopened = await openHubAccounts({ root, now: () => time });
  assert.throws(() => reopened.listVaults(second.session), status(401));
  assert.deepEqual(reopened.listVaults(third.session), [vault]);
  time = 10_110;
  assert.throws(() => reopened.listVaults(third.session), status(401));
});

test('写入失败保留上一次提交，损坏记录不会被静默替换', async (t) => {
  const { root, store } = await setup(t);
  const { session } = await store.register({ account: 'alice', password, invite });
  const pending = join(root, '.hub-accounts.tmp');
  await mkdir(pending);
  await assert.rejects(store.createVault(session, { name: '未提交库' }), status(503));
  assert.deepEqual(store.listVaults(session), []);
  await rm(pending, { recursive: true });
  const vault = await store.createVault(session, { name: '重新保存的库' });
  assert.deepEqual((await openHubAccounts({ root })).listVaults(session), [vault]);
  const ledger = join(root, '.hub-accounts.json');
  const damaged = '{ invalid content }';
  await writeFile(ledger, damaged);
  await assert.rejects(openHubAccounts({ root }), status(503));
  assert.equal(await readFile(ledger, 'utf8'), damaged);
});

test('关闭会等待已接收的提交并拒绝随后到达的写入', async (t) => {
  const { root, store } = await setup(t);
  const { session } = await store.register({ account: 'alice', password, invite });
  const publishing = store.createVault(session, { name: '关闭前的提交' });
  const draining = store.close();
  await assert.rejects(store.createVault(session, { name: '关闭后的请求' }), status(503));
  await draining;
  const vault = await publishing;
  assert.deepEqual((await openHubAccounts({ root })).listVaults(session), [vault]);
});

test('排队的修改会在前一条登出提交后重新校验会话', async (t) => {
  const { store } = await setup(t);
  const { session } = await store.register({ account: 'alice', password, invite });
  const logout = store.logout(session);
  const staleWrite = store.createVault(session, { name: '不能在登出后保存' });
  await assert.rejects(staleWrite, status(401));
  await logout;
  const fresh = await store.login({ account: 'alice', password });
  assert.deepEqual(store.listVaults(fresh.session), []);
});
