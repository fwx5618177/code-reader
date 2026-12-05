import type { BlockExtension, InlineExtension } from '@code-reader/markdown-parser';
export const markdownBlockExtensions: readonly BlockExtension[];
export const markdownInlineExtensions: readonly InlineExtension[];
export function renderMath(source: string, options?: { displayMode?: boolean }): { html: string };
export class HeightMap {
  setLayout(blocks: readonly { id: string; startLine: number; endLine: number }[]): void;
  applyMeasurements(measurements: readonly { id: string; renderTop: number; renderHeight: number }[]): void;
  getPositionForLine(line: number): number | null;
}
