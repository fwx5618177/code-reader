import type { VaultLinkIndex } from '../graph/vault-link-index';
import type { VaultCatalog, VaultDocument, VaultRelocate, VaultWrite } from '../native-vault';
import { attachmentMimeType } from '@code-reader/reading-formats/attachments';
import { isCanvasFile } from '@code-reader/reading-formats/document-extensions';
import { fileName, folderName, isAtOrBelow, isMarkdown, noteTitle, pathAfterRelocation, pathKey } from '../vault-paths';

interface Address { folderId: string; path: string }
interface Patch { path: string; content: string; expected: string }
type RelocationKind = 'file' | 'directory';

export interface RelocationJob extends Address {
  kind?: RelocationKind;
  target: string;
  phase: 'prepared' | 'moved';
  sourceRevision: string;
  targetRevision?: string;
  patches: Patch[];
  skipped: string[];
}

export interface RelocationIO {
  list(input: { folderId: string }): Promise<VaultCatalog>;
  read(input: Address): Promise<VaultDocument>;
  revision(input: Address): Promise<{ revision: string }>;
  directoryIdentity(input: Address): Promise<{ identity: string }>;
  write(input: Address & { content: string; expected: string }): Promise<VaultWrite>;
  relocate(input: Address & { target: string; expectedRevision?: string }): Promise<VaultRelocate>;
  relocateDirectory(input: Address & { target: string; expectedIdentity: string }): Promise<VaultRelocate>;
  drafts(folderId: string): Promise<readonly string[]>;
  store(job: RelocationJob): Promise<void>;
  clear(folderId: string): Promise<void>;
}

export interface RelocationResult {
  moved: boolean;
  rebindPaths: boolean;
  updated: string[];
  pending: string[];
  skipped: string[];
}

function hasAffectedDraft(drafts: readonly string[], path: string, target: string, directory: boolean): boolean {
  return drafts.some((draft) => directory ? isAtOrBelow(draft, path) || isAtOrBelow(draft, target) : draft === path || draft === target);
}

export async function planRelocation(
  address: Address, target: string, io: RelocationIO, linkIndex: VaultLinkIndex, kind: RelocationKind = 'file',
  expectedRevision?: string,
): Promise<RelocationJob> {
  const { folderId, path } = address;
  const directory = kind === 'directory';
  if (directory && (!path || isAtOrBelow(target, path))) throw new Error('请选择原目录之外的位置');
  const originalIdentity = directory ? (await io.directoryIdentity(address)).identity : undefined;
  const { files, folders } = await io.list({ folderId });
  if (directory ? !folders.includes(path) : !files.some((file) => file.path === path)) throw new Error('找不到要移动的原件');
  if (expectedRevision !== undefined && folderName(target) && !folders.includes(folderName(target))) {
    throw new Error('建议的目录已移走、删除或不可访问。');
  }
  if (folders.includes(target) || files.some((file) => file.path === target)) throw new Error('目标位置已有同名项目');
  if (hasAffectedDraft(await io.drafts(folderId), path, target, directory)) throw new Error('请先保存或另存相关文件的草稿');

  const original = directory || attachmentMimeType(path) ? undefined : await io.read(address);
  const sourceRevision = originalIdentity ?? original?.revision ?? (await io.revision(address)).revision;
  if (expectedRevision !== undefined && sourceRevision !== expectedRevision) throw new Error('笔记已变化，请重新生成建议后审阅。');
  const prepare = async (patches: Patch[], skipped: string[]) => {
    if (directory && (await io.directoryIdentity(address)).identity !== sourceRevision) throw new Error('源目录在整理期间发生变化');
    const job: RelocationJob = { ...address, kind, target, phase: 'prepared', sourceRevision, patches, skipped };
    await io.store(job);
    return job;
  };
  const moves = new Map(files.flatMap((file) => {
    const changed = pathAfterRelocation(file.path, path, target, directory);
    return changed === file.path ? [] : [[file.path, changed] as const];
  }));
  if (!moves.size) return prepare([], []);
  const { createRelocationRewriter } = await import('./relocation-links');
  // 来自系统文件提供方的时间戳精度不一，改动前重新确认链接解析使用的是当前正文。
  linkIndex.invalidate();
  const links = await linkIndex.update(files, new AbortController().signal);
  const rewriter = createRelocationRewriter(files.map((file) => file.path), moves, links.resolve);
  const names = new Set<string>();
  for (const [from, to] of moves) {
    names.add(pathKey(fileName(from)));
    names.add(pathKey(noteTitle(from)));
    names.add(pathKey(fileName(to)));
    names.add(pathKey(noteTitle(to)));
  }
  // 新标题可能遮住原来指向另一篇笔记的 YAML 别名，单看现有反链会漏掉这些短链接。
  const candidates = new Set(links.sourcesMentioning(names));
  for (const file of files) {
    // 同名文件可能在改名后改变短链接的解析优先级。
    if (!moves.has(file.path) && !names.has(pathKey(fileName(file.path))) && !names.has(pathKey(noteTitle(file.path)))) continue;
    for (const origin of links.incoming.get(file.path) ?? []) candidates.add(origin);
  }
  for (const from of moves.keys()) if (isMarkdown(from) || isCanvasFile(from)) candidates.add(from);

  const patches: Patch[] = [];
  const skipped = new Set(links.unreadable);
  for (const origin of candidates) {
    let document: VaultDocument;
    try {
      document = origin === path && original ? original : await io.read({ folderId, path: origin });
    } catch {
      skipped.add(origin);
      continue;
    }
    const content = rewriter(document.content, origin);
    if (content !== document.content) patches.push({ path: moves.get(origin) ?? origin, content, expected: document.revision });
  }

  return prepare(patches, [...skipped]);
}

