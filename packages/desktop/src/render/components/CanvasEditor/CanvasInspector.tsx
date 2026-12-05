import React, { useId } from 'react';
import { Trash2, X } from 'lucide-react';
import { CANVAS_SIDES, type CanvasEdge, type CanvasNode } from '@code-reader/vault-views/canvas-document';
import type { CanvasFiles } from '../../lib/canvas/canvas-files';
import { SIDE_LABELS } from '@code-reader/vault-views/canvas-layout';
import { nodeLabel } from './CanvasCardBody';
import styles from './CanvasEditor.module.scss';

const COLORS = [
  ['1', '红'], ['2', '橙'], ['3', '黄'], ['4', '绿'], ['5', '青'], ['6', '紫'],
];

function ColorInput({ color }: { color?: string }) {
  return <label>颜色
    <select name="color" defaultValue={color ?? ''}>
      <option value="">默认</option>
      {COLORS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      {color && !COLORS.some(([id]) => id === color) && <option value={color}>{color}</option>}
    </select>
  </label>;
}

function EdgeSide({ label, name, side }: { label: string; name: string; side?: string }) {
  return <label>{label}
    <select name={name} defaultValue={side ?? ''}>
      <option value="">自动</option>
      {CANVAS_SIDES.map((value) => <option key={value} value={value}>{SIDE_LABELS[value]}</option>)}
      {side && !CANVAS_SIDES.some((value) => value === side) && <option value={side}>{side}</option>}
    </select>
  </label>;
}

type Draft = { kind: 'node'; value: CanvasNode } | { kind: 'edge'; value: CanvasEdge };

function EdgeEnd({ label, name, value }: { label: string; name: string; value: string }) {
  return <label>{label}
    <select name={name} defaultValue={value}>
      <option value="none">无</option><option value="arrow">箭头</option>
      {value !== 'none' && value !== 'arrow' && <option value={value}>{value}</option>}
    </select>
  </label>;
}

export function CanvasInspector({ draft, files, onChange, onEndEdit, onRemove, onClose }: {
  draft: Draft;
  files: CanvasFiles;
  onChange: (next: Draft, field: HTMLElement) => void;
  onEndEdit: () => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const listId = useId();
  const node = draft.kind === 'node' ? draft.value : null;
  const edge = draft.kind === 'edge' ? draft.value : null;
  const type = node?.type;
  return <aside className={styles.inspector} aria-label="画布属性">
    <div className={styles.inspectorHead}>
      <strong>{node ? nodeLabel(node) : '连线'}</strong>
      <button type="button" aria-label="关闭画布属性" onClick={onClose}><X size={15} /></button>
    </div>
    <div className={styles.fields} onBlur={onEndEdit} onChange={(event) => {
      const field = event.target;
      if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement)) return;
      const { name, value } = field;
      const keepEmpty = name === 'text' || name === 'file' || name === 'url';
      const next = name === 'subpath' && value && !value.startsWith('#') ? `#${value}` : value;
      const property = next || (keepEmpty ? '' : undefined);
      if (node) onChange({ kind: 'node', value: { ...node, [name]: property } }, field);
      if (edge) onChange({ kind: 'edge', value: { ...edge, [name]: property } }, field);
    }}>
      {type === 'text' && <label>Markdown<textarea name="text" rows={9} defaultValue={node?.text} /></label>}
      {type === 'file' && <>
        <label>文件路径<input name="file" list={listId} defaultValue={node?.file} /></label>
        <label>标题或块<input name="subpath" defaultValue={node?.subpath} placeholder="#标题 或 #^块 ID" /></label>
      </>}
      {type === 'link' && <label>网址<input name="url" type="url" defaultValue={node?.url} placeholder="https://" /></label>}
      {type === 'group' && <>
        <label>组名<input name="label" defaultValue={node?.label} /></label>
        <label>背景图片路径<input name="background" list={listId} defaultValue={node?.background} /></label>
        <label>背景样式<select name="backgroundStyle" defaultValue={node?.backgroundStyle ?? 'ratio'}>
          <option value="ratio">适应</option><option value="cover">填满</option><option value="repeat">平铺</option>
          {node?.backgroundStyle && !['ratio', 'cover', 'repeat'].includes(node.backgroundStyle) &&
            <option value={node.backgroundStyle}>{node.backgroundStyle}</option>}
        </select></label>
      </>}
      {(type === 'file' || type === 'group') && <datalist id={listId}>
        {files.entries.filter((entry) => type === 'file' || entry.item.type === 'image').map(({ path }) => <option key={path} value={path} />)}
      </datalist>}
      {edge && <>
        <label>标签<input name="label" defaultValue={edge.label} /></label>
        <div className={styles.fieldPair}>
          <EdgeSide label="起点边" name="fromSide" side={edge.fromSide} />
          <EdgeSide label="终点边" name="toSide" side={edge.toSide} />
        </div>
        <div className={styles.fieldPair}>
          <EdgeEnd label="起点标记" name="fromEnd" value={edge.fromEnd ?? 'none'} />
          <EdgeEnd label="终点标记" name="toEnd" value={edge.toEnd ?? 'arrow'} />
        </div>
      </>}
      <ColorInput color={draft.value.color} />
      <div className={styles.fieldActions}>
        <button type="button" onClick={onRemove}><Trash2 size={15} aria-hidden="true" />{edge ? '删除连线' : '删除卡片'}</button>
      </div>
    </div>
  </aside>;
}
