import { Capacitor } from '@capacitor/core';
import { useEffect, useMemo, useState } from 'react';
import { mobileVault, type PreparedAttachment } from './native-vault';

export interface ActiveAttachment extends PreparedAttachment {
  url: string;
}

interface Lease {
  users: number;
  ready: Promise<ActiveAttachment>;
}

const leases = new Map<string, Lease>();

function acquire(key: string, folderId: string, path: string): Lease {
  const active = leases.get(key);
  if (active) {
    active.users += 1;
    return active;
  }
  const lease = { users: 1, ready: mobileVault.prepareAttachment({ folderId, path }).then((file) => ({
    ...file, url: Capacitor.convertFileSrc(file.uri),
  })) };
  leases.set(key, lease);
  return lease;
}

function release(key: string, lease: Lease): void {
  if (--lease.users > 0) return;
  if (leases.get(key) === lease) leases.delete(key);
  void lease.ready.then(({ token }) => mobileVault.releaseAttachment({ token })).catch(() => undefined);
}

export function retainAttachment(folderId: string, path: string) {
  const key = JSON.stringify([folderId, path]);
  const lease = acquire(key, folderId, path);
  let retained = true;
  return {
    ready: lease.ready,
    release() {
      if (!retained) return;
      retained = false;
      release(key, lease);
    },
  };
}

export function useAttachment(folderId: string, path: string, enabled: boolean) {
  const key = useMemo(() => JSON.stringify([folderId, path]), [folderId, path]);
  const [result, setResult] = useState<{ key: string; asset?: ActiveAttachment; error?: string }>();
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const lease = retainAttachment(folderId, path);
    void lease.ready.then((asset) => { if (current) setResult({ key, asset }); }, (failure: unknown) => {
      if (current) setResult({ key, error: failure instanceof Error ? failure.message : String(failure) });
    });
    return () => { current = false; lease.release(); };
  }, [enabled, folderId, key, path]);
  return enabled && result?.key === key ? result : undefined;
}

/** 按字节读取 PDF 所需的范围，文件长度与跨桥传输的数据块大小相互独立。 */
export async function readAttachmentRange(asset: PreparedAttachment, begin: number, end: number, signal: AbortSignal): Promise<Uint8Array> {
  if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end > asset.size || begin >= end) {
    throw new Error('附件读取范围无效');
  }
  const result = new Uint8Array(end - begin);
  const chunkBytes = 256 * 1024;
  for (let offset = begin; offset < end; offset += chunkBytes) {
    if (signal.aborted) throw new DOMException('附件读取已取消', 'AbortError');
    const length = Math.min(chunkBytes, end - offset);
    const chunk = atob((await mobileVault.readAttachmentChunk({ token: asset.token, offset, length })).base64);
    if (chunk.length !== length) throw new Error('附件内容读取不完整，请重新打开');
    for (let index = 0; index < length; index += 1) result[offset - begin + index] = chunk.charCodeAt(index);
  }
  return result;
}
