import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { attachmentMimeType, mediaKindForMime, type MediaKind } from '@code-reader/reading-formats/attachments';
import type { HostedWebsiteFile, HostedWebsiteStage } from './hosted-website';
import { matchesWebsiteMedia } from './site-media';

const ASSET_TYPES = new Set('png jpg jpeg gif webp avif bmp mp3 wav ogg m4a flac mp4 webm ogv pdf'.split(' '));
const ROOT_FILES = ['index.html', 'styles.css'];
const DIRECTORIES = ['pages', 'assets'] as const;
type Subdirectory = typeof DIRECTORIES[number];

interface Attachment {
  filePath: string;
  root: string;
  type: MediaKind | 'document';
}

export interface WebsiteExportSourceScope {
  identity: object;
  isCurrent(): boolean;
  attachment(id: string): Attachment | null;
}

export interface WebsiteExportScope extends WebsiteExportSourceScope {
  pickDirectory(): Promise<string | null>;
}

type HostedPublisher = (stage: HostedWebsiteStage) => Promise<string>;

interface Directory {
  path: string;
  identity: string;
}

interface Job {
  id: string;
  owner: object;
  scope: WebsiteExportScope;
  publishHosted?: HostedPublisher;
  controller: AbortController;
  parent?: Directory;
  root?: Directory;
  directories: Map<Subdirectory, Directory>;
  files: Map<string, string>;
  tail: Promise<void>;
  selecting: boolean;
  closing: boolean;
  failed: boolean;
}

function directoryIdentity(stat: { dev: bigint; ino: bigint }): string {
  return `${stat.dev}:${stat.ino}`;
}