export async function applyRelocation(job: RelocationJob, io: RelocationIO): Promise<RelocationResult> {
  const { folderId, path, target, sourceRevision, skipped } = job;
  const directory = job.kind === 'directory';
  const { files, folders } = await io.list({ folderId });
  const sourceFolder = folders.includes(path);
  const sourceFile = files.some((file) => file.path === path);
  const before = directory ? sourceFolder : sourceFile;
  let rebindPaths = !sourceFolder && !sourceFile;
  const destinationExists = directory ? folders.includes(target) : files.some((file) => file.path === target);
  const destinationVersion = async () => directory ? (await io.directoryIdentity({ folderId, path: target })).identity
    : (await io.revision({ folderId, path: target })).revision;
  let verifiedRevision: string | undefined;
  if (job.phase === 'prepared') {
    if (destinationExists && (directory || !before)) verifiedRevision = await destinationVersion();
    // 目标目录身份匹配即可恢复，原路径可能已被另一个目录占用。
    const recoveredDirectory = directory && verifiedRevision === sourceRevision;
    if (!recoveredDirectory && before) {
      if (hasAffectedDraft(await io.drafts(folderId), path, target, directory)) throw new Error('请先保存或另存相关文件的草稿');
      const outcome = destinationExists ? 'conflict' : (await (directory
        ? io.relocateDirectory({ folderId, path, target, expectedIdentity: sourceRevision })
        : io.relocate({ folderId, path, target, expectedRevision: sourceRevision }))).outcome;
      if (outcome === 'conflict') {
        await io.clear(folderId);
        return { moved: false, rebindPaths: false, updated: [], pending: [], skipped: [] };
      }
      rebindPaths = true;
    } else if (verifiedRevision !== sourceRevision) throw new Error('无法确认上次移动的结果，请检查原路径和目标路径');
    job = { ...job, phase: 'moved' };
    await io.store(job);
  } else if (!destinationExists) {
    throw new Error('目标位置已找不到移动后的原件，请检查路径');
  }

  const revision = verifiedRevision ?? await destinationVersion();
  let targetRevision = job.targetRevision;
  if (directory && revision !== sourceRevision) throw new Error('目标位置的目录已发生变化，请检查原目录和待更新链接');
  if (revision !== sourceRevision && revision !== targetRevision) {
    const targetPatch = job.patches.find((patch) => patch.path === target);
    if (!targetPatch || (await io.read({ folderId, path: target })).content !== targetPatch.content) {
      throw new Error('目标位置的文件内容已变化，请检查原文件和待更新链接');
    }
    // 自身的链接改写已成功，应用在保存新版本到任务记录前退出了。
    targetRevision = revision;
  }

  const updated: string[] = [];
  const pending: Patch[] = [];
  const drafts = new Set(await io.drafts(folderId));
  for (const patch of job.patches) {
    try {
      const current = await io.read({ folderId, path: patch.path });
      // 保存完成后才断开或退出，下次重试只需确认内容。
      if (current.content === patch.content) {
        if (patch.path === target) targetRevision = current.revision;
        continue;
      }
      if (!drafts.has(patch.path) && current.revision === patch.expected) {
        const result = await io.write({ folderId, ...patch });
        if (result.outcome === 'saved') {
          if (patch.path === target) targetRevision = result.revision;
          updated.push(patch.path);
          continue;
        }
      }
    } catch { /* 文件仍保留在待更新列表，下次可以重试。 */ }
    pending.push(patch);
  }
  if (pending.length) await io.store({ ...job, patches: pending, targetRevision });
  else await io.clear(folderId);
  return { moved: true, rebindPaths, updated, pending: pending.map((patch) => patch.path), skipped };
}
