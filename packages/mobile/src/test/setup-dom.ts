// jsdom 不计算文字排版，CodeMirror 测量文本时使用空的矩形结果。
if (typeof Range !== 'undefined') {
  Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null }) as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
}
