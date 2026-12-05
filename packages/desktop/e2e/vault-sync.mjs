import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, waitFor } from './cdp.mjs';
import { makeWav } from './vault-assets.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'code-reader-e2e-vault-sync-')));
const aRoot = join(root, '甲');
const bRoot = join(root, '乙');
const cRoot = join(root, '同一安装的另一个原目录');
const exchange = join(root, '共享同步');
const name = '原目录笔记.md';
const sound = '资料/录音.wav';
const initial = '\uFEFF# 原目录笔记\r\n\r\n![[资料/录音.wav]]\r\n';
const passphrase = '仅用于端到端测试';
let a, b;

function launchVault(source, debugPort, alternate) {
  return launch({ debugPort, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    const entry = (id, folderPath) => ({ id, name: id, color: 'accent', folderPath, createdAt: now, lastOpenedAt: now });
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: 'vault-e2e',
      workspaces: [entry('vault-e2e', source), ...(alternate ? [entry('another-vault-e2e', alternate)] : [])],
    }));
  } });
}

const sync = (app) => app.invoke('sync:runNow');
const connect = (app, folder = exchange) => app.invoke('sync:connect', { folder, passphrase });
const read = (source, path) => readFileSync(join(source, path));

try {
  mkdirSync(join(aRoot, '资料'), { recursive: true });
  mkdirSync(bRoot);
  mkdirSync(cRoot);
  mkdirSync(exchange);
  const bytes = makeWav();
  const audioHash = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(aRoot, sound), bytes);
  writeFileSync(join(aRoot, name), initial);
  writeFileSync(join(aRoot, '资料.base'), 'views:\n  - type: table\n    name: 清单\n');
  writeFileSync(join(aRoot, '资料.canvas'), '{"nodes":[],"edges":[]}\n');
  writeFileSync(join(aRoot, '占用.md'), '待接收的文件。\n');
  mkdirSync(join(bRoot, '占用.md'));
  a = await launchVault(aRoot, 9333, cRoot);
  const settingsButton = 'button[aria-label="设置"]';
  await waitFor(() => a.call((selector) => document.querySelector(selector)?.checkVisibility(), settingsButton));
  await a.click(settingsButton);
  await waitFor(() => a.call(() => [...document.querySelectorAll('button')].some((button) =>
    button.textContent.trim() === '同步' && button.checkVisibility())));
  await a.click('button', { text: '同步' });
  await waitFor(() => a.call(() => [...document.querySelectorAll('button')].some((button) =>
    button.textContent.trim() === '选择同步文件夹…' && button.checkVisibility())));
  await a.press('Escape');
  await assert.rejects(connect(a, aRoot), /独立|重叠|包含/);
  assert.equal(existsSync(join(aRoot, 'sync.json')), false);
  await connect(a);
  b = await launchVault(bRoot, 9334);

  const blob = join(exchange, 'blobs', audioHash);
  renameSync(blob, `${blob}.等待`);
  const delayed = await connect(b);
  assert.ok(delayed.deferred > 0, '共享文件尚未传完时应等待重试');
  assert.equal(existsSync(join(bRoot, sound)), false);
  renameSync(`${blob}.等待`, blob);
  const first = await sync(b);
  assert.deepEqual(first.blockedPaths, ['占用.md']);
  assert.equal(read(bRoot, name).toString(), initial);
  assert.deepEqual(read(bRoot, sound), bytes);
  for (const file of ['资料.base', '资料.canvas']) assert.deepEqual(read(bRoot, file), read(aRoot, file));
  await waitFor(async () => (await b.row('SELECT content FROM knowledge_items WHERE title = ?', [name]))?.content === initial);
  assert.equal(readFileSync(blob).includes(bytes), false);
  renameSync(join(bRoot, '占用.md'), join(bRoot, '保留的本地文件夹'));
  await sync(b);
  assert.deepEqual(read(bRoot, '占用.md'), read(aRoot, '占用.md'));

  const updatedBytes = Buffer.concat([bytes, Buffer.from([19, 21, 32])]);
  const updatedHash = createHash('sha256').update(updatedBytes).digest('hex');
  writeFileSync(join(aRoot, sound), updatedBytes);
  writeFileSync(join(aRoot, '新文件.md'), '其他文件可以继续同步。\n');
  await sync(a);
  const updatedBlob = join(exchange, 'blobs', updatedHash);
  writeFileSync(updatedBlob, readFileSync(updatedBlob).subarray(0, 50));
  assert.ok((await sync(b)).deferred > 0);
  assert.deepEqual(read(bRoot, sound), bytes);
  assert.deepEqual(read(bRoot, '新文件.md'), read(aRoot, '新文件.md'));
  await sync(a);
  await sync(b);
  assert.deepEqual(read(bRoot, sound), updatedBytes);

  const mergeNote = '离线分段编辑.md';
  const mergeBase = '\uFEFF# 项目记录\r\n\r\n预算待核对\r\n\r\n进度待更新';
  const mergeLeft = mergeBase.replace('预算待核对', '预算已核对');
  const mergeRight = mergeBase.replace('进度待更新', '进度已更新');
  const mergeRevised = mergeLeft.replace('预算已核对', '预算已核对并归档');
  const mergedNote = mergeRevised.replace('进度待更新', '进度已更新');
  writeFileSync(join(aRoot, mergeNote), mergeBase);
  await sync(a);
  await sync(b);
  writeFileSync(join(aRoot, mergeNote), mergeLeft);
  await sync(a);
  writeFileSync(join(aRoot, mergeNote), mergeRevised);
  await sync(a);
  writeFileSync(join(bRoot, mergeNote), mergeRight);
  const merge = await sync(b);
  assert.deepEqual(read(bRoot, mergeNote), Buffer.from(mergedNote), '同一 Markdown 的两处离线修改应自动合并');
  assert.equal(merge.merged, 1);
  assert.equal(merge.conflicts, 0);
  await sync(a);
  assert.deepEqual(read(aRoot, mergeNote), read(bRoot, mergeNote));
  assert.equal((await sync(b)).exported, 0, '不应将已合并内容再当作本地编辑上传');
  await b.click(settingsButton);
  await b.click('button', { text: '同步' });
  await waitFor(() => b.call(() => [...document.querySelectorAll('button')]
    .some((button) => button.textContent.trim() === '同步历史' && button.checkVisibility())));
  await b.click('button', { text: '同步历史' });
  const historyRegion = 'section[aria-label="同步历史"]';
  await waitFor(() => b.call((region, title) => [...document.querySelectorAll(`${region} li button`)]
    .some((button) => button.textContent.includes(title)), historyRegion, mergeNote));
  await b.click(`${historyRegion} li button strong`, { text: mergeNote });
  await waitFor(() => b.call((region, snippet) => document.querySelector(`${region} pre`)?.textContent.includes(snippet),
    historyRegion, '预算已核对并归档'));
  await b.press('Escape');

  writeFileSync(join(aRoot, name), '设备甲的改稿\n');
  writeFileSync(join(bRoot, name), '设备乙的改稿\n');
  await sync(a);
  await sync(b);
  await sync(a);
  await sync(b);
  assert.deepEqual(read(aRoot, name), read(bRoot, name));
  const copies = readdirSync(aRoot).filter((file) => file.includes('冲突副本'));
  assert.equal(copies.length, 1);
  assert.deepEqual(read(aRoot, copies[0]), read(bRoot, copies[0]));
  assert.deepEqual(new Set([read(aRoot, name).toString(), read(aRoot, copies[0]).toString()]),
    new Set(['设备甲的改稿\n', '设备乙的改稿\n']));
  assert.equal((await sync(a)).exported, 0, '无变化时不反复发布');

  rmSync(join(aRoot, copies[0]));
  await sync(a);
  await sync(b);
  assert.equal(existsSync(join(bRoot, copies[0])), false);

  writeFileSync(join(aRoot, name), '设备甲的改稿\n');
  writeFileSync(join(bRoot, name), '设备乙的再版\n');
  await sync(a);
  await sync(b);
  await sync(a);
  const repeated = readdirSync(aRoot).filter((file) => file.includes('冲突副本'));
  assert.equal(repeated.length, 1);
  assert.notEqual(repeated[0], copies[0]);
  assert.equal(read(aRoot, repeated[0]).toString(), '设备甲的改稿\n');

  renameSync(join(aRoot, name), join(aRoot, '移动后的笔记.md'));
  await sync(a);
  await sync(b);
  assert.equal(existsSync(join(bRoot, name)), false);
  assert.deepEqual(read(bRoot, '移动后的笔记.md'), read(aRoot, '移动后的笔记.md'));
  assert.ok(readdirSync(join(bRoot, '.trash')).some((name) => name.endsWith('原目录笔记.md')));

  writeFileSync(join(aRoot, 'Case.md'), '文件名大小写。\n');
  await sync(a);
  await sync(b);
  renameSync(join(aRoot, 'Case.md'), join(aRoot, 'case.md'));
  await sync(a);
  await sync(b);
  assert.ok(readdirSync(bRoot).includes('case.md'));
  assert.ok(!readdirSync(bRoot).includes('Case.md'));

  const firstIdentity = (await a.invoke('sync:getStatus')).deviceId;
  await a.invoke('workspace:switch', 'another-vault-e2e');
  await waitFor(async () => (await a.invoke('workspace:getCurrent')).id === 'another-vault-e2e');
  const thirdIdentity = (await a.invoke('sync:getStatus')).deviceId;
  assert.notEqual(thirdIdentity, firstIdentity);
  await connect(a);
  assert.deepEqual(read(cRoot, '移动后的笔记.md'), read(bRoot, '移动后的笔记.md'));
  await sync(b);
  assert.ok(existsSync(join(bRoot, '移动后的笔记.md')));

  const delayedNote = '乱序分支.md';
  const losingDraft = '甲与第三份工作区独立写下的相同正文。\n';
  const winningDraft = '乙稍后写下的另一份正文。\n';
  writeFileSync(join(bRoot, delayedNote), '共同原稿。\n');
  await sync(b);
  await sync(a);
  await a.invoke('workspace:switch', 'vault-e2e');
  await connect(a);

  writeFileSync(join(aRoot, delayedNote), losingDraft);
  writeFileSync(join(cRoot, delayedNote), losingDraft);
  await sync(a);
  await a.invoke('workspace:switch', 'another-vault-e2e');
  assert.equal((await connect(a)).exported, 1);
  const thirdChanges = join(exchange, 'devices', thirdIdentity, 'changes');
  const lateBatch = join(thirdChanges, readdirSync(thirdChanges).filter((file) => file.endsWith('.json')).sort().at(-1));
  const lateVersion = await a.row('SELECT clock FROM vault_sync_events WHERE path = ? AND device_id = ?', [delayedNote, thirdIdentity]);
  assert.ok(lateVersion, '第三份工作区已发布独立版本');
  // 暂存真实加密变更集，让乙先收到甲的版本，再收到同内容的第三个版本。
  renameSync(lateBatch, `${lateBatch}.等待`);
  await waitFor(() => Date.now() > lateVersion.clock);

  writeFileSync(join(bRoot, delayedNote), winningDraft);
  await sync(b);
  const delayedCopies = () => readdirSync(bRoot).filter((file) => file.startsWith('乱序分支（冲突副本 '));
  const beforeLate = delayedCopies();
  assert.equal(beforeLate.length, 1);
  assert.equal(read(bRoot, delayedNote).toString(), winningDraft);
  assert.equal(read(bRoot, beforeLate[0]).toString(), losingDraft);

  renameSync(`${lateBatch}.等待`, lateBatch);
  const afterLate = await sync(b);
  assert.equal(afterLate.deferred, 0, '迟到的变更已被接收');
  assert.deepEqual(delayedCopies(), beforeLate, '迟到的分支内容相同时只保留原有冲突副本');
  assert.equal(read(bRoot, delayedNote).toString(), winningDraft);
  assert.equal(read(bRoot, beforeLate[0]).toString(), losingDraft);

  const manifestPath = join(exchange, 'sync.json');
  const encryptedManifest = readFileSync(manifestPath);
  const plainManifest = { ...JSON.parse(encryptedManifest.toString()), encryption: null };
  const protectedNote = '加密保护.md';
  const protectedBytes = Buffer.from('清单恢复前不得发布的原稿。\n');
  const protectedBlob = join(exchange, 'blobs', createHash('sha256').update(protectedBytes).digest('hex'));
  const bIdentity = (await b.invoke('sync:getStatus')).deviceId;
  const bChanges = join(exchange, 'devices', bIdentity, 'changes');
  const beforeDowngrade = readdirSync(bChanges).sort();
  writeFileSync(join(bRoot, protectedNote), protectedBytes);
  try {
    writeFileSync(manifestPath, JSON.stringify(plainManifest));
    await assert.rejects(sync(b), /加密/);
    assert.deepEqual(readdirSync(bChanges).sort(), beforeDowngrade);
    assert.equal(existsSync(protectedBlob), false);
    assert.deepEqual(read(bRoot, protectedNote), protectedBytes);
  } finally {
    writeFileSync(manifestPath, encryptedManifest);
  }
  await sync(b);
  assert.equal(readFileSync(protectedBlob).includes(protectedBytes), false);
  await sync(a);
  assert.deepEqual(read(cRoot, protectedNote), protectedBytes);
  console.log('文件夹同步：加密传输、附件恢复、路径占用、Markdown 合并、应用内同步历史、乱序冲突副本和大小写改名通过。');
} finally {
  await Promise.all([a?.close(), b?.close()]);
  rmSync(root, { force: true, recursive: true });
}
