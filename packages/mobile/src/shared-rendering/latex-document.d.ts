interface TextEdit {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}
interface LatexBlock {
  readonly id: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly renderKey: string;
}
export function diffTexts(previous: string, next: string): TextEdit[];
export class LatexDocument {
  constructor(content: string);
  getText(): string;
  applyChanges(changeSet: { changes: TextEdit[]; oldLength: number; newLength: number }): TextEdit[];
}
export class IncrementalLatexEngine {
  update(source: string, edits: readonly TextEdit[]): { readonly blocks: readonly LatexBlock[] };
  renderBlock(block: LatexBlock): string;
  destroy(): void;
}
