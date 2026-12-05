import { useContext, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Search } from 'lucide-react';
import { noteTitle } from '../vault-paths';
import { QueryPreviewContext } from './query-preview-context';
import type { QueryResults, QuerySubscription } from '@code-reader/vault-search/react';
import styles from './QueryPreview.module.scss';

const PAGE = 12;

export function QueryPreview({ query }: { query: string }) {
  const context = useContext(QueryPreviewContext);
  const subscribe = context?.subscribe;
  const section = useRef<HTMLElement>(null);
  const subscription = useRef<QuerySubscription>();
  const limit = useRef(PAGE);
  const [started, setStarted] = useState(false);
  const [result, setResult] = useState<QueryResults>();

  useEffect(() => {
    const target = section.current;
    if (!query || !target) return;
    if (typeof IntersectionObserver === 'undefined') { setStarted(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some(({ isIntersecting }) => isIntersecting)) return;
      setStarted(true);
      observer.disconnect();
    }, { rootMargin: '120px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [query]);

  useEffect(() => {
    if (!subscribe || !started || !query) return;
    limit.current = PAGE;
    setResult(undefined);
    const current = subscribe(query, PAGE, setResult);
    subscription.current = current;
    return () => {
      current.close();
      subscription.current = undefined;
    };
  }, [query, started, subscribe]);

  const indexing = context?.progress && context.progress.completed < context.progress.total;
  const status = !query ? '请在源码中填写查询' : context?.error || result?.error || (!result
    ? '正在查询' : indexing ? `${result.total} 项 · 正在索引` : result.total ? `${result.total} 项` : '没有匹配的文件');

  return <section ref={section} className={styles.query} aria-label="嵌入的搜索结果">
    <header className={styles.header}>
      <Search aria-hidden size={16} />
      {query && <code>{query}</code>}
      <span className={styles.status} role="status">{status}</span>
    </header>
    {context && result && result.hits.length > 0 && <ul className={styles.results}>
      {result.hits.map(({ path, location, excerpt }) => <li key={path}>
        <button type="button" className={styles.open} aria-label={`打开搜索结果 ${path}`} onClick={() => context.open(path, location)}>
          <span className={styles.file}>
            <strong>{noteTitle(path)}</strong>
            <small>{path}{location && ` · 第 ${location.line} 行`}</small>
            {excerpt && <span className={styles.excerpt}>{excerpt.text.slice(0, excerpt.from)}<mark>{excerpt.text.slice(excerpt.from, excerpt.to)}</mark>{excerpt.text.slice(excerpt.to)}</span>}
          </span>
          <ArrowUpRight aria-hidden size={16} />
        </button>
      </li>)}
    </ul>}
    {result && result.total > result.hits.length && <button type="button" className={styles.more} onClick={() => {
      limit.current += PAGE;
      subscription.current?.setLimit(limit.current);
    }}>显示更多搜索结果</button>}
  </section>;
}
