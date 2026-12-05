import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { publishObject, RelayError, removeMarker, stagedObjectLimit, WRITE_FILE } from './storage.mjs';

export class Uploads {
  #sessions = new Map();
  #stagedBytes = 0;
  #publication = Promise.resolve();
  #expiring = new Set();
  #timer;

  constructor(storage, { maxUploads, maxStagedBytes, uploadTtlMs, stagingBudget, publicationPolicy }) {
    this.storage = storage;
    this.maxUploads = maxUploads;
    this.maxStagedBytes = maxStagedBytes;
    this.uploadTtlMs = uploadTtlMs;
    this.stagingBudget = stagingBudget;
    this.publicationPolicy = publicationPolicy;
    this.#timer = setInterval(() => this.#expire(), Math.min(uploadTtlMs, 30_000));
    this.#timer.unref();
  }

  async start(path, expected, access) {
    access?.authorize();
    this.#expire();
    if (this.#sessions.size >= this.maxUploads && this.#expiring.size) {
      // 已过期会话不再接收操作，删除落盘后才归还其额度。
      await Promise.all(this.#expiring);
      access?.authorize();
    }
    if (this.#sessions.size >= this.maxUploads) throw new RelayError(503, 'Too many staged uploads');
    this.stagingBudget?.start();
    const id = randomUUID();
    const upload = {
      id, path, expected, owner: access?.owner, file: join(this.storage.staging, id),
      size: 0, sizeLimit: stagedObjectLimit(path), charged: 0, pending: 1, expiresAt: performance.now() + this.uploadTtlMs,
      tail: Promise.resolve(), discarding: false,
    };
    this.#sessions.set(id, upload);
    try {
      const handle = await open(upload.file, 'wx', 0o600);
      await handle.close();
    } catch (error) {
      await this.#discard(upload);
      throw error;
    } finally {
      upload.pending -= 1;
      if (upload.discarding) this.#expire();
    }
    return id;
  }

  write(id, offset, readBytes, access) {
    return this.#withUpload(id, access, async (upload) => {
      if (offset > upload.size) throw new RelayError(400, 'Upload offset would create a hole');
      const bytes = await readBytes();
      access?.authorize();
      const size = Math.max(upload.size, offset + bytes.length);
      const growth = size - upload.size;
      if (size > upload.sizeLimit) throw new RelayError(413, 'Object size exceeds its protocol limit');
      if (!Number.isSafeInteger(size) || growth > this.maxStagedBytes - this.#stagedBytes) {
        throw new RelayError(413, 'Staged upload storage limit exceeded');
      }
      this.stagingBudget?.grow(growth);
      upload.charged += growth;
      this.#stagedBytes += growth;
      try {
        const handle = await open(upload.file, WRITE_FILE);
        try {
          for (let written = 0; written < bytes.length;) {
            const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, offset + written);
            if (!bytesWritten) throw new Error('Could not write staged bytes');
            written += bytesWritten;
          }
          upload.size = size;
        } finally {
          await handle.close();
        }
      } catch (error) {
        // 部分写入可能已经覆盖原有字节，有 I/O 错误的暂存文件不可提交。
        await this.#discard(upload);
        throw error;
      }
    });
  }

  commit(id, length, access) {
    return this.#withUpload(id, access, async (upload) => {
      if (length !== upload.size) throw new RelayError(400, 'Upload length does not match staged bytes');
      const handle = await open(upload.file, WRITE_FILE);
      try {
        const staged = await handle.stat({ bigint: true });
        if (!staged.isFile() || staged.size !== BigInt(length)) throw new Error('Staged object is incomplete');
        await handle.sync();
      } finally {
        await handle.close();
      }

      await this.#mutate(() => {
        const publish = () => publishObject(this.storage.root, upload.path, upload.file, upload.expected);
        const operation = () => this.publicationPolicy ? this.publicationPolicy.publish(upload, publish) : publish();
        return access ? access.mutate(operation) : operation();
      });
      // 硬链接成功后，暂存清理可重试，已发布的字节仍然有效。
      await this.#discard(upload).catch(() => {});
    });
  }

  discard(id, access) {
    return this.#withUpload(id, access, (upload) => this.#discard(upload), true);
  }

  remove(path, access) {
    return this.#mutate(() => {
      const remove = () => removeMarker(this.storage.root, path);
      const operation = () => this.publicationPolicy ? this.publicationPolicy.remove(path, remove) : remove();
      return access ? access.mutate(operation) : operation();
    });
  }

  revoke(owner) {
    for (const upload of this.#sessions.values()) if (upload.owner === owner) upload.discarding = true;
    this.#expire();
  }

  close() {
    clearInterval(this.#timer);
    rmSync(this.storage.staging, { recursive: true, force: true });
    for (const upload of this.#sessions.values()) this.stagingBudget?.finish(upload.charged);
    this.#sessions.clear();
    this.#stagedBytes = 0;
  }

  #mutate(operation) {
    // 同一目录只允许一个服务实例，写入和删除在此序列化后才核对版本。
    const task = this.#publication.then(operation);
    this.#publication = task.catch(() => {});
    return task;
  }

  #withUpload(id, access, operation, optional = false) {
    const upload = this.#sessions.get(id);
    if (upload && !upload.pending && performance.now() >= upload.expiresAt) this.#expire();
    if (!upload || upload.owner !== access?.owner || upload.discarding) {
      if (optional) return Promise.resolve();
      throw new RelayError(404, 'Upload not found');
    }
    upload.pending += 1;
    const task = upload.tail.then(async () => {
      if (upload.discarding || this.#sessions.get(id) !== upload) {
        if (optional) return;
        throw new RelayError(404, 'Upload not found');
      }
      access?.authorize();
      await operation(upload);
    });
    upload.tail = task.catch(() => {});
    return task.finally(() => {
      upload.pending -= 1;
      upload.expiresAt = performance.now() + this.uploadTtlMs;
      if (upload.discarding) this.#expire();
    });
  }

  async #discard(upload) {
    upload.discarding = true;
    try {
      await unlink(upload.file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (this.#sessions.get(upload.id) === upload) {
      this.#sessions.delete(upload.id);
      this.#stagedBytes -= upload.charged;
      this.stagingBudget?.finish(upload.charged);
    }
  }

  #expire() {
    const now = performance.now();
    for (const upload of this.#sessions.values()) {
      if (!upload.pending && (upload.discarding || now >= upload.expiresAt)) {
        upload.pending += 1;
        const cleanup = this.#discard(upload).catch(() => {}).finally(() => {
          upload.pending -= 1;
          this.#expiring.delete(cleanup);
        });
        this.#expiring.add(cleanup);
      }
    }
  }
}
