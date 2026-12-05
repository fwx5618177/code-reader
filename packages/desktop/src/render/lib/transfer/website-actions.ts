import type { Folder } from '../folders/types';
import { folderRepository } from '../folders/repository';
import { knowledgeRepository } from '../knowledge/repository';
import { workspaceService, type WorkspaceInfo } from '../../services/workspaceService';
import type { KnowledgeItem } from '../../types/knowledge';
import {
  WEBSITE_NOTE_SOURCE_CHANGED, type SiteAccessPassword, type SiteHostTarget, type SiteRouteMode, type WebsiteNoteSource,
} from '../../../shared/site-host-target';
import { planWebsitePublication, type WebsitePublication } from './website';

export interface WebsiteCatalog {
  workspace: WorkspaceInfo;
  items: KnowledgeItem[];
  folders: Folder[];
}

interface WebsitePreview {
  plan: WebsitePublication;
  attachmentRevisions: string[];
  noteSources: WebsiteNoteSource[];
  routeMode: SiteRouteMode;
}

export async function readWebsiteCatalog(expectedWorkspace?: string): Promise<WebsiteCatalog> {
  const workspace = await workspaceService.getCurrent();
  if (expectedWorkspace && workspace.id !== expectedWorkspace) throw new Error('知识库已切换，请重新选择发布范围。');
  const [items, folders] = await Promise.all([knowledgeRepository.listAll(), folderRepository.getAll()]);
  if ((await workspaceService.getCurrent()).id !== workspace.id) throw new Error('知识库已切换，请重新选择发布范围。');
  return { workspace, items, folders };
}

async function inspectAttachments(workspaceId: string, attachments: WebsitePublication['attachments']): Promise<string[]> {
  const assets = attachments.map(({ itemId, path }) => ({ itemId, path }));
  const revisions = assets.length ? await window.electron.transfer.inspectWebsiteAttachments(workspaceId, assets) : [];
  if (revisions.length !== assets.length) throw new Error('无法核对引用附件，请重新预览。');
  return revisions;
}

export async function previewWebsite(
  catalog: WebsiteCatalog, title: string, selectedIds: ReadonlySet<string>, routeMode: SiteRouteMode = 'legacy',
): Promise<WebsitePreview> {
  const plan = planWebsitePublication({ title, items: catalog.items, folders: catalog.folders, selectedIds, routeMode });
  if (plan.noteCount !== selectedIds.size) throw new Error('部分选中的笔记已无法发布，请重新选择范围。');
  const noteSources: WebsiteNoteSource[] = [];
  for (const { id, relativeFilePath, sourceRevision } of catalog.items) {
    if (!selectedIds.has(id) || !relativeFilePath) continue;
    if (!sourceRevision) throw new WebsitePreviewChangedError();
    noteSources.push({ itemId: id, path: relativeFilePath, revision: sourceRevision });
  }
  noteSources.sort((a, b) => a.itemId.localeCompare(b.itemId));
  const attachmentRevisions = await inspectAttachments(catalog.workspace.id, plan.attachments);
  return { plan, attachmentRevisions, noteSources, routeMode };
}

export class WebsitePreviewChangedError extends Error {
  constructor() { super('笔记或引用附件在预览后已变化，请重新预览发布范围。'); }
}

export async function prepareWebsiteRoutes(
  catalog: WebsiteCatalog, title: string, selectedIds: ReadonlySet<string>, preview: WebsitePreview, mode: SiteRouteMode,
): Promise<WebsitePreview> {
  if (preview.routeMode === mode) return preview;
  const prepared = await previewWebsite(catalog, title, selectedIds, mode);
  // 附件凭据绑定生成路径。切换地址方案后再核对原路径的凭据，确保预览时确认的原件仍然有效。
  const originalRevisions = await inspectAttachments(catalog.workspace.id, preview.plan.attachments);
  if (!preview.attachmentRevisions.every((value, index) => originalRevisions[index] === value)) throw new WebsitePreviewChangedError();
  return prepared;
}

function samePreview(previous: WebsitePreview, current: WebsitePreview): boolean {
  const { plan, attachmentRevisions, noteSources } = previous;
  if (plan.pages.length !== current.plan.pages.length || plan.attachments.length !== current.plan.attachments.length) return false;
  if (JSON.stringify(noteSources) !== JSON.stringify(current.noteSources)) return false;
  return plan.pages.every(({ path, text }, index) => path === current.plan.pages[index].path && text === current.plan.pages[index].text) &&
    plan.attachments.every(({ itemId, path, title }, index) => {
      const attachment = current.plan.attachments[index];
      return attachment.itemId === itemId && attachment.path === path && attachment.title === title &&
        attachmentRevisions[index] === current.attachmentRevisions[index];
    }) && JSON.stringify(plan.warnings) === JSON.stringify(current.plan.warnings);
}

async function stageWebsite(id: string, workspaceId: string, title: string, selectedIds: ReadonlySet<string>, preview: WebsitePreview): Promise<void> {
  const fresh = await previewWebsite(await readWebsiteCatalog(workspaceId), title, selectedIds, preview.routeMode);
  if (!samePreview(preview, fresh)) throw new WebsitePreviewChangedError();
  const transfer = window.electron.transfer;
  for (const [index, { path, itemId }] of preview.plan.attachments.entries()) {
    await transfer.copyWebsiteAttachment(id, path, itemId, preview.attachmentRevisions[index]);
  }
  for (const { path, text } of preview.plan.pages) await transfer.writeWebsiteFile(id, path, text);
}

export async function exportWebsite(workspaceId: string, title: string, selectedIds: ReadonlySet<string>, preview: WebsitePreview): Promise<string | null> {
  const transfer = window.electron.transfer;
  const target = await transfer.beginWebsiteExport(workspaceId);
  if (!target) return null;
  try {
    // 目录选择器可能长时间打开，写入前用此刻的知识库确认预览没有过期。
    await stageWebsite(target.id, workspaceId, title, selectedIds, preview);
    const path = await transfer.finishWebsiteExport(target.id, true);
    if (!path) throw new Error('未能生成网站目录。');
    return path;
  } catch (error) {
    await transfer.finishWebsiteExport(target.id, false).catch(() => {});
    throw error;
  }
}

export async function publishHostedWebsite(
  workspaceId: string,
  title: string,
  selectedIds: ReadonlySet<string>,
  preview: WebsitePreview,
  destination: SiteHostTarget,
  initialPassword?: SiteAccessPassword,
  expectedRevisionId?: string | null,
  routeMode?: SiteRouteMode,
): Promise<string> {
  const transfer = window.electron.transfer;
  let id: string | undefined;
  try {
    ({ id } = await transfer.beginHostedWebsite(workspaceId, destination, preview.noteSources, initialPassword, expectedRevisionId, routeMode));
    await stageWebsite(id, workspaceId, title, selectedIds, preview);
    const address = await transfer.finishHostedWebsite(id, true);
    if (!address) throw new Error('服务器未返回站点地址。');
    return address;
  } catch (error) {
    if (id) await transfer.finishHostedWebsite(id, false).catch(() => {});
    if (error instanceof Error && error.message.includes(WEBSITE_NOTE_SOURCE_CHANGED)) throw new WebsitePreviewChangedError();
    throw error;
  }
}
