import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import JSZip from 'jszip';
import { openUserPreferences } from '@code-reader/vault-sync/preferences';
import { createSyncHub } from '../../sync-relay/hub.mjs';
import { launch, reloadWithData, waitFor } from './cdp.mjs';

const root = mkdtempSync(join(tmpdir(), 'code-reader-e2e-preferences-'));
const signup = randomBytes(32).toString('base64url');
const account = 'local-profile-e2e';
const password = '用于账号偏好验收的登录密码';
const passphrase = '个人偏好档案独立加密口令';
const settings = '[class*=settingsPanelOverlay]';
const section = `${settings} [aria-label="个人偏好同步"]`;
const catalogId = 'code-reader-note-templates';
const marketId = 'portable-demo';
const marketVersion = '1.0.0';
const speedId = 'plugin:builtin:writing-tools:shared:readingSpeed';
let server, market, source, destination;

function launchVault(name, port, installed = false) {
  const folderPath = join(root, name);
  mkdirSync(folderPath);
  return launch({ debugPort: port, prepareUserData(userData) {
    const now = new Date().toISOString();
    mkdirSync(join(userData, 'config'));
    writeFileSync(join(userData, 'config', 'workspaces.json'), JSON.stringify({ version: 1, currentId: 'profile-e2e',
      workspaces: [{ id: 'profile-e2e', name, color: 'accent', folderPath, createdAt: now, lastOpenedAt: now }] }));
    if (installed) {
      const catalog = join(userData, 'config', 'plugin-catalog');
      mkdirSync(catalog);
      writeFileSync(join(catalog, catalogId), '');
    }
  } });
}

const visible = (client, message, area = settings) => waitFor(async () => (await client.text(area))?.includes(message), { message });
const button = (client, text, area = settings) => client.click(`${area} button`, { text });

async function permit(client, approve) {
  const title = '#permission-dialog-title';
  await waitFor(() => client.exists(title), { message: '没有出现目标设备的插件授权提示' });
  await client.click('[aria-labelledby="permission-dialog-title"] button', { text: approve ? '允许并启用' : '取消' });
  await waitFor(async () => !await client.exists(title));
}

async function readPluginSettings(client) {
  const data = await client.invoke('get-data-path');
  return JSON.parse(await client.invoke('read-file', join(data, 'settings.json'))).plugins;
}

async function enableSourcePlugins(client) {
  await client.click('button[aria-label="设置"]');
  await waitFor(() => client.exists(settings));
  await button(client, '插件');
  const toggle = (name) => `${settings} input[aria-label="启用 ${name}"]`;
  await waitFor(() => client.exists(toggle('笔记模板')));
  await client.click(toggle('笔记模板'));
  await permit(client, true);
  await waitFor(() => client.exists(toggle('Sync fixture')));
  await client.click(toggle('Sync fixture'));
  await waitFor(async () => {
    const record = await readPluginSettings(client);
    return record?.[`catalog:${catalogId}`]?.enabled && record?.[marketId]?.enabled;
  });
  const speed = `${settings} [id="plugin-config-写作助手-readingSpeed"]`;
  await waitFor(() => client.exists(speed));
  await client.call((selector) => {
    const input = document.querySelector(selector);
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '560');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, speed);
  await client.press('Enter');
  await waitFor(async () => (await readPluginSettings(client))['writing-tools']?.configuration?.readingSpeed === 560);
  await client.click(`${settings} [class*=closeBtn]`);
}

function choosePreference(client, label) {
  return client.call((selector, name) => {
    const option = Array.from(document.querySelectorAll(`${selector} label`)).find((entry) => entry.textContent.trim() === name);
    const checkbox = option?.querySelector('input[type=checkbox]');
    if (!checkbox) throw new Error(`没有同步选项 ${name}`);
    if (!checkbox.checked) checkbox.click();
  }, section, label);
}

