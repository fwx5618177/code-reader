/** 可编辑的文本文档扩展名，供编辑器与文件读写共用。 */
export const DOCUMENT_EXTENSIONS = {
  markdown: ['.md', '.markdown', '.mdown', '.mkd'],
  latex: ['.tex', '.latex', '.ltx'],
  plain: ['.txt', '.text'],
  canvas: ['.canvas'],
  base: ['.base'],
};

export function isCanvasFile(name: string): boolean {
  return name.toLowerCase().endsWith(DOCUMENT_EXTENSIONS.canvas[0]!);
}

export function isBaseFile(name: string): boolean {
  return name.toLowerCase().endsWith(DOCUMENT_EXTENSIONS.base[0]!);
}

export function isStructuredFile(name: string): boolean {
  return isCanvasFile(name) || isBaseFile(name);
}

/** 画布和 Base 使用专用编辑器，重命名时保留所属格式。 */
export function keepStructuredFileType(current: string, proposed: string): string {
  if (isCanvasFile(current) === isCanvasFile(proposed) && isBaseFile(current) === isBaseFile(proposed)) return proposed;
  const dot = current.lastIndexOf('.');
  return proposed.replace(/\.+$/, '') + (dot > 0 ? current.slice(dot) : '.md');
}
