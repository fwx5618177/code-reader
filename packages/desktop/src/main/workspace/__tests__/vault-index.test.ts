// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SQLiteService } from '../../database/sqlite';
import { VaultFiles } from '../vault-files';
import { VaultIndex } from '../vault-index';

interface FolderRow {
  id: string;
  name: string;
  parent_id: string | null;
  is_deleted: number;
}

let sandbox: string;
let root: string;
let vault: VaultIndex;
let folders: FolderRow[];

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'code-reader-vault-index-'));
  root = join(sandbox, '知识库');
  mkdirSync(root);
  folders = [];
  const db = {
    all: (sql: string) => sql.includes('FROM folders') ? folders : [],
    transaction: <T>(action: () => T) => action(),
    run: (sql: string, [id, name, parentId]: [string, string, string | null]) => {
      expect(sql).toMatch(/^INSERT INTO folders /);
      folders.push({ id, name, parent_id: parentId, is_deleted: 0 });
      return { changes: 1 };
    },
  } as unknown as SQLiteService;
  vault = new VaultIndex(new VaultFiles(root), db);
});

afterEach(() => {
  vault.stop();
  rmSync(sandbox, { recursive: true, force: true });
});

it('加载已有的空目录及其父子关系，跳过隐藏目录和符号链接', () => {
  mkdirSync(join(root, '资料', '剪藏验收'), { recursive: true });
  mkdirSync(join(root, '.隐藏', '内部目录'), { recursive: true });
  mkdirSync(join(sandbox, '库外'));
  symlinkSync(join(sandbox, '库外'), join(root, '目录链接'), 'junction');

  expect(vault.reconcile()).toEqual([]);
  const parent = folders.find((entry) => entry.name === '资料');
  expect(parent).toMatchObject({ parent_id: null });
  expect(folders).toEqual([
    parent,
    expect.objectContaining({ name: '剪藏验收', parent_id: parent?.id, is_deleted: 0 }),
  ]);
  vault.reconcile();
  expect(folders).toHaveLength(2);
});

it('监视期间创建外部空目录后，发出只刷新目录的通知', async () => {
  vault.reconcile();
  const notify = vi.fn();
  vault.start(notify);
  mkdirSync(join(root, '外部新建'));

  await vi.waitFor(() => expect(notify).toHaveBeenCalledWith([]), { timeout: 5000 });
  expect(folders).toEqual([expect.objectContaining({ name: '外部新建', parent_id: null })]);

  mkdirSync(join(root, '外部新建', '空子目录'));
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2), { timeout: 5000 });
  expect(folders[1]).toMatchObject({ name: '空子目录', parent_id: folders[0]?.id });

  vault.reconcile();
  expect(notify).toHaveBeenCalledTimes(2);
});

it('保留已解除归档的原目录及未登记字节，扫描时不重新显示该目录', () => {
  const retained = join(root, '已解除归档', '内部');
  mkdirSync(retained, { recursive: true });
  writeFileSync(join(retained, '原始附件.bin'), '保留内容');
  folders.push({ id: 'removed', name: '已解除归档', parent_id: null, is_deleted: 1 });

  expect(vault.reconcile()).toEqual([]);
  expect(folders).toEqual([{ id: 'removed', name: '已解除归档', parent_id: null, is_deleted: 1 }]);
  expect(readFileSync(join(retained, '原始附件.bin'), 'utf8')).toBe('保留内容');
});

it('同名目录已经重新登记时，把空子目录挂到当前记录', () => {
  mkdirSync(join(root, '资料', '剪藏'), { recursive: true });
  folders.push(
    { id: 'removed', name: '资料', parent_id: null, is_deleted: 1 },
    { id: 'current', name: '资料', parent_id: null, is_deleted: 0 },
  );
  vault.reconcile();
  expect(folders).toHaveLength(3);
  expect(folders[2]).toMatchObject({ name: '剪藏', parent_id: 'current', is_deleted: 0 });
});

it('外部日记已创建但尚未索引时，独占文件名保留外部内容且不另建重名文件', () => {
  const title = '日记 2026-09-15.md';
  const note = { title, content: '剪藏内容', file_path: null, folder_id: null, type: 'note', is_deleted: 0 };
  let saved = false;
  const db = {
    get: (sql: string) => sql.includes('FROM knowledge_items') && saved ? note : undefined,
    run: vi.fn(),
    transaction: <T>(action: () => T) => action(),
  } as unknown as SQLiteService;
  const index = new VaultIndex(new VaultFiles(root), db);
  writeFileSync(join(root, title), '外部日记原文\r\n');
  expect(() => index.runWrite({ itemId: 'daily', exactTitle: true }, () => { saved = true; })).toThrow('文件夹内已有同名文件');
  expect(readFileSync(join(root, title), 'utf8')).toBe('外部日记原文\r\n');
  expect(readdirSync(root)).toEqual([title]);
});
