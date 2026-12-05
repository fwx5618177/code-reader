import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncHubClient } from '@code-reader/vault-sync/hub';
import { openUserPreferences } from '@code-reader/vault-sync/preferences';
import { createSyncHub } from '../../sync-relay/hub.mjs';
import { CTRL, META, SHIFT, launch, reloadWithData, waitFor } from './cdp.mjs';

const work = mkdtempSync(join(tmpdir(), 'code-reader-e2e-automatic-profile-'));
const root = join(work, 'account-hub');
const signupToken = randomBytes(32).toString('base64url');
const account = 'automatic-profile-e2e';
const password = 'only synthetic account password';
const passphrase = 'only synthetic profile encryption key';
const settings = '[class*=settingsPanelOverlay]';
const status = '[aria-label="自动偏好同步状态"]';
const shortcut = '[aria-label="快捷键 全局搜索"]';
const pluginShortcut = '[aria-label="快捷键 写作助手：设置字数目标"]';
const pluginGoal = 'input[placeholder="例如 2000"]';
const pluginScope = 'plugin:builtin:writing-tools:set-goal';
const speed = 'plugin:builtin:writing-tools:shared:readingSpeed';
const date = 'plugin:builtin:writing-tools:shared:dateFormat';
const search = '[class*=searchPanel] input[aria-label="搜索"]';
const mod = process.platform === 'darwin' ? META : CTRL;
let a, b, server, port;

async function serverStart() {
  server = await createSyncHub({ root, signupToken });
  server.listen(port ?? 0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
}

async function serverStop() {
  if (!server?.listening) return;
  server.close();
  await once(server, 'close');
  await server.disposed;
}

function launchVault(name, debugPort) {
  const folderPath = join(work, name);
  mkdirSync(folderPath);
  return launch({ debugPort, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({ version: 1, currentId: 'profile-e2e',
      workspaces: [{ id: 'profile-e2e', name, color: 'accent', folderPath, createdAt: now, lastOpenedAt: now }] }));
  } });
}

const button = (client, text) => waitFor(() => client.call((selector, label) => {
  const entry = [...document.querySelectorAll(`${selector} button`)].find((candidate) => candidate.textContent.trim() === label);
  if (!entry || entry.disabled) return false;
  entry.click();
  return true;
}, settings, text), { message: `按钮可用 ${text}` });
const sees = (client, scope, text) => waitFor(async () => (await client.text(scope))?.includes(text), { message: text });
const online = (client) => client.call(() => window.dispatchEvent(new Event('online')));
const appearance = (client) => client.call(() => JSON.parse(localStorage.getItem('app-theme-config')));

async function settingsOpen(client) {
  if (await client.exists(settings)) return;
  await waitFor(() => client.exists('button[aria-label="设置"]'));
  await client.click('button[aria-label="设置"]');
  await waitFor(() => client.exists(settings));
}

