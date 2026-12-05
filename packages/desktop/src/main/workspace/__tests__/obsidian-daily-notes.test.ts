import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readObsidianDailyNotes } from '../obsidian-daily-notes';

let root: string;
let config: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'code-reader-obsidian-config-'));
  config = join(root, '.obsidian', 'daily-notes.json');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it('区分普通知识库与 Obsidian 默认设置，读取时不改动原文件', async () => {
  await expect(readObsidianDailyNotes(root)).resolves.toBeNull();
  mkdirSync(join(root, '.obsidian'));
  await expect(readObsidianDailyNotes(root)).resolves.toBe('{}');
  const source = '\uFEFF{ "folder": "原日记" }\r\n';
  writeFileSync(config, source);
  await expect(readObsidianDailyNotes(root)).resolves.toBe(source.slice(1));
  expect(readFileSync(config, 'utf8')).toBe(source);
});

it('拒绝符号链接、非 UTF-8 和超限的元数据', async () => {
  const outside = join(root, '其他目录');
  mkdirSync(outside);
  const other = join(outside, 'daily-notes.json');
  writeFileSync(other, '{"folder":"无关"}');
  symlinkSync(outside, join(root, '.obsidian'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(readObsidianDailyNotes(root)).rejects.toThrow(/普通目录/u);
  rmSync(join(root, '.obsidian'));
  mkdirSync(join(root, '.obsidian'));
  if (process.platform !== 'win32') {
    symlinkSync(other, config);
    await expect(readObsidianDailyNotes(root)).rejects.toThrow(/普通文件/u);
    rmSync(config);
  }
  writeFileSync(config, Buffer.from([0xff]));
  await expect(readObsidianDailyNotes(root)).rejects.toThrow(/UTF-8/u);
  writeFileSync(config, '{}'.padEnd(64 * 1024, ' '));
  await expect(readObsidianDailyNotes(root)).resolves.toHaveLength(64 * 1024);
  writeFileSync(config, Buffer.alloc(64 * 1024 + 1));
  await expect(readObsidianDailyNotes(root)).rejects.toThrow(/64 KB/u);
});
