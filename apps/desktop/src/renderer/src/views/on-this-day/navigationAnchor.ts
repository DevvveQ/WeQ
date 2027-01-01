import { MAIN_VIEW_NAVIGATE_EVENT } from '../FeatureExperiencesHost.shared';
import type { OnThisDayPreferences } from './types';

/** 回忆只含当前年份和 QQ 邮箱里时，锚点跳转要临时放行对应来源。 */
export const ANCHOR_SOURCE_NEEDS_MAIL = new Set(['mail']);

/** 本次锚点跳转的来源放行规则；不改写用户保存的偏好。 */
export function preferencesForAnchor(
  payload: Pick<OnThisDayNavigationAnchor, 'year' | 'month' | 'day' | 'source' | 'convKind'>,
  previous: OnThisDayPreferences,
  todayYear: number,
): OnThisDayPreferences {
  let next = previous;
  if (payload.year === todayYear && !previous.includeCurrentYear) {
    next = { ...next, includeCurrentYear: true };
  }
  if (payload.convKind === 'c2c' || payload.convKind === 'group') {
    if (next.chatScope !== 'all') next = { ...next, chatScope: 'all' };
  }
  if (!next.showQzone || !next.showCollections || !next.showFilesAndEggs) {
    next = { ...next, showQzone: true, showCollections: true, showFilesAndEggs: true };
  }
  if (ANCHOR_SOURCE_NEEDS_MAIL.has(payload.source) && !next.includeMail) {
    next = { ...next, includeMail: true };
  }
  return next;
}

export type OnThisDayAnchorConvKind = 'c2c' | 'group' | 'dataline' | 'guild';

export interface OnThisDayNavigationAnchor {
  year: number;
  month: number;
  day: number;
  /** 来源标识（与后端 OnThisDayCapsuleItem['source'] 保持一致）。 */
  source: string;
  /** 目标条目在对应年份切片中的稳定锚点 ID。 */
  anchorId: string;
  convKind?: OnThisDayAnchorConvKind;
  conv?: string;
  msgId?: string;
  msgSeq?: string;
  /** 从主页胶囊跳入时默认自动收起左侧月历栏，给「历年同日」全宽呼吸感。 */
  collapseCalendar?: boolean;
}

export interface OnThisDayCalendarNavigationPayload {
  view: 'calendar';
  calendarMode: 'on-this-day';
  anchor: OnThisDayNavigationAnchor;
}

export const ON_THIS_DAY_ANCHOR_EVENT = 'weq:on-this-day-anchor';
export const ON_THIS_DAY_ANCHOR_STORAGE_KEY = 'weq.onThisDay.pendingAnchor';

let pendingAnchor: OnThisDayNavigationAnchor | null = null;

function normalizeAnchor(anchor: OnThisDayNavigationAnchor): OnThisDayNavigationAnchor {
  return {
    ...anchor,
    collapseCalendar: anchor.collapseCalendar ?? true,
  };
}

function writeSessionAnchor(anchor: OnThisDayNavigationAnchor | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (anchor) {
      window.sessionStorage.setItem(ON_THIS_DAY_ANCHOR_STORAGE_KEY, JSON.stringify(anchor));
    } else {
      window.sessionStorage.removeItem(ON_THIS_DAY_ANCHOR_STORAGE_KEY);
    }
  } catch {
    // 忽略受限环境下的 sessionStorage 读写异常，保留内存态兜底。
  }
}

function readSessionAnchor(): OnThisDayNavigationAnchor | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(ON_THIS_DAY_ANCHOR_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<OnThisDayNavigationAnchor> | null;
    if (
      parsed &&
      typeof parsed.year === 'number' &&
      typeof parsed.month === 'number' &&
      typeof parsed.day === 'number' &&
      typeof parsed.source === 'string' &&
      typeof parsed.anchorId === 'string'
    ) {
      return normalizeAnchor(parsed as OnThisDayNavigationAnchor);
    }
    return null;
  } catch {
    return null;
  }
}

/** 写入待消费锚点（同步镜像至 sessionStorage），并通知已挂载的时光日历视图即时响应。 */
export function setPendingOnThisDayAnchor(anchor: OnThisDayNavigationAnchor): void {
  const normalized = normalizeAnchor(anchor);
  pendingAnchor = normalized;
  writeSessionAnchor(normalized);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<OnThisDayNavigationAnchor>(ON_THIS_DAY_ANCHOR_EVENT, {
        detail: normalized,
      }),
    );
  }
}

export function peekPendingOnThisDayAnchor(): OnThisDayNavigationAnchor | null {
  if (pendingAnchor) return pendingAnchor;
  return readSessionAnchor();
}

/** 一次性取出并清空待消费锚点，避免切回日历时重复触发滚动或高亮。 */
export function consumePendingOnThisDayAnchor(): OnThisDayNavigationAnchor | null {
  const current = peekPendingOnThisDayAnchor();
  clearPendingOnThisDayAnchor();
  return current;
}

/** 兼容旧调用名，读写同一份待处理锚点。 */
export const ON_THIS_DAY_PENDING_ANCHOR_STORAGE_KEY = ON_THIS_DAY_ANCHOR_STORAGE_KEY;
export const readPendingAnchorFromStorage = consumePendingOnThisDayAnchor;
export function clearPendingAnchorStorage(): void {
  clearPendingOnThisDayAnchor();
}

export function clearPendingOnThisDayAnchor(): void {
  pendingAnchor = null;
  writeSessionAnchor(null);
}

/** 订阅主页胶囊或外部入口发出的锚点跳转事件。 */
export function subscribeOnThisDayAnchor(
  listener: (anchor: OnThisDayNavigationAnchor) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<OnThisDayNavigationAnchor | undefined>).detail;
    if (detail && typeof detail.anchorId === 'string') {
      listener(detail);
    }
  };
  window.addEventListener(ON_THIS_DAY_ANCHOR_EVENT, handler);
  return () => window.removeEventListener(ON_THIS_DAY_ANCHOR_EVENT, handler);
}

/**
 * 从主页「那年今日」胶囊跳转到时光日历的「历年同日」视图并精确定位到指定年份与条目。
 * 同时写入一次性 pending anchor（内存 + sessionStorage）并通过 `MAIN_VIEW_NAVIGATE_EVENT` 发出携带完整锚点的导航事件。
 */
export function navigateToOnThisDayAnchor(
  anchor: OnThisDayNavigationAnchor,
): OnThisDayCalendarNavigationPayload {
  const normalized = normalizeAnchor(anchor);
  const payload: OnThisDayCalendarNavigationPayload = {
    view: 'calendar',
    calendarMode: 'on-this-day',
    anchor: normalized,
  };
  setPendingOnThisDayAnchor(normalized);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<OnThisDayCalendarNavigationPayload>(MAIN_VIEW_NAVIGATE_EVENT, {
        detail: payload,
      }),
    );
  }
  return payload;
}
