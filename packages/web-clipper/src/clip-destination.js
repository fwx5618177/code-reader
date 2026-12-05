const encoder = new TextEncoder();
const invalidCharacter = /[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF\\:<>"|?*]/u;
const markdownExtension = /\.(?:md|markdown|mdown|mkd)$/iu;

function portablePath(value) {
  if (typeof value !== 'string' || value.length > 2048 || invalidCharacter.test(value)) return false;
  return value.split('/').every((segment) => segment && !segment.startsWith('.')
    && !/[ .]$/u.test(segment) && encoder.encode(segment).length <= 255);
}

function hasKeys(value, ...keys) {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

export function validateClipDestination(value) {
  if (value === undefined) return undefined;
  const invalid = () => new Error('保存目标格式无效。');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();

  const { kind, directory, path, placement } = value;
  if (kind === 'new') {
    if (hasKeys(value, 'kind')) return { kind };
    if (!hasKeys(value, 'kind', 'directory')) throw invalid();
    if (!portablePath(directory)) throw new Error('目标目录必须是有效的知识库相对路径。');
    return { kind, directory };
  }

  if (kind !== 'note' && kind !== 'daily') throw invalid();
  if (placement !== 'top' && placement !== 'bottom') throw new Error('写入位置必须是文首或文末。');
  if (kind === 'daily' && hasKeys(value, 'kind', 'placement')) return { kind, placement };
  if (kind !== 'note' || !hasKeys(value, 'kind', 'path', 'placement')) throw invalid();
  if (!portablePath(path) || !markdownExtension.test(path)) throw new Error('目标笔记必须是有效的 Markdown 相对路径。');
  return { kind, path, placement };
}

export function sameClipDestination(left, right) {
  return left?.kind === right?.kind && left?.directory === right?.directory
    && left?.path === right?.path && left?.placement === right?.placement;
}
