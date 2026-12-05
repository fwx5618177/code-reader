import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { ShareCapture } from './share-capture';

export interface VaultFolder {
  id: string;
  name: string;
}

export interface VaultEntry {
  path: string;
  modified: number;
  size: number;
  created?: number;
}

export interface VaultDocument {
  content: string;
  revision: string;
}

export interface VaultCatalog {
  files: VaultEntry[];
  folders: string[];
}

export type VaultWrite = { outcome: 'saved'; revision: string } | { outcome: 'conflict'; current: VaultDocument | null };
export type VaultRelocate = { outcome: 'moved' | 'conflict' };
export type VaultTrashKind = 'file' | 'directory';

export interface VaultTrashItem {
  id: string;
  name: string;
  kind: VaultTrashKind;
  originalPath: string | null;
  deletedAt: number;
}

export type VaultTrashRestore = { outcome: 'restored'; path: string } | { outcome: 'conflict' | 'missing' };

export interface PreparedAttachment {
  token: string;
  uri: string;
  size: number;
}

interface DocumentAddress {
  folderId: string;
  path: string;
}

export type SyncFileRole = 'vault' | 'exchange';
export type SyncTransport = 'folder' | 'relay';
export type SyncCredentialTransport = SyncTransport | 'preferences';

export interface SyncCredentialTarget {
  folderId: string;
  transport: SyncCredentialTransport;
  remoteId: string;
  endpoint?: string;
}

export interface SyncCredentials {
  passphrase: string;
  token?: string;
}

export interface SyncTreeEntry {
  name: string;
  kind: 'file' | 'directory';
  stamp: string;
  size: number;
}

interface SyncAddress extends DocumentAddress {
  role: SyncFileRole;
}

interface MobileVaultPlugin {
  selectFolder(): Promise<{ folder: VaultFolder | null }>;
  currentFolder(): Promise<{ folder: VaultFolder | null }>;
  list(input: { folderId: string }): Promise<VaultCatalog>;
  listObsidianProfiles(input: { folderId: string }): Promise<{ profiles: string[] }>;
  readObsidianDailyNotes(input: { folderId: string; profile?: string }): Promise<{ text: string | null }>;
  readObsidianBookmarks(input: { folderId: string; profile?: string }): Promise<{ text: string | null }>;
  readObsidianAppearance(input: { folderId: string; profile?: string }): Promise<{ text: string | null }>;
  createDirectory(input: DocumentAddress): Promise<void>;
  directoryIdentity(input: DocumentAddress): Promise<{ identity: string }>;
  fileRevision(input: DocumentAddress): Promise<{ revision: string }>;
  relocate(input: DocumentAddress & { target: string; expectedRevision?: string }): Promise<VaultRelocate>;
  relocateDirectory(input: DocumentAddress & { target: string; expectedIdentity: string }): Promise<VaultRelocate>;
  listTrash(input: { folderId: string }): Promise<{ items: VaultTrashItem[] }>;
  trashItem(input: DocumentAddress & { kind: VaultTrashKind; expected: string }): Promise<VaultRelocate>;
  restoreTrashItem(input: { folderId: string; id: string; directory?: string }): Promise<VaultTrashRestore>;
  read(input: DocumentAddress): Promise<VaultDocument>;
  readSearchBatch(input: { folderId: string; paths: string[] }): Promise<{ documents: Array<{ path: string; content: string }> }>;
  write(input: DocumentAddress & { content: string; expected: string | null }): Promise<VaultWrite>;
  prepareAttachment(input: DocumentAddress): Promise<PreparedAttachment>;
  readAttachmentChunk(input: { token: string; offset: number; length: number }): Promise<{ base64: string }>;
  releaseAttachment(input: { token: string }): Promise<void>;
  shareList(): Promise<{ items: ShareCapture[] }>;
  shareRead(input: { id: string }): Promise<{ item: ShareCapture | null }>;
  shareCopyFile(input: DocumentAddress & { id: string; fileId: string }): Promise<void>;
  shareRemove(input: { id: string }): Promise<void>;
  addListener(event: 'shareInboxChanged', listener: () => void): Promise<PluginListenerHandle>;
  selectSyncFolder(input: { folderId: string }): Promise<{ folder: VaultFolder | null }>;
  currentSyncFolder(input: { folderId: string }): Promise<{ folder: VaultFolder | null }>;
  readSyncCredentials(input: SyncCredentialTarget): Promise<{ credentials: SyncCredentials | null }>;
  saveSyncCredentials(input: SyncCredentialTarget & SyncCredentials): Promise<void>;
  clearSyncCredentials(input: { folderId: string; transport: SyncCredentialTransport }): Promise<void>;
  syncList(input: SyncAddress): Promise<{ entries: SyncTreeEntry[] }>;
  syncStat(input: SyncAddress): Promise<{ entry: SyncTreeEntry | null }>;
  syncOpenRead(input: SyncAddress & { expected?: string }): Promise<{ token: string; size: number }>;
  syncReadChunk(input: { token: string; offset: number; length: number }): Promise<{ base64: string }>;
  syncOpenWrite(input: SyncAddress & { expected?: string | null }): Promise<{ token: string }>;
  syncWriteChunk(input: { token: string; offset: number; base64: string }): Promise<void>;
  syncCommitWrite(input: { token: string }): Promise<void>;
  syncRelease(input: { token: string }): Promise<void>;
  syncRemove(input: SyncAddress & { expected?: string }): Promise<void>;
  openExternal(input: { url: string }): Promise<void>;
}

export const mobileVault = registerPlugin<MobileVaultPlugin>('MobileVault');
export const mobileShell = Capacitor.isNativePlatform();
