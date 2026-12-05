import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { FileText, Folder, Globe, StickyNote, X } from 'lucide-react';
import { attachmentMimeType } from '@code-reader/reading-formats/attachments';
import { CANVAS_SIDES, type CanvasEdge, type CanvasNode, type CanvasNodeKind } from '@code-reader/vault-views/canvas-document';
import { SIDE_LABELS } from '@code-reader/vault-views/canvas-layout';
import { canvasNodeLabel } from './CanvasPreview';
import { safeCanvasUrl } from './canvas-state';
import styles from './MobileCanvas.module.scss';

export const cardKinds = {
  text: { label: '文本', icon: StickyNote },
  file: { label: '文件', icon: FileText },
  link: { label: '网页', icon: Globe },
  group: { label: '分组', icon: Folder },
};

function Sheet({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const heading = useId();
  const dialog = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const before = document.activeElement;
    closeButton.current?.focus();
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, []);
  return <div className={styles.overlay} onPointerDown={(event) => { if (event.target === event.currentTarget) close(); }}>
    <section ref={dialog} className={styles.sheet} role="dialog" aria-modal="true" aria-labelledby={heading}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          close();
        } else if (event.key === 'Tab') {
          const controls = dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input, select, textarea');
          const start = controls?.[0];
          const end = controls?.[controls.length - 1];
          const from = event.shiftKey ? start : end;
          const to = event.shiftKey ? end : start;
          if (document.activeElement === from && to) { event.preventDefault(); to.focus(); }
        }
      }}>
      <div className={styles.sheetHeading}>
        <h2 id={heading}>{title}</h2>
        <button ref={closeButton} type="button" aria-label="关闭面板" className={styles.iconButton} onClick={close}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>
      {children}
    </section>
  </div>;
}

export function AddCanvasCard({ add, close }: { add: (kind: CanvasNodeKind) => void; close: () => void }) {
  return <Sheet title="添加卡片" close={close}>
    <div className={styles.kindGrid}>
      {Object.entries(cardKinds).map(([key, { label, icon: Icon }]) => (
        <button type="button" key={key} onClick={() => add(key as CanvasNodeKind)}>
          <Icon size={22} aria-hidden="true" /><span>{label}</span>
        </button>
      ))}
    </div>
  </Sheet>;
}

const colors = { '1': '红', '2': '橙', '3': '黄', '4': '绿', '5': '青', '6': '紫' };

