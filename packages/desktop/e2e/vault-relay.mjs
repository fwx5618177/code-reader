import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpExchangeIO } from '@code-reader/vault-sync/http';
import { createSyncRelay } from '../../sync-relay/server.mjs';
import { launch, waitFor } from './cdp.mjs';

const root = mkdtempSync(join(tmpdir(), 'code-reader-e2e-vault-relay-'));
const first = join(root, '甲');
const second = join(root, '乙');
const relayRoot = join(root, '网络中继');
const passphrase = '仅用于网络同步验收';
const token = randomBytes(32).toString('hex');
const shared = process.argv.includes('--shared');
const managed = shared || process.argv.includes('--hub');
const signupToken = randomBytes(32).toString('base64url');
const credentials = { account: 'relay-e2e-user', password: '仅用于测试的账号登录密码' };
const collaborator = { account: 'collaborator+e2e', password: '仅用于测试的协作账号登录密码' };
const document = '研究记录.md';
const attachment = '资料/原始记录.pdf';
const initial = '\uFEFF# 原始记录\r\n\r\n[[资料/原始记录.pdf]]\r\n';
let relay, clientA, clientB;

function launchVault(folderPath, debugPort) {
  return launch({ debugPort, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: 'relay-e2e',
      workspaces: [{ id: 'relay-e2e', name: '网络同步验收', color: 'accent', folderPath, createdAt: now, lastOpenedAt: now }],
    }));
  } });
}

async function closeRelay(server) {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await server.disposed;
}

async function openRelay() {
  if (!managed) return createSyncRelay({ root: relayRoot, token });
  const { createSyncHub } = await import('../../sync-relay/hub.mjs');
  return createSyncHub({ root: relayRoot, signupToken });
}

const settings = '[class*=settingsPanelOverlay]';
const accountButton = (client, text) => client.click(`${settings} button`, { text });

