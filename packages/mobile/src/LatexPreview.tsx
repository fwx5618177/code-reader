import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type MouseEvent } from 'react';
import type { LatexPreviewBlock, LatexPreviewResponse } from './latex-preview.worker';
import { HeightMap } from './shared-rendering/preview.js';
import styles from './LatexPreview.module.scss';

const externalUrl = /^https?:\/\//i;

const RenderedBlock = memo(function RenderedBlock({ id, html }: { id: string; html: string }) {
  const block = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!block.current) return;
    const template = document.createElement('template');
    // 渲染器已转义公式和普通文本。链接还需按应用允许的协议限制。
    template.innerHTML = html;
    for (const link of template.content.querySelectorAll('a[href]')) {
      const href = link.getAttribute('href')?.trim() ?? '';
      if (href.startsWith('#') || externalUrl.test(href)) link.setAttribute('href', href);
      else link.removeAttribute('href');
      link.removeAttribute('target');
    }
    block.current.replaceChildren(template.content);
  }, [html]);
  return <div ref={block} className={styles.block} data-mobile-latex-block={id} />;
});

export interface LatexPreviewControls { revealLine(line: number): void }

interface Props {
  source: string;
  visible: boolean;
  followSource: boolean;
  onExternal(url: string): void;
}

const LatexPreview = forwardRef<LatexPreviewControls, Props>(function LatexPreview({ source, visible, followSource, onExternal }, ref) {
  const [blocks, setBlocks] = useState<LatexPreviewBlock[]>([]);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [restart, setRestart] = useState(0);
  const [started, setStarted] = useState(visible);
  const worker = useRef<Worker>();
  const version = useRef(0);
  const requested = useRef<string>();
  const pane = useRef<HTMLElement>(null);
  const requestedLine = useRef<number>();
  const needsReveal = useRef(false);
  const scrollFrame = useRef(0);
  const heightMap = useMemo(() => {
    const map = new HeightMap();
    map.setLayout(blocks);
    return map;
  }, [blocks]);

  const revealLine = useCallback((line: number) => {
    if (!followSource) return;
    requestedLine.current = line;
    needsReveal.current = true;
    cancelAnimationFrame(scrollFrame.current);
    if (!pane.current || !blocks.length) return;
    let low = 0;
    let high = blocks.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      const block = blocks[middle]!;
      if (Math.max(block.endLine, block.startLine + 1) <= line) low = middle + 1;
      else high = middle;
    }
    const block = blocks[low]!;
    const container = pane.current;
    const element = container.querySelector<HTMLElement>(`[data-mobile-latex-block="${CSS.escape(block.id)}"]`);
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      return { id: block.id, renderTop: rect.top - container.getBoundingClientRect().top + container.scrollTop, renderHeight: rect.height };
    };
    // 先把目标块移到可视区，让浏览器完成跳过的布局，再按真实高度定位。
    container.scrollTop = measure().renderTop;
    scrollFrame.current = requestAnimationFrame(() => {
      if (!element.isConnected || container.hidden) return;
      heightMap.applyMeasurements([measure()]);
      const position = heightMap.getPositionForLine(line);
      if (position !== null) container.scrollTop = position;
      needsReveal.current = false;
    });
  }, [blocks, followSource, heightMap]);

  const revealCurrent = useRef(revealLine);
  revealCurrent.current = revealLine;
  useImperativeHandle(ref, () => ({ revealLine: (line) => revealCurrent.current(line) }), []);
  useEffect(() => {
    if (needsReveal.current && requestedLine.current !== undefined) revealLine(requestedLine.current);
    return () => cancelAnimationFrame(scrollFrame.current);
  }, [revealLine]);

  useEffect(() => {
    if (visible) setStarted(true);
  }, [visible]);

  useEffect(() => {
    if (!started) return;
    function fail(error: string) {
      setError(error);
      setPending(false);
    }
    let instance: Worker;
    try {
      instance = new Worker(new URL('./latex-preview.worker.ts', import.meta.url), { type: 'module' });
    } catch (failure) {
      fail(failure instanceof Error ? failure.message : String(failure));
      return;
    }
    worker.current = instance;
    requested.current = undefined;
    instance.onmessage = ({ data }: MessageEvent<LatexPreviewResponse>) => {
      if (data.version !== version.current) return;
      if ('error' in data) {
        requested.current = undefined;
        fail(data.error);
        return;
      }
      setError('');
      setBlocks(data.blocks);
      setPending(false);
    };
    instance.onerror = () => fail('LaTeX 预览进程无法继续运行。');
    instance.onmessageerror = () => fail('无法读取 LaTeX 预览结果。');
    return () => {
      instance.terminate();
      worker.current = undefined;
    };
  }, [restart, started]);

  useEffect(() => {
    if (!worker.current || !visible || requested.current === source) return;
    const current = ++version.current;
    setPending(true);
    const timer = window.setTimeout(() => {
      try {
        worker.current?.postMessage({ source, version: current });
        requested.current = source;
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
        setPending(false);
      }
    }, 100);
    return () => window.clearTimeout(timer);
  }, [restart, source, started, visible]);

  function followLink(event: MouseEvent<HTMLElement>) {
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href]');
    const href = link?.getAttribute('href');
    if (!href) return;
    event.preventDefault();
    if (externalUrl.test(href)) onExternal(href);
    else if (href.startsWith('#')) {
      const id = href.slice(1);
      const target = [...event.currentTarget.querySelectorAll<HTMLElement>('[id], [data-label]')]
        .find((element) => element.id === id || element.dataset.label === id);
      target?.scrollIntoView({ block: 'start' });
    }
  }

  return <article ref={pane} className={`${styles.preview} ${styles.mathScope}`} hidden={!visible} aria-label="LaTeX 预览" onClick={followLink}>
    {error && <div className={styles.status} role="alert">
      <p>{error}</p><button type="button" onClick={() => { setError(''); setRestart((count) => count + 1); }}>重试预览</button>
    </div>}
    {pending && !blocks.length && !error && <p className={styles.status} role="status">正在渲染 LaTeX</p>}
    {!pending && !blocks.length && !error && <p className={styles.status}>暂无可预览的内容</p>}
    {blocks.map(({ id, html }) => <RenderedBlock key={id} id={id} html={html} />)}
  </article>;
});

export default LatexPreview;
