import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeAutomaticPreferences, preferenceCheckpoint, synchronizePreferences } from '../dist/preference-auto.js';

const appearance = { mode: 'system', accent: '#174841', reduceMotion: false };
const desktop = { fonts: { fontSize: 16 }, reading: { fontSize: 17 }, writing: { fontSize: 18 }, pluginTheme: null, reduceTransparency: false };
const groups = ['appearance', 'desktop'];

test('自动偏好同步逐项合并两边修改，并保留手动管理的插件清单', () => {
  const initial = { appearance, desktop };
  const baseline = preferenceCheckpoint(initial, groups);
  const plugins = [{ id: 'demo', source: 'builtin', enabled: true, version: '1.0.0', revision: 'a'.repeat(64) }];
  const left = { appearance: { ...appearance, mode: 'dark' }, desktop: { ...desktop, fonts: { fontSize: 19 } } };
  const right = { appearance: { ...appearance, accent: '#555555' }, desktop: { ...desktop, writing: { fontSize: 21 } }, plugins };
  const result = mergeAutomaticPreferences(left, right, baseline, groups);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.data.appearance, { ...appearance, mode: 'dark', accent: '#555555' });
  assert.deepEqual(result.data.desktop, { ...desktop, fonts: { fontSize: 19 }, writing: { fontSize: 21 } });
  assert.deepEqual(result.data.plugins, plugins);
  assert.equal(result.localChanged, true);
  assert.equal(result.remoteChanged, true);
});

test('两端修改同一项时不写入，选择一端只解开冲突字段', async () => {
  const right = { appearance: { ...appearance, mode: 'light', accent: '#555555' } };
  let local = { appearance: { ...appearance, mode: 'dark' } };
  const changes = [];
  const previous = preferenceCheckpoint({ appearance }, ['appearance']);
  const context = { sections: ['appearance'], previous, capture: () => local,
    read: async () => ({ revision: 'remote', data: right }),
    write: async (revision, data) => changes.push(['upload', revision, data]),
    apply: async (data) => { changes.push(['apply', data]); local = data; },
  };
  assert.deepEqual(await synchronizePreferences(context), { conflicts: ['appearance.mode'] });
  assert.deepEqual(changes, []);
  const resolved = await synchronizePreferences({ ...context, prefer: 'local' });
  assert.deepEqual(local.appearance, { ...appearance, mode: 'dark', accent: '#555555' });
  assert.deepEqual(resolved.checkpoint, preferenceCheckpoint(local, ['appearance']));
  assert.deepEqual(changes.map(([action]) => action), ['upload', 'apply']);
});

test('同步读取过程中发生的新修改会进入下一轮，本轮不覆盖或提交旧快照', async () => {
  let local = { appearance };
  const previous = preferenceCheckpoint(local, ['appearance']);
  const result = await synchronizePreferences({ sections: ['appearance'], previous, capture: () => local,
    read: async () => {
      local = { appearance: { ...appearance, mode: 'dark' } };
      return { revision: 'r', data: { appearance: { ...appearance, accent: '#333333' } } };
    },
    write: async () => assert.fail('不应写出旧快照'), apply: async () => assert.fail('不应覆盖新修改'),
  });
  assert.deepEqual(result, { retry: true });
});

test('快捷键逐个合并，恢复默认和停用也作为显式修改同步', () => {
  const sections = ['shortcuts'];
  const baseline = preferenceCheckpoint({ shortcuts: { search: 'Mod+Shift+G', save: 'default' } }, sections);
  const local = { shortcuts: { search: 'default', save: 'default' } };
  const remote = { shortcuts: { search: 'Mod+Shift+G', save: null } };
  assert.deepEqual(mergeAutomaticPreferences(local, remote, baseline, sections).data.shortcuts, { search: 'default', save: null });
});

test('插件快捷键按命令合并，数组内容相同不重复写入，两个设备修改同一插件命令时提示冲突', () => {
  const sections = ['shortcuts'];
  const key = 'plugin:builtin:writing-tools:word-stats';
  const start = { shortcuts: { search: 'default', [key]: 'default' } };
  const previous = preferenceCheckpoint(start, sections);
  const left = { shortcuts: { search: ['default', 'Mod+Shift+G'], [key]: 'default' } };
  const right = { shortcuts: { search: 'default', [key]: ['Mod+Shift+U', 'Mod+Shift+J'] } };
  const merged = mergeAutomaticPreferences(left, right, previous, sections);
  assert.deepEqual(merged.data.shortcuts, { search: left.shortcuts.search, [key]: right.shortcuts[key] });
  assert.equal(mergeAutomaticPreferences(merged.data, structuredClone(merged.data), previous, sections).remoteChanged, false);
  const divergent = { shortcuts: { ...left.shortcuts, [key]: ['default', 'Mod+Shift+K'] } };
  assert.deepEqual(mergeAutomaticPreferences(divergent, right, previous, sections).conflicts, [`shortcuts.${key}`]);
  const beforeEitherDeviceSetThePluginKey = preferenceCheckpoint({ shortcuts: { search: 'default' } }, sections);
  assert.deepEqual(mergeAutomaticPreferences(divergent, right, beforeEitherDeviceSetThePluginKey, sections).conflicts, [`shortcuts.${key}`]);
});

test('插件配置按属性合并、识别同项冲突，并保留本机未安装的插件配置', async () => {
  const sections = ['pluginConfiguration'];
  const speed = 'plugin:builtin:writing-tools:shared:readingSpeed';
  const date = 'plugin:builtin:writing-tools:shared:format.date';
  const other = 'plugin:catalog:other.viewer:shared:layout';
  const previous = preferenceCheckpoint({ pluginConfiguration: { [speed]: 500, [date]: null } }, sections);
  const local = { pluginConfiguration: { [speed]: 600, [date]: null } };
  const remote = { pluginConfiguration: { [speed]: 500, [date]: 'iso', [other]: 'list' } };
  const merged = mergeAutomaticPreferences(local, remote, previous, sections);
  assert.deepEqual(merged.data.pluginConfiguration, { [speed]: 600, [date]: 'iso', [other]: 'list' });
  assert.deepEqual(mergeAutomaticPreferences(local, { pluginConfiguration: { [speed]: null } }, previous, sections).conflicts,
    [`pluginConfiguration.${speed}`]);
  const onlyUninstalledDiffers = { pluginConfiguration: { ...local.pluginConfiguration, [other]: 'list' } };
  assert.equal(mergeAutomaticPreferences(local, onlyUninstalledDiffers, previous, sections).localChanged, false);
});
