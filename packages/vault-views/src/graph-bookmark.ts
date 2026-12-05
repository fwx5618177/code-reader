import { useEffect, useMemo, useState } from 'react';

interface Result {
  hits: readonly { path: string; key?: string }[];
  complete?: boolean;
  error?: string;
}

type Subscribe = (query: string, limit: number, receive: (result?: Result) => void) => { close(): void };

/** 图谱筛选订阅完整命中，避免把搜索界面的分页上限当作筛选范围。 */
export function useGraphBookmarkQuery(query: string, count: number, subscribe?: Subscribe) {
  const [state, setState] = useState<{ query: string; result?: Result }>();
  useEffect(() => {
    if (!query || !subscribe) return;
    setState({ query });
    let active = true;
    try {
      const subscription = subscribe(query, count, (result) => { if (active) setState({ query, result }); });
      return () => { active = false; subscription.close(); };
    } catch (failure) {
      setState({ query, result: { hits: [], error: failure instanceof Error ? failure.message : '无法筛选图谱。' } });
      return undefined;
    }
  }, [query, count, subscribe]);
  const result = state && state.query === query ? state.result : undefined;
  const matches = useMemo(() => result && !result.error ? new Set(result.hits.map(({ path, key }) => key ?? path)) : undefined, [result]);
  return { matches, pending: Boolean(query && subscribe && (!result || result.complete === false)),
    error: query ? result?.error ?? (!subscribe ? '当前知识库查询暂不可用。' : '') : '' };
}
