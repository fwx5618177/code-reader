import React, { useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight } from 'lucide-react';
import type { QueryResults, QuerySubscription } from '@code-reader/vault-search/react';
import { VaultQueryContext } from '../../lib/vault-query/context';
import styles from './VaultQueryBlocks.module.scss';

const PAGE_SIZE = 12;

function QueryBlock({ query }: { query: string }) {
  const context = useContext(VaultQueryContext);
  const subscribe = context?.subscribe;
  const section = useRef<HTMLElement>(null);
  const subscription = useRef<QuerySubscription>();
  const limit = useRef(PAGE_SIZE);
  const [show, setShow] = useState(false);
  const [result, setResult] = useState<QueryResults>();

  useEffect(() => {
    const target = section.current;
    if (!target || !query) return;
    if (typeof IntersectionObserver === 'undefined') {
      setShow(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setShow(true);
        observer.disconnect();
      }
    }, { rootMargin: '120px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [query]);

  useEffect(() => {
    if (!subscribe || !show || !query) return;
    const current = subscribe(query, limit.current, setResult);
    subscription.current = current;
    return () => {
      current.close();
      subscription.current = undefined;
    };
  }, [query, show, subscribe]);

  if (!context) return null;
  const { progress } = context;
  const indexing = progress && progress.completed < progress.total;
  const status = !query ? '在源码中填写查询' : context.error || result?.error || (!result
    ? '正在查询' : indexing ? `${result.total} 项 · 正在索引` : result.total ? `${result.total} 项` : '没有匹配的文件');

  return <section ref={section} className={styles.query} aria-label="嵌入的搜索结果">
    <header className={styles.header}>
      {query && <code>{query}</code>}
      <span role="status">{status}</span>
    </header>
    {result && result.hits.length > 0 && <ul className={styles.hits}>
      {result.hits.map(({ path, key = path, location, excerpt }) => <li key={key}>
        <button type="button" className={styles.hit} onClick={() => context.open(key, location)} aria-label={`打开搜索结果 ${path}`}>
          <span className={styles.file}>
            <strong>{context.describe(key)?.title ?? path}</strong>
            <small>{path}{location && ` · 第 ${location.line} 行`}</small>
            {excerpt && <span className={styles.excerpt}>
              {excerpt.text.slice(0, excerpt.from)}<mark>{excerpt.text.slice(excerpt.from, excerpt.to)}</mark>{excerpt.text.slice(excerpt.to)}
            </span>}
          </span>
          <ArrowUpRight size={14} aria-hidden="true" />
        </button>
      </li>)}
    </ul>}
    {result && result.total > result.hits.length && <button type="button" className={styles.more} onClick={() => {
      limit.current += PAGE_SIZE;
      subscription.current?.setLimit(limit.current);
    }}>显示更多搜索结果</button>}
  </section>;
}

export function VaultQueryBlocks({ container, html }: { container: RefObject<HTMLElement>; html: string }) {
  const [slots, setSlots] = useState<HTMLElement[]>([]);
  useLayoutEffect(() => {
    setSlots([...(container.current?.querySelectorAll<HTMLElement>('[data-vault-query]') ?? [])]);
  }, [container, html]);
  return <>{slots.map((slot, index) => createPortal(<QueryBlock query={slot.dataset.vaultQuery ?? ''} />, slot, `query-${index}`))}</>;
}
