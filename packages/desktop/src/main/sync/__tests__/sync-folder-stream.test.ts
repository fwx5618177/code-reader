import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEncryptionInfo } from '../crypto';
import { SyncFolder } from '../sync-folder';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'code-reader-sync-bytes-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function* chunks(content: Buffer) {
  for (let offset = 0; offset < content.length; offset += 4096) yield content.subarray(offset, offset + 4096);
}

async function collect(input: AsyncIterable<Buffer>): Promise<Buffer> {
  const buffers = [];
  for await (const chunk of input) buffers.push(chunk);
  return Buffer.concat(buffers);
}

describe('共享同步文件夹的流式附件', () => {
  it('加密传输与现有附件格式互通，内容损坏无法作为有效字节流发布', async () => {
    const encryption = createEncryptionInfo('测试口令');
    await SyncFolder.create(root, encryption.info, 'vault');
    expect((await SyncFolder.readInfo(root))?.kind).toBe('vault');
    const folder = new SyncFolder(root, encryption.key);
    const content = Buffer.alloc(150_000, 0xa5);
    content.write('文件内容');
    const digest = createHash('sha256').update(content).digest('hex');

    await folder.writeBlobStream(digest, chunks(content));
    expect(await folder.readBlob(digest)).toEqual(content);
    expect(await collect(folder.readBlobStream(digest))).toEqual(content);
    const written = await readFile(join(root, 'blobs', digest));
    expect(written.includes('文件内容')).toBe(false);

    written[written.length - 1] ^= 0xff;
    await writeFile(join(root, 'blobs', digest), written);
    await expect(collect(folder.readBlobStream(digest))).rejects.toThrow(/解密|校验/);
  });

  it('上传中断或内容与哈希不符时不发布附件', async () => {
    const folder = new SyncFolder(root, null);
    const digest = createHash('sha256').update('正本').digest('hex');
    await expect(folder.writeBlobStream(digest, chunks(Buffer.from('副本')))).rejects.toThrow(/校验/);
    expect(folder.hasBlob(digest)).toBe(false);
  });
});
