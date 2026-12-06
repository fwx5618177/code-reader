// ================================
// 知识库 IPC Handlers
// ================================

import { BrowserWindow, dialog, ipcMain, type MessageBoxOptions } from 'electron';
import { getWorkspaceManager, type WorkspaceInfo } from './workspace-manager';
import type { WorkspaceInput } from './registry';
import { flushWindows } from '../flush/window-flush';
import { getOrganizeScheduler } from '../agent/organize-schedule';
import { getSyncService } from '../sync/sync-service';
import { listObsidianProfiles, readObsidianBookmarks, readObsidianDailyNotes, readObsidianDesktopSettings } from './obsidian-daily-notes';
import { saveNoteImages } from './note-images';

const CHANNELS = [
  'workspace:list',
  'workspace:getCurrent',
  'workspace:create',
  'workspace:openFolder',
  'workspace:listObsidianProfiles',
  'workspace:readObsidianDailyNotes',
  'workspace:readObsidianBookmarks',
  'workspace:readObsidianDesktopSettings',
  'workspace:update',
  'workspace:remove',
  'workspace:switch',
  'workspace:indexAttachment',
  'workspace:saveNoteImages',
];

/** 删除前的系统确认框；放在主进程，无论从哪个界面入口发起删除都必须经过确认 */
async function confirmRemoval(owner: BrowserWindow | null, workspace: WorkspaceInfo): Promise<boolean> {
  const options: MessageBoxOptions = {
    type: 'warning',
    buttons: ['取消', '删除'],
    defaultId: 0,
    cancelId: 0,
    title: '删除知识库',
    message: `确定删除知识库「${workspace.name}」吗？`,
    detail: workspace.folderPath
      ? `将移除该工作区和应用中保存的索引、附件及备份。原始文件夹与其中的文件会保留。\n\n${workspace.folderPath}`
      : `将永久删除该知识库的数据库、附件与备份，此操作无法撤销。\n\n${workspace.rootPath}`,
  };
  const { response } = owner
    ? await dialog.showMessageBox(owner, options)
    : await dialog.showMessageBox(options);
  return response === 1;
}

export function registerWorkspaceHandlers(): void {
  const manager = getWorkspaceManager();

  ipcMain.handle('workspace:list', () => manager.list());

  ipcMain.handle('workspace:getCurrent', () => manager.getCurrent());

  ipcMain.handle('workspace:saveNoteImages', async (_event, workspaceId: unknown, input: unknown) => {
    const paths = await saveNoteImages(workspaceId, input);
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send('workspace:filesChanged', []);
    return paths;
  });

  ipcMain.handle('workspace:indexAttachment', (_event, id: string, revision: string, text: string, replacePdfText?: boolean) => {
    if (typeof id !== 'string' || typeof revision !== 'string' || typeof text !== 'string') return false;
    if (!manager.getActiveVault()?.indexAttachment(id, revision, text, replacePdfText === true)) return false;
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send('workspace:attachmentIndexed', id);
    return true;
  });

  ipcMain.handle('workspace:create', (_event, input: WorkspaceInput) => manager.create(input));

  ipcMain.handle('workspace:openFolder', async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options = { title: '打开文件夹知识库', properties: ['openDirectory'] as 'openDirectory'[] };
    const { canceled, filePaths } = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    return canceled || !filePaths[0] ? null : manager.createFromFolder(filePaths[0]);
  });

  for (const [channel, read] of [
    ['workspace:listObsidianProfiles', listObsidianProfiles],
    ['workspace:readObsidianDailyNotes', readObsidianDailyNotes], ['workspace:readObsidianBookmarks', readObsidianBookmarks],
    ['workspace:readObsidianDesktopSettings', readObsidianDesktopSettings],
  ] as const) {
    ipcMain.handle(channel, async (_event, workspaceId: string, profile?: string) => {
      const current = manager.getCurrent();
      if (workspaceId !== current.id) throw new Error('知识库已切换，请在原知识库中重新读取。');
      if (!current.folderPath) return channel === 'workspace:listObsidianProfiles' ? [] : null;
      if (profile !== undefined && typeof profile !== 'string') throw new Error('Obsidian 配置目录无效。');
      const result = await read(current.folderPath, profile);
      if (workspaceId !== manager.getCurrent().id) throw new Error('知识库已切换，请在原知识库中重新读取。');
      return result;
    });
  }

  ipcMain.handle('workspace:update', (_event, id: string, input: WorkspaceInput) =>
    manager.update(id, input)
  );

  ipcMain.handle('workspace:remove', async (event, id: string) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const deleted = await manager.remove(id, (workspace) => confirmRemoval(owner, workspace));
    return { deleted };
  });

  ipcMain.handle('workspace:switch', async (_event, id: string) => {
    // 关闭数据库前先让所有窗口写回防抖中的数据，否则重新加载会丢失
    await getSyncService().halt();
    try {
      if (!(await manager.switchTo(id, () => flushWindows()))) return;
    } finally {
      // 同步与定期整理按（新）知识库的设置重新计时
      getSyncService().start();
    }
    getOrganizeScheduler().restart();
    // 所有窗口重新加载：渲染进程的缓存、仓储与订阅全部基于新知识库重建
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.reload();
    }
  });
}

export function cleanupWorkspaceHandlers(): void {
  getWorkspaceManager().getActiveVault()?.stop();
  CHANNELS.forEach((channel) => ipcMain.removeHandler(channel));
}
