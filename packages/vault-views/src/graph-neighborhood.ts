/** 在无向关系上寻找指定跳数内的条目。 */
export function graphNeighbors(edges: readonly { source: string; target: string }[], focus: string, depth: number): Set<string> {
  const neighbors = new Map<string, string[]>();
  const connect = (a: string, b: string) => {
    const list = neighbors.get(a) ?? [];
    list.push(b);
    neighbors.set(a, list);
  };
  for (const { source, target } of edges) {
    connect(source, target);
    connect(target, source);
  }
  const kept = new Set([focus]);
  let frontier = [focus];
  for (let hop = 0; hop < depth && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const neighbor of neighbors.get(id) ?? []) {
        if (kept.has(neighbor)) continue;
        kept.add(neighbor);
        next.push(neighbor);
      }
    }
    frontier = next;
  }
  return kept;
}

/** 使用显示节点重建关系和节点度数，使筛选后的画布和详情保持一致。 */
export function pruneGraph<N extends { id: string; degree: number }, E extends { source: string; target: string }>(
  graph: { nodes: N[]; edges: E[] }, keep: (node: N) => boolean, keepOrphan: (node: N) => boolean,
): { nodes: N[]; edges: E[] } {
  const nodes = graph.nodes.filter(keep);
  const ids = new Set(nodes.map(({ id }) => id));
  const edges = graph.edges.filter(({ source, target }) => ids.has(source) && ids.has(target));
  const degrees = new Map<string, number>();
  for (const { source, target } of edges) {
    degrees.set(source, (degrees.get(source) ?? 0) + 1);
    degrees.set(target, (degrees.get(target) ?? 0) + 1);
  }
  return { nodes: nodes.flatMap((node) => degrees.has(node.id) || keepOrphan(node) ? [{ ...node, degree: degrees.get(node.id) ?? 0 }] : []), edges };
}
