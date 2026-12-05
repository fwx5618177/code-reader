import { equalBaseValues } from '@code-reader/vault-views/base-expression';
import { readBaseProperties, writeBaseProperty } from '@code-reader/vault-views/base-properties';
import type { mobileVault } from '../native-vault';
import { isMarkdown } from '../vault-paths';

type NoteGateway = Pick<typeof mobileVault, 'read' | 'write'>;

export interface BaseNoteEdit {
  folderId: string;
  path: string;
  property: string;
  present: boolean;
  original: unknown;
  value: unknown;
}

export type BaseCardSeed = { directory: string } | { property: string; value: unknown };

export async function editBaseNote(gateway: NoteGateway, edit: BaseNoteEdit): Promise<number | null> {
  if (!isMarkdown(edit.path)) throw new Error('此文件不支持编辑 YAML 属性');
  const address = { folderId: edit.folderId, path: edit.path };
  const { content, revision } = await gateway.read(address);
  const current = readBaseProperties(content);
  if (current.has(edit.property) !== edit.present || !equalBaseValues(current.get(edit.property), edit.original)) {
    throw new Error('属性已在其他位置修改，请刷新后重新编辑');
  }
  const next = writeBaseProperty(content, edit.property, edit.value);
  if (next === content) return null;
  const result = await gateway.write({ ...address, expected: revision, content: next });
  if (result.outcome !== 'saved') throw new Error('原文件已变化，请刷新后重新编辑');
  return new TextEncoder().encode(next).length;
}
