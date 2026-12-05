import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { validateManifest } from '../manifest';
import { assertSelfContained } from '../worker-plugin';

const id = 'code-reader-note-templates';
const assets = resolve('assets', 'plugin-catalog', id);
let plugin: { activate: (app: unknown) => Promise<void> };
let code: string;

beforeAll(async () => {
  code = await readFile(resolve(assets, 'main.js'), 'utf8');
  plugin = await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(code)}`);
});

async function activate(storage = new Map<string, unknown>()) {
  const commands = new Map<string, () => Promise<void>>();
  const editor = {
    getLanguage: vi.fn(async () => 'markdown'),
    getMarkdownSelection: vi.fn(async () => ''),
    insertMarkdown: vi.fn(async (_markdown: string) => undefined),
  };
  const ui = {
    showQuickPick: vi.fn(async (_items: string[], _options: { placeholder: string }): Promise<string | undefined> => undefined),
    showInput: vi.fn(async (): Promise<string | undefined> => undefined),
    showConfirm: vi.fn(async (_message: string) => false),
    showMessage: vi.fn(),
  };
  await plugin.activate({
    commands: { register: async (id: string, command: () => Promise<void>) => { commands.set(id, command); } },
    editor,
    ui,
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => { storage.set(key, value); },
      keys: async () => [...storage.keys()],
    },
  });
  return { commands, editor, ui };
}

describe('精选插件 笔记模板', () => {
  it('manifest 合法，模块独立，声明的命令都可激活', async () => {
    const manifest = JSON.parse(await readFile(resolve(assets, 'manifest.json'), 'utf8')) as unknown;
    const result = validateManifest(manifest, id);
    expect(result.errors).toEqual([]);
    expect(result.manifest?.permissions).toEqual(['editor:read', 'editor:write', 'ui:dialog', 'ui:message', 'storage']);
    expect(result.manifest?.activationEvents).toEqual(['onLanguage:markdown']);
    expect(() => assertSelfContained(code)).not.toThrow();
    const { commands } = await activate();
    expect([...commands.keys()]).toEqual(result.manifest?.contributes.commands.map(({ id }) => id));
  });

  it('提供日记、会议和阅读模板，并插入选中的 Markdown', async () => {
    const { commands, editor, ui } = await activate();
    ui.showQuickPick.mockResolvedValueOnce('会议纪要');
    await commands.get('insert-template')!();
    expect(ui.showQuickPick).toHaveBeenCalledWith(['每日日记', '会议纪要', '阅读笔记'], { placeholder: '选择笔记模板' });
    expect(editor.insertMarkdown).toHaveBeenCalledWith(expect.stringMatching(/^# 会议纪要[\s\S]+## 行动项[\s\S]+- \[ \]/));
  });

  it('跨插件实例复用格式，取消覆盖保持旧值，确认后采用新内容', async () => {
    const storage = new Map<string, unknown>();
    const original = '## 周报\n\n- **保留格式**\n';
    const saving = await activate(storage);
    saving.editor.getMarkdownSelection.mockResolvedValueOnce(original);
    saving.ui.showInput.mockResolvedValueOnce('我的周报');
    await saving.commands.get('save-template')!();

    const next = await activate(storage);
    next.editor.getMarkdownSelection.mockResolvedValue('**新版本**');
    next.ui.showInput.mockResolvedValue('我的周报');
    const pick = () => {
      next.ui.showQuickPick.mockResolvedValueOnce('自定义：我的周报');
      return next.commands.get('insert-template')!();
    };
    await next.commands.get('save-template')!();
    expect(next.ui.showConfirm).toHaveBeenCalledWith(expect.stringContaining('我的周报'));
    await pick();
    expect(next.editor.insertMarkdown).toHaveBeenLastCalledWith(original);

    next.ui.showConfirm.mockResolvedValueOnce(true);
    await next.commands.get('save-template')!();
    await pick();
    expect(next.editor.insertMarkdown).toHaveBeenLastCalledWith('**新版本**');
  });

  it('空选区和非 Markdown 文档不会创建模板', async () => {
    const { commands, editor, ui } = await activate();
    await commands.get('save-template')!();
    expect(ui.showInput).not.toHaveBeenCalled();
    editor.getLanguage.mockResolvedValue('latex');
    await commands.get('insert-template')!();
    expect(ui.showQuickPick).not.toHaveBeenCalled();
    expect(editor.insertMarkdown).not.toHaveBeenCalled();
  });
});
