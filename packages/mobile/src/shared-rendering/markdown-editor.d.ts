import type { Node, Schema } from 'prosemirror-model';
export const markdownSchema: Schema;
export function parseMarkdown(source: string): Node;
export function serializeMarkdown(document: Node): string;
