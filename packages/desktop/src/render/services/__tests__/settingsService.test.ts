import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings } from '../../types/knowledge';

describe('应用设置事务', () => {
  let saved: Partial<AppSettings>;
  let writeFails: boolean;

  beforeEach(() => {
    vi.resetModules();
    saved = {};
    writeFails = false;
    vi.stubGlobal('electron', { ipcRenderer: { invoke: vi.fn(async (channel: string, content: string) => {
      if (channel === 'get-data-path') return '/isolated-settings';
      if (channel === 'path-exists') return true;
      if (channel === 'read-file') return JSON.stringify(saved);
      if (channel === 'write-app-settings') {
        if (writeFails) throw new Error('保存失败');
        saved = JSON.parse(content) as AppSettings;
        return;
      }
      throw new Error(`未预期的 IPC ${channel}`);
    }) } });
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('重新读取最新设置，并串行合并同时到达的增量', async () => {
    const { settingsService } = await import('../settingsService');
    await settingsService.get();
    saved.spellCheck = false;
    await Promise.all([
      settingsService.update({ autoTag: false }),
      settingsService.update((latest) => ({ enableAI: latest.autoTag })),
    ]);
    expect(saved).toMatchObject({ spellCheck: false, autoTag: false, enableAI: false });
  });

  it('写入失败时保留原设置，后续操作可以重试', async () => {
    const { settingsService } = await import('../settingsService');
    const before = await settingsService.get();
    writeFails = true;
    await expect(settingsService.update({ spellCheck: false })).rejects.toThrow('保存失败');
    expect(await settingsService.get()).toBe(before);
    writeFails = false;
    expect((await settingsService.update({ spellCheck: false })).spellCheck).toBe(false);
    expect(saved.spellCheck).toBe(false);
  });
});
