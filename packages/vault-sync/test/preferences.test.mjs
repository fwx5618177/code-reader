import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sealUserPreferences, openUserPreferences } from '../dist/preferences.js';

test('个人偏好在设备端加密，口令、账号与密文认证都必须匹配', async () => {
  const account = 'private-profile';
  const passphrase = 'A separate local preference passphrase';
  const value = { appearance: { mode: 'dark', accent: '#f44333', reduceMotion: true } };
  const payload = await sealUserPreferences(account, passphrase, value);
  const raw = Buffer.from(payload, 'base64');
  assert.equal(raw.subarray(0, 4).toString(), 'PRF1');
  assert.equal(raw.subarray(20, 24).toString(), 'CRS1');
  for (const text of [account, passphrase, '#f44333']) assert(!raw.includes(text));
  assert.deepEqual(await openUserPreferences(account, passphrase, payload), value);
  await assert.rejects(openUserPreferences('another-user', passphrase, payload), /账号/u);
  await assert.rejects(openUserPreferences(account, 'a different local passphrase', payload), /解密/u);
  raw[raw.length - 1] ^= 1;
  await assert.rejects(openUserPreferences(account, passphrase, raw.toString('base64')), /解密/u);
  await assert.rejects(sealUserPreferences(account, passphrase, { appearance: { ...value.appearance, accent: 'url(https://example.test)' } }), /强调色/u);
});

test('个人档案保留指定版本和摘要的插件清单，并丢弃权限或私有配置字段', async () => {
  const account = 'private-profile';
  const passphrase = 'A separate local preference passphrase';
  const installed = { id: 'writing-tools', source: 'user', version: '1.2.0', enabled: true,
    revision: 'a'.repeat(64), archiveSha256: 'b'.repeat(64) };
  const payload = await sealUserPreferences(account, passphrase, { plugins: [
    { ...installed, grantedPermissions: ['editor:write'], configuration: { secret: 'never included' } },
  ] });
  assert.deepEqual(await openUserPreferences(account, passphrase, payload), { plugins: [installed] });
  await assert.rejects(sealUserPreferences(account, passphrase, { plugins: [{ ...installed, revision: undefined }] }), /插件/u);
});

test('个人档案保存跨平台快捷键、停用设置和恢复默认标记', async () => {
  const account = 'private-profile';
  const passphrase = 'A separate local preference passphrase';
  const shortcuts = { search: 'Mod+Shift+G', quickNote: null, save: 'default' };
  const payload = await sealUserPreferences(account, passphrase, { shortcuts });
  assert.deepEqual(await openUserPreferences(account, passphrase, payload), { shortcuts });
  await assert.rejects(sealUserPreferences(account, passphrase, { shortcuts: { search: 'Ctrl+\nG' } }), /快捷键/u);
});

test('个人档案无损保存同一命令的多个快捷键和插件来源标识', async () => {
  const account = 'private-profile';
  const passphrase = 'A separate local preference passphrase';
  const shortcuts = { search: ['default', 'Mod+Shift+G'], 'plugin:builtin:writing-tools:word-stats': ['Mod+Shift+U', 'Mod+Shift+J'] };
  const sealed = await sealUserPreferences(account, passphrase, { shortcuts });
  assert.deepEqual(await openUserPreferences(account, passphrase, sealed), { shortcuts });
  await assert.rejects(sealUserPreferences(account, passphrase, { shortcuts: { search: ['Mod+Shift+G', 7] } }), /快捷键/u);
});

test('插件配置可单独加密保存，并保留恢复默认标记', async () => {
  const account = 'private-profile';
  const passphrase = 'A separate local preference passphrase';
  const pluginConfiguration = {
    'plugin:builtin:writing-tools:shared:readingSpeed': 550,
    'plugin:builtin:writing-tools:shared:showStatusBar': null,
  };
  const payload = await sealUserPreferences(account, passphrase, { pluginConfiguration });
  assert.deepEqual(await openUserPreferences(account, passphrase, payload), { pluginConfiguration });
  await assert.rejects(sealUserPreferences(account, passphrase, {
    pluginConfiguration: { 'plugin:user:writing-tools:shared:readingSpeed': 550 },
  }), /插件配置/u);
  await assert.rejects(sealUserPreferences(account, passphrase, {
    pluginConfiguration: { 'plugin:builtin:writing-tools:shared:readingSpeed': { value: 550 } },
  }), /插件配置/u);
});