function ColorField({ value, change }: { value?: string; change: (color: string | undefined) => void }) {
  return <label>颜色
    <select value={value ?? ''} onChange={(event) => change(event.target.value || undefined)}>
      <option value="">默认</option>
      {Object.entries(colors).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      {value && !Object.keys(colors).includes(value) && <option value={value}>{value}</option>}
    </select>
  </label>;
}

function FileField({ value, paths, label, change }: {
  value?: string; paths: readonly string[]; label: string; change: (path: string) => void;
}) {
  const [filter, setFilter] = useState('');
  const needle = filter.trim().toLocaleLowerCase();
  const matched = needle ? paths.filter((path) => path.toLocaleLowerCase().includes(needle)) : paths;
  return <>
    <label>搜索资料<input type="search" value={filter} onChange={(event) => setFilter(event.target.value)} /></label>
    <label>{label}
      <select value={value ?? ''} onChange={(event) => change(event.target.value)}>
        <option value="">未选择</option>
        {value && !matched.includes(value) && <option value={value}>{value}</option>}
        {matched.map((path) => <option value={path} key={path}>{path}</option>)}
      </select>
    </label>
  </>;
}

export function CanvasNodeSheet({ initial, creating, paths, save, close }: {
  initial: CanvasNode; creating: boolean; paths: readonly string[]; save: (node: CanvasNode) => void; close: () => void;
}) {
  const [node, setNode] = useState(initial);
  const [error, setError] = useState('');
  const kind = cardKinds[node.type as CanvasNodeKind];
  const patch = (value: Partial<CanvasNode>) => {
    setError('');
    setNode((previous) => ({ ...previous, ...value }));
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (node.type === 'file' && !node.file) { setError('请选择文件'); return; }
    if (node.type === 'link' && !safeCanvasUrl(node.url ?? '')) { setError('请输入 HTTP 或 HTTPS 地址'); return; }
    save(node);
  };
  return <Sheet title={`${creating ? '添加' : '编辑'}${kind?.label ?? '卡片'}`} close={close}>
    <form className={styles.form} onSubmit={submit} noValidate>
      {node.type === 'text' && <label>卡片内容<textarea value={node.text ?? ''} rows={6}
        onChange={(event) => patch({ text: event.target.value })} /></label>}
      {node.type === 'file' && <>
        <FileField value={node.file} paths={paths} label="引用文件" change={(file) => patch({ file })} />
        <label>位置<input value={node.subpath ?? ''} placeholder="#标题" onChange={(event) => patch({ subpath: event.target.value || undefined })} /></label>
      </>}
      {node.type === 'link' && <label>网页地址<input type="url" value={node.url ?? ''} placeholder="https://"
        onChange={(event) => patch({ url: event.target.value })} /></label>}
      {node.type === 'group' && <>
        <label>分组名称<input value={node.label ?? ''} onChange={(event) => patch({ label: event.target.value || undefined })} /></label>
        <FileField value={node.background} label="本地背景图片" change={(background) => patch({ background: background || undefined })}
          paths={paths.filter((path) => attachmentMimeType(path)?.startsWith('image/'))} />
        {node.background && <label>图片呈现
          <select value={node.backgroundStyle ?? ''} onChange={(event) => patch({ backgroundStyle: event.target.value || undefined })}>
            <option value="">默认</option><option value="cover">填满分组</option><option value="ratio">显示整张图片</option><option value="repeat">平铺</option>
            {node.backgroundStyle && !['cover', 'ratio', 'repeat'].includes(node.backgroundStyle)
              && <option value={node.backgroundStyle}>{node.backgroundStyle}</option>}
          </select>
        </label>}
      </>}
      <ColorField value={node.color} change={(color) => patch({ color })} />
      {error && <p className={styles.formError} role="alert">{error}</p>}
      <button type="submit" className={styles.primaryButton}>{creating ? '添加卡片' : '应用修改'}</button>
    </form>
  </Sheet>;
}

function SideField({ name, value, change }: { name: string; value?: string; change: (value: string | undefined) => void }) {
  return <label>{name}
    <select value={value ?? ''} onChange={(event) => change(event.target.value || undefined)}>
      <option value="">自动</option>
      {CANVAS_SIDES.map((side) => <option key={side} value={side}>{SIDE_LABELS[side]}</option>)}
      {value && !CANVAS_SIDES.some((side) => side === value) && <option value={value}>{value}</option>}
    </select>
  </label>;
}

function ArrowField({ name, value, change }: { name: string; value?: string; change: (value: string | undefined) => void }) {
  return <label>{name}
    <select value={value ?? ''} onChange={(event) => change(event.target.value || undefined)}>
      <option value="">默认</option><option value="none">无箭头</option><option value="arrow">有箭头</option>
      {value && value !== 'none' && value !== 'arrow' && <option value={value}>{value}</option>}
    </select>
  </label>;
}

export function CanvasEdgeSheet({ initial, nodes, save, close }: {
  initial: CanvasEdge; nodes: readonly CanvasNode[]; save: (edge: CanvasEdge) => void; close: () => void;
}) {
  const [edge, setEdge] = useState(initial);
  const patch = (value: Partial<CanvasEdge>) => setEdge((old) => ({ ...old, ...value }));
  const cards = nodes.map((node) => <option key={node.id} value={node.id}>{canvasNodeLabel(node)}</option>);
  const hasCard = (id: string) => nodes.some((node) => node.id === id);
  return <Sheet title="编辑连线" close={close}>
    <form className={styles.form} onSubmit={(event) => { event.preventDefault(); save(edge); }}>
      <label>连线标签<input value={edge.label ?? ''} onChange={(event) => patch({ label: event.target.value || undefined })} /></label>
      <div className={styles.formRow}>
        <label>起点卡片<select value={edge.fromNode} onChange={(event) => patch({ fromNode: event.target.value })}>
          {!hasCard(edge.fromNode) && <option value={edge.fromNode}>未找到的卡片</option>}{cards}
        </select></label>
        <label>终点卡片<select value={edge.toNode} onChange={(event) => patch({ toNode: event.target.value })}>
          {!hasCard(edge.toNode) && <option value={edge.toNode}>未找到的卡片</option>}{cards}
        </select></label>
      </div>
      <div className={styles.formRow}>
        <SideField name="起点方向" value={edge.fromSide} change={(fromSide) => patch({ fromSide })} />
        <SideField name="终点方向" value={edge.toSide} change={(toSide) => patch({ toSide })} />
      </div>
      <div className={styles.formRow}>
        <ArrowField name="起点箭头" value={edge.fromEnd} change={(fromEnd) => patch({ fromEnd })} />
        <ArrowField name="终点箭头" value={edge.toEnd} change={(toEnd) => patch({ toEnd })} />
      </div>
      <ColorField value={edge.color} change={(color) => patch({ color })} />
      <button type="submit" className={styles.primaryButton}>应用修改</button>
    </form>
  </Sheet>;
}

export function CanvasEdgeList({ edges, nodes, choose, close }: {
  edges: readonly CanvasEdge[]; nodes: readonly CanvasNode[]; choose: (edge: CanvasEdge) => void; close: () => void;
}) {
  const labels = new Map(nodes.map((node) => [node.id, canvasNodeLabel(node)]));
  return <Sheet title="画布连线" close={close}>
    <div className={styles.edgeList}>
      {edges.map((edge) => {
        const route = `${labels.get(edge.fromNode) ?? '未找到的卡片'} → ${labels.get(edge.toNode) ?? '未找到的卡片'}`;
        return <button type="button" key={edge.id} onClick={() => choose(edge)}>
          <strong>{edge.label || route}</strong>{edge.label && <span>{route}</span>}
        </button>;
      })}
    </div>
  </Sheet>;
}
