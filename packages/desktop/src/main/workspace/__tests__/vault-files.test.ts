import fs, { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VaultFiles } from '../vault-files';

let sandbox: string;
let root: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'code-reader-file-vault-'));
  root = join(sandbox, '笔记');
  mkdirSync(root);
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

describe('VaultFiles', () => {
  it('同步按原始字节处理文件，过期版本不能覆盖二进制附件', async () => {
    const vault = new VaultFiles(root);
    const first = Buffer.from([0, 255, 13, 10, 127]);
    async function* chunks(buffer: Buffer) { yield buffer.subarray(0, 2); yield buffer.subarray(2); }
    await vault.writeBytes('同步/图.png', chunks(first), null);
    const original = vault.byteStamp('同步/图.png')!;
    const read: Buffer[] = [];
    for await (const chunk of vault.readBytes('同步/图.png', original)) read.push(chunk);
    expect(Buffer.concat(read)).toEqual(first);

    const path = join(root, '同步', '图.png');
    const changed = Buffer.from([0, 255, 99, 10, 127]);
    async function* whileEditing() { yield first; writeFileSync(path, changed); }
    await expect(vault.writeBytes('同步/图.png', whileEditing(), original)).rejects.toThrow(/外部修改/);
    expect(readFileSync(path)).toEqual(changed);
    await expect(vault.writeBytes('同步/图.png', chunks(first), null)).rejects.toThrow(/同名/);
    expect(readdirSync(join(root, '同步'))).toEqual(['图.png']);
    vault.trashBytes('同步/图.png', vault.byteStamp('同步/图.png')!);
    expect(vault.byteStamp('同步/图.png')).toBeNull();
    const [removed] = readdirSync(join(root, '.trash'));
    expect(readFileSync(join(root, '.trash', removed!))).toEqual(changed);
  });

  it('替换原文件期间外部程序继续写入旧文件描述符时保留双方字节', async () => {
    const path = join(root, '附件.wav');
    const vault = new VaultFiles(root);
    writeFileSync(path, '第一次保存');
    const stamp = vault.byteStamp('附件.wav')!;
    const descriptor = openSync(path, 'r+');
    const link = fs.linkSync;
    fs.linkSync = (source, destination) => {
      link(source, destination);
      if (destination === join(vault.root, '附件.wav')) writeFileSync(descriptor, '外部新正文');
    };
    syncBuiltinESMExports();
    try {
      async function* remote() { yield Buffer.from('远端新正文'); }
      await vault.writeBytes('附件.wav', remote(), stamp);
    } finally {
      fs.linkSync = link;
      syncBuiltinESMExports();
      closeSync(descriptor);
    }
    expect(readFileSync(path, 'utf8')).toBe('远端新正文');
    const copies = readdirSync(root).filter((file) => file.startsWith('文件冲突-'));
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(root, copies[0]!), 'utf8')).toBe('外部新正文');
  });

  it('遍历真实子目录，只列出支持的文档并保留磁盘原文', () => {
    mkdirSync(join(root, '.obsidian'));
    mkdirSync(join(root, '读书'));
    const original = '\uFEFF---\r\naliases: [报告]\r\n---\r\n\r\n# 正文\r\n';
    writeFileSync(join(root, '读书', '周报.md'), original);
    writeFileSync(join(root, '读书', '论文.tex'), '\\section{引言}');
    writeFileSync(join(root, '.obsidian', '内部.md'), '内部文件');
    writeFileSync(join(root, '封面.bin'), '附件');

    const vault = new VaultFiles(root);
    expect(vault.list().map(({ path }) => path).sort()).toEqual(['读书/周报.md', '读书/论文.tex'].sort());
    expect(vault.read('读书/周报.md')?.content).toBe(original);
  });

  it('识别原目录附件，保留真实路径并检测二进制文件替换', () => {
    const cover = join(root, '封面.PNG');
    const outside = join(sandbox, '外部.png');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+y3soAAAAASUVORK5CYII=', 'base64');
    writeFileSync(cover, png);
    writeFileSync(outside, png);
    symlinkSync(outside, join(root, '链接.png'));
    const vault = new VaultFiles(root);

    expect(vault.list().map(({ path }) => path)).toEqual(['封面.PNG']);
    const attachment = vault.attachment('封面.PNG')!;
    expect(attachment).toMatchObject({ filePath: join(vault.root, '封面.PNG'), size: png.length, mimeType: 'image/png', type: 'image' });
    expect(vault.attachment('链接.png')).toBeNull();
    expect(() => vault.save('封面.PNG', '文本', attachment.revision)).toThrow();
    writeFileSync(cover, Buffer.concat([png, Buffer.from([1])]));
    expect(() => vault.move('封面.PNG', '改名.png', attachment.revision)).toThrow(/外部修改/);
    vault.move('封面.PNG', '改名.png', vault.attachment('封面.PNG')!.revision);
    expect(vault.attachment('改名.png')?.identity).toBe(attachment.identity);
    expect(readFileSync(join(root, '改名.png'))).toEqual(Buffer.concat([png, Buffer.from([1])]));
  });

  it('保存已有文件前检测外部编辑，成功重试后直接更新原文件', () => {
    const path = join(root, '笔记.md');
    writeFileSync(path, '旧正文');
    const vault = new VaultFiles(root);
    const before = vault.read('笔记.md')!;
    writeFileSync(path, '外部更改');

    expect(() => vault.save('笔记.md', '应用内改稿', before.revision)).toThrow(/外部修改/);
    expect(readFileSync(path, 'utf8')).toBe('外部更改');
    const external = vault.read('笔记.md')!;
    expect(vault.save('笔记.md', '合并后的改稿', external.revision).revision).not.toBe(external.revision);
    expect(readFileSync(path, 'utf8')).toBe('合并后的改稿');
  });

  it('同字节长度的外部替换也会使扫描标记失效', () => {
    const path = join(root, '笔记.md');
    writeFileSync(path, '旧正文');
    const vault = new VaultFiles(root);
    const initial = vault.list()[0]?.stamp;
    expect(typeof initial).toBe('string');
    vault.save('笔记.md', '新正文', vault.read('笔记.md')!.revision);
    expect(vault.list()[0]?.stamp).not.toBe(initial);
  });

  it('新建时保持原有同名文件，已删除的文件不会被旧保存任务复活', () => {
    const vault = new VaultFiles(root);
    const file = vault.save('日记/今天.md', '今天', null);
    const path = join(root, '日记', '今天.md');
    expect(readFileSync(path, 'utf8')).toBe('今天');
    expect(() => vault.save('日记/今天.md', '同名新文档', null)).toThrow(/同名/);
    rmSync(path);
    expect(() => vault.save('日记/今天.md', '迟到的保存', file.revision)).toThrow(/外部修改/);
    expect(vault.read('日记/今天.md')).toBeNull();
  });

  it('拒绝符号链接和越界路径', () => {
    const outside = join(sandbox, '外面.md');
    writeFileSync(outside, '库外正文');
    symlinkSync(outside, join(root, '链接.md'));
    const vault = new VaultFiles(root);

    expect(vault.list()).toEqual([]);
    expect(() => vault.read('链接.md')).toThrow();
    expect(() => vault.save('../外面.md', '写到库外', null)).toThrow();
    expect(readFileSync(outside, 'utf8')).toBe('库外正文');
  });

  it('移动文件时保留内容并拒绝覆盖同名目标，删除后可从 .trash 找回', () => {
    const vault = new VaultFiles(root);
    const draft = vault.save('初稿.md', '优先保存原文', null);
    vault.save('实验/已有.md', '另一个文件', null);
    expect(() => vault.move('初稿.md', '实验/已有.md', draft.revision)).toThrow(/同名/);
    expect(vault.read('初稿.md')?.content).toBe('优先保存原文');
    expect(vault.read('实验/已有.md')?.content).toBe('另一个文件');

    vault.move('初稿.md', '实验/新稿.md', draft.revision);
    expect(vault.read('初稿.md')).toBeNull();
    expect(vault.read('实验/新稿.md')?.revision).toBe(draft.revision);
    vault.trash('实验/新稿.md', draft.revision);
    expect(vault.read('实验/新稿.md')).toBeNull();
    const names = readdirSync(join(root, '.trash'));
    expect(names).toHaveLength(1);
    expect(readFileSync(join(root, '.trash', names[0]!), 'utf8')).toBe('优先保存原文');
  });

  it('将附件送入回收站时保留外部编辑器同时写回的新文件', () => {
    const original = join(root, '封面.png');
    const edit = join(root, '.编辑器临时文件');
    writeFileSync(original, '原附件字节');
    const vault = new VaultFiles(root);
    const previous = vault.attachment('封面.png')!;
    const link = fs.linkSync;
    fs.linkSync = (source, destination) => {
      link(source, destination);
      writeFileSync(edit, '外部写回的新字节');
      renameSync(edit, original);
    };
    syncBuiltinESMExports();
    try {
      vault.trash('封面.png', previous.revision);
    } finally {
      fs.linkSync = link;
      syncBuiltinESMExports();
    }
    expect(readFileSync(original, 'utf8')).toBe('外部写回的新字节');
    const [deleted] = readdirSync(join(root, '.trash'));
    expect(readFileSync(join(root, '.trash', deleted!), 'utf8')).toBe('原附件字节');
  });

  it('重新打开时恢复已暂存但未发布的文件，并保留原路径同时出现的外部改稿', () => {
    const directory = join(root, `.code-reader-stage-${randomUUID()}`);
    mkdirSync(directory);
    writeFileSync(join(directory, '.publication.json'), JSON.stringify({ destination: join(root, '目标.md'), identity: '0:0' }));
    writeFileSync(join(directory, '源.md'), '暂存的原文');
    writeFileSync(join(root, '源.md'), '外部同时保存的正文');
    const vault = new VaultFiles(root);

    const records = vault.list().map(({ path }) => path);
    expect(records).toHaveLength(2);
    expect(vault.read('源.md')?.content).toBe('外部同时保存的正文');
    expect(vault.read(records.find((path) => path !== '源.md')!)?.content).toBe('暂存的原文');
    expect(readdirSync(root).sort()).toEqual(records.sort());
  });

  it('中断恢复保留已发布新正文后外部程序写入的旧文件版本', () => {
    const directory = join(root, `.code-reader-stage-${randomUUID()}`);
    const destination = join(root, '原文.md');
    const staged = join(directory, '原文.md');
    mkdirSync(directory);
    writeFileSync(destination, '已经发布的新正文');
    writeFileSync(staged, '暂存旧正文');
    const current = fs.lstatSync(destination, { bigint: true });
    const old = fs.lstatSync(staged, { bigint: true });
    writeFileSync(join(directory, '.publication.json'), JSON.stringify({
      destination, identity: `${current.dev}:${current.ino}`,
      stagedStamp: `${old.dev}:${old.ino}:${old.size}:${old.mtimeNs}:${old.ctimeNs}`,
    }));
    writeFileSync(staged, '发布后外部程序写入的正文');
    const vault = new VaultFiles(root);
    const recovered = vault.list().find(({ path }) => path.startsWith('文件冲突-'));
    expect(vault.read('原文.md')?.content).toBe('已经发布的新正文');
    expect(recovered && vault.read(recovered.path)?.content).toBe('发布后外部程序写入的正文');
  });
});
