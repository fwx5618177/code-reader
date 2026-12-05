// @vitest-environment node
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WebsitePublications, type WebsiteExportScope } from '../site-publication';

let root: string;
let output: string;
let attachments: string;
let current: object;
let jobs: WebsitePublications;
const owner = {};
const anotherOwner = {};
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+y3soAAAAASUVORK5CYII=', 'base64');
const changedImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4ICcEAAMiASG4+pdKAAAAAElFTkSuQmCC', 'base64');
const asset = { itemId: 'registered', path: 'assets/file-a1.png' };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'code-reader-website-test-'));
  output = join(root, '导出');
  attachments = join(root, '附件');
  await Promise.all([mkdir(output), mkdir(attachments)]);
  await writeFile(join(attachments, '图.PNG'), image);
  current = {};
  jobs = new WebsitePublications();
});

afterEach(async () => {
  await jobs.dispose();
  await rm(root, { recursive: true, force: true });
});

function scope(overrides: Partial<WebsiteExportScope> = {}): WebsiteExportScope {
  const opened = current;
  return {
    identity: opened,
    isCurrent: () => opened === current,
    pickDirectory: async () => output,
    attachment: (id) => id === 'registered' ? { filePath: join(attachments, '图.PNG'), root: attachments, type: 'image' } : null,
    ...overrides,
  };
}

async function begin(): Promise<string> {
  const result = await jobs.begin(owner, scope());
  expect(result).not.toBeNull();
  return result!.id;
}

async function page(id: string): Promise<void> {
  await Promise.all([
    jobs.write(owner, id, 'index.html', '<!doctype html><h1>静态网站</h1>'),
    jobs.write(owner, id, 'styles.css', 'body { color: black; }'),
    jobs.write(owner, id, 'pages/note-a1.html', '<!doctype html><p>笔记</p>'),
  ]);
}

it('完整站点一次发布到新目录，并保留此前发布的站点', async () => {
  await mkdir(join(output, 'previous-site'));
  await writeFile(join(output, 'previous-site', 'index.html'), '过去版本');
  const id = await begin();
  await page(id);
  const [revision] = await jobs.inspect(owner, scope(), [asset]);
  await jobs.copy(owner, id, asset.path, asset.itemId, revision!);
  expect((await readdir(output)).filter((name) => !name.startsWith('.'))).toEqual(['previous-site']);

  const path = await jobs.finish(owner, id, true);
  expect(path).not.toBeNull();
  expect(await readFile(join(path!, 'index.html'), 'utf8')).toContain('静态网站');
  expect(await readFile(join(path!, 'assets/file-a1.png'))).toEqual(image);
  expect(await readFile(join(output, 'previous-site', 'index.html'), 'utf8')).toBe('过去版本');
  expect(new Set(await readdir(output))).toEqual(new Set(['previous-site', basename(path!)]));
  await expect(jobs.finish(owner, id, false)).resolves.toBeNull();
});

it('托管发布只读取已登记资源，共用暂存校验且不能用本地接口提交或取消', async () => {
  const files = new Map<string, Buffer>();
  const publicUrl = 'https://example.test/sites/project/';
  const { id } = await jobs.beginHosted(owner, scope(), output, async (stage) => {
    expect(stage.files.map((file) => file.path)).toEqual(['index.html', 'styles.css', 'pages/note-a1.html', asset.path]);
    for (const file of stage.files) await stage.withFile(file, async (stream) => {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      files.set(file.path, Buffer.concat(chunks));
    });
    await stage.verify();
    return publicUrl;
  });
  await page(id);
  const [revision] = await jobs.inspect(owner, scope(), [asset]);
  await jobs.copy(owner, id, asset.path, asset.itemId, revision!);
  await expect(jobs.finish(owner, id, true)).rejects.toThrow();
  await expect(jobs.finish(owner, id, false)).rejects.toThrow();
  await expect(jobs.finishHosted(anotherOwner, id, false)).rejects.toThrow();
  await expect(jobs.finishHosted(owner, id, true)).resolves.toBe(publicUrl);
  expect(files.get(asset.path)).toEqual(image);
  expect(await readdir(output)).toEqual([]);
  await expect(jobs.finishHosted(owner, id, false)).resolves.toBeNull();

  const local = await begin();
  await expect(jobs.finishHosted(owner, local, true)).rejects.toThrow();
  await jobs.finish(owner, local, false);
});