async function authorize(client, origin) {
  await settingsOpen(client);
  await button(client, '同步');
  if (!await client.exists(`${settings} input[aria-label="同步账号服务地址"]`)) {
    await sees(client, settings, '账号同步…');
    await button(client, '账号同步…');
  }
  const enter = (fields) => client.call((scope, values) => {
    for (const [key, value] of Object.entries(values)) {
      const input = document.querySelector(`${scope} input[aria-label="${key}"]`);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }, settings, fields);
  await enter({ 同步账号服务地址: origin, 同步账号: account, 账号密码: password });
  await button(client, '登录');
  await sees(client, settings, `已登录 ${account}`);
  await button(client, '个人偏好同步');
  await enter({ 偏好加密口令: passphrase });
  await button(client, '读取远端偏好');
}

async function selectScope(client, label) {
  await waitFor(() => client.call((expected) => {
    const option = [...document.querySelectorAll('[aria-label="偏好同步范围"] label')]
      .find((candidate) => candidate.textContent.trim() === expected);
    const input = option?.querySelector('input');
    if (!input || input.disabled) return false;
    if (!input.checked) input.click();
    return true;
  }, label), { message: `选择同步范围 ${label}` });
}

async function enable(client, origin, label = '开启自动偏好同步', extra = false) {
  await authorize(client, origin);
  if (extra) {
    await selectScope(client, '桌面快捷键');
    await selectScope(client, '插件配置');
  }
  await sees(client, settings, label);
  await button(client, label);
  await sees(client, status, '上次同步');
  const privateData = await client.invoke('get-data-path');
  const bytes = readFileSync(join(privateData, 'config', 'automatic-preference-credentials.json'), 'utf8');
  assert.ok(!bytes.includes(passphrase) && !bytes.includes(password));
  assert.ok(!JSON.stringify(await client.call(() => ({ ...localStorage }))).includes(passphrase));
  // 管理账号登出后，偏好同步使用自己的凭据继续工作。
  await button(client, '退出账号');
  await waitFor(() => client.exists(`${settings} input[aria-label="同步账号服务地址"]`));
}

async function enableWritingTools(client) {
  await settingsOpen(client);
  await button(client, '插件');
  const toggle = `${settings} input[aria-label="启用 写作助手"]`;
  await waitFor(() => client.exists(toggle));
  await client.click(toggle);
  await waitFor(() => client.exists('#permission-dialog-title'));
  await client.click('[aria-labelledby="permission-dialog-title"] button', { text: '允许并启用' });
  await waitFor(async () => !await client.exists('#permission-dialog-title'));
}

async function recordShortcut(client, selector, action, letter) {
  await waitFor(() => client.exists(selector));
  await client.click(`${selector} button`, { text: action });
  await waitFor(() => client.exists(`${selector} [data-shortcut-recorder]`));
  await client.press(letter, { modifiers: mod | SHIFT });
  await waitFor(async () => !await client.exists(`${selector} [data-shortcut-recorder]`));
}

async function readPluginConfiguration(client) {
  const directory = await client.invoke('get-data-path');
  return JSON.parse(readFileSync(join(directory, 'settings.json'), 'utf8')).plugins['writing-tools']?.configuration ?? {};
}

async function setPluginConfiguration(client, name, value) {
  await button(client, '插件');
  const selector = `${settings} [id="plugin-config-写作助手-${name}"]`;
  await waitFor(() => client.exists(selector));
  const number = await client.call((query, value) => {
    const field = document.querySelector(query);
    const isSelect = field instanceof HTMLSelectElement;
    const prototype = isSelect ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    field.focus();
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, String(value));
    field.dispatchEvent(new Event(isSelect ? 'change' : 'input', { bubbles: true }));
    return !isSelect;
  }, selector, value);
  if (number) await client.press('Enter');
  await waitFor(async () => (await readPluginConfiguration(client))[name] === value, { message: `保存插件配置 ${name}` });
}

