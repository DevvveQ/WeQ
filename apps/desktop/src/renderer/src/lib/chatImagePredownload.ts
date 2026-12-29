import { chatStickerMd5 } from '../../../shared/chat_sticker';
import { chatImageLocalPath } from '../components/ChatMediaGallery.shared';
import type { TimelineDisplayRow } from '../im-template/template/grayTipFold';
import type { Message } from '../im-template/template/types';
import { accountBinding } from './clientPreferences';
import { estimateTimelineRowHeight } from './timelinePreload';

export interface ChatImagePredownloadCandidate {
  key: string;
  sendTimeMs: number;
  fileName: string;
  fileToken: string;
  originalUrl?: string;
  thumbnailUrl?: string;
  md5?: string;
  scene: 'group' | 'c2c';
  isEmoji?: boolean;
  priority: number;
}

export interface ChatImagePredownloadPlanInput {
  messages: readonly Message[];
  displayRows?: readonly TimelineDisplayRow[];
  geometry?: readonly { start: number; end: number }[];
  visibleStart: number;
  visibleEnd: number;
  viewportHeight: number;
  direction: -1 | 0 | 1;
  velocity?: number;
  scene: 'group' | 'c2c';
  isKnownCached?: (key: string) => boolean;
  maxItems?: number;
}

const DEFAULT_MAX_ITEMS = 24;
const DEFAULT_VIEWPORT_HEIGHT = 720;
const TRAILING_SCREENS = 0.5;
const MAX_LOADED_KEYS = 1024;

const loadedImageKeys = new Set<string>();

function str(data: Record<string, unknown>, key: string): string {
  const value = data[key];
  return typeof value === 'string' ? value : '';
}

function resolveLoadedAccountScope(accountScope?: string | null): string {
  if (accountScope) return accountScope;
  const binding = accountBinding();
  return binding ? `${binding.expectedAccountUin}:${binding.expectedAccountConfigId}` : '';
}

function scopedLoadedKey(key: string, accountScope?: string | null): string {
  return `${resolveLoadedAccountScope(accountScope)}\0${key}`;
}

/** 标记该聊天图片在当前账号的渲染侧已完成加载，后续滚动规划无需重复推送到主进程队列。 */
export function markChatImageLoaded(key: string, accountScope?: string | null): void {
  if (!key) return;
  const scoped = scopedLoadedKey(key, accountScope);
  loadedImageKeys.delete(scoped);
  loadedImageKeys.add(scoped);
  while (loadedImageKeys.size > MAX_LOADED_KEYS) {
    const oldest = loadedImageKeys.values().next().value;
    if (oldest === undefined) break;
    loadedImageKeys.delete(oldest);
  }
}

export function isChatImageLoaded(key: string, accountScope?: string | null): boolean {
  return Boolean(key && loadedImageKeys.has(scopedLoadedKey(key, accountScope)));
}

export function clearLoadedChatImages(): void {
  loadedImageKeys.clear();
}

export function chatImagePredownloadKey(data: Record<string, unknown>, isEmoji: boolean): string {
  const fileToken = str(data, 'fileToken');
  const fileName = str(data, 'fileName');
  const md5 = str(data, 'md5');
  if (isEmoji) {
    const stickerMd5 = chatStickerMd5(md5, fileName);
    if (stickerMd5) return `emoji:md5:${stickerMd5}`;
    if (fileToken) return `emoji:tok:${fileToken}`;
    return fileName ? `emoji:name:${fileName}` : '';
  }
  const thumbnailUrl = str(data, 'thumbnailUrl');
  const originalUrl = str(data, 'originalUrl');
  if (thumbnailUrl && thumbnailUrl !== originalUrl) return `pic:thumb:${thumbnailUrl}`;
  if (fileToken) return `pic:tok:${fileToken}`;
  if (originalUrl) return `pic:orig:${originalUrl}`;
  if (md5) return `pic:md5:${md5}`;
  return fileName ? `pic:name:${fileName}` : '';
}