it('渲染窗口结束后中止进行中的托管上传并移除暂存', async () => {
  let uploading!: () => void;
  const started = new Promise<void>((resolve) => { uploading = resolve; });
  const { id } = await jobs.beginHosted(owner, scope(), output, async (stage) => new Promise<string>((_, reject) => {
    stage.signal.addEventListener('abort', () => reject(new Error('上传已中止')), { once: true });
    uploading();
  }));
  await page(id);
  const publishing = expect(jobs.finishHosted(owner, id, true)).rejects.toThrow(/中止/);
  await started;
  await jobs.abortOwner(owner);
  await publishing;
  expect(await readdir(output)).toEqual([]);
});

it('目录选择取消不留下临时目录，也不占用后续导出的名额', async () => {
  await expect(jobs.begin(owner, scope({ pickDirectory: async () => null }))).resolves.toBeNull();
  expect(await readdir(output)).toEqual([]);
  const id = await begin();
  await expect(jobs.begin(owner, scope())).rejects.toThrow();
  await jobs.finish(owner, id, false);
  expect(await readdir(output)).toEqual([]);
});

it('未完成和写入失败的任务都无法提交，取消可以重试', async () => {
  const incomplete = await begin();
  await jobs.write(owner, incomplete, 'index.html', '未完成');
  await expect(jobs.finish(owner, incomplete, true)).rejects.toThrow();
  expect(await readdir(output)).toEqual([]);

  const broken = await begin();
  await page(broken);
  await expect(jobs.copy(owner, broken, 'assets/file-a1.png', 'missing', '')).rejects.toThrow();
  await expect(jobs.finish(owner, broken, true)).rejects.toThrow();
  expect(await readdir(output)).toEqual([]);
});

it('禁止路径穿越、非站点资源、设备文件名和现有暂存文件覆盖', async () => {
  const id = await begin();
  await page(id);
  for (const path of ['../escape.html', 'pages/../escape.html', 'pages\\a.html', '/index.html',
    'pages/nul.html', 'pages/escape.html\n', 'pages/x.js', 'assets/x.png', 'index.html']) {
    await expect(jobs.write(owner, id, path, '外部内容')).rejects.toThrow();
  }
  for (const path of ['assets/x.svg', 'assets/x.jpeg', 'assets/x.png\n', 'assets/file-a1.png/ghost.png']) {
    await expect(jobs.copy(owner, id, path, 'registered', '')).rejects.toThrow();
  }
  await expect(jobs.finish(owner, id, false)).resolves.toBeNull();
  expect(await readdir(output)).toEqual([]);
  expect(await readdir(root)).toHaveLength(2);
});

it('用媒体条目的受管根路径约束附件，拒绝外部文件、目录链接和不同的文件类型', async () => {
  const outside = join(root, '原文.png');
  await writeFile(outside, image);
  await symlink(root, join(attachments, '链接'), 'junction');
  const linkedRoot = join(root, '改向附件目录');
  await symlink(root, linkedRoot, 'junction');
  const id = (await jobs.begin(owner, scope({
    attachment: (id) => id === 'linked-root' ? { filePath: join(linkedRoot, '原文.png'), root: linkedRoot, type: 'image' }
      : { filePath: id === 'outside' ? outside : id === 'linked' ? join(attachments, '链接', '原文.png') : join(attachments, '图.PNG'),
          root: attachments, type: id === 'bad-kind' ? 'audio' : 'image' },
  })))!.id;
  for (const item of ['outside', 'linked', 'linked-root', 'bad-kind']) {
    await expect(jobs.copy(owner, id, 'assets/file-a1.png', item, '')).rejects.toThrow();
  }
  await jobs.finish(owner, id, false);
  expect(await readFile(outside)).toEqual(image);
  expect(await readdir(output)).toEqual([]);
});