function fields(client, entries, area = settings) {
  return client.call((selector, values) => {
    for (const [label, value] of Object.entries(values)) {
      const input = document.querySelector(`${selector} input[aria-label="${label}"]`);
      if (!input) throw new Error(`找不到字段 ${label}`);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }, area, entries);
}

async function openPreferences(client, origin) {
  const gear = 'button[aria-label="设置"]';
  await waitFor(() => client.exists(gear));
  await client.click(gear);
  await waitFor(() => client.exists(settings));
  await button(client, '同步');
  await visible(client, '账号同步…');
  await button(client, '账号同步…');
  await fields(client, { 同步账号服务地址: origin, 同步账号: account, 账号密码: password });
  await button(client, '登录');
  await visible(client, `已登录 ${account}`);
  await button(client, '个人偏好同步');
}

try {
  server = await createSyncHub({ root: join(root, 'account-hub'), signupToken: signup });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({ id: marketId, name: 'Sync fixture', version: marketVersion,
    main: 'main.js', permissions: [], activationEvents: ['onStartup'] }));
  zip.file('main.js', 'export function activate() {}');
  const archive = await zip.generateAsync({ type: 'nodebuffer' });
  const sha256 = createHash('sha256').update(archive).digest('hex');
  market = createServer((request, response) => {
    if (request.url === '/registry.json') return response.end(JSON.stringify({ format: 1, name: 'Local fixture',
      plugins: [{ id: marketId, name: 'Sync fixture', version: marketVersion, download: 'plugin.zip', sha256 }] }));
    if (request.url === '/plugin.zip') return response.end(archive);
    return response.writeHead(404).end();
  });
  market.listen(0, '127.0.0.1');
  await once(market, 'listening');
  const registry = `http://127.0.0.1:${market.address().port}/registry.json`;
  source = await launchVault('偏好来源', 9343, true);
  destination = await launchVault('偏好目标', 9344);
  await source.invoke('plugins:marketAddRegistry', registry);
  await source.invoke('plugins:marketInstall', registry, marketId, { version: marketVersion, sha256 });
  await source.call(() => {
    localStorage.setItem('app-theme-config', JSON.stringify({ mode: 'dark', accentColorId: 'rose', reduceMotion: true,
      fonts: { fontSize: 17, editorFontSize: 22 } }));
    localStorage.setItem('writing-page-settings', JSON.stringify({ fontSize: 21, background: 'grid' }));
    localStorage.setItem('reading-settings', JSON.stringify({ fontSize: 23 }));
  });
  await reloadWithData(source);
  await enableSourcePlugins(source);
  const privateSession = await source.invoke('sync:requestHub', origin, { action: 'register', account, password, invite: signup });
  await openPreferences(source, origin);
  await fields(source, { 偏好加密口令: passphrase }, section);
  await button(source, '读取远端偏好', section);
  await visible(source, '账号暂无偏好档案', section);
  await choosePreference(source, '插件安装与启用状态');
  await choosePreference(source, '插件配置');
  await button(source, '保存本机偏好', section);
  await visible(source, '本机偏好已保存到账号', section);
  const stored = await source.invoke('sync:requestHub', origin, { action: 'readPreferences', session: privateSession.session });
  const cipher = Buffer.from(stored.payload, 'base64');
  assert.equal(cipher.subarray(0, 4).toString(), 'PRF1');
  assert.equal(cipher.subarray(20, 24).toString(), 'CRS1');
  for (const text of [account, password, passphrase, '#f43f5e', 'editorFontSize', catalogId, 'readingSpeed']) assert.ok(!cipher.includes(text));
  const archiveProfile = await openUserPreferences(account, passphrase, stored.payload);
  assert.equal(archiveProfile.plugins.find(({ id }) => id === marketId).archiveSha256, sha256);
  assert.ok(archiveProfile.plugins.every((plugin) => !('grantedPermissions' in plugin)));
  assert.equal(archiveProfile.pluginConfiguration[speedId], 560);
  assert.ok(!(await destination.invoke('plugins:list')).packages.some(({ id }) => id === catalogId));

  await openPreferences(destination, origin);
  await fields(destination, { 偏好加密口令: 'wrong disposable profile passphrase' }, section);
  await button(destination, '读取远端偏好', section);
  await visible(destination, '偏好档案解密失败', section);
  const before = await destination.call(() => document.documentElement.style.getPropertyValue('--accent-primary'));
  assert.notEqual(before.trim(), '#f43f5e');
  await fields(destination, { 偏好加密口令: passphrase }, section);
  await button(destination, '读取远端偏好', section);
  await visible(destination, '写作 21px · 阅读 23px', section);
  await choosePreference(destination, '插件安装与启用状态');
  await choosePreference(destination, '插件配置');
  await visible(destination, `${catalogId} · v1.0.0 · 启用`, section);
  await destination.call((selector) => {
    const summary = [...document.querySelectorAll(`${selector} summary`)].find((entry) => entry.textContent.startsWith('远端插件配置'));
    summary.click();
  }, section);
  await visible(destination, 'readingSpeed · 560', `${section} [aria-label="远端插件配置"]`);
  await button(destination, '应用远端偏好', section);
  await permit(destination, false);
  await visible(destination, `${catalogId} · 未授权`, section);
  await visible(destination, `${marketId} · 本机配置的市场中没有匹配`, section);
  await visible(destination, '插件配置已应用 3 项', section);
  assert.equal((await readPluginSettings(destination))[`catalog:${catalogId}`].enabled, false);
  const writerSettings = (await readPluginSettings(destination))['writing-tools'];
  assert.equal(writerSettings.configuration.readingSpeed, 560);
  assert.equal(writerSettings.enabled, false);
  assert.deepEqual(writerSettings.grantedPermissions, []);
  assert.ok(!(await destination.invoke('plugins:list')).packages.some(({ id }) => id === marketId));
  await destination.invoke('plugins:marketAddRegistry', registry);
  await button(destination, '应用远端偏好', section);
  await permit(destination, true);
  await visible(destination, '偏好已应用到本机', section);
  await waitFor(async () => {
    const record = await readPluginSettings(destination);
    return record?.[`catalog:${catalogId}`]?.grantedPermissions.includes('editor:write') && record?.[marketId]?.enabled;
  });
  await waitFor(() => destination.call(() => {
    const theme = JSON.parse(localStorage.getItem('app-theme-config'));
    const reading = JSON.parse(localStorage.getItem('reading-settings'));
    const writing = JSON.parse(localStorage.getItem('writing-page-settings'));
    return document.documentElement.dataset.theme === 'dark' && document.documentElement.classList.contains('reduce-motion') &&
      document.documentElement.style.getPropertyValue('--accent-primary').trim() === '#f43f5e' && theme.fonts.editorFontSize === 22 &&
      reading.fontSize === 23 && writing.fontSize === 21 && writing.background === 'grid';
  }));

  await button(source, '保存本机偏好', section);
  await visible(source, '本机偏好已保存到账号', section);
  await button(destination, '保存本机偏好', section);
  await visible(destination, '远程资源已发生变化', section);
  await destination.click(`${settings} [class*=closeBtn]`);
  await destination.click('button', { text: '写作' });
  await waitFor(() => destination.call(() => {
    const surface = document.querySelector('.writing-body[data-page-background="grid"]');
    return surface?.style.getPropertyValue('--page-font-size') === '21px';
  }), { message: '写作编辑区未应用同步的字号与方格纸' });
  console.log('真实桌面应用已验证手动预览并应用加密插件配置、外观排版、插件还原、本机授权和旧版本覆盖保护。');
} finally {
  await Promise.allSettled([source?.close(), destination?.close()]);
  if (server?.listening) {
    server.close();
    await once(server, 'close');
    await server.disposed;
  }
  if (market?.listening) await new Promise((done) => market.close(done));
  rmSync(root, { force: true, recursive: true });
}
