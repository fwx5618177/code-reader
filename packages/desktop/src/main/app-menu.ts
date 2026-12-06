// ================================
// 应用菜单（菜单栏）
// 使用中文菜单标题，保留 Electron 的标准角色、平台差异和原生快捷键。
// 使用指南和“从这里开始”由触发菜单的窗口打开，检查更新由主进程处理。
// F1 由渲染进程的全局快捷键处理，菜单只显示快捷键、不注册（避免两处同时响应）
// ================================

import { Menu, type MenuItemConstructorOptions } from 'electron';

/** 帮助菜单推送给渲染进程的事件 */
export const HELP_EVENTS = {
  openGuide: 'help:open-guide',
  openStart: 'help:open-start',
} as const;

export interface AppMenuActions {
  /** 自动更新可用时（打包后）提供；不提供则不显示“检查更新…” */
  checkForUpdates?: () => void;
}

const separator = { type: 'separator' } as const;

export function buildAppMenuTemplate(
  isMac: boolean,
  actions: AppMenuActions = {}
): MenuItemConstructorOptions[] {
  const { checkForUpdates } = actions;
  const appMenu: MenuItemConstructorOptions = {
    role: 'appMenu',
    submenu: [
      { role: 'about', label: '关于 Code Reader' },
      separator,
      { role: 'services', label: '服务' },
      separator,
      { role: 'hide', label: '隐藏 Code Reader' },
      { role: 'hideOthers', label: '隐藏其他应用' },
      { role: 'unhide', label: '显示全部' },
      separator,
      { role: 'quit', label: '退出 Code Reader' },
    ],
  };
  const macEditItems: MenuItemConstructorOptions[] = [
    { role: 'pasteAndMatchStyle', label: '粘贴并匹配样式' },
    { role: 'delete', label: '删除' },
    { role: 'selectAll', label: '全选' },
    separator,
    {
      label: '替换',
      submenu: [
        { role: 'showSubstitutions', label: '显示替换设置' },
        separator,
        { role: 'toggleSmartQuotes', label: '智能引号' },
        { role: 'toggleSmartDashes', label: '智能破折号' },
        { role: 'toggleTextReplacement', label: '文本替换' },
      ],
    },
    {
      label: '朗读',
      submenu: [
        { role: 'startSpeaking', label: '开始朗读' },
        { role: 'stopSpeaking', label: '停止朗读' },
      ],
    },
  ];

  return [
    ...(isMac ? [appMenu] : []),
    {
      role: 'fileMenu',
      label: '文件',
      submenu: [isMac ? { role: 'close', label: '关闭窗口' } : { role: 'quit', label: '退出' }],
    },
    {
      role: 'editMenu',
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        separator,
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        ...(
          isMac
            ? macEditItems
            : [{ role: 'delete', label: '删除' }, separator, { role: 'selectAll', label: '全选' }] as const
        ),
      ],
    },
    {
      role: 'viewMenu',
      label: '显示',
      submenu: [
        { role: 'reload', label: '重新载入' },
        { role: 'forceReload', label: '强制重新载入' },
        { role: 'toggleDevTools', label: '切换开发者工具' },
        separator,
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        separator,
        { role: 'togglefullscreen', label: '切换全屏' },
      ],
    },
    {
      role: 'windowMenu',
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        ...(isMac ? [separator, { role: 'front', label: '全部置于最前面' }] as const : [{ role: 'close', label: '关闭窗口' }] as const),
      ],
    },
    {
      role: 'help',
      label: '帮助',
      submenu: [
        {
          label: '使用指南',
          accelerator: 'F1',
          registerAccelerator: false,
          click: (_item, window) => window?.webContents.send(HELP_EVENTS.openGuide),
        },
        {
          label: '从这里开始',
          click: (_item, window) => window?.webContents.send(HELP_EVENTS.openStart),
        },
        ...(checkForUpdates
          ? [separator, { label: '检查更新…', click: () => checkForUpdates() }]
          : []),
      ],
    },
  ];
}

export function installAppMenu(isMac: boolean, actions?: AppMenuActions): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildAppMenuTemplate(isMac, actions)));
}