try {
  await serverStart();
  const origin = `http://127.0.0.1:${port}`;
  const hub = new SyncHubClient(origin);
  const owner = await hub.register({ account, password, invite: signupToken });
  const remote = async () => {
    const profile = await hub.readPreferences(owner.session);
    return profile ? openUserPreferences(account, passphrase, profile.payload) : null;
  };
  a = await launchVault('偏好甲', 9345);
  b = await launchVault('偏好乙', 9346);
  await enable(a, origin);
  await enable(b, origin, '开启自动偏好同步', true);
  await authorize(a, origin);
  await selectScope(a, '桌面快捷键');
  await selectScope(a, '插件配置');
  await button(a, '更新自动同步范围');
  await sees(a, settings, '已更新本机自动同步范围');
  await button(a, '退出账号');
  await enableWritingTools(a);
  await serverStop();
  await setPluginConfiguration(a, 'readingSpeed', 500);
  await setPluginConfiguration(b, 'dateFormat', 'chinese');
  await button(a, '快捷键');
  await recordShortcut(a, shortcut, '更改', 'g');
  await recordShortcut(a, pluginShortcut, '添加', 'u');
  await recordShortcut(a, pluginShortcut, '添加', 'l');
  await button(a, '外观');
  await button(a, '深色');
  await button(b, '外观');
  await b.click(`${settings} button[title="玫瑰"]`);
  await waitFor(async () => (await appearance(a)).mode === 'dark' && (await appearance(b)).accentColorId === 'rose');
  await serverStart();
  await online(a);
  await waitFor(async () => {
    const data = await remote();
    const bindings = data?.shortcuts?.[pluginScope];
    return data?.appearance?.mode === 'dark' && data.shortcuts?.search === 'Mod+Shift+G' &&
      data.pluginConfiguration?.[speed] === 500 && Array.isArray(bindings) && bindings.join('|') === 'Mod+Shift+U|Mod+Shift+L';
  });
  await online(b);
  await waitFor(async () => {
    const data = await remote();
    return data?.appearance?.accent === '#f43f5e' && data.pluginConfiguration?.[date] === 'chinese';
  });
  await online(a);
  await waitFor(async () => (await appearance(a)).accentColorId === 'rose' && (await appearance(b)).mode === 'dark');
  await waitFor(async () => (await readPluginConfiguration(a)).dateFormat === 'chinese' &&
    (await readPluginConfiguration(b)).readingSpeed === 500, { message: '分别修改的插件配置合并到两端' });
  await b.click(`${settings} [class*=closeBtn]`);
  await b.press('p', { modifiers: mod });
  assert.equal(await b.exists(search), false, '远端配置应停用搜索的原快捷键');
  await b.press('g', { modifiers: mod | SHIFT });
  await waitFor(() => b.exists(search), { message: '接收设置后应能用新快捷键打开搜索' });
  await b.press('Escape');
  await b.press('u', { modifiers: mod | SHIFT });
  assert.equal(await b.exists(pluginGoal), false, '接收快捷键不应自动启用插件');
  await enableWritingTools(b);
  await b.click(`${settings} [class*=closeBtn]`);
  for (const letter of ['u', 'l']) {
    await b.press(letter, { modifiers: mod | SHIFT });
    await waitFor(() => b.exists(pluginGoal), { message: '目标设备授权后应能用已同步的组合执行插件命令' });
    await b.call((selector) => document.querySelector(selector).focus(), pluginGoal);
    await b.press('Escape');
    await waitFor(async () => !await b.exists(pluginGoal));
  }
  await settingsOpen(b);
  await button(b, '外观');

  await serverStop();
  await setPluginConfiguration(a, 'readingSpeed', 600);
  await setPluginConfiguration(b, 'readingSpeed', 700);
  await button(a, '外观');
  await button(b, '外观');
  await button(a, '浅色');
  await button(b, '跟随系统');
  await waitFor(async () => (await appearance(a)).mode === 'light' && (await appearance(b)).mode === 'system');
  await serverStart();
  await online(a);
  await waitFor(async () => {
    const data = await remote();
    return data?.appearance?.mode === 'light' && data.pluginConfiguration?.[speed] === 600;
  });
  await online(b);
  await button(b, '同步');
  await sees(b, status, '两端都修改了主题模式');
  await sees(b, status, '插件「writing-tools」的配置「readingSpeed」');
  assert.equal((await appearance(b)).mode, 'system');
  await button(b, '保留本机冲突项');
  await waitFor(async () => {
    const data = await remote();
    return data?.appearance?.mode === 'system' && data.pluginConfiguration?.[speed] === 700;
  });
  await reloadWithData(a);
  await online(a);
  await waitFor(async () => (await appearance(a)).mode === 'system');
  await waitFor(async () => (await readPluginConfiguration(a)).readingSpeed === 700);

  await serverStop();
  const expiredAt = Date.now() - 1000;
  const expiredId = await a.call((expiresAt) => {
    const key = 'code-reader:automatic-preferences';
    const saved = JSON.parse(localStorage.getItem(key));
    saved.binding.expiresAt = expiresAt;
    localStorage.setItem(key, JSON.stringify(saved));
    return saved.binding.deviceId;
  }, expiredAt);
  const ledgerFile = join(root, '.hub-accounts.json');
  const ledger = JSON.parse(readFileSync(ledgerFile, 'utf8'));
  ledger.accounts.find((entry) => entry.account === account).preferenceDevices.find((device) => device.id === expiredId).expiresAt = expiredAt;
  writeFileSync(ledgerFile, JSON.stringify(ledger));
  await reloadWithData(a);
  await settingsOpen(a);
  await button(a, '外观');
  await button(a, '深色');
  await waitFor(async () => (await appearance(a)).mode === 'dark');
  await serverStart();
  await online(a);
  await button(a, '同步');
  await sees(a, status, '自动偏好同步授权已过期');
  await enable(a, origin, '重新授权自动偏好同步');
  await waitFor(async () => (await remote())?.appearance?.mode === 'dark', { message: '续期后应上传离线修改' });

  await button(b, '插件');
  const reset = `${settings} button[aria-label="将 readingSpeed 恢复默认值"]`;
  await waitFor(() => b.exists(reset));
  await b.click(reset);
  await waitFor(async () => (await readPluginConfiguration(b)).readingSpeed === undefined);
  await online(b);
  await waitFor(async () => (await remote())?.pluginConfiguration?.[speed] === null);
  await online(a);
  await waitFor(async () => (await readPluginConfiguration(a)).readingSpeed === undefined);
  await button(b, '同步');

  const stoppedId = await b.call(() => JSON.parse(localStorage.getItem('code-reader:automatic-preferences')).binding.deviceId);
  await button(b, '停止自动偏好同步');
  await waitFor(async () => !await b.exists(status));
  await waitFor(() => !JSON.parse(readFileSync(ledgerFile, 'utf8')).accounts.find((entry) => entry.account === account)
    .preferenceDevices.some((device) => device.id === stoppedId), { message: '停止后中继应撤销该设备令牌' });
  console.log('两套真实桌面应用已验证插件配置的离线合并、冲突选择、恢复默认，以及快捷键与本机授权、续期和撤销。');
} catch (error) {
  for (const app of [a, b]) {
    if (app) console.error(await app.text(status).catch(() => null));
  }
  throw error;
} finally {
  await Promise.allSettled([a?.close(), b?.close()]);
  await serverStop();
  rmSync(work, { force: true, recursive: true });
}
