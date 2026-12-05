export interface ExchangeEntry {
  name: string;
  kind: 'file' | 'directory';
  stamp: string;
  size: number;
}

export type WriteAt = (bytes: Uint8Array, offset: number) => Promise<void>;

export interface ExchangeReader {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
  stream(start?: number): AsyncIterable<Uint8Array>;
  close(): Promise<void>;
}

export interface ExchangeIO {
  list(path: string): Promise<ExchangeEntry[]>;
  stat(path: string): Promise<ExchangeEntry | null>;
  open(path: string, expected?: string): Promise<ExchangeReader>;
  write(path: string, fill: (write: WriteAt) => Promise<void>, expected?: string | null): Promise<void>;
  remove(path: string, expected?: string): Promise<void>;
}

export class SyncFileMissing extends Error {}

export async function writeChunks(source: AsyncIterable<Uint8Array>, write: WriteAt): Promise<void> {
  let offset = 0;
  for await (const chunk of source) {
    if (chunk.length) await write(chunk, offset);
    offset += chunk.length;
  }
}