it.each(['<!doctype html><p>网页</p>', '<svg xmlns="http://www.w3.org/2000/svg"></svg>'])(
  '拒绝用 PNG 后缀伪装的网页或 SVG', async (content) => {
    await writeFile(join(attachments, '图.PNG'), content);
    await expect(jobs.inspect(owner, scope(), [asset])).rejects.toThrow(/格式/);
    const id = await begin();
    await page(id);
    await expect(jobs.copy(owner, id, asset.path, asset.itemId, '')).rejects.toThrow();
    await expect(jobs.finish(owner, id, true)).rejects.toThrow();
    expect(await readdir(output)).toEqual([]);
  },
);

it('按原字节复制经过格式验证的已登记 PDF，拒绝假 PDF 和不同的条目类型', async () => {
  const filePath = join(attachments, '原文.PDF');
  const bytes = Buffer.from('%PDF-1.7\n%测试附件\n%%EOF\n');
  const attachmentScope = (type: 'document' | 'image') => scope({ attachment: () => ({ filePath, root: attachments, type }) });
  const pdf = { itemId: 'registered', path: 'assets/file-1.pdf' };
  await writeFile(filePath, bytes);

  const [revision] = await jobs.inspect(owner, attachmentScope('document'), [pdf]);
  const genuine = (await jobs.begin(owner, attachmentScope('document')))!.id;
  await page(genuine);
  await jobs.copy(owner, genuine, pdf.path, pdf.itemId, revision!);
  const published = await jobs.finish(owner, genuine, true);
  expect(await readFile(join(published!, 'assets/file-1.pdf'))).toEqual(bytes);

  await expect(jobs.inspect(owner, attachmentScope('image'), [pdf])).rejects.toThrow(/格式/);
  await writeFile(filePath, '<!doctype html><p>伪装 PDF</p>');
  await expect(jobs.inspect(owner, attachmentScope('document'), [pdf])).rejects.toThrow(/格式/);
  expect(await readdir(output)).toEqual([basename(published!)]);
});

it('禁止其他渲染进程使用任务，并在原数据库失效时拒绝写入与发布', async () => {
  const id = await begin();
  await expect(jobs.write(anotherOwner, id, 'index.html', '非权属')).rejects.toThrow();
  await expect(jobs.finish(anotherOwner, id, false)).rejects.toThrow();
  await page(id);
  current = {};
  await expect(jobs.write(owner, id, 'pages/note-a2.html', '切换数据库后')).rejects.toThrow();
  await expect(jobs.finish(owner, id, true)).rejects.toThrow();
  expect(await readdir(output)).toEqual([]);
});

it('预览后被另一张有效 PNG 替换时，拒绝复制绑定了旧版本的附件并清理暂存', async () => {
  const [preview] = await jobs.inspect(owner, scope(), [asset]);
  const id = await begin();
  await page(id);
  const replacement = join(attachments, '替换.PNG');
  await writeFile(replacement, changedImage);
  await rename(replacement, join(attachments, '图.PNG'));
  expect((await jobs.inspect(owner, scope(), [asset]))[0]).not.toBe(preview);
  await expect(jobs.copy(owner, id, asset.path, asset.itemId, preview!)).rejects.toThrow(/附件.*变化/);
  await expect(jobs.finish(owner, id, true)).rejects.toThrow();
  expect(await readdir(output)).toEqual([]);
});