function fileStamp(stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): string {
  return `${directoryIdentity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function directory(path: string): Promise<Directory> {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || await realpath(path) !== path) throw new Error('网站导出目录已失效');
  return { path, identity: directoryIdentity(stat) };
}

async function checkDirectory(expected: Directory): Promise<void> {
  if ((await directory(expected.path)).identity !== expected.identity) throw new Error('网站导出目录已变化');
}

async function regularFileStamp(path: string): Promise<string> {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile()) throw new Error('网站文件已变化');
  return fileStamp(stat);
}

function validatePath(path: string, kind: 'text' | 'asset'): void {
  if (typeof path !== 'string' || path.trim() !== path) throw new Error('网站文件路径无效');
  if (kind === 'text' && ROOT_FILES.includes(path)) return;
  const match = /^(pages|assets)\/([A-Za-z0-9_-]{1,128})\.([a-z0-9]{1,8})$/.exec(path);
  if (!match || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(match[2]!) ||
      (kind === 'text' ? match[1] !== 'pages' || match[3] !== 'html'
        : match[1] !== 'assets' || !ASSET_TYPES.has(match[3]!))) {
    throw new Error('网站文件路径无效');
  }
}

async function authorizedSource(attachment: Attachment, target: string): Promise<string> {
  const extension = extname(target);
  const mime = attachmentMimeType(attachment.filePath);
  const type = mime === 'application/pdf' ? 'document' : mime && mediaKindForMime(mime);
  if (!isAbsolute(attachment.filePath) || extname(attachment.filePath).toLowerCase() !== extension ||
      type !== attachment.type) throw new Error('附件格式与网站资源不匹配');
  const pathWithinRoot = relative(attachment.root, attachment.filePath);
  if (!pathWithinRoot || pathWithinRoot === '..' || pathWithinRoot.startsWith(`..${sep}`) || isAbsolute(pathWithinRoot)) {
    throw new Error('附件位于当前知识库之外');
  }
  if (!(await lstat(attachment.root)).isDirectory()) throw new Error('附件目录已变化');
  const path = join(await realpath(attachment.root), pathWithinRoot);
  if (await realpath(path) !== path) throw new Error('附件路径已变化');
  return path;
}

async function checkOpenSource(source: string, input: FileHandle): Promise<string> {
  const stat = await input.stat({ bigint: true });
  if (!stat.isFile() || await realpath(source) !== source || fileStamp(stat) !== await regularFileStamp(source)) {
    throw new Error('所选附件已变化');
  }
  return fileStamp(stat);
}

async function openAttachment(scope: WebsiteExportSourceScope, path: string, itemId: string) {
  const attachment = typeof itemId === 'string' && itemId ? scope.attachment(itemId) : null;
  if (!attachment) throw new Error('所选附件已不存在');
  const source = await authorizedSource(attachment, path);
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    return { source, input, stamp: await checkOpenSource(source, input) };
  } catch (error) {
    await input.close();
    throw error;
  }
}

async function writeOutput(job: Job, path: string, target: string, write: (output: FileHandle) => Promise<void>): Promise<void> {
  const output = await open(target, 'wx');
  try {
    await write(output);
  } finally {
    try {
      // 以创建该文件的描述符为准。写入失败的残留也只在版本仍相符时清理。
      job.files.set(path, fileStamp(await output.stat({ bigint: true })));
    } finally {
      await output.close();
    }
  }
}

async function cleanOwnedDirectory(dir: Directory): Promise<void> {
  if (!await stillOwnsDirectory(dir)) return;
  try {
    await rmdir(dir.path);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

function stillOwnsDirectory(dir: Directory): Promise<boolean> {
  return checkDirectory(dir).then(() => true, () => false);
}

/** 每个渲染页面独占一个暂存任务，提交前只写入目标目录内的隐藏目录。 */
export class WebsitePublications {
  private readonly jobs = new Map<string, Job>();
  private readonly owners = new Map<object, Job>();
  private readonly revisionKeys = new WeakMap<object, WeakMap<object, Buffer>>();

  async inspect(owner: object, scope: WebsiteExportSourceScope, assets: unknown): Promise<string[]> {
    if (!scope.isCurrent()) throw new Error('当前知识库已变化，请重新导出');
    if (!Array.isArray(assets)) throw new Error('网站附件列表无效');
    const revisions: string[] = [];
    for (const asset of assets) {
      if (!asset || typeof asset !== 'object' || typeof asset.path !== 'string' || typeof asset.itemId !== 'string') {
        throw new Error('网站附件无效');
      }
      const { path, itemId } = asset as { path: string; itemId: string };
      validatePath(path, 'asset');
      const { source, input, stamp } = await openAttachment(scope, path, itemId);
      try {
        if (!await matchesWebsiteMedia(extname(path), input)) throw new Error('附件内容与网站资源格式不匹配');
        if (await checkOpenSource(source, input) !== stamp) throw new Error('检查时所选附件已变化，请重新导出');
      } finally {
        await input.close();
      }
      if (!scope.isCurrent()) throw new Error('当前知识库已变化，请重新导出');
      revisions.push(this.revision(owner, scope, path, itemId, source, stamp));
    }
    return revisions;
  }

  begin(owner: object, scope: WebsiteExportScope): Promise<{ id: string } | null> {
    return this.beginJob(owner, scope);
  }

  async beginHosted(owner: object, scope: WebsiteExportSourceScope, parent: string, publish: HostedPublisher): Promise<{ id: string }> {
    const job = await this.beginJob(owner, { ...scope, pickDirectory: async () => parent }, publish);
    if (!job) throw new Error('网站暂存目录尚未就绪。');
    return job;
  }

  private async beginJob(owner: object, scope: WebsiteExportScope, publishHosted?: HostedPublisher): Promise<{ id: string } | null> {
    if (this.owners.has(owner)) throw new Error('已有网站正在导出');
    const job: Job = { id: randomUUID(), owner, scope, publishHosted, controller: new AbortController(),
      directories: new Map(), files: new Map(), tail: Promise.resolve(), selecting: true, closing: false, failed: false };
    this.assertCurrent(job);
    this.jobs.set(job.id, job);
    this.owners.set(owner, job);
    try {
      const result = await this.enqueue(job, async () => {
        this.assertCurrent(job);
        const selected = await scope.pickDirectory();
        job.selecting = false;
        if (!selected) return null;
        this.assertCurrent(job);
        job.parent = await directory(await realpath(selected));
        await checkDirectory(job.parent);
        this.assertCurrent(job);
        job.root = await directory(await mkdtemp(join(job.parent.path, '.code-reader-site-')));
        for (const part of DIRECTORIES) {
          const path = join(job.root.path, part);
          await mkdir(path);
          job.directories.set(part, await directory(path));
        }
        await this.checkStage(job);
        this.assertCurrent(job);
        return { id: job.id };
      });
      if (result === null && !job.closing) await this.discard(job);
      return result;
    } catch (error) {
      if (!job.closing) await this.discard(job);
      throw error;
    }
  }

  async write(owner: object, id: string, path: string, content: string): Promise<void> {
    await this.mutate(owner, id, path, 'text', async (target, job) => {
      if (typeof content !== 'string') throw new Error('网站正文无效');
      await writeOutput(job, path, target, (output) => output.writeFile(content, { encoding: 'utf8', signal: job.controller.signal }));
    });
  }

  async copy(owner: object, id: string, path: string, itemId: string, expectedRevision: string): Promise<void> {
    await this.mutate(owner, id, path, 'asset', async (target, job) => {
      const { source, input, stamp } = await openAttachment(job.scope, path, itemId);
      try {
        if (expectedRevision !== this.revision(owner, job.scope, path, itemId, source, stamp)) {
          throw new Error('预览后所选附件已变化，请重新检查发布内容');
        }
        if (!await matchesWebsiteMedia(extname(path), input)) throw new Error('附件内容与网站资源格式不匹配');
        this.assertCurrent(job);
        await this.checkStage(job);
        this.assertCurrent(job);
        const readStream = input.createReadStream({ autoClose: false, start: 0 });
        const signal = job.controller.signal;
        try {
          await writeOutput(job, path, target, (output) => pipeline(readStream, async (chunks) => {
            for await (const chunk of chunks) await output.writeFile(chunk, { signal });
          }, { signal }));
          if (await checkOpenSource(source, input) !== stamp) {
            throw new Error('导出时所选附件已变化，请重新导出');
          }
        } finally {
          readStream.destroy();
        }
      } finally {
        await input.close();
      }
    });
  }

  finish(owner: object, id: string, commit: boolean): Promise<string | null> {
    return this.finishJob(owner, id, commit, false);
  }

  finishHosted(owner: object, id: string, commit: boolean): Promise<string | null> {
    return this.finishJob(owner, id, commit, true);
  }

  private async finishJob(owner: object, id: string, commit: boolean, hosted: boolean): Promise<string | null> {
    if (typeof commit !== 'boolean') throw new Error('网站导出的完成状态无效');
    const job = this.jobs.get(id);
    if (!job && !commit) return null;
    if (!job || job.owner !== owner || job.closing || Boolean(job.publishHosted) !== hosted) throw new Error('网站导出任务已失效');
    if (!commit) {
      await this.discard(job);
      return null;
    }

    job.closing = true;
    return this.enqueue(job, async () => {
      let published = false;
      try {
        this.assertCurrent(job);
        if (job.failed || !ROOT_FILES.every((file) => job.files.has(file))) throw new Error('网站文件未完成，无法导出');
        const files = await this.verifyStage(job);
        if (job.publishHosted) return await job.publishHosted(this.hostedStage(job, files));
        const root = job.root!;
        const target = join(job.parent!.path, `Code Reader 网站-${randomUUID()}`);
        try {
          await lstat(target);
          throw new Error('网站目标目录已存在，请重新导出');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        await this.checkStage(job);
        this.assertCurrent(job);
        await rename(root.path, target);
        published = true;
        return target;
      } finally {
        await this.release(job, !published);
      }
    });
  }

  async abortOwner(owner: object): Promise<void> {
    const job = this.owners.get(owner);
    if (!job) return;
    if (job.selecting) {
      job.closing = true;
      job.controller.abort();
      await this.release(job, false);
    } else if (job.closing) {
      job.controller.abort();
      await job.tail;
    } else {
      await this.discard(job);
    }
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.owners.keys()].map((owner) => this.abortOwner(owner)));
  }

  private async mutate(owner: object, id: string, path: string, kind: 'text' | 'asset',
                       action: (target: string, job: Job) => Promise<void>): Promise<void> {
    const job = this.jobs.get(id);
    if (!job || job.owner !== owner || job.closing) throw new Error('网站导出任务已失效');
    await this.enqueue(job, async () => {
      try {
        this.assertCurrent(job);
        validatePath(path, kind);
        await this.checkStage(job);
        this.assertCurrent(job);
        const target = join(job.root!.path, path);
        await action(target, job);
        this.assertCurrent(job);
        await this.checkStage(job);
        if (job.files.get(path) !== await regularFileStamp(target)) throw new Error('网站文件已变化');
      } catch (error) {
        job.failed = true;
        throw error;
      }
    });
  }

  private revision(owner: object, scope: WebsiteExportSourceScope, path: string, itemId: string, source: string, stamp: string): string {
    let databases = this.revisionKeys.get(owner);
    if (!databases) {
      databases = new WeakMap();
      this.revisionKeys.set(owner, databases);
    }
    let key = databases.get(scope.identity);
    if (!key) {
      key = randomBytes(32);
      databases.set(scope.identity, key);
    }
    return createHmac('sha256', key).update(JSON.stringify([itemId, path, source, stamp])).digest('hex');
  }

  private enqueue<T>(job: Job, action: () => Promise<T>): Promise<T> {
    const result = job.tail.then(action);
    job.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private assertCurrent(job: Job): void {
    if (job.controller.signal.aborted || !job.scope.isCurrent()) throw new Error('知识库或导出窗口已变化，请重新导出');
  }

  private async checkStage(job: Job): Promise<void> {
    if (!job.parent || !job.root) throw new Error('网站导出目录尚未就绪');
    await Promise.all([job.parent, job.root, ...job.directories.values()].map(checkDirectory));
  }

  private async verifyStage(job: Job): Promise<HostedWebsiteFile[]> {
    await this.checkStage(job);
    const names = new Map<string, Set<string>>([['', new Set(DIRECTORIES)], ...DIRECTORIES.map((part) => [part, new Set<string>()] as const)]);
    const files: HostedWebsiteFile[] = [];
    for (const [path, expected] of job.files) {
      const [first, second] = path.split('/');
      names.get(second ? first! : '')!.add(second ?? first!);
      const stat = await lstat(join(job.root!.path, path), { bigint: true });
      if (!stat.isFile() || fileStamp(stat) !== expected) throw new Error('网站文件已变化');
      files.push({ path, size: Number(stat.size) });
    }
    for (const [part, expected] of names) {
      const actual = await readdir(join(job.root!.path, part));
      if (actual.length !== expected.size || actual.some((name) => !expected.has(name))) throw new Error('网站暂存目录中有其他文件');
    }
    return files;
  }

  private hostedStage(job: Job, files: readonly HostedWebsiteFile[]): HostedWebsiteStage {
    const sizes = new Map(files.map(({ path, size }) => [path, size]));
    return {
      files, signal: job.controller.signal,
      verify: async () => {
        this.assertCurrent(job);
        await this.verifyStage(job);
        this.assertCurrent(job);
      },
      withFile: async ({ path, size }, send) => {
        const expected = job.files.get(path);
        if (expected === undefined || sizes.get(path) !== size) throw new Error('网站文件未登记。');
        await this.checkStage(job);
        this.assertCurrent(job);
        const location = join(job.root!.path, path);
        const input = await open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (await checkOpenSource(location, input) !== expected) throw new Error('网站文件已变化');
          this.assertCurrent(job);
          // 限定读取范围，上传时若文件被替换或更改则拒绝提交整批站点。
          const stream = size === 0 ? Readable.from([]) : input.createReadStream({ autoClose: false, start: 0, end: size - 1 });
          try {
            await send(stream);
            if (await checkOpenSource(location, input) !== expected) throw new Error('网站文件已变化');
            this.assertCurrent(job);
          } finally {
            stream.destroy();
          }
        } finally {
          await input.close();
        }
      },
    };
  }

  private async discard(job: Job): Promise<void> {
    job.closing = true;
    job.controller.abort();
    await this.enqueue(job, () => this.release(job, true));
  }

  private async release(job: Job, remove: boolean): Promise<void> {
    try {
      if (remove && job.root && job.parent && await stillOwnsDirectory(job.parent) && await stillOwnsDirectory(job.root)) {
        // 只移除仍与写入时版本相符的输出，其余暂存内容和所在目录保留。
        for (const [path, expected] of job.files) {
          const parent = path.includes('/') ? job.directories.get(path.split('/')[0] as Subdirectory) : job.root;
          if (!parent || !await stillOwnsDirectory(parent)) continue;
          const target = join(job.root.path, path);
          const stamp = await regularFileStamp(target).catch(() => undefined);
          if (stamp === expected) {
            await unlink(target).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error;
            });
          }
        }
        for (const dir of job.directories.values()) await cleanOwnedDirectory(dir);
        await cleanOwnedDirectory(job.root);
      }
    } finally {
      this.jobs.delete(job.id);
      if (this.owners.get(job.owner) === job) this.owners.delete(job.owner);
    }
  }
}
