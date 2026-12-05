import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { TextItem, TextMarkedContent } from 'pdfjs-dist/types/src/display/api';

/** PDF 目录（书签）中的一项，按文档中的先后顺序展开为扁平列表 */
export interface PdfOutlineEntry {
  title: string;
  /** 层级，顶层为 0 */
  depth: number;
  /** 跳转目标页码（从 1 开始） */
  page: number;
}

/** 读取目录所需的文档接口 */
type OutlineSource = Pick<PDFDocumentProxy, 'numPages' | 'getOutline' | 'getDestination' | 'getPageIndex'>;

type OutlineNode = NonNullable<Awaited<ReturnType<PDFDocumentProxy['getOutline']>>>[number];

/**
 * 目录项跳转目标 → 页码：命名目标先查出显式目标，显式目标首项为页面引用或页面序号（从 0 开始）。
 * 外部链接等没有页面目标的项返回 null
 */
async function destinationPage(pdf: OutlineSource, dest: OutlineNode['dest']): Promise<number | null> {
  const explicit = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
  const target: unknown = Array.isArray(explicit) ? explicit[0] : null;
  let index: number | null = null;
  if (typeof target === 'number' && Number.isInteger(target)) index = target;
  else if (target && typeof target === 'object') index = await pdf.getPageIndex(target as { num: number; gen: number });
  return index !== null && index >= 0 && index < pdf.numPages ? index + 1 : null;
}

/**
 * 读取 PDF 目录；没有页面目标或目标无法解析的项被跳过（其子项保留）
 */
export async function loadPdfOutline(pdf: OutlineSource): Promise<PdfOutlineEntry[]> {
  const flat: Array<{ title: string; depth: number; dest: OutlineNode['dest'] }> = [];
  const visit = (nodes: OutlineNode[], depth: number) => {
    for (const node of nodes) {
      flat.push({ title: node.title.replace(/\s+/g, ' ').trim(), depth, dest: node.dest });
      visit(node.items, depth + 1);
    }
  };
  visit((await pdf.getOutline()) ?? [], 0);

  const pages = await Promise.all(
    flat.map(({ dest }) =>
      destinationPage(pdf, dest).catch((error: unknown) => {
        console.warn('[Reading] 无法解析 PDF 目录项的跳转目标:', error);
        return null;
      })
    )
  );
  return flat.flatMap(({ title, depth }, index) => {
    const page = pages[index];
    return title && page != null ? [{ title, depth, page }] : [];
  });
}

/** 单页文本：按 pdf.js 的行尾标记换行 */
export function pageText(items: Array<TextItem | TextMarkedContent>): string {
  let text = '';
  for (const item of items) {
    if (!('str' in item)) continue;
    text += item.str;
    if (item.hasEOL) text += '\n';
  }
  return text.trim();
}

/**
 * 逐页提取文本层文字（下标 0 为第 1 页；扫描件等没有文本层的页面为空字符串）。
 * signal 中止时在当前页之后停止并抛出 AbortError
 */
export async function extractPageTexts(
  pdf: Pick<PDFDocumentProxy, 'numPages' | 'getPage'>,
  signal?: AbortSignal
): Promise<string[]> {
  const pages: string[] = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    signal?.throwIfAborted();
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    pages.push(pageText(content.items));
  }
  return pages;
}
