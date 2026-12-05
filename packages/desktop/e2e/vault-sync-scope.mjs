import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSyncRelay } from '../../sync-relay/server.mjs';
import { launch, waitFor } from './cdp.mjs';

const settings = '[class*=settingsPanelOverlay]';
const root = mkdtempSync(join(tmpdir(), 'code-reader-e2e-scope-'));
const left = join(root, '完整工作区');
const right = join(root, '选择同步工作区');
const relayRoot = join(root, '中继');
const sharedFolder = process.argv.includes('--folder');
let relay, a, b;

function launchVault(folderPath, debugPort) {
  return launch({ debugPort, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: 'scope-e2e', workspaces: [{ id: 'scope-e2e', name: '同步范围验收', color: 'accent', folderPath,
        createdAt: now, lastOpenedAt: now }],
    }));
  } });
}

async function openScope(client) {
  const gear = 'button[aria-label="设置"]';
  await waitFor(() => client.exists(gear));
  await client.click(gear);
  await waitFor(() => client.exists(settings));
  await client.click(`${settings} button`, { text: '同步' });
  await waitFor(() => client.call((sel) => Array.from(document.querySelectorAll(`${sel} button`))
    .some((button) => button.textContent.trim() === '同步范围'), settings));
  await client.click(`${settings} button`, { text: '同步范围' });
}

async function setScope(client, folders, includePdf, includeImages) {
  await client.call((sel, folders, includePdf, includeImages) => {
    const field = document.querySelector(`${sel} textarea[aria-label="排除的目录"]`);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, folders);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    const pdf = document.querySelector(`${sel} input[aria-label="同步PDF"]`);
    if (pdf.checked !== includePdf) pdf.click();
    const images = document.querySelector(`${sel} input[aria-label="同步图片"]`);
    if (images.checked !== includeImages) images.click();
  }, settings, folders, includePdf, includeImages);
  await client.click(`${settings} button`, { text: '保存同步范围' });
  await waitFor(async () => {
    const scope = (await client.invoke('sync:getStatus')).scope;
    return scope?.excludedFolders.join('\n') === folders && scope.excludedAttachments.includes('pdf') !== includePdf &&
      scope.excludedAttachments.includes('image') !== includeImages;
  });
}

try {
  mkdirSync(join(left, '原件'), { recursive: true });
  mkdirSync(join(right, '仅本机'), { recursive: true });
  mkdirSync(relayRoot);
  const pdf = randomBytes(65_359);
  const image = randomBytes(8_103);
  writeFileSync(join(left, '索引.md'), '# 索引\n');
  writeFileSync(join(left, '原件', '已同步.md'), '初始正文\n');
  writeFileSync(join(left, '资料.PDF'), pdf);
  writeFileSync(join(left, '旧插图.png'), image);
  writeFileSync(join(right, '仅本机', '草稿.md'), '手机草稿\n');
  const token = randomBytes(32).toString('hex');
  const passphrase = '选择同步验收口令';
  if (!sharedFolder) {
    relay = createSyncRelay({ root: relayRoot, token });
    relay.listen(0, '127.0.0.1');
    await once(relay, 'listening');
  }
  const connect = (client) => relay
    ? client.invoke('sync:connectNetwork', { endpoint: `http://127.0.0.1:${relay.address().port}`, token, passphrase })
    : client.invoke('sync:connect', { folder: relayRoot, passphrase });
  a = await launchVault(left, 9341);
  b = await launchVault(right, 9342);
  await openScope(b);
  await setScope(b, '仅本机', false, true);
  await connect(a);
  await connect(b);
  assert.equal(readFileSync(join(right, '原件', '已同步.md'), 'utf8'), '初始正文\n');
  assert.equal(readFileSync(join(right, '索引.md'), 'utf8'), '# 索引\n');
  assert.equal(existsSync(join(right, '资料.PDF')), false);
  assert.deepEqual(readFileSync(join(right, '旧插图.png')), image);
  assert.equal(existsSync(join(left, '仅本机')), false);

  await setScope(b, '原件\n仅本机', false, false);
  writeFileSync(join(right, '原件', '已同步.md'), '本机离线修改\n');
  writeFileSync(join(left, '原件', '已同步.md'), '远端更新\n');
  writeFileSync(join(left, '索引.md'), '# 索引已更新\n');
  rmSync(join(left, '旧插图.png'));
  await a.invoke('sync:runNow');
  await b.invoke('sync:runNow');
  assert.equal(readFileSync(join(right, '索引.md'), 'utf8'), '# 索引已更新\n');
  assert.equal(readFileSync(join(right, '原件', '已同步.md'), 'utf8'), '本机离线修改\n');
  assert.equal(readFileSync(join(left, '原件', '已同步.md'), 'utf8'), '远端更新\n');
  assert.deepEqual(readFileSync(join(right, '旧插图.png')), image);

  await setScope(b, '仅本机', true, true);
  await b.invoke('sync:runNow');
  await a.invoke('sync:runNow');
  assert.deepEqual(readFileSync(join(right, '资料.PDF')), pdf);
  assert.equal(existsSync(join(right, '旧插图.png')), false);
  assert.deepEqual(readFileSync(join(right, '.trash', readdirSync(join(right, '.trash')).find((name) => name.endsWith('-旧插图.png')))), image);
  const folder = join(right, '原件');
  const conflict = readdirSync(folder).find((name) => name.includes('冲突副本'));
  assert.ok(conflict);
  assert.deepEqual(new Set([readFileSync(join(folder, '已同步.md'), 'utf8'), readFileSync(join(folder, conflict), 'utf8')]),
    new Set(['本机离线修改\n', '远端更新\n']));
  assert.equal(readFileSync(join(right, '仅本机', '草稿.md'), 'utf8'), '手机草稿\n');
  console.log(`${sharedFolder ? '共享文件夹' : '加密网络中继'}已验证目录和附件筛选、排除期间保留原件与重新纳入后回收和冲突副本。`);
} finally {
  await Promise.allSettled([a?.close(), b?.close()]);
  if (relay?.listening) {
    relay.close();
    await once(relay, 'close');
    await relay.disposed;
  }
  rmSync(root, { recursive: true, force: true });
}
