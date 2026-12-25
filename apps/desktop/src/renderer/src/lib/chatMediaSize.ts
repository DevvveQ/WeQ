import { isChatImageFilePreview } from '@weq/service/message-filter';

type MediaKind = 'pic' | 'video' | 'mface' | 'file';
type MediaData = Record<string, unknown>;
export type MediaSize = { width: number; height: number };

type MediaElement = { type?: string; data?: MediaData };
export const CHAT_IMAGE_GRID_WIDTH = 240;
export const CHAT_IMAGE_GRID_GAP = 4;
const IMAGE_EMOJI_MAX_EDGE = 96;

export function isChatGalleryImage(data: MediaData): boolean {
  return Number(data.subType) !== 1 && data.isFlash !== true;
}

export function isChatGridImage(element: MediaElement | undefined): boolean {
  return Boolean(
    element &&
      ((element.type === 'pic' && isChatGalleryImage(element.data ?? {})) ||
        isChatImageFilePreview(element)),
  );
}

/** 只合并相邻的普通图片，QQ 自动插入的单个换行随图片行折叠。 */
export function chatImageGridAt(elements: readonly MediaElement[], start: number) {
  if (!isChatGridImage(elements[start])) return undefined;
  let end = start + 1;
  let count = 1;
  while (end < elements.length) {
    if (isChatGridImage(elements[end])) end++;
    else if (
      elements[end]?.type === 'text' &&
      ['', '\n'].includes(String(elements[end]?.data?.textContent ?? '')) &&
      isChatGridImage(elements[end + 1])
    )
      end += 2;
    else break;
    count++;
  }
  return count > 1 ? { end, count, columns: count === 2 ? 2 : 3 } : undefined;
}

export function intrinsicMediaSize(width: number, height: number): MediaSize | undefined {
  if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)
    return { width, height };
}

/** 将媒体盒等比缩放到给定上限内（用于引用缩略图，避免正常态与失败占位宽窄不一）。 */
export function fitMediaSize(size: MediaSize, bounds: MediaSize, minWidth = 1): MediaSize {
  const scale = Math.min(bounds.width / size.width, bounds.height / size.height, 1);
  return {
    width: Math.max(minWidth, Math.min(bounds.width, Math.round(size.width * scale))),
    height: Math.max(1, Math.min(bounds.height, Math.round(size.height * scale))),
  };
}

export function messageMediaSize(kind: MediaKind, data: MediaData, decoded?: MediaSize): MediaSize {
  const image = kind === 'pic' || kind === 'file';
  const marketFace = kind === 'mface';
  // 文件元素的 subType=1 不代表动画表情，只有普通 pic 才按表情上限缩放。
  const emoji = marketFace || (kind === 'pic' && Number(data.subType) === 1);
  const flash = kind === 'pic' && !data.localPreviewUrl && data.isFlash === true;
  const intrinsic = marketFace
    ? intrinsicMediaSize(Number(data.previewWidth), Number(data.previewHeight))
    : (intrinsicMediaSize(
        Number(image ? data.imgWidth : data.videoWidth),
        Number(image ? data.imgHeight : data.videoHeight),
      ) ?? decoded);
  if (!intrinsic) {
    if (emoji) return { width: IMAGE_EMOJI_MAX_EDGE, height: IMAGE_EMOJI_MAX_EDGE };
    if (flash) return { width: 140, height: 190 };
    return image ? { width: 120, height: 96 } : { width: 200, height: 120 };
  }
  const scale = Math.min(
    (emoji ? IMAGE_EMOJI_MAX_EDGE : 200) / intrinsic.width,
    (emoji ? IMAGE_EMOJI_MAX_EDGE : 400) / intrinsic.height,
    1,
  );
  const width = Math.max(1, Math.round(intrinsic.width * scale));
  // QQ 会把超宽图截成 3:1 的缩略图。按原图比例再次居中裁切，可能只剩文字行间的空白。
  const minHeight = kind === 'pic' && !flash && !emoji ? Math.round(width / 3) : 1;
  return {
    width,
    height: Math.max(
      1,
      minHeight,
      Math.min(Math.round(intrinsic.height * scale), image && !flash && !emoji ? 360 : 400),
    ),
  };
}