function accountFields(client, values) {
  return client.call((selector, fields) => {
    for (const [label, value] of Object.entries(fields)) {
      const field = document.querySelector(`${selector} input[aria-label="${label}"]`);
      if (!field) throw new Error(`找不到同步字段 ${label}`);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }, settings, values);
}

async function openAccountPanel(client, origin, { account, password }) {
  const gear = 'button[aria-label="设置"]';
  await waitFor(() => client.exists(gear));
  await client.click(gear);
  await waitFor(() => client.exists(settings));
  await accountButton(client, '同步');
  await waitFor(() => client.call((selector) => [...document.querySelectorAll(`${selector} button`)]
    .some((button) => button.textContent.trim() === '账号同步…' && !button.disabled), settings));
  await accountButton(client, '账号同步…');
  await accountFields(client, { 同步账号服务地址: origin, 同步账号: account, 账号密码: password });
  await accountButton(client, '登录');
  await waitFor(async () => (await client.text(settings))?.includes(`已登录 ${account}`));
}

async function addBookmark(client, { kind, target, label }) {
  const dialog = 'dialog[aria-label="知识库书签"]';
  await waitFor(() => client.exists('button[aria-label="知识库书签"]'));
  await client.click('button[aria-label="知识库书签"]');
  await client.call((selector, kind) => {
    const select = document.querySelector(`${selector} select`);
    select.value = kind;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, dialog, kind);
  await client.call((selector, values) => {
    for (const [name, value] of values) {
      const input = document.querySelector(`${selector} input[aria-label="${name}"]`);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }, dialog, [['书签目标', target], ['书签显示名称', label]]);
  await client.click(`${dialog} button`, { text: '添加书签' });
  await client.click(`${dialog} button`, { text: '关闭' });
}

async function syncBookmarks(client, passphrase, count, alreadyOpen = false) {
  const section = 'section[aria-label="书签同步"]';
  if (!alreadyOpen) {
    await client.click('button[aria-label="设置"]');
    await waitFor(() => client.exists(settings));
    await accountButton(client, '同步');
  }
  await waitFor(() => client.exists(`${section} input`));
  await client.call((selector, value) => {
    const input = document.querySelector(`${selector} input`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, section, passphrase);
  await client.click(`${section} button`, { text: '同步书签' });
  await waitFor(async () => (await client.text(section))?.includes(`已同步 ${count} 条书签`));
}

async function checkPrivateBookmarks(first, second) {
  const bookmarkPassphrase = '仅用于私有书签端到端测试的独立口令';
  await addBookmark(first, { kind: 'file', target: document, label: '只保存在书签里的标题' });
  await addBookmark(second, { kind: 'search', target: 'file:研究记录', label: '来自第二设备的检索' });
  await syncBookmarks(first, bookmarkPassphrase, 1);
  await syncBookmarks(second, bookmarkPassphrase, 2);
  await syncBookmarks(first, bookmarkPassphrase, 2, true);
  const profile = await first.invoke('sync:readPrivateBookmarks', 'relay-e2e');
  assert.equal(profile.account, credentials.account);
  assert(profile.profile?.payload);
  assert(!Buffer.from(profile.profile.payload, 'base64').includes('只保存在书签里的标题'));
  await first.press('Escape');
  await first.click('button[aria-label="知识库书签"]');
  const panel = 'dialog[aria-label="知识库书签"]';
  const shelf = await first.text(panel);
  assert(shelf?.includes('来自第二设备的检索') && shelf.includes('只保存在书签里的标题'));
  await first.click(`${panel} button`, { text: '来自第二设备的检索' });
  await waitFor(() => first.call(() => document.querySelector('input[aria-label="搜索"]')?.value === 'file:研究记录'));
  await first.press('Escape');
  console.log('两个实际桌面应用通过账号中继合并并打开加密私人书签。');
}

try {
  mkdirSync(join(first, '资料'), { recursive: true });
  mkdirSync(second);
  mkdirSync(relayRoot);
  const binary = randomBytes(920_343);
  writeFileSync(join(first, document), initial);
  writeFileSync(join(first, attachment), binary);
  relay = await openRelay();
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const port = relay.address().port;
  const origin = `http://127.0.0.1:${port}`;
  clientA = await launchVault(first, 9335);
  clientB = await launchVault(second, 9336);

  let endpoint = origin;
  let tokenA = token;
  let tokenB = token;
  let managedConnection;
  const account = (client, command) => client.invoke('sync:requestHub', origin, command);
  if (managed) {
    const owner = await account(clientA, { action: 'register', ...credentials, invite: signupToken });
    const vault = await account(clientA, { action: 'createVault', session: owner.session, name: '网络同步验收库' });
    const secondSession = shared ? await account(clientB, { action: 'register', ...collaborator, invite: signupToken })
      : await account(clientB, { action: 'login', ...credentials });
    const listSecond = () => account(clientB, { action: 'listVaults', session: secondSession.session });
    if (shared) {
      assert.deepEqual(await listSecond(), []);
      await openAccountPanel(clientA, origin, credentials);
      await waitFor(() => clientA.exists(`${settings} select[aria-label="远程知识库"]`));
      await accountButton(clientA, '管理共享');
      await waitFor(() => clientA.exists(`${settings} input[aria-label="协作者账号"]`));
      await accountFields(clientA, { 协作者账号: collaborator.account });
      await accountButton(clientA, '发出邀请');
      await waitFor(async () => (await clientA.text(settings))?.includes(`${collaborator.account} · 等待接受`));
      assert.deepEqual(await listSecond(), []);
      await openAccountPanel(clientB, origin, collaborator);
      await accountButton(clientB, '共享邀请');
      const accept = `${settings} button[aria-label="接受邀请 ${vault.name}"]`;
      await waitFor(() => clientB.exists(accept));
      await clientB.click(accept);
      await waitFor(async () => (await clientB.text(settings))?.includes(`${vault.name} · ${credentials.account} 共享`));
    }
    assert.deepEqual(await listSecond(), [shared ? { ...vault, owner: credentials.account } : vault]);
    const grantA = await account(clientA, { action: 'createDevice', session: owner.session, vaultId: vault.id, name: '甲设备' });
    const grantB = await account(clientB, { action: 'createDevice', session: secondSession.session, vaultId: vault.id, name: '乙设备' });
    assert.notEqual(grantA.token, grantB.token);
    endpoint = `${origin}/vaults/${vault.id}`;
    tokenA = grantA.token;
    tokenB = grantB.token;
    managedConnection = { session: owner.session, vaultId: vault.id, deviceId: grantB.device.id };
  }
  const input = (client) => ({ endpoint, token: client === clientA ? tokenA : tokenB, passphrase });
  const connect = (client, options = input(client)) => client.invoke('sync:connectNetwork', options);
  const sync = (client) => client.invoke('sync:runNow');
  await assert.rejects(connect(clientA, { ...input(clientA), token: randomBytes(32).toString('hex') }));
  await connect(clientA);
  await assert.rejects(connect(clientB, { ...input(clientB), passphrase: '不同的口令' }));
  await connect(clientB);
  assert.equal(readFileSync(join(second, document), 'utf8'), initial);
  assert.deepEqual(readFileSync(join(second, attachment)), binary);
  await waitFor(async () => (await clientB.row('SELECT content FROM knowledge_items WHERE title = ?', [document]))?.content === initial);

  const status = JSON.stringify(await clientA.invoke('sync:getStatus'));
  assert.ok(status.includes(endpoint));
  assert.ok(!status.includes(tokenA) && !status.includes(tokenB) && !status.includes(passphrase));
  const remote = new HttpExchangeIO(endpoint, tokenA);
  const digest = createHash('sha256').update(binary).digest('hex');
  const cloud = await remote.open(`blobs/${digest}`);
  assert.equal(Buffer.from(await cloud.read(0, 4)).toString(), 'CRS1');
  assert.equal(cloud.size, binary.length + 32);
  await cloud.close();

  if (!managed) {
    const manifestPath = join(relayRoot, 'sync.json');
    const manifest = readFileSync(manifestPath);
    try {
      writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(manifest.toString()), encryption: null }));
      await assert.rejects(sync(clientA), /同步|中继/);
    } finally {
      writeFileSync(manifestPath, manifest);
    }
  }

  const separateNote = '并行整理.md';
  const separateBase = '# 资料\n\n来源待整理。\n\n总结待补充。\n';
  const separateA = separateBase.replace('来源待整理', '来源已核对');
  const separateB = separateBase.replace('总结待补充', '总结已更新');
  const separateResult = separateA.replace('总结待补充', '总结已更新');
  writeFileSync(join(first, separateNote), separateBase);
  await sync(clientA);
  await sync(clientB);
  writeFileSync(join(first, separateNote), separateA);
  writeFileSync(join(second, separateNote), separateB);
  await sync(clientA);
  assert.equal((await sync(clientB)).merged, 1);
  await sync(clientA);
  assert.equal(readFileSync(join(first, separateNote), 'utf8'), separateResult);
  assert.equal(readFileSync(join(second, separateNote), 'utf8'), separateResult);
  const mergedHash = createHash('sha256').update(separateResult).digest('hex');
  const encryptedMerge = await remote.open(`blobs/${mergedHash}`);
  assert.equal(Buffer.from(await encryptedMerge.read(0, 4)).toString(), 'CRS1');
  await encryptedMerge.close();

  const history = await clientB.invoke('sync:listHistory', { path: separateNote });
  const original = history.entries.at(-1);
  assert.equal(history.entries.length, 4, '新加入的设备应收到同一文件不同分支的历史');
  assert.equal(original.path, separateNote);
  const revision = await clientB.invoke('sync:previewHistory', original.id);
  assert.equal(revision.content.kind, 'text');
  assert.equal(revision.content.text, separateBase);
  writeFileSync(join(second, separateNote), '本机尚未同步的改动。\n');
  await assert.rejects(clientB.invoke('sync:restoreHistory', revision.ticket), /文件已变化|同步当前改动/u);
  assert.equal(readFileSync(join(second, separateNote), 'utf8'), '本机尚未同步的改动。\n');
  await sync(clientB);
  const confirmed = await clientB.invoke('sync:previewHistory', original.id);
  await clientB.invoke('sync:restoreHistory', confirmed.ticket);
  assert.equal(readFileSync(join(second, separateNote), 'utf8'), separateBase);
  await sync(clientB);
  await sync(clientA);
  assert.equal(readFileSync(join(first, separateNote), 'utf8'), separateBase);
  assert.equal((await clientA.invoke('sync:listHistory', { path: separateNote })).entries.length, 6);

  writeFileSync(join(first, document), '甲的新内容。\n');
  writeFileSync(join(second, document), '乙离线修改。\n');
  await sync(clientA);
  await sync(clientB);
  await sync(clientA);
  await sync(clientB);
  assert.equal(readFileSync(join(first, document), 'utf8'), readFileSync(join(second, document), 'utf8'));
  const copies = readdirSync(first).filter((name) => name.includes('冲突副本'));
  assert.equal(copies.length, 1);
  assert.deepEqual(readFileSync(join(first, copies[0])), readFileSync(join(second, copies[0])));

  await closeRelay(relay);
  relay = await openRelay();
  relay.listen(port, '127.0.0.1');
  await once(relay, 'listening');
  rmSync(join(first, attachment));
  await sync(clientA);
  await sync(clientB);
  assert.ok(!existsSync(join(second, attachment)));
  const archived = readdirSync(join(second, '.trash')).find((name) => name.endsWith('-原始记录.pdf'));
  assert.ok(archived);
  assert.deepEqual(readFileSync(join(second, '.trash', archived)), binary);
  const removals = await clientB.invoke('sync:listHistory', { deleted: true, search: '原始记录' });
  assert.deepEqual(removals.entries.map(({ path }) => path), [attachment]);
  const attachmentHistory = await clientB.invoke('sync:listHistory', { path: attachment });
  const attachmentPreview = await clientB.invoke('sync:previewHistory', attachmentHistory.entries.find(({ deleted }) => !deleted).id);
  assert.equal(attachmentPreview.content.kind, 'file');
  await clientB.invoke('sync:restoreHistory', attachmentPreview.ticket);
  assert.deepEqual(readFileSync(join(second, attachment)), binary);
  await sync(clientB);
  await sync(clientA);
  assert.deepEqual(readFileSync(join(first, attachment)), binary);
  if (shared) {
    await accountButton(clientA, '管理共享');
    const joined = `${collaborator.account} · 已加入`;
    await waitFor(async () => (await clientA.text(settings))?.includes(joined));
    await accountButton(clientA, '移除成员');
    await accountButton(clientA, '确认移除成员');
    await waitFor(async () => !(await clientA.text(settings))?.includes(joined));
    await assert.rejects(sync(clientB), /网络同步|访问令牌/u);
    await sync(clientA);
    assert.equal(readFileSync(join(second, document), 'utf8'), readFileSync(join(first, document), 'utf8'));
    console.log('两套桌面应用已验证跨账号邀请、接受、加密同步、中继重启与移除成员。');
  } else if (managedConnection) {
    await checkPrivateBookmarks(clientA, clientB);
    await account(clientA, { action: 'revokeDevice', ...managedConnection });
    await assert.rejects(sync(clientB), /网络同步|访问令牌/u);
    await sync(clientA);
    console.log('账号同步已验证真实桌面账号管理、跨设备连接与重启后单设备撤销。');
  }
  console.log('网络同步已验证两套 Electron 应用、加密附件、Markdown 合并及冲突副本、中继重启和跨设备历史恢复。');
} finally {
  await Promise.allSettled([clientA?.close(), clientB?.close()]);
  if (relay?.listening) await closeRelay(relay);
  rmSync(root, { recursive: true, force: true });
}
