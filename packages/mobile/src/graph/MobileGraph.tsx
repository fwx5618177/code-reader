import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Crosshair, List, Minus, Network, Plus, Search, SlidersHorizontal } from 'lucide-react';
import type { SubscribeQuery } from '@code-reader/vault-search/react';
import { useGraphBookmarkQuery } from '@code-reader/vault-views/graph-bookmark';
import { pruneGraph } from '@code-reader/vault-views/graph-neighborhood';
import type { BookmarkTarget } from '@code-reader/vault-views/bookmarks';
import { fileName, folderName, pathKey } from '../vault-paths';
import { GraphViewport } from './graph-viewport';
import { graphView, type VaultLinks } from './vault-link-index';
import type { LayoutFrame, LayoutRequest } from './layout.worker';
import styles from './MobileGraph.module.scss';

const PAGE_SIZE = 60;
const nodeTypes = { note: '笔记', canvas: '画布', base: 'Base', attachment: '附件', unresolved: '未解析' } as const;

export default function MobileGraph({ snapshot, focus, open, loading, bookmark, queryCount = 0, subscribe }: {
  snapshot?: VaultLinks;
  focus?: string;
  open: (path: string) => void;
  loading: boolean;
  bookmark?: Extract<BookmarkTarget, { kind: 'graph' }>;
  queryCount?: number;
  subscribe?: SubscribeQuery;
}) {
  const [list, setList] = useState(false);
  const [filters, setFilters] = useState(false);
  const [query, setQuery] = useState('');
  const [orphans, setOrphans] = useState(bookmark?.options?.orphans ?? true);
  const [unresolved, setUnresolved] = useState(bookmark?.options?.unresolved ?? false);
  const [attachments, setAttachments] = useState(bookmark?.options?.attachments ?? false);
  const [savedFilter, setSavedFilter] = useState(bookmark?.value ?? '');
  const [depth, setDepth] = useState(1);
  const [selected, setSelected] = useState<string>();
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  const [problem, setProblem] = useState('');
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewport = useRef<GraphViewport>();
  const drawing = !list && !problem;

  const { matches: filteredNodes, pending, error } = useGraphBookmarkQuery(savedFilter, queryCount, subscribe);
  useEffect(() => {
    setSavedFilter(bookmark?.value ?? '');
    setOrphans(bookmark?.options?.orphans ?? true);
    setUnresolved(bookmark?.options?.unresolved ?? false);
    setAttachments(bookmark?.options?.attachments ?? false);
  }, [bookmark]);

  const graph = useMemo(() => {
    if (!snapshot || (savedFilter && (pending || !filteredNodes))) return undefined;
    const source = graphView(snapshot, { attachments, orphans, unresolved, focus, depth });
    return savedFilter ? pruneGraph(source, ({ id, type }) => filteredNodes?.has(id) === true || type === 'unresolved',
      ({ type }) => orphans && type !== 'unresolved') : source;
  }, [snapshot, attachments, orphans, unresolved, focus, depth, savedFilter, pending, filteredNodes]);
  const search = pathKey(query.trim());
  const results = useMemo(() => graph?.nodes.filter((node) => !search || pathKey(node.title).includes(search)
    || (node.type !== 'unresolved' && pathKey(node.id).includes(search))) ?? [], [graph, search]);
  const matches = useMemo(() => search ? new Set(results.map(({ id }) => id)) : null, [results, search]);
  const active = selected === undefined ? undefined : graph?.nodes.find(({ id }) => id === selected);
  const hasNodes = Boolean(graph?.nodes.length);

  useEffect(() => {
    if (!canvas.current || !graph || !hasNodes || !drawing) return;
    let painter: GraphViewport | undefined;
    let worker: Worker | undefined;
    try {
      painter = new GraphViewport(canvas.current, graph, setSelected);
      viewport.current = painter;
      worker = new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module' });
      const update = (event: MessageEvent<LayoutFrame>) => {
        painter?.update(event.data.coordinates);
        if (event.data.done) worker?.terminate();
      };
      worker.onmessage = update;
      worker.onerror = () => setProblem('当前设备无法绘制图谱，已切换到节点列表');
      const request: LayoutRequest = { ...graph, reduceMotion: document.documentElement.classList.contains('reduce-motion') ||
        matchMedia('(prefers-reduced-motion: reduce)').matches };
      worker.postMessage(request);
    } catch {
      setProblem('当前设备无法绘制图谱，已切换到节点列表');
    }
    return () => {
      worker?.terminate();
      painter?.destroy();
      viewport.current = undefined;
    };
  }, [drawing, graph, hasNodes]);

  useEffect(() => {
    viewport.current?.highlight(active?.id, focus, matches);
  }, [drawing, active, focus, graph, matches]);

  return <main className={styles.graph} aria-label={focus ? '局部图谱' : '全局图谱'}>
    <div className={styles.controls}>
      <label className={styles.search}><Search size={18} />
        <input type="search" aria-label="搜索图谱节点" placeholder="搜索图谱节点" value={query}
          onChange={(event) => { setQuery(event.currentTarget.value); setPageSize(PAGE_SIZE); }} />
      </label>
      <button type="button" className={styles.icon} aria-label="图谱筛选" aria-expanded={filters} onClick={() => setFilters(!filters)}><SlidersHorizontal size={19} /></button>
      {!problem && <button type="button" className={styles.icon} aria-label={list ? '显示关系图' : '显示节点列表'} onClick={() => setList(!list)}>
        {list ? <Network size={19} /> : <List size={20} />}
      </button>}
    </div>
    {filters && <div className={styles.filters} aria-label="显示范围">
      {!focus && <label><input type="checkbox" checked={orphans} onChange={(event) => setOrphans(event.currentTarget.checked)} />孤立文件</label>}
      <label><input type="checkbox" checked={attachments} onChange={(event) => setAttachments(event.currentTarget.checked)} />附件</label>
      <label><input type="checkbox" checked={unresolved} onChange={(event) => setUnresolved(event.currentTarget.checked)} />未解析链接</label>
      {focus && <label>链接距离<select aria-label="链接距离" value={depth} onChange={(event) => setDepth(Number(event.currentTarget.value))}>
        <option value={1}>1 层</option><option value={2}>2 层</option><option value={3}>3 层</option><option value={4}>4 层</option>
      </select></label>}
    </div>}
    <div className={styles.summary}>
      <span role="status">{error || (pending ? '正在筛选图谱' : loading ? '正在索引知识库' : graph ? `${graph.nodes.length} 个节点 · ${graph.edges.length} 条关系` : '图谱暂时不可用')}</span>
      {savedFilter && <button type="button" onClick={() => setSavedFilter('')}>清除书签筛选 {savedFilter}</button>}
      {search && <button type="button" onClick={() => setList(!list)} aria-label={list ? '返回图中查看匹配' : '显示匹配节点'} disabled={Boolean(problem)}>
        {results.length} 项匹配
      </button>}
    </div>
    {snapshot && snapshot.unreadable.length > 0 && <p className={styles.message} role="status">{snapshot.unreadable.length} 个原文件暂时无法读取</p>}
    {problem && <p className={styles.message} role="status">{problem}</p>}
    {graph && graph.nodes.length === 0 && <p className={styles.empty}>当前范围内没有节点</p>}
    {hasNodes && (drawing ? <div className={styles.surface}>
      <canvas ref={canvas} className={styles.canvas} aria-hidden="true" />
      <div className={styles.camera} aria-label="图谱缩放">
        <button type="button" className={styles.icon} aria-label="放大图谱" onClick={() => viewport.current?.zoom(1.4)}><Plus size={19} /></button>
        <button type="button" className={styles.icon} aria-label="缩小图谱" onClick={() => viewport.current?.zoom(1 / 1.4)}><Minus size={19} /></button>
        <button type="button" className={styles.icon} aria-label="查看整张图谱" onClick={() => viewport.current?.fit()}><Crosshair size={19} /></button>
      </div>
    </div> : <div className={styles.results}>
      {results.length === 0 && <p className={styles.empty}>没有匹配的节点</p>}
      <ul aria-label="图谱节点">
        {results.slice(0, pageSize).map((node) => <li key={node.id}>
          <button type="button" className={styles.result} aria-label={node.type === 'unresolved' ? `查看未解析节点 ${node.title}` : `打开图谱文件 ${node.id}`}
            disabled={node.type === 'unresolved'} onClick={() => open(node.id)}>
            <span data-node-type={node.type} className={styles.dot} />
            <span className={styles.file}><strong>{node.title}</strong><small>{folderName(node.id) || nodeTypes[node.type]}</small></span>
            <small>{node.degree} 条关系</small>
            {node.type !== 'unresolved' && <ArrowUpRight size={16} />}
          </button>
        </li>)}
      </ul>
      {results.length > pageSize && <button className={styles.more} type="button" onClick={() => setPageSize(pageSize + PAGE_SIZE)}>显示更多节点</button>}
    </div>)}
    {drawing && active && <div className={styles.selection} aria-label="选中节点">
      <span data-node-type={active.type} className={styles.dot} />
      <div className={styles.file}>
        <strong>{active.title}</strong>
        <small>{active.type === 'unresolved' ? nodeTypes[active.type] : [folderName(active.id), fileName(active.id)].filter(Boolean).join('/')}</small>
      </div>
      <button type="button" className={styles.icon} aria-label="定位选中节点" onClick={() => viewport.current?.center(active.id)}><Crosshair size={18} /></button>
      {active.type !== 'unresolved' && <button type="button" className={styles.open} onClick={() => open(active.id)}>打开 <ArrowUpRight size={16} /></button>}
    </div>}
  </main>;
}
