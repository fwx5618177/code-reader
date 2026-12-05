import { useEffect, useRef, useState } from 'react';
import type { QueryResults, QuerySubscription, SubscribeQuery } from '@code-reader/vault-search/react';
import type { SearchPresentation } from '@code-reader/vault-search/engine';

const PAGE_SIZE = 40;
const DEBOUNCE_MS = 150;

export function useVaultPanelQuery(subscribe: SubscribeQuery | undefined, text: string, presentation?: SearchPresentation) {
  const subscription = useRef<QuerySubscription>();
  const [latest, setLatest] = useState<{ subscribe: SubscribeQuery; text: string; order?: SearchPresentation['order'];
    expandedContext?: boolean; result: QueryResults }>();
  const order = presentation?.order;
  const expandedContext = presentation?.expandedContext;

  useEffect(() => {
    setLatest(undefined);
    if (!subscribe || !text) return;
    let active = true;
    const timer = window.setTimeout(() => {
      const receive = (result: QueryResults | undefined) => {
        if (active) setLatest(result ? { subscribe, text, result, order, expandedContext } : undefined);
      };
      try {
        const options = order || expandedContext ? { order, expandedContext } : undefined;
        subscription.current = options ? subscribe(text, PAGE_SIZE, receive, options) : subscribe(text, PAGE_SIZE, receive);
      } catch (error) {
        receive({ hits: [], total: 0, error: error instanceof Error ? error.message : String(error) });
      }
    }, DEBOUNCE_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
      subscription.current?.close();
      subscription.current = undefined;
    };
  }, [subscribe, text, order, expandedContext]);

  const result = latest && latest.subscribe === subscribe && latest.text === text && latest.order === order &&
    latest.expandedContext === expandedContext ? latest.result : undefined;
  return {
    result,
    pending: Boolean(subscribe && text && !result),
    showMore: () => { if (result) subscription.current?.setLimit(Math.min(result.total, result.hits.length + PAGE_SIZE)); },
  };
}
