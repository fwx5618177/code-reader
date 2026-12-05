import { dailyNoteContentWithoutTemplate, dailyNotePath, findDailyNotePath, type DailyNoteLocale, type DailyNoteSettings } from '@code-reader/vault-views/daily-notes';
import type { VaultDocument } from './native-vault';
import { isMarkdown, pathKey } from './vault-paths';

export function planDailyFile(day: string, settings: DailyNoteSettings, paths: readonly string[], folders: readonly string[]) {
  const existing = findDailyNotePath(day, settings, paths.filter(isMarkdown), { strictLegacy: true });
  if (existing) return { path: existing, exists: true };
  const path = dailyNotePath(day, settings);
  if (folders.some((entry) => pathKey(entry) === pathKey(path))) throw new Error('日记文件名已被文件夹占用，请核对后重试。');
  return { path, exists: false };
}

export async function ensureDailyDirectory(
  io: { createDirectory(input: { folderId: string; path: string }): Promise<void> }, folderId: string, directory: string,
): Promise<void> {
  if (!directory) return;
  let path = '';
  for (const part of directory.split('/')) {
    path = path ? `${path}/${part}` : part;
    await io.createDirectory({ folderId, path });
  }
}

export async function readDailyContent(
  io: { read(input: { folderId: string; path: string }): Promise<VaultDocument> },
  folderId: string, day: string, path: string, template: string, now?: Date, locale?: DailyNoteLocale,
): Promise<string> {
  if (!template) return dailyNoteContentWithoutTemplate(day);
  const [{ content: source }, { dailyNoteContent }] = await Promise.all([
    io.read({ folderId, path: template }).catch((cause: unknown) => {
      throw new Error(`无法读取日记模板「${template}」。`, { cause });
    }),
    import('@code-reader/vault-views/daily-note-template'),
  ]);
  return dailyNoteContent(day, path, source, now, locale);
}
