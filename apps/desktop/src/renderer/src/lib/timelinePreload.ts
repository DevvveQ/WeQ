import { defaultRangeExtractor, type Range } from '@tanstack/react-virtual';
import type { MultiImageLayout } from '@weq/service/client-preferences';
import type { Message } from '../im-template/template/types';
import {
  chatImageGridAt,
  CHAT_IMAGE_GRID_WIDTH,
  CHAT_IMAGE_GRID_GAP,
  messageMediaSize,
} from './chatMediaSize';

const MAX_PRELOAD_ROWS = 48;
const MAX_RETAINED_ROWS = 32;

export function estimateTimelineCharsPerLine(viewportWidth?: number): number {
  if (!viewportWidth || viewportWidth <= 0) return 36;
  // 气泡文本可用宽度需扣除滚动区左右内边距、头像列与气泡内边距；窄屏按单行约 14.5px CJK 字符宽折算。
  const bubbleTextWidth = Math.max(150, Math.min(540, viewportWidth * 0.68 - 48));
  return Math.max(10, Math.min(36, Math.floor(bubbleTextWidth / 14.5)));
}

function estimateTextLineCount(body: string, charsPerLine: number): number {
  if (!body) return 1;
  const limit = Math.max(1, charsPerLine);
  let lines = 1;
  let units = 0;
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i);
    if (code === 10) {
      lines++;
      units = 0;
      continue;
    }
    if (code === 13 || (code >= 0xdc00 && code <= 0xdfff)) continue;
    const width = code <= 0x7f ? 0.55 : 1;
    units += width;
    if (units > limit) {
      lines++;
      units = width;
    }
  }
  return lines;
}

export function estimateTimelineRowHeight(
  message: Message | undefined,
  options?: { multiImageLayout?: MultiImageLayout; viewportWidth?: number; charsPerLine?: number },
): number {
  if (!message) return 96;
  let elementsHeight = 0;
  const elements = message.qqElements ?? [];
  const useGrid = options?.multiImageLayout === 'grid';
  for (let index = 0; index < elements.length; index++) {
    const grid = useGrid ? chatImageGridAt(elements, index) : null;
    if (grid) {
      const { count, columns } = grid;
      const tileHeight = (CHAT_IMAGE_GRID_WIDTH - (columns - 1) * CHAT_IMAGE_GRID_GAP) / columns;
      elementsHeight += Math.ceil(count / columns) * (tileHeight + CHAT_IMAGE_GRID_GAP);
      index = grid.end - 1;
      continue;
    }
    const { type, data } = elements[index]!;
    switch (type) {
      case 'pic':
      case 'video':
      case 'mface':
        elementsHeight += messageMediaSize(type, data ?? {}).height + 4;
        break;
      case 'ark':
      case 'multiMsg':
      case 'file':
        elementsHeight += 96;
        break;
      case 'reply':
      case 'ptt':
        elementsHeight += 44;
        break;
    }
  }
  const charsPerLine =
    options?.charsPerLine ?? estimateTimelineCharsPerLine(options?.viewportWidth);
  const textHeight = 20 * estimateTextLineCount(message.body, charsPerLine);
  return Math.min(800, 28 + Math.max(textHeight, elementsHeight));
}

/** 至少保留原预挂载行数，按已测像素预留一屏，并沿滚动方向扩大缓冲。 */
export function timelineViewportRange(
  range: Range,
  viewportHeight: number,
  sizeAt: (index: number) => number | undefined,
  direction: 'forward' | 'backward' | null,
  estimateAt?: (index: number) => number,
  aheadViewports = 2,
  extraBackwardPixels = 0,
): number[] {
  if (!(viewportHeight > 0)) return defaultRangeExtractor(range);
  let start = range.startIndex,
    end = range.endIndex;
  // 短气泡未测行不能固定按 96px 估算，否则预挂载两屏实际只覆盖半屏。
  let estimate = 96;
  for (let index = start; index <= Math.min(end, start + MAX_PRELOAD_ROWS); index++) {
    const measured = sizeAt(index);
    if (measured && measured > 0) estimate = Math.min(estimate, measured);
  }
  const extend = (step: -1 | 1, pixels: number, viewports: number) => {
    // 快滚扩大前瞻屏数时同步放宽单侧预挂载行上限，避免短气泡列表被固定 48 行截断到不足两屏。
    const rowLimit = Math.max(
      MAX_PRELOAD_ROWS,
      Math.round(MAX_PRELOAD_ROWS * Math.max(1, viewports / 2)),
      range.overscan,
    );
    let covered = 0,
      count = 0;
    while (count < rowLimit) {
      const index = step < 0 ? start - 1 : end + 1;
      if (index < 0 || index >= range.count || (count >= range.overscan && covered >= pixels))
        break;
      covered += Math.max(1, sizeAt(index) ?? estimateAt?.(index) ?? estimate);
      count++;
      if (step < 0) start = index;
      else end = index;
    }
  };
  const backwardViewports = direction === 'backward' ? aheadViewports : 1;
  const forwardViewports = direction === 'forward' ? aheadViewports : 1;
  extend(
    -1,
    viewportHeight * backwardViewports + Math.max(0, extraBackwardPixels),
    backwardViewports,
  );
  extend(1, viewportHeight * forwardViewports, forwardViewports);
  return defaultRangeExtractor({ ...range, startIndex: start, endIndex: end, overscan: 0 });
}

/** 减速、停顿时前方缓冲也会收窄。两侧从近到远共用预算，只保留连续的已挂载行。 */
export function retainTimelineBuffer(
  rendered: Set<number>,
  near: readonly number[],
  remaining: number,
  mounted: (position: number) => boolean,
  bytesAt: (position: number) => number,
) {
  if (!near.length) return;
  const limit = rendered.size + MAX_RETAINED_ROWS;
  const retain = (position: number) => {
    if (rendered.has(position)) return true;
    if (!mounted(position)) return false;
    const bytes = bytesAt(position);
    if (bytes > remaining) return false;
    remaining -= bytes;
    rendered.add(position);
    return true;
  };
  let left = true;
  let right = true;
  for (
    let distance = 1;
    distance <= MAX_RETAINED_ROWS && (left || right) && remaining > 0;
    distance++
  ) {
    if (left) left = retain(near[0]! - distance);
    if (rendered.size >= limit) break;
    if (right) right = retain(near[near.length - 1]! + distance);
    if (rendered.size >= limit) break;
  }
}
