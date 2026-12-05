import { readBaseProperties } from '@code-reader/vault-views/base-properties';
import { dailyNoteContent } from '@code-reader/vault-views/daily-note-template';
import { dailyNoteCandidatePaths, dailyNotePath, findDailyNotePath,
  type DailyNoteSettings } from '@code-reader/vault-views/daily-notes';
import { resolveWebClipPath } from '@code-reader/vault-views/web-clip-note';
import { databaseService } from '../../services/database';
import { workspaceService } from '../../services/workspaceService';
import type { KnowledgeItem } from '../../types/knowledge';
import { folderRepository } from '../folders/repository';
import { knowledgeRepository } from '../knowledge/repository';
import { folderPathResolver } from '../transfer/exporter';

interface NotePath { id: string; path: string }
interface NotePathRow { id: string; title: string; relativePath: string | null; folderId: string | null }
interface DailyNoteResult { id: string; created?: KnowledgeItem }
const filename = (path: string) => path.slice(path.lastIndexOf('/') + 1);

async function requireWorkspace(scope: string): Promise<void> {
  if ((await workspaceService.getCurrent()).id !== scope) throw new Error('知识库已切换，请回到原知识库操作日记。');
}

async function notePaths(paths: readonly string[]): Promise<NotePath[]> {
  const names = [...new Set(paths.flatMap((path) => {
    const name = filename(path);
    return [name, name.normalize('NFC'), name.normalize('NFD')];
  }))];
  const rows = await databaseService.all<NotePathRow>(
    `SELECT k.id, k.title, v.relative_path AS relativePath, k.folder_id AS folderId
       FROM knowledge_items k LEFT JOIN vault_documents v ON v.item_id = k.id
      WHERE k.is_deleted = 0 AND k.type = 'note' AND k.file_path IS NULL
        AND k.title COLLATE NOCASE IN (${names.map(() => '?').join(', ')})`, names
  );
  const folderPath = rows.some((row) => !row.relativePath && row.folderId)
    ? folderPathResolver(await folderRepository.getAll()) : () => [];
  return rows.map((row) => ({ id: row.id, path: row.relativePath ?? [...folderPath(row.folderId ?? undefined), row.title].join('/') }));
}

function idAtPath(notes: readonly NotePath[], path: string | undefined): string | undefined {
  const matches = notes.filter((note) => note.path === path);
  if (matches.length > 1) throw new Error('该路径下有多条同名笔记，请先检查知识库。');
  return matches[0]?.id;
}

async function findDailyNote(day: string, settings: DailyNoteSettings): Promise<string | undefined> {
  const notes = await notePaths(dailyNoteCandidatePaths(day, settings));
  return idAtPath(notes, findDailyNotePath(day, settings, notes.map(({ path }) => path)));
}

async function readTemplate(path: string): Promise<string | undefined> {
  if (!path) return undefined;
  const notes = await notePaths([path]);
  const id = idAtPath(notes, resolveWebClipPath(notes.map((note) => note.path), path));
  const template = id && await knowledgeRepository.getById(id);
  if (!template) throw new Error(`找不到日记模板「${path}」，请检查日记设置。`);
  return template.content ?? '';
}

/** 日历、命令面板和剪藏使用同一个日记文件查找与写入流程。 */
export async function getOrCreateDailyNote(
  scope: string, day: string, settings: DailyNoteSettings, prepareContent: (source: string) => string = (source) => source,
): Promise<DailyNoteResult> {
  await requireWorkspace(scope);
  const existing = await findDailyNote(day, settings);
  await requireWorkspace(scope);
  if (existing) return { id: existing };

  const path = dailyNotePath(day, settings);
  const template = await readTemplate(settings.template);
  const source = dailyNoteContent(day, path, template, undefined, settings.locale);
  const content = prepareContent(source);
  const parts = path.split('/');
  const title = parts.pop()!;
  let folderId: string | null = null;
  for (const name of parts) {
    await requireWorkspace(scope);
    folderId = await folderRepository.getOrCreateChild(name, folderId, scope);
  }

  let created: KnowledgeItem;
  try {
    created = await knowledgeRepository.create({ type: 'note', title, content, folderId: folderId ?? undefined,
      exactTitle: true, expectedWorkspaceId: scope });
  } catch (error) {
    // 如果其他窗口刚创建同一篇日记，沿用该文件并把保存结果交回给调用者。
    await requireWorkspace(scope);
    const appeared = await findDailyNote(day, settings);
    await requireWorkspace(scope);
    if (appeared) return { id: appeared };
    throw error;
  }
  const tags = readBaseProperties(source).get('tags');
  const names = Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === 'string') : ['日记'];
  await knowledgeRepository.setItemTags(created.id, names, scope).catch(() => undefined);
  await requireWorkspace(scope);
  return { id: created.id, created };
}
