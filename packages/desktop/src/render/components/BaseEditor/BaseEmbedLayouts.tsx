import React, { useContext, useEffect, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { AdvancedBaseLayout } from '@code-reader/vault-views/base-layouts';
import { baseEmpty, baseText, type BaseRow } from '@code-reader/vault-views/base-expression';
import { notePropertyName } from '@code-reader/vault-views/base-query';
import { vaultWikiTarget } from '@code-reader/reading-formats/vault-path';
import type { RenderedDocument } from '../../lib/markdown';
import type { AdvancedBasePreview } from '../../lib/bases/base-preview';
import { BaseEmbedActionsContext } from '../../lib/bases/base-embed-context';
import { isBaseMarkdown, type BaseWorkspaceRow } from '../../lib/bases/base-rows';
import { fetchDesktopMapResource } from './fetch-map-resource';
import './BaseEmbedLayouts.module.scss';

function isEditableNote(row: BaseRow): boolean {
  const { item, editable } = row as Partial<BaseWorkspaceRow>;
  return editable === true && item?.type === 'note' && item.id === row.id && !item.filePath &&
    isBaseMarkdown(item.relativeFilePath ?? item.title);
}

function isMovableFile(row: BaseRow): boolean {
  const { item } = row as Partial<BaseWorkspaceRow>;
  return isEditableNote(row) || Boolean(item?.id === row.id && item.type !== 'note' && item.relativeFilePath && item.filePath);
}

export function BaseEmbedLayout({ preview, onOpen }: {
  preview: AdvancedBasePreview;
  onOpen?: (ref: string) => void;
}) {
  const actions = useContext(BaseEmbedActionsContext);
  return <AdvancedBaseLayout {...preview}
    fetchMapResource={fetchDesktopMapResource}
    renderValue={(row, column) => {
      const value = row.values.get(column);
      return baseEmpty(value) ? '—' : baseText(value);
    }}
    onOpen={onOpen ? ({ row }) => {
      const path = baseText(row.file.get('path'));
      if (path) onOpen(vaultWikiTarget(path));
    } : undefined}
    canMove={actions ? ({ row }, column) => column === 'file.folder'
      ? Boolean(actions.moveNote && isMovableFile(row)) : isEditableNote(row) && notePropertyName(column) !== null : undefined}
    onMove={actions ? async ({ row }, column, value) => {
      if (column === 'file.folder') {
        if (!actions.moveNote || !isMovableFile(row) || typeof value !== 'string') throw new Error('目标文件夹无效');
        await actions.moveNote(row.id, baseText(row.file.get('folder')), value);
        return;
      }
      const property = notePropertyName(column);
      if (property === null || !isEditableNote(row)) throw new Error('该属性不可编辑');
      await actions.editProperty({ itemId: row.id, property, original: row.note.get(property), value });
    } : undefined} />;
}

/** 预览 HTML 保留只读表格，挂载同一套原生布局后隐藏表格。 */
export function BaseEmbedLayouts({ container, rendered, onOpen }: {
  container: RefObject<HTMLElement>;
  rendered: RenderedDocument | null;
  onOpen?: (ref: string) => void;
}) {
  const [slots, setSlots] = useState<HTMLElement[]>([]);
  useEffect(() => {
    setSlots(rendered?.baseLayouts ? [...(container.current?.querySelectorAll<HTMLElement>('[data-base-layout]') ?? [])] : []);
  }, [container, rendered]);
  return <>{slots.map((slot) => {
    const index = Number(slot.dataset.baseLayout);
    const preview = rendered?.baseLayouts?.[index];
    return preview ? createPortal(<BaseEmbedLayout preview={preview} onOpen={onOpen} />, slot, index) : null;
  })}</>;
}