export function extractMessagePredownloadImages(
  message: Message | undefined,
  scene: 'group' | 'c2c',
): Array<Omit<ChatImagePredownloadCandidate, 'priority'>> {
  if (!message || message.deletedKind || message.recall || !message.qqElements?.length) return [];
  const parsedTime = Date.parse(message.createdAt);
  const sendTimeMs = Number.isFinite(parsedTime) ? parsedTime : 0;
  const result: Array<Omit<ChatImagePredownloadCandidate, 'priority'>> = [];
  for (const element of message.qqElements) {
    if (element.type !== 'pic') continue;
    const data = element.data ?? {};
    // 闪照绝不预下载；本地预览或已带本地路径的图片无需联网预下载。
    if (data.isFlash === true) continue;
    if (str(data, 'localPreviewUrl')) continue;
    if (chatImageLocalPath(data)) continue;
    const isEmoji = Number(data.subType) === 1;
    const fileToken = str(data, 'fileToken');
    const thumbnailUrl = str(data, 'thumbnailUrl') || undefined;
    const originalUrl = str(data, 'originalUrl') || undefined;
    if (!fileToken && !thumbnailUrl && !originalUrl) continue;
    const key = chatImagePredownloadKey(data, isEmoji);
    if (!key) continue;
    const fileName = str(data, 'fileName');
    const md5 = str(data, 'md5') || undefined;
    result.push({
      key,
      sendTimeMs,
      fileName,
      fileToken,
      ...(originalUrl ? { originalUrl } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      ...(md5 ? { md5 } : {}),
      scene,
      ...(isEmoji ? { isEmoji: true } : {}),
    });
  }
  return result;
}

function rowMessage(
  index: number,
  messages: readonly Message[],
  displayRows?: readonly TimelineDisplayRow[],
): Message | undefined {
  if (!displayRows) return messages[index];
  const row = displayRows[index];
  return row?.kind === 'message' ? row.message : undefined;
}

function rowHeight(
  index: number,
  messages: readonly Message[],
  displayRows: readonly TimelineDisplayRow[] | undefined,
  geometry: readonly { start: number; end: number }[] | undefined,
): number {
  const measured = geometry?.[index];
  if (measured) return Math.max(1, measured.end - measured.start);
  const message = rowMessage(index, messages, displayRows);
  return message ? estimateTimelineRowHeight(message) : 36;
}

/** 判断时间线视口是否发生大幅跳转（如跳回复、搜索定位、跳回最新）。 */
export function isLargeTimelineJump(
  previous: { start: number; end: number } | null,
  next: { start: number; end: number },
  viewportRows?: number,
): boolean {
  if (!previous) return false;
  const gap =
    next.start > previous.end
      ? next.start - previous.end
      : previous.start > next.end
        ? previous.start - next.end
        : 0;
  const span = Math.max(1, viewportRows ?? next.end - next.start + 1);
  return gap >= Math.max(24, span * 2);
}

/**
 * 结合滚动方向与虚拟视口范围，规划沿滚动方向前方 1–2 屏的未缓存缩略图预下载清单：
 * - 第一梯队：沿滚动方向前方 1.5–2 屏，按距视口由近及远排优先级；
 * - 第二梯队：当前视口内图片（快滚离屏时保留共享下载，不白白删掉 `.part`）；
 * - 第三梯队：反方向 0.5 屏近端缓冲（避免轻微回滚抖动中断正在下载的缩略图）。
 */
export function planChatImagePredownload(
  input: ChatImagePredownloadPlanInput,
): ChatImagePredownloadCandidate[] {
  const {
    messages,
    displayRows,
    geometry,
    direction,
    velocity = 0,
    scene,
    isKnownCached,
    maxItems = DEFAULT_MAX_ITEMS,
  } = input;
  const total = displayRows ? displayRows.length : messages.length;
  if (total === 0 || maxItems <= 0) return [];

  const start = Math.max(0, Math.min(total - 1, Math.floor(input.visibleStart)));
  const end = Math.max(start, Math.min(total - 1, Math.floor(input.visibleEnd)));
  const vh =
    Number.isFinite(input.viewportHeight) && input.viewportHeight > 0
      ? input.viewportHeight
      : DEFAULT_VIEWPORT_HEIGHT;
  const aheadScreens = Math.min(2, Math.max(1, 1.5 + Math.max(0, velocity) * 0.4));
  const aheadPx = vh * aheadScreens;
  const trailingPx = vh * TRAILING_SCREENS;

  const effectiveDirection: -1 | 0 | 1 =
    direction !== 0 ? direction : end >= total - 2 ? -1 : start <= 1 ? 1 : 0;

  const seen = new Set<string>();
  const planned: ChatImagePredownloadCandidate[] = [];

  const collectRow = (rowIndex: number): boolean => {
    const message = rowMessage(rowIndex, messages, displayRows);
    if (!message) return false;
    const candidates = extractMessagePredownloadImages(message, scene);
    for (const candidate of candidates) {
      if (planned.length >= maxItems) return true;
      if (seen.has(candidate.key) || isKnownCached?.(candidate.key)) continue;
      seen.add(candidate.key);
      planned.push({ ...candidate, priority: planned.length });
    }
    return planned.length >= maxItems;
  };

  const scanDirection = (step: -1 | 1, budgetPx: number): boolean => {
    let covered = 0;
    for (
      let index = step < 0 ? start - 1 : end + 1;
      index >= 0 && index < total && covered < budgetPx;
      index += step
    ) {
      if (collectRow(index)) return true;
      covered += rowHeight(index, messages, displayRows, geometry);
    }
    return false;
  };

  const scanVisible = (reverse: boolean): boolean => {
    if (reverse) {
      for (let index = end; index >= start; index--) {
        if (collectRow(index)) return true;
      }
    } else {
      for (let index = start; index <= end; index++) {
        if (collectRow(index)) return true;
      }
    }
    return false;
  };

  if (effectiveDirection === -1) {
    if (scanDirection(-1, aheadPx)) return planned;
    if (scanVisible(false)) return planned;
    scanDirection(1, trailingPx);
  } else if (effectiveDirection === 1) {
    if (scanDirection(1, aheadPx)) return planned;
    if (scanVisible(true)) return planned;
    scanDirection(-1, trailingPx);
  } else {
    // 静止位于列表中间：向上和向下各覆盖 1 屏，按像素距离交替由近及远取图。
    const halfAheadPx = vh;
    let upIndex = start - 1;
    let downIndex = end + 1;
    let upCovered = 0;
    let downCovered = 0;
    while (
      planned.length < maxItems &&
      ((upIndex >= 0 && upCovered < halfAheadPx) ||
        (downIndex < total && downCovered < halfAheadPx))
    ) {
      const canUp = upIndex >= 0 && upCovered < halfAheadPx;
      const canDown = downIndex < total && downCovered < halfAheadPx;
      if (canUp && (!canDown || upCovered <= downCovered)) {
        if (collectRow(upIndex)) return planned;
        upCovered += rowHeight(upIndex, messages, displayRows, geometry);
        upIndex--;
      } else if (canDown) {
        if (collectRow(downIndex)) return planned;
        downCovered += rowHeight(downIndex, messages, displayRows, geometry);
        downIndex++;
      }
    }
    if (planned.length < maxItems) scanVisible(false);
  }

  return planned;
}
