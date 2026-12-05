import { createHash, randomUUID } from 'node:crypto';
import fs, {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { TextDecoder } from 'node:util';
import { attachmentMimeType, mediaKindForMime, type MediaKind } from '@code-reader/reading-formats/attachments';
import { VaultFileChanged, VaultPathOccupied } from '@code-reader/vault-sync/protocol';
import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';

const editableExtensions = new Set(Object.values(DOCUMENT_EXTENSIONS).flat());
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const STAGED_DIRECTORY = /^\.code-reader-stage-[a-f0-9-]{36}$/;
const PUBLICATION = '.publication.json';

export interface VaultFile {
  content: string;
  revision: string;
  modifiedAt: string;
  identity: string;
}

export interface VaultAttachment extends Omit<VaultFile, 'content'> {
  filePath: string;
  size: number;
  mimeType: string;
  type: MediaKind | 'document';
}

interface VaultPath {
  path: string;
  stamp: string;
  mimeType?: string;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function revision(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function fileIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
}

function fileStamp(stat: BigIntStats): string {
  return `${fileIdentity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export class VaultFiles {
  readonly root: string;

  constructor(root: string) {
    this.root = realpathSync(root);
    this.checkRoot();
  }

  list(): VaultPath[] {
    return this.scan();
  }

  inventory(): { files: VaultPath[]; directories: string[] } {
    const directories: string[] = [];
    return { files: this.scan((path) => directories.push(path)), directories };
  }

  private scan(onDirectory?: (path: string) => void): VaultPath[] {
    this.checkRoot();
    const files: VaultPath[] = [];
    const visit = (directory: string, prefix: string) => {
      let entries = readdirSync(directory, { withFileTypes: true });
      const interrupted = entries.filter((entry) => entry.isDirectory() && STAGED_DIRECTORY.test(entry.name));
      for (const entry of interrupted) this.recoverStaged(join(directory, entry.name));
      if (interrupted.length) entries = readdirSync(directory, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name.includes('\\')) continue;
        const path = prefix + entry.name;
        if (entry.isDirectory()) {
          onDirectory?.(path);
          visit(join(directory, entry.name), `${path}/`);
        } else if (entry.isFile()) {
          const mimeType = attachmentMimeType(entry.name);
          if (!mimeType && !editableExtensions.has(extname(entry.name).toLowerCase())) continue;
          const stat = lstatSync(join(directory, entry.name), { bigint: true, throwIfNoEntry: false });
          if (stat?.isFile()) {
            files.push({ path, stamp: fileStamp(stat), mimeType });
          }
        }
      }
    };
    visit(this.root, '');
    return files;
  }

  read(relative: string): VaultFile | null {
    try {
      return this.readFile(this.resolve(relative));
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  /** 大附件只读取文件元数据，由阅读器或播放器按需加载原始内容。 */
  attachment(relative: string): VaultAttachment | null {
    const mimeType = attachmentMimeType(relative);
    if (!mimeType) return null;
    try {
      return this.inspectAttachment(this.resolve(relative, false, true), mimeType);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  hasPath(relative: string): boolean {
    try {
      return Boolean(lstatSync(this.resolve(relative), { throwIfNoEntry: false }));
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  byteStamp(relative: string): string | null {
    try {
      const stat = lstatSync(this.resolve(relative, false, Boolean(attachmentMimeType(relative))), { bigint: true });
      if (!stat.isFile()) throw new VaultPathOccupied('知识库路径没有指向普通文件');
      return fileStamp(stat);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  /** 大小写不敏感的磁盘上，检查目录项的原始拼写。 */
  hasExactPath(relative: string): boolean {
    let directory = this.root;
    for (const part of relative.split('/')) {
      this.checkComponent(part);
      try {
        if (!lstatSync(directory).isDirectory() || !readdirSync(directory).includes(part)) return false;
      } catch (error) {
        if (missing(error)) return false;
        throw error;
      }
      directory = join(directory, part);
    }
    return true;
  }

  /** 按扫描时的版本读取原始字节，读到一半被改写时整个流失败。 */
  async *readBytes(relative: string, expected: string): AsyncGenerator<Buffer> {
    let file;
    try {
      file = await open(this.resolve(relative, false, Boolean(attachmentMimeType(relative))),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (missing(error)) throw new VaultFileChanged();
      throw error;
    }
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || fileStamp(before) !== expected) throw new VaultFileChanged();
      const stream = file.createReadStream({ autoClose: false });
      try {
        for await (const chunk of stream) yield chunk as Buffer;
        if (fileStamp(await file.stat({ bigint: true })) !== expected) throw new VaultFileChanged();
      } finally {
        stream.destroy();
      }
    } finally {
      await file.close();
    }
  }

  /** 收完并校验输入后，再用磁盘版本条件发布，读取失败不会留下半个文件。 */
  async writeBytes(relative: string, bytes: AsyncIterable<Uint8Array>, expected: string | null): Promise<void> {
    const attachment = Boolean(attachmentMimeType(relative));
    let destination: string;
    try {
      destination = this.resolve(relative, expected === null, attachment);
    } catch (error) {
      if (missing(error)) throw new VaultFileChanged();
      throw error;
    }
    const temporary = join(dirname(destination), `.code-reader-${randomUUID()}.tmp`);
    const mode = this.fileMode(destination);
    const file = await open(temporary, 'wx', mode ?? 0o600);
    try {
      let identity: string;
      try {
        for await (const chunk of bytes) await file.writeFile(chunk);
        if (mode !== undefined) await file.chmod(mode);
        await file.sync();
        identity = fileIdentity(await file.stat({ bigint: true }));
      } finally {
        await file.close();
      }
      this.resolve(relative, false, attachment);
      this.publishTemporary(temporary, destination, expected, identity, true);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  createDirectory(relative: string): void {
    this.directory(relative.split('/'), true);
  }

  moveDirectory(from: string, to: string): void {
    const source = this.directory(from.split('/'), false);
    const components = to.split('/');
    const leaf = components.pop()!;
    this.checkComponent(leaf);
    const target = join(this.directory(components, true), leaf);
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('目标位置已有同名文件或文件夹');
    renameSync(source, target);
  }

  /** 新文档独占文件名；已有文档仅在磁盘版本符合预期时替换。 */
  save(relative: string, content: string, expected: string | null): VaultFile {
    this.checkRoot();
    let destination: string;
    try {
      destination = this.resolve(relative, expected === null);
    } catch (error) {
      if (expected !== null && missing(error)) throw new Error('文件已被外部修改或移除');
      throw error;
    }
    const buffer = Buffer.from(content, 'utf8');
    const temporary = join(dirname(destination), `.code-reader-${randomUUID()}.tmp`);
    const mode = this.fileMode(destination);
    const descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode ?? 0o600);
    try {
      let modifiedAt: string;
      let identity: string;
      try {
        writeFileSync(descriptor, buffer);
        if (mode !== undefined) fchmodSync(descriptor, mode);
        fsyncSync(descriptor);
        const stat = fstatSync(descriptor, { bigint: true });
        modifiedAt = stat.mtime.toISOString();
        identity = fileIdentity(stat);
      } finally {
        closeSync(descriptor);
      }

      this.publishTemporary(temporary, destination, expected, identity);
      return { content, revision: revision(buffer), modifiedAt, identity };
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  private publishTemporary(temporary: string, destination: string, expected: string | null, identity: string, stamp = false): void {
    const install = () => {
      try {
        fs.linkSync(temporary, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new VaultFileChanged(expected === null);
        throw error;
      }
    };
    if (expected === null) install();
    else this.publishFromSource(destination, destination, expected, install, stamp, identity);
  }

  move(from: string, to: string, expected: string): string {
    const mimeType = attachmentMimeType(from);
    if (mimeType !== attachmentMimeType(to)) throw new Error('不能更改附件文件类型');
    const source = this.resolve(from, false, Boolean(mimeType));
    const destination = this.resolve(to, true, Boolean(mimeType));
    if (source === destination) return expected;
    this.relocate(source, destination, expected, Boolean(mimeType));
    return mimeType ? this.inspectAttachment(destination, mimeType)!.revision : expected;
  }

  /** 与文件夹一起管理可恢复的删除；不在原路径覆盖任何文件。 */
  trash(relative: string, expected: string): void {
    this.trashFile(relative, expected, Boolean(attachmentMimeType(relative)));
  }

  trashBytes(relative: string, expected: string): void {
    this.trashFile(relative, expected, true);
  }

  private trashFile(relative: string, expected: string, stamp: boolean): void {
    let source: string;
    try {
      source = this.resolve(relative, false, Boolean(attachmentMimeType(relative)));
    } catch (error) {
      if (missing(error)) throw new VaultFileChanged();
      throw error;
    }
    const trash = join(this.root, '.trash');
    try {
      mkdirSync(trash);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      if (!lstatSync(trash).isDirectory()) throw new Error('知识库回收站不可用');
    }
    this.relocate(source, join(trash, `${randomUUID()}-${basename(source)}`), expected, stamp);
  }

  private relocate(source: string, destination: string, expected: string, stamp: boolean): void {
    this.publishFromSource(source, destination, expected, (staged) => {
      try {
        fs.linkSync(staged, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new Error('文件夹内已有同名文件');
        throw error;
      }
    }, stamp);
  }

  /** 原子取走待处理的目录项；外部编辑器随后在原路径写回的文件不会被删除或覆盖。 */
  private publishFromSource(
    source: string, destination: string, expected: string, publish: (staged: string) => void, stamp = false, identity?: string
  ): void {
    const read = (path: string) => {
      if (!stamp) return this.readFile(path);
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      return stat?.isFile() ? { revision: fileStamp(stat), identity: fileIdentity(stat) } : null;
    };
    const file = read(source);
    if (file?.revision !== expected) throw new VaultFileChanged();
    const directory = join(dirname(source), `.code-reader-stage-${randomUUID()}`);
    mkdirSync(directory);
    const staged = join(directory, basename(source));
    const manifest = join(directory, PUBLICATION);
    const publication = { destination, identity: identity ?? file.identity };
    try {
      writeFileSync(manifest, JSON.stringify(publication), { flag: 'wx' });
      renameSync(source, staged);
    } catch (error) {
      this.removeStageDirectory(directory);
      if (missing(error)) throw new VaultFileChanged();
      throw error;
    }
    let updatedDuringPublish = false;
    try {
      // 重命名可能改变 ctime；其余元数据仍需匹配刚确认的二进制版本。
      const stagedFile = read(staged);
      const withoutChangeTime = (stamp: string) => stamp.slice(0, stamp.lastIndexOf(':'));
      const matches = stagedFile && (stamp
        ? withoutChangeTime(stagedFile.revision) === withoutChangeTime(expected)
        : stagedFile.revision === expected);
      if (!matches) throw new VaultFileChanged();
      const beforePublish = identity ? fileStamp(lstatSync(staged, { bigint: true })) : null;
      if (beforePublish) writeFileSync(manifest, JSON.stringify({ ...publication, stagedStamp: beforePublish }), { flush: true });
      publish(staged);
      updatedDuringPublish = beforePublish !== null && fileStamp(lstatSync(staged, { bigint: true })) !== beforePublish;
    } catch (error) {
      this.restoreSource(staged, source);
      throw error;
    }
    if (updatedDuringPublish) this.restoreSource(staged, source);
    else this.cleanupStaged(staged);
  }

  private restoreSource(staged: string, source: string): void {
    try {
      fs.linkSync(staged, source);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw new Error(`无法恢复源文件，文件保留在 ${staged}`);
      const recovered = join(dirname(source), `文件冲突-${randomUUID()}${extname(source)}`);
      try {
        fs.linkSync(staged, recovered);
      } catch {
        throw new Error(`无法恢复源文件，文件保留在 ${staged}`);
      }
    }
    this.cleanupStaged(staged);
  }

  private cleanupStaged(path: string): void {
    try {
      unlinkSync(path);
      this.removeStageDirectory(dirname(path));
    } catch (error) {
      console.error('[Vault] 清理已处理的临时文件失败:', path, error);
    }
  }

  private removeStageDirectory(directory: string): void {
    rmSync(join(directory, PUBLICATION), { force: true });
    rmdirSync(directory);
  }

  /** 崩溃后检查发布结果；原始文件仍在暂存目录时，恢复到原处或冲突副本。 */
  private recoverStaged(directory: string): void {
    try {
      const paths = readdirSync(directory);
      const files = paths.filter((name) => name !== PUBLICATION);
      if (!files.length) {
        this.removeStageDirectory(directory);
        return;
      }
      const [name] = files;
      if (files.length !== 1 || !name) return;
      this.checkComponent(name);
      const staged = join(directory, name);
      if (!lstatSync(staged).isFile()) return;
      const published = this.hasPublished(directory, staged);
      if (published) this.cleanupStaged(staged);
      else this.restoreSource(staged, join(dirname(directory), name));
    } catch (error) {
      console.error('[Vault] 恢复中断的文件操作失败:', directory, error);
    }
  }

  private hasPublished(directory: string, staged: string): boolean {
    try {
      const data = JSON.parse(readFileSync(join(directory, PUBLICATION), 'utf8')) as {
        destination?: string; identity?: string; stagedStamp?: string;
      };
      if (typeof data.destination !== 'string' || !data.identity) return false;
      const stat = lstatSync(data.destination, { bigint: true, throwIfNoEntry: false });
      return Boolean(stat?.isFile() && fileIdentity(stat) === data.identity &&
        (!data.stagedStamp || data.stagedStamp === fileStamp(lstatSync(staged, { bigint: true }))));
    } catch {
      return false;
    }
  }

  private checkRoot(): void {
    if (!lstatSync(this.root).isDirectory() || realpathSync(this.root) !== this.root) {
      throw new Error('文件夹知识库目录不可用');
    }
  }

  private resolve(relative: string, createParents = false, attachment = false): string {
    const parts = relative.split('/');
    const name = parts.pop()!;
    this.checkComponent(name);
    const supported = attachment ? attachmentMimeType(name) : editableExtensions.has(extname(name).toLowerCase());
    if (!supported) throw new Error('无效的知识库文件类型');
    return join(this.directory(parts, createParents), name);
  }

  private inspectAttachment(filePath: string, mimeType: string): VaultAttachment | null {
    const stat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    return {
      filePath,
      mimeType,
      type: mediaKindForMime(mimeType) ?? 'document',
      size: Number(stat.size),
      revision: fileStamp(stat),
      modifiedAt: stat.mtime.toISOString(),
      identity: fileIdentity(stat),
    };
  }

  private checkComponent(name: string): void {
    if (!name || name.startsWith('.') || /[/\\\u0000]/.test(name) || (process.platform === 'win32' && name.includes(':'))) {
      throw new Error('无效的知识库文件路径');
    }
  }

  private directory(parts: string[], createParents: boolean): string {
    this.checkRoot();
    let directory = this.root;
    for (const part of parts) {
      this.checkComponent(part);
      directory = join(directory, part);
      try {
        if (!lstatSync(directory).isDirectory()) throw new VaultPathOccupied('无法访问知识库文件夹');
      } catch (error) {
        if (!createParents || !missing(error)) throw error;
        mkdirSync(directory);
      }
    }
    return directory;
  }

  private fileMode(path: string): number | undefined {
    try {
      const stat = lstatSync(path);
      if (!stat.isFile()) throw new VaultPathOccupied('知识库路径没有指向普通文件');
      return stat.mode & 0o777;
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }

  private readFile(path: string): VaultFile | null {
    let descriptor: number;
    try {
      descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    try {
      const stat = fstatSync(descriptor, { bigint: true });
      if (!stat.isFile()) throw new Error('知识库路径没有指向普通文件');
      const bytes = readFileSync(descriptor);
      return {
        content: decoder.decode(bytes),
        revision: revision(bytes),
        modifiedAt: stat.mtime.toISOString(),
        identity: fileIdentity(stat),
      };
    } finally {
      closeSync(descriptor);
    }
  }
}
