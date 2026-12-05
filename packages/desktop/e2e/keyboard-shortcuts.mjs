import assert from 'node:assert/strict';
import { launch, META, CTRL, SHIFT, reloadWithData, waitFor } from './cdp.mjs';

const app = await launch({ debugPort: 9347 });
const settings = '[class*=settingsPanelOverlay]';
const search = '[role="dialog"] input[aria-label="搜索"], [class*=searchPanel] input[aria-label="搜索"]';
const row = '[aria-label="快捷键 全局搜索"]';
const paletteRow = '[aria-label="快捷键 命令面板"]';
const paletteInput = 'input[placeholder="输入命令名称"]';
const paletteButton = 'button[aria-label="打开命令面板"]';
const pluginRow = '[aria-label="快捷键 写作助手：设置字数目标"]';
const pluginGoal = 'input[placeholder="例如 2000"]';
const pluginToggle = `${settings} input[aria-label="启用 写作助手"]`;
const mod = process.platform === 'darwin' ? META : CTRL;
const key = (value, modifiers = mod) => app.press(value, { modifiers });
async function openShortcuts() {
  await app.click('button[aria-label="设置"]');
  await waitFor(() => app.exists(settings));
  await app.click(`${settings} button`, { text: '快捷键' });
  await waitFor(() => app.exists(row), { message: '设置中显示全局搜索快捷键' });
}

async function startRecording(selector = row, action = '更改') {
  await app.click(`${selector} button`, { text: action });
  await waitFor(() => app.exists(`${selector} [data-shortcut-recorder]`));
}

async function closePluginGoal() {
  await app.call((selector) => document.querySelector(selector).focus(), pluginGoal);
  await app.press('Escape');
  await waitFor(async () => !await app.exists(pluginGoal));
}

try {
  await openShortcuts();
  await startRecording();
  await key('n');
  await waitFor(async () => (await app.text(row))?.includes('快速输入'), { message: '提示与已有命令冲突' });
  await key('g', mod | SHIFT);
  await waitFor(async () => !(await app.exists(`${row} [data-shortcut-recorder]`)));
  await app.click(`${settings} [class*=closeBtn]`);
  await key('p');
  assert.equal(await app.exists(search), false, '原快捷键应停用');
  await key('g', mod | SHIFT);
  await waitFor(() => app.exists(search), { message: '新快捷键应打开全局搜索' });
  await app.press('Escape');

  await reloadWithData(app);
  await key('g', mod | SHIFT);
  await waitFor(() => app.exists(search), { message: '重新载入后保留自定义快捷键' });
  await app.press('Escape');
  await openShortcuts();
  await app.click(`${row} button`, { text: '停用' });
  await app.click(`${settings} [class*=closeBtn]`);
  await key('g', mod | SHIFT);
  assert.equal(await app.exists(search), false, '停用后应该释放自定义组合');

  await openShortcuts();
  await app.click(`${row} button`, { text: '恢复默认' });
  await app.click(`${settings} [class*=closeBtn]`);
  await key('p');
  await waitFor(() => app.exists(search), { message: '恢复默认后原组合应生效' });
  await app.press('Escape');
  await openShortcuts();
  await startRecording(paletteRow);
  await key('y', mod | SHIFT);
  await waitFor(async () => !await app.exists(`${paletteRow} [data-shortcut-recorder]`));
  await app.click(`${settings} [class*=closeBtn]`);
  await key('p', mod | SHIFT);
  assert.equal(await app.exists(paletteInput), false, '命令面板应停用原组合');
  await key('y', mod | SHIFT);
  await waitFor(() => app.exists(paletteInput), { message: '命令面板应响应新组合' });
  const hint = await app.call((selector) => document.querySelector(selector)?.title, paletteButton);
  assert.match(hint, /(?:⌘Y|Shift\+Y)\)/u, '命令面板按钮应显示当前组合');
  await app.press('Escape');
  await openShortcuts();
  await app.click(`${row} button`, { text: '添加' });
  await waitFor(() => app.exists(`${row} [data-shortcut-recorder]`));
  await key('g', mod | SHIFT);
  await waitFor(async () => !await app.exists(`${row} [data-shortcut-recorder]`));
  await app.click(`${settings} [class*=closeBtn]`);
  for (const [value, modifiers] of [['p', mod], ['g', mod | SHIFT]]) {
    await key(value, modifiers);
    await waitFor(() => app.exists(search), { message: '默认与附加组合应打开同一搜索命令' });
    await app.press('Escape');
  }

  await openShortcuts();
  await app.click(`${settings} button`, { text: '插件' });
  await waitFor(() => app.exists(pluginToggle));
  await app.click(pluginToggle);
  await waitFor(() => app.exists('#permission-dialog-title'));
  await app.click('[aria-labelledby="permission-dialog-title"] button', { text: '允许并启用' });
  await waitFor(async () => !await app.exists('#permission-dialog-title'));
  await app.click(`${settings} button`, { text: '快捷键' });
  await waitFor(() => app.exists(pluginRow), { message: '没有预设快捷键的插件命令也可以设置快捷键' });
  await app.call(() => document.querySelector('input[aria-label="搜索快捷键命令"]').focus());
  await app.type('字数目标');
  await waitFor(async () => !await app.exists(row) && await app.exists(pluginRow), { message: '可按名称查找插件命令' });
  await startRecording(pluginRow, '添加');
  await key('g', mod | SHIFT);
  await waitFor(async () => (await app.text(pluginRow))?.includes('全局搜索'), { message: '插件不能占用现有应用命令快捷键' });
  await key('u', mod | SHIFT);
  await waitFor(async () => !await app.exists(`${pluginRow} [data-shortcut-recorder]`));
  await startRecording(pluginRow, '添加');
  await key('l', mod | SHIFT);
  await waitFor(async () => !await app.exists(`${pluginRow} [data-shortcut-recorder]`));
  await app.click(`${settings} [class*=closeBtn]`);
  for (const value of ['u', 'l']) {
    await key(value, mod | SHIFT);
    await waitFor(() => app.exists(pluginGoal), { message: '两个自定义组合都应执行真实插件命令' });
    await closePluginGoal();
  }

  await openShortcuts();
  await waitFor(() => app.exists(pluginRow));
  await app.click(`${pluginRow} button[aria-label$="U"]`);
  await app.click(`${settings} [class*=closeBtn]`);
  await key('u', mod | SHIFT);
  assert.equal(await app.exists(pluginGoal), false, '应只移除选中的插件组合');
  await key('l', mod | SHIFT);
  await waitFor(() => app.exists(pluginGoal));
  await closePluginGoal();

  await openShortcuts();
  await app.click(`${settings} button`, { text: '插件' });
  await waitFor(() => app.exists(pluginToggle));
  await app.click(pluginToggle);
  await app.click(`${settings} button`, { text: '快捷键' });
  await waitFor(async () => !await app.exists(pluginRow));
  await app.click(`${settings} [class*=closeBtn]`);
  await key('l', mod | SHIFT);
  assert.equal(await app.exists(pluginGoal), false, '停用插件后旧自定义绑定不能执行');
  console.log('真实桌面验证了应用与插件多组快捷键、冲突提示、动态入口、单项移除及插件停用。');
} finally {
  await app.close();
}