it('按输入顺序返回版本，绑定原渲染页面、数据库和目标相对路径', async () => {
  const otherAsset = { ...asset, path: 'assets/file-b2.png' };
  const [first, second] = await jobs.inspect(owner, scope(), [asset, otherAsset]);
  expect(first).not.toBe(second);
  expect(await jobs.inspect(owner, scope(), [otherAsset, asset])).toEqual([second, first]);
  expect(await jobs.inspect(anotherOwner, scope(), [asset])).not.toEqual([first]);
  const stale = scope();
  current = {};
  await expect(jobs.inspect(owner, stale, [asset])).rejects.toThrow(/知识库已变化/);
  expect(await jobs.inspect(owner, scope(), [asset])).not.toEqual([first]);
});

it('中止流式附件写入会清理已创建的部分输出', async () => {
  const size = 32 * 1024 * 1024;
  await truncate(join(attachments, '图.PNG'), size);
  const [revision] = await jobs.inspect(owner, scope(), [asset]);
  const id = await begin();
  const [temporary] = await readdir(output);
  const target = join(output, temporary!, asset.path);
  const copying = jobs.copy(owner, id, asset.path, asset.itemId, revision!);
  const failure = expect(copying).rejects.toThrow();
  let written: number | undefined;
  for (let attempt = 0; attempt < 1000 && written === undefined; attempt++) {
    written = (await lstat(target).catch(() => undefined))?.size;
  }
  await jobs.abortOwner(owner);
  await failure;
  expect(written).toBeLessThan(size);
  expect(await readdir(output)).toEqual([]);
});

it('重新校验选择目录之后的知识库，并清理关闭窗口后的任务', async () => {
  await expect(jobs.begin(owner, scope({ pickDirectory: async () => {
    current = {};
    return output;
  } }))).rejects.toThrow();
  expect(await readdir(output)).toEqual([]);

  const id = await begin();
  await page(id);
  await jobs.abortOwner(owner);
  expect(await readdir(output)).toEqual([]);
  await expect(jobs.finish(owner, id, true)).rejects.toThrow();
});

it('退出无需等待尚未选目录的对话框，之后返回的目录不会被写入', async () => {
  let choose!: (value: string) => void;
  const picking = jobs.begin(owner, scope({ pickDirectory: () => new Promise((resolve) => { choose = resolve; }) }));
  const rejected = expect(picking).rejects.toThrow();
  await Promise.resolve();
  try {
    await Promise.race([jobs.dispose(), new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error('退出仍在等待目录选择')), 100).unref();
    })]);
    expect(await readdir(output)).toEqual([]);
  } finally {
    choose(output);
  }
  await rejected;
  expect(await readdir(output)).toEqual([]);
}, 500);

it('暂存含额外文件或被改写的文件时，拒绝发布且只清理原有输出', async () => {
  const id = await begin();
  await page(id);
  const [temporary] = await readdir(output);
  const stage = join(output, temporary!);
  await writeFile(join(stage, '额外文件.js'), '其他内容');
  await writeFile(join(stage, 'pages', 'note-a1.html'), '外部编辑内容');
  await expect(jobs.finish(owner, id, true)).rejects.toThrow();
  expect(await readdir(output)).toEqual([temporary]);
  expect(new Set(await readdir(stage))).toEqual(new Set(['额外文件.js', 'pages']));
  expect(await readFile(join(stage, '额外文件.js'), 'utf8')).toBe('其他内容');
  expect(await readFile(join(stage, 'pages', 'note-a1.html'), 'utf8')).toBe('外部编辑内容');
});

it('暂存目录被外部替换时保留目标目录和移动后的文件', async () => {
  const second = await begin();
  await page(second);
  const [next] = await readdir(output);
  const moved = join(root, '已移动暂存');
  await rename(join(output, next!), moved);
  await symlink(attachments, join(output, next!), 'junction');
  await expect(jobs.write(owner, second, 'index.html', '错误写入')).rejects.toThrow();
  await jobs.finish(owner, second, false);
  expect(await readdir(attachments)).toEqual(['图.PNG']);
  expect(await readFile(join(moved, 'index.html'), 'utf8')).toContain('静态网站');
});
