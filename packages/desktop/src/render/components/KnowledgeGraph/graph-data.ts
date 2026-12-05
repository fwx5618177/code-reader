// ================================
// 图谱数据处理：局部图谱裁剪、搜索匹配
// ================================

import { graphNeighbors } from '@code-reader/vault-views/graph-neighborhood';
import type { GraphData } from '../../lib/links';

/**
 * 局部图谱：只保留与 focusId 相距不超过 depth 跳的节点及它们之间的边
 * @returns focusId 不在图中时返回 null
 */
export function localGraph(data: GraphData, focusId: string, depth: number): GraphData | null {
  if (!data.nodes.some((node) => node.id === focusId)) return null;

  const kept = graphNeighbors(data.edges, focusId, depth);

  return {
    nodes: data.nodes.filter((node) => kept.has(node.id)),
    edges: data.edges.filter((edge) => kept.has(edge.source) && kept.has(edge.target)),
  };
}

/** 搜索词规范化（空串表示不搜索） */
export function normalizeQuery(query: string | undefined): string {
  return (query ?? '').trim().toLowerCase();
}

/** 标题是否匹配已规范化的搜索词 */
export function matchesQuery(title: string, normalizedQuery: string): boolean {
  return normalizedQuery !== '' && title.toLowerCase().includes(normalizedQuery);
}
