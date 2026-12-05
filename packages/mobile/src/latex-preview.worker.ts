import { diffTexts, IncrementalLatexEngine, LatexDocument } from './shared-rendering/latex-document.js';

export interface LatexPreviewBlock {
  id: string;
  startLine: number;
  endLine: number;
  html: string;
}
export type LatexPreviewResponse = { version: number; blocks: LatexPreviewBlock[] } | { version: number; error: string };

let document = new LatexDocument('');
let engine = new IncrementalLatexEngine();
let text = '';
let rendered = new Map<string, { renderKey: string; html: string }>();

self.onmessage = ({ data: { source, version } }: MessageEvent<{ source: string; version: number }>) => {
  let response: LatexPreviewResponse;
  try {
    const changes = diffTexts(text, source);
    const edits = document.applyChanges({ changes, oldLength: text.length, newLength: source.length });
    text = document.getText();
    const { blocks } = engine.update(text, edits);
    const next = new Map<string, { renderKey: string; html: string }>();
    const result = blocks.map((block) => {
      const previous = rendered.get(block.id);
      const value = previous?.renderKey === block.renderKey ? previous : { renderKey: block.renderKey, html: engine.renderBlock(block) };
      next.set(block.id, value);
      return { id: block.id, startLine: block.startLine, endLine: block.endLine, html: value.html };
    });
    rendered = next;
    response = { version, blocks: result };
  } catch (failure) {
    engine.destroy();
    engine = new IncrementalLatexEngine();
    document = new LatexDocument('');
    text = '';
    rendered.clear();
    response = { version, error: failure instanceof Error ? failure.message : String(failure) };
  }
  self.postMessage(response);
};
