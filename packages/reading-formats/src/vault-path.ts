/** 规范化库内相对路径；越过库根的 .. 没有有效目标。 */
export function normalizeVaultPath(path: string): string | null {
  const parts: string[] = [];
  for (const segment of path.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join('/');
}

/** 库根 Wiki 链接中保留路径分隔符，转义可能被读成标题、别名或结束标记的文件名字符。 */
export function vaultWikiTarget(path: string): string {
  return `/${path.replace(/[%#[\]|]/g, (character) => encodeURIComponent(character))}`;
}
