import { normalizeVaultPath, vaultWikiTarget } from '@code-reader/reading-formats/vault-path';
import { createResultNote, literalTextBlock, resultNoteTitle } from './ai/result-note';
import { mobileVault } from './native-vault';
import { fileName, isMarkdown } from './vault-paths';

interface AudioSource { folderId: string; path: string }

export const canTranscribeAttachment = (path: string): boolean => /\.(?:m4a|mp3|wav|ogg|flac|webm|mp4|mpeg|mpga)$/i.test(path);
const validPath = (path: string): boolean => !/[\\\p{Cc}]/u.test(path) && normalizeVaultPath(path) === path;

export async function saveTranscription({ audio, text, directory = '', appendTo }: {
  audio: AudioSource; text: string; directory?: string; appendTo?: string;
}): Promise<string> {
  const { folderId, path } = audio;
  if (!folderId || !validPath(path) || !canTranscribeAttachment(path)) throw new Error('转写来源无效。');
  if (!text.trim()) throw new Error('没有可保存的转写文本。');
  const original = `![[${vaultWikiTarget(path)}|原始录音]]`;
  if (appendTo !== undefined) {
    if (!validPath(appendTo) || !isMarkdown(appendTo)) throw new Error('目标笔记无效。');
    const address = { folderId, path: appendTo };
    const snapshot = await mobileVault.read(address);
    const { content, revision } = snapshot;
    const line = content.match(/\r\n|\n|\r/)?.[0] ?? '\n';
    const blank = line + line;
    const prefix = !content || content === '\uFEFF' || content.endsWith(blank) ? '' : content.endsWith(line) ? line : blank;
    const block = ['## 录音转写', original, literalTextBlock(text, line)].join(blank);
    const result = await mobileVault.write({ ...address, content: content + prefix + block + line, expected: revision });
    if (result.outcome === 'conflict') throw new Error('笔记已变化，请重试或将转写另存为笔记。');
    return appendTo;
  }
  if (!validPath(directory)) throw new Error('目标目录无效。');
  const basename = fileName(path).replace(/\.[^.]+$/, '');
  const stem = `${resultNoteTitle(basename, '录音')} 转写`;
  const result = await createResultNote(folderId, directory, stem, `# 录音转写\n\n${original}\n\n${literalTextBlock(text)}\n`);
  return result.path;
}
