import { mobileVault } from '../native-vault';
import { titleAsPath } from '../vault-paths';

export function resultNoteTitle(title: string | undefined, fallback: string): string {
  const cleaned = title?.trim().replace(/[\\/:*?"<>|\p{Cc}]/gu, ' ').replace(/^[.\s]+|[.\s]+$/gu, '') ?? '';
  return Array.from(cleaned).slice(0, 45).join('').replace(/[.\s]+$/gu, '') || fallback;
}

export function literalTextBlock(text: string, lineEnding = '\n'): string {
  // 缩进代码块使转写和 AI 结果里的链接、查询和 HTML 保持惰性。
  return text.split(/\r\n?|\n/u).map((line) => `    ${line}`).join(lineEnding);
}

export async function createResultNote(folderId: string, directory: string, stem: string, content: string) {
  const origin = directory ? `${directory}/来源.md` : '';
  for (let suffix = 1; suffix <= 20; suffix++) {
    const path = titleAsPath(suffix === 1 ? stem : `${stem} (${suffix})`, origin);
    if (!path) throw new Error('结果笔记文件名无效。');
    const result = await mobileVault.write({ folderId, path, content, expected: null });
    if (result.outcome === 'saved') return { path, revision: result.revision };
  }
  throw new Error('目标目录有过多同名笔记，请换一个文件名。');
}
