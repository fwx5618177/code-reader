export interface NavigationHistory<T> {
  entries: readonly T[];
  index: number;
}

const HISTORY_LIMIT = 80;

export function createNavigationHistory<T>(): NavigationHistory<T> {
  return { entries: [], index: -1 };
}

/** 同一位置重复打开不产生新记录，打开不同位置才清除前进分支。 */
export function recordNavigation<T>(history: NavigationHistory<T>, entry: T, equals: (left: T, right: T) => boolean): NavigationHistory<T> {
  const { entries, index } = history;
  if (index >= 0 && equals(entries[index]!, entry)) return history;
  const next = [...entries.slice(Math.max(0, index + 2 - HISTORY_LIMIT), index + 1), entry];
  return { entries: next, index: next.length - 1 };
}

export function replaceCurrentNavigation<T>(history: NavigationHistory<T>, entry: T): NavigationHistory<T> {
  if (history.index < 0 || history.entries[history.index] === entry) return history;
  const entries = [...history.entries];
  entries[history.index] = entry;
  return { ...history, entries };
}

/** 查询相邻的可访问记录，只有成功打开目标后才移动游标。 */
export function findNavigationStep<T>(history: NavigationHistory<T>, direction: -1 | 1, canVisit: (entry: T) => boolean = () => true):
  { index: number; entry: T } | undefined {
  for (let index = history.index + direction; index >= 0 && index < history.entries.length; index += direction) {
    const entry = history.entries[index]!;
    if (canVisit(entry)) return { index, entry };
  }
  return undefined;
}

export function goToNavigationStep<T>(history: NavigationHistory<T>, index: number): NavigationHistory<T> {
  if (!Number.isInteger(index) || index < 0 || index >= history.entries.length || index === history.index) return history;
  return { ...history, index };
}
