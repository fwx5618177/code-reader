// ================================
// 应用设置服务
// 设置保存在数据目录下的 settings.json（与历史版本使用同一文件，升级后设置不丢失）
// 设置为应用级、所有知识库共享；知识库自身的数据路径见 workspaceService
// ================================

import type { AppSettings } from '../types/knowledge';

const SETTINGS_FILENAME = 'settings.json';

/** 内置英语词典 */
export const DEFAULT_SPELLCHECK_DICTIONARY = 'builtin:en_US';

function createDefaultSettings(dataPath: string): AppSettings {
  return {
    language: 'zh-CN',
    theme: 'dark',
    dataPath,
    enableAI: true,
    autoTranscribe: true,
    autoSummarize: true,
    autoTag: true,
    quickInputHotkey: 'CommandOrControl+Shift+N',
    defaultInputType: 'text',
    spellCheck: true,
    spellCheckDictionary: DEFAULT_SPELLCHECK_DICTIONARY,
    plugins: {},
    enableSync: false,
  };
}

class SettingsService {
  private settings: AppSettings | null = null;
  private loading: Promise<AppSettings> | null = null;
  private pending: Promise<unknown> = Promise.resolve();

  /** 应用数据目录（主进程 userData，settings.json 所在） */
  async getDataPath(): Promise<string> {
    return (await window.electron.ipcRenderer.invoke('get-data-path')) as string;
  }

  /** 读取设置（首次读取时加载或创建文件） */
  async get(): Promise<AppSettings> {
    if (this.settings) return this.settings;
    if (!this.loading) {
      this.loading = this.exclusive(async () => {
        const { settings, exists } = await this.read();
        if (!exists) await this.save(settings);
        return (this.settings = settings);
      }).finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  async reload(): Promise<AppSettings> {
    return this.exclusive(async () => (this.settings = (await this.read()).settings));
  }

  /** 以磁盘当前设置为基础提交增量，避免被其他窗口的旧快照覆盖。 */
  async update(updates: Partial<AppSettings> | ((current: AppSettings) => Partial<AppSettings>)): Promise<AppSettings> {
    return this.exclusive(async () => {
      const { settings: current } = await this.read();
      const patch = typeof updates === 'function' ? updates(current) : updates;
      if (!Object.keys(patch).length) return (this.settings = current);
      const next = { ...current, ...patch };
      await this.save(next);
      return (this.settings = next);
    });
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (navigator.locks) return navigator.locks.request('code-reader:application-settings', operation);
    const result = this.pending.then(operation);
    this.pending = result.catch(() => undefined);
    return result;
  }

  private async read(): Promise<{ settings: AppSettings; exists: boolean }> {
    const dataPath = await this.getDataPath();
    const path = `${dataPath}/${SETTINGS_FILENAME}`;
    const defaults = createDefaultSettings(dataPath);
    const exists = (await window.electron.ipcRenderer.invoke('path-exists', path)) as boolean;

    if (exists) {
      try {
        const raw = (await window.electron.ipcRenderer.invoke('read-file', path)) as string;
        // 合并默认值，兼容旧版本缺失的字段
        return { settings: { ...defaults, ...(JSON.parse(raw) as Partial<AppSettings>) }, exists };
      } catch (error) {
        console.error('[Settings] 设置文件损坏，使用默认设置:', error);
      }
    }

    return { settings: defaults, exists: false };
  }

  private async save(settings: AppSettings): Promise<void> {
    await window.electron.ipcRenderer.invoke('write-app-settings', JSON.stringify(settings, null, 2));
  }
}

export const settingsService = new SettingsService();
