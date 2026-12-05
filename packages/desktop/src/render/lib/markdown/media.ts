// ================================
// Markdown 中的媒体：按文件扩展名区分图片 / 视频 / 音频
// ![](clip.mp4)、![[clip.mp4]] 渲染为播放器；本地文件名经知识库解析为附件，远程地址直接播放
// ================================

import { attachmentMimeType, mediaKindForMime, type MediaKind } from '@code-reader/reading-formats/attachments';
export type { MediaKind } from '@code-reader/reading-formats/attachments';

/** 按扩展名判断媒体类型；无法判断时按图片处理（与 Markdown 图片语法一致） */
export function mediaKindOfPath(src: string): MediaKind {
  const mime = attachmentMimeType(src.split(/[?#]/)[0] ?? '');
  return (mime && mediaKindForMime(mime)) || 'image';
}

/** 尚未解析的本地媒体地址（![](本地文件)）；渲染层经知识库解析后填入文件路径并加载 */
export const MEDIA_SRC_ATTR = 'data-media-src';

/** 可以直接加载的地址（远程、data:、blob:）；其余视为本地文件名，需经知识库解析 */
export function isDirectMediaUrl(src: string): boolean {
  return /^(https?:|data:|blob:)/i.test(src.trim());
}

/**
 * 本地媒体地址 → 知识库链接目标：解码 URL 转义、去掉目录部分（附件以文件名为标题）
 */
export function localMediaTarget(src: string): string {
  return localMediaPath(src).split('/').pop() ?? '';
}

export function localMediaPath(src: string): string {
  const path = src.trim();
  try {
    // 按组件解码：%26、%23、%3F 等保留字符也要还原为文件名里的 &、#、?
    return decodeURIComponent(path).replace(/\\/g, '/');
  } catch {
    return path.replace(/\\/g, '/');
  }
}
