/**
 * 群聊事件时间筛选、整理范围与状态文案纯函数（统一北京时间 `@weq/time`）。
 */
import {
  calendarDayWindow,
  calendarParts,
  formatChineseDate,
  formatClock,
  formatDate,
  formatDateTime,
  formatDateTimeInput,
  formatRelativeTime,
  parseDateTimeInput,
} from '@weq/time';
import { GROUP_EVENTS_MAX_COMIC_EVENTS } from '@weq/service/group-event-styles';
import type {
  GroupEvent,
  GroupEventsJobSnapshot,
  GroupEventsLastFailed,
  GroupEventsSummary,
} from '@weq/service';

/** 时间线 / 漫画页的轻量浏览筛选。 */
export type FilterPreset = 'all' | 'today' | '7d' | 'custom';

export const FILTER_OPTIONS: ReadonlyArray<{ value: FilterPreset; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'today', label: '今天' },
  { value: '7d', label: '近 7 天' },
  { value: 'custom', label: '自定义' },
];

/** 手动整理面板的快捷范围（存在待补缺口时额外提供 `gap`）。 */
export type OrganizePreset = 'gap' | '24h' | 'today' | 'yesterday' | '7d' | 'custom';

export const ORGANIZE_OPTIONS: ReadonlyArray<{
  value: Exclude<OrganizePreset, 'gap'>;
  label: string;
}> = [
  { value: '24h', label: '近 24 小时' },
  { value: 'today', label: '今天' },
  { value: 'yesterday', label: '昨天' },
  { value: '7d', label: '近 7 天' },
  { value: 'custom', label: '自定义' },
];

export const DAY_SEC = 86_400;
const LONG_SPAN_WARN_SEC = 7 * DAY_SEC;

export interface CustomInputs {
  fromText: string;
  toText: string;
}

export type ResolvedRange =
  | { kind: 'all' }
  | { kind: 'bounded'; from: number; to: number; clampedToNow: boolean; longSpan: boolean }
  | { kind: 'invalid'; error: string };

export function nowSec(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 1000);
}

export function secToInput(sec: number): string {
  return formatDateTimeInput(sec * 1000, 'minute');
}

/** 按分钟外扩（开始向下取整、结束向上取整），回填缺口时不丢秒数尾巴。 */
export function enclosingMinuteInputs(fromSec: number, toSec: number): CustomInputs {
  const from = Math.floor(fromSec / 60) * 60;
  const to = Math.max(Math.ceil(toSec / 60) * 60, from + 60);
  return { fromText: secToInput(from), toText: secToInput(to) };
}

function resolveCustomInputs(custom: CustomInputs, nowMs: number): ResolvedRange {
  const currentSec = nowSec(nowMs);
  const fromMs = custom.fromText ? parseDateTimeInput(custom.fromText) : null;
  const toMs = custom.toText ? parseDateTimeInput(custom.toText) : null;
  if (fromMs === null || toMs === null) {
    return { kind: 'invalid', error: '请选择有效的开始和结束时间（北京时间）' };
  }
  const from = Math.floor(fromMs / 1000);
  const rawTo = Math.floor(toMs / 1000);
  if (from >= currentSec) return { kind: 'invalid', error: '开始时间不能晚于当前时间' };
  if (rawTo <= from) return { kind: 'invalid', error: '结束时间必须晚于开始时间' };
  const clampedToNow = rawTo > currentSec;
  const to = clampedToNow ? currentSec : rawTo;
  return { kind: 'bounded', from, to, clampedToNow, longSpan: to - from > LONG_SPAN_WARN_SEC };
}

/** 解析浏览筛选范围。 */
export function resolveFilterRange(
  preset: FilterPreset,
  custom: CustomInputs,
  nowMs: number = Date.now(),
): ResolvedRange {
  if (preset === 'all') return { kind: 'all' };
  if (preset === 'custom') return resolveCustomInputs(custom, nowMs);
  const currentSec = nowSec(nowMs);
  if (preset === '7d') {
    return {
      kind: 'bounded',
      from: currentSec - 7 * DAY_SEC,
      to: currentSec,
      clampedToNow: false,
      longSpan: false,
    };
  }
  const win = calendarDayWindow('', nowMs);
  if (!win) return { kind: 'invalid', error: '无法解析当前日期' };
  return {
    kind: 'bounded',
    from: win.startSec,
    to: Math.max(win.startSec, currentSec),
    clampedToNow: false,
    longSpan: false,
  };
}

/** 解析手动整理范围（提交给后端前重新用当前时刻计算）。 */
export function resolveOrganizeRange(
  preset: OrganizePreset,
  custom: CustomInputs,
  nowMs: number = Date.now(),
  pendingGap?: { from: number; to: number } | null,
): ResolvedRange {
  if (preset === 'gap') {
    if (!pendingGap || pendingGap.to <= pendingGap.from) {
      return { kind: 'invalid', error: '当前没有待补整理区间' };
    }
    return {
      kind: 'bounded',
      from: pendingGap.from,
      to: pendingGap.to,
      clampedToNow: false,
      longSpan: pendingGap.to - pendingGap.from > LONG_SPAN_WARN_SEC,
    };
  }
  if (preset === 'custom') return resolveCustomInputs(custom, nowMs);
  const currentSec = nowSec(nowMs);
  if (preset === '24h' || preset === '7d') {
    const days = preset === '24h' ? 1 : 7;
    return {
      kind: 'bounded',
      from: currentSec - days * DAY_SEC,
      to: currentSec,
      clampedToNow: false,
      longSpan: false,
    };
  }
  const win = calendarDayWindow('', nowMs);
  if (!win) return { kind: 'invalid', error: '无法解析当前日期' };
  if (preset === 'yesterday') {
    return {
      kind: 'bounded',
      from: win.startSec - DAY_SEC,
      to: win.startSec,
      clampedToNow: false,
      longSpan: false,
    };
  }
  if (currentSec <= win.startSec) {
    return { kind: 'invalid', error: '今天刚开始，暂无可整理时段' };
  }
  return {
    kind: 'bounded',
    from: win.startSec,
    to: currentSec,
    clampedToNow: false,
    longSpan: false,
  };
}

export function eventOverlapsRange(event: GroupEvent, from: number, to: number): boolean {
  if (event.evidence.length > 0) {
    return event.evidence.some((item) => item.time >= from && item.time < to);
  }
  return event.startTime < to && event.endTime >= from;
}

export function sortEventsNewestFirst(events: readonly GroupEvent[]): GroupEvent[] {
  return [...events].sort(
    (a, b) => b.endTime - a.endTime || b.startTime - a.startTime || b.updatedAt - a.updatedAt,
  );
}

/** 漫画请求范围：「全部」模式下仅包裹选中事件本身。 */
export function resolveComicRequestRange(
  resolved: ResolvedRange,
  selectedEvents: readonly GroupEvent[],
): { from: number; to: number } | null {
  if (resolved.kind === 'invalid') return null;
  if (resolved.kind === 'bounded') return { from: resolved.from, to: resolved.to };
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const event of selectedEvents) {
    const times = event.evidence.length
      ? event.evidence.map((e) => e.time)
      : [event.startTime, event.endTime];
    for (const time of times) {
      if (time < min) min = time;
      if (time > max) max = time;
    }
  }
  return Number.isFinite(min) && Number.isFinite(max)
    ? { from: Math.floor(min), to: Math.floor(max) + 1 }
    : null;
}

export function formatSecRange(fromSec: number, toSec: number, nowMs: number = Date.now()): string {
  const a = calendarParts(fromSec * 1000);
  const b = calendarParts(toSec * 1000);
  const today = calendarParts(nowMs);
  if (!a || !b || !today) return '';
  const datePart = (ms: number, p: NonNullable<ReturnType<typeof calendarParts>>) =>
    a.year !== b.year || p.year !== today.year ? formatDate(ms) : formatDate(ms).slice(5);
  const start = `${datePart(fromSec * 1000, a)} ${formatClock(fromSec * 1000, 'minute')}`;
  const endClock = formatClock(toSec * 1000, 'minute');
  if (a.dayIndex === b.dayIndex) return start.endsWith(endClock) ? start : `${start} — ${endClock}`;
  return `${start} — ${datePart(toSec * 1000, b)} ${endClock}`;
}

export function formatEventTimePill(
  event: Pick<GroupEvent, 'startTime' | 'endTime'>,
  nowMs: number = Date.now(),
): string {
  const a = calendarParts(event.startTime * 1000);
  const b = calendarParts(event.endTime * 1000);
  if (!a || !b) return '';
  if (a.dayIndex === b.dayIndex) {
    const s = formatClock(event.startTime * 1000, 'minute');
    const e = formatClock(event.endTime * 1000, 'minute');
    return s === e ? s : `${s}–${e}`;
  }
  return formatSecRange(event.startTime, event.endTime, nowMs);
}

export function formatSecFull(sec: number): string {
  return formatDateTime(sec * 1000, 'minute');
}

export function formatMsFull(ms: number): string {
  return formatDateTime(ms, 'minute');
}

export function formatSourceChipTime(
  sec: number,
  referenceEndSec: number,
  nowMs: number = Date.now(),
): string {
  const itemMs = sec * 1000;
  const p = calendarParts(itemMs);
  const ref = calendarParts(referenceEndSec * 1000);
  const today = calendarParts(nowMs);
  if (!p || !today) return '';
  if (ref && p.dayIndex === ref.dayIndex) return formatClock(itemMs, 'minute');
  return `${p.year === today.year ? formatDate(itemMs).slice(5) : formatDate(itemMs)} ${formatClock(itemMs, 'minute')}`;
}

export function groupEventsByDay(
  events: readonly GroupEvent[],
  nowMs: number = Date.now(),
): Array<{ dayKey: string; label: string; events: GroupEvent[] }> {
  const today = calendarParts(nowMs);
  const groups: Array<{ dayKey: string; label: string; events: GroupEvent[] }> = [];
  const byKey = new Map<string, (typeof groups)[number]>();
  for (const event of events) {
    const anchorMs = (event.endTime || event.startTime) * 1000;
    const dayKey = formatDate(anchorMs) || 'unknown';
    let group = byKey.get(dayKey);
    if (!group) {
      const p = calendarParts(anchorMs);
      const label =
        !p || !today
          ? '未知日期'
          : p.dayIndex === today.dayIndex
            ? '今天'
            : p.dayIndex === today.dayIndex - 1
              ? '昨天'
              : formatChineseDate(anchorMs, p.year !== today.year);
      group = { dayKey, label, events: [] };
      byKey.set(dayKey, group);
      groups.push(group);
    }
    group.events.push(event);
  }
  return groups;
}

export function groupTimelineEntriesByDay<T extends { time: number }>(
  entries: readonly T[],
  nowMs: number = Date.now(),
): Array<{ dayKey: string; label: string; entries: T[] }> {
  const today = calendarParts(nowMs);
  const groups: Array<{ dayKey: string; label: string; entries: T[] }> = [];
  const byKey = new Map<string, (typeof groups)[number]>();
  for (const entry of entries) {
    const anchorMs = entry.time * 1000;
    const dayKey = formatDate(anchorMs) || 'unknown';
    let group = byKey.get(dayKey);
    if (!group) {
      const p = calendarParts(anchorMs);
      const label =
        !p || !today
          ? '未知日期'
          : p.dayIndex === today.dayIndex
            ? '今天'
            : p.dayIndex === today.dayIndex - 1
              ? '昨天'
              : formatChineseDate(anchorMs, p.year !== today.year);
      group = { dayKey, label, entries: [] };
      byKey.set(dayKey, group);
      groups.push(group);
    }
    group.entries.push(entry);
  }
  return groups;
}

export function jobPhaseLabel(job: Pick<GroupEventsJobSnapshot, 'phase' | 'queued'>): string {
  if (job.queued) return '排队等待中';
  return {
    reading: '读取消息',
    analyzing: '整理事件',
    storyboard: '生成分镜',
    drawing: '绘制漫画',
    saving: '保存结果',
  }[job.phase];
}

export function formatCompletedJobSummary(
  job: GroupEventsJobSnapshot,
  nowMs: number = Date.now(),
  maxComicEvents: number = GROUP_EVENTS_MAX_COMIC_EVENTS,
): string {
  const range = job.to > job.from ? `（${formatSecRange(job.from, job.to, nowMs)}）` : '';
  let text = `整理完成${range}`;
  if (job.messageCount === 0) {
    text = `所选范围内没有消息${range}，未调用模型`;
  } else if (typeof job.messageCount === 'number') {
    const delta = [
      (job.createdCount ?? 0) > 0 ? `新增 ${job.createdCount} 条` : null,
      (job.updatedCount ?? 0) > 0 ? `更新 ${job.updatedCount} 条` : null,
    ].filter(Boolean);
    text = delta.length
      ? `已整理 ${job.messageCount} 条消息${range}：${delta.join('、')}`
      : `已整理 ${job.messageCount} 条消息${range}，未发现新事件`;
  }
  if (job.comicId) return `${text}，已自动生成漫画`;
  const skipNotes: Record<NonNullable<GroupEventsJobSnapshot['comicSkippedReason']>, string> = {
    unconfigured: '（未配置生图模型，已跳过自动生图）',
    'too-many-events': `（新事件超过 ${maxComicEvents} 个，已跳过自动生图，可到漫画页分批选择）`,
    failed: '（自动生图失败，可到漫画页重试）',
  };
  return job.comicSkippedReason ? `${text}${skipNotes[job.comicSkippedReason]}` : text;
}

function formatFriendlyDayClock(ms: number, nowMs: number): string {
  const target = calendarParts(ms);
  const today = calendarParts(nowMs);
  if (!target || !today) return '';
  const clock = formatClock(ms, 'minute');
  if (target.dayIndex === today.dayIndex) return `今天 ${clock}`;
  if (target.dayIndex === today.dayIndex + 1) return `明天 ${clock}`;
  if (target.dayIndex === today.dayIndex - 1) return `昨天 ${clock}`;
  const datePart = target.year === today.year ? formatDate(ms).slice(5) : formatDate(ms);
  return `${datePart} ${clock}`;
}

export function formatSpanLabel(fromSec: number, toSec: number): string {
  const sec = Math.max(0, toSec - fromSec);
  if (sec > 48 * 3600) {
    const days = sec / DAY_SEC;
    return Number.isInteger(days) ? `${days} 天` : `${days.toFixed(1)} 天`;
  }
  if (sec >= 3600) {
    const hours = sec / 3600;
    return Number.isInteger(hours) ? `${hours} 小时` : `${hours.toFixed(1)} 小时`;
  }
  return `${Math.max(1, Math.round(sec / 60))} 分钟`;
}

export function formatAutoStatusLine(
  input: {
    enabled: boolean;
    autoAnalyze: boolean;
    textConfigured: boolean;
    analysisMode?: 'auto' | 'manual';
    nextAutoCheckAt: number | null;
    lastSuccessfulCheckAt: number | null;
  },
  nowMs: number = Date.now(),
): { text: string; title?: string } {
  const lastTitle =
    input.lastSuccessfulCheckAt != null
      ? `上次自动整理：${formatDateTime(input.lastSuccessfulCheckAt, 'minute')}`
      : undefined;
  if (!input.enabled) return { text: '未开启', title: lastTitle };
  if (!input.textConfigured) return { text: '自动整理已暂停', title: lastTitle };
  if (!input.autoAnalyze) {
    return {
      text: '仅手动整理',
      title:
        [input.analysisMode === 'manual' ? '全局默认手动，可仅开启本群自动整理' : null, lastTitle]
          .filter(Boolean)
          .join('；') || undefined,
    };
  }
  const scopeNote = input.analysisMode === 'manual' ? '仅本群自动整理（全局默认手动）' : undefined;
  const joinTitle = (...parts: Array<string | undefined>) =>
    parts.filter(Boolean).join('；') || undefined;
  if (input.nextAutoCheckAt == null) {
    return { text: '自动整理已开启', title: joinTitle(scopeNote, lastTitle) };
  }
  if (input.nextAutoCheckAt <= nowMs) {
    return {
      text: '自动整理已到期',
      title: joinTitle(scopeNote, lastTitle ?? '下次进入本群时自动整理'),
    };
  }
  return {
    text: `下次自动整理 ${formatFriendlyDayClock(input.nextAutoCheckAt, nowMs)}`,
    title: joinTitle(
      scopeNote,
      `下次：${formatDateTime(input.nextAutoCheckAt, 'minute')}`,
      lastTitle,
    ),
  };
}

export function formatFailureLabel(
  failed: GroupEventsLastFailed,
  nowMs: number = Date.now(),
): string {
  const kind = failed.kind === 'manual' ? '手动' : '自动';
  const meta = [
    failed.at ? formatDateTime(failed.at, 'minute') : null,
    failed.to > failed.from ? formatSecRange(failed.from, failed.to, nowMs) : null,
  ].filter(Boolean);
  return `${kind}整理失败${meta.length ? `（${meta.join('，')}）` : ''}：${failed.error}`;
}

export interface SidebarGroupEventsDisplay {
  text: string;
  tone: 'default' | 'accent' | 'warn' | 'danger';
  title: string;
}

/** 群侧栏「群聊事件」卡片状态与悬停详情，保证窄栏（224px）简洁准确。 */
export function resolveSidebarGroupEventsDisplay(input: {
  loaded: boolean;
  queryError: boolean;
  textConfigured: boolean;
  imageConfigured: boolean;
  analysisMode?: 'auto' | 'manual';
  enabled: boolean;
  autoAnalyze: boolean;
  autoComic: boolean;
  summary: Partial<GroupEventsSummary> | null | undefined;
  livePhase: string | null;
  liveQueued: boolean;
  nowMs?: number;
}): SidebarGroupEventsDisplay {
  const nowMs = input.nowMs ?? Date.now();
  const s = input.summary ?? null;
  const eventCount = s?.eventCount ?? 0;
  const comicCount = s?.comicCount ?? 0;
  const failedComicCount = s?.failedComicCount ?? 0;
  const pendingComicCount = s?.pendingComicCount ?? 0;
  const failed = Boolean(s?.failed);
  const hasPendingGap = Boolean(s?.hasPendingGap);
  const title = ['群聊事件'];
  const formatTitle = () =>
    title.length > 1 ? `${title[0]}：${title.slice(1).join('；')}` : title[0]!;

  const appendDetails = () => {
    if (eventCount > 0 || comicCount > 0)
      title.push(`已有 ${eventCount} 条事件、${comicCount} 张漫画`);
    if (failedComicCount > 0) title.push(`${failedComicCount} 张漫画生成失败`);
    if (pendingComicCount > 0) title.push(`${pendingComicCount} 张漫画未完成`);
    if (hasPendingGap) title.push('存在待补整理区间');
    if (s?.lastSuccessfulCheckAt != null) {
      const rel = formatRelativeTime(s.lastSuccessfulCheckAt, nowMs);
      title.push(
        `上次检查 ${formatDateTime(s.lastSuccessfulCheckAt, 'minute')}${rel ? `（${rel}）` : ''}`,
      );
    }
    if (failed) {
      title.push(
        s?.failedKind
          ? `上次${s.failedKind === 'manual' ? '手动' : '自动'}整理失败`
          : '上次整理失败',
      );
    }
  };

  if (input.queryError) {
    return { text: '读取失败', tone: 'danger', title: '群聊事件：状态读取失败，点开可重试' };
  }

  const runningPhase = input.livePhase ?? s?.runningPhase ?? null;
  const queued = input.livePhase != null ? input.liveQueued : Boolean(s?.queued);
  if (runningPhase) {
    const text = queued
      ? '排队中…'
      : ({ storyboard: '分镜中…', drawing: '绘图中…', saving: '保存中…' }[runningPhase] ??
        '整理中…');
    title.push(text.replace(/…$/, ''));
    if (eventCount > 0 || comicCount > 0)
      title.push(`已有 ${eventCount} 条事件、${comicCount} 张漫画`);
    return { text, tone: 'accent', title: formatTitle() };
  }

  if (!input.loaded) return { text: '', tone: 'default', title: '群聊事件：时间线与群友漫画' };

  if (!input.textConfigured) {
    title.push('未配置文本模型');
    if (input.enabled) title.push('自动整理已暂停');
    if (eventCount > 0 || comicCount > 0)
      title.push(`已有 ${eventCount} 条历史事件、${comicCount} 张漫画`);
    return { text: '未配置', tone: 'warn', title: formatTitle() };
  }

  if (!input.enabled) {
    title.push('未开启');
    appendDetails();
    const text = failed
      ? '未开启（失败）'
      : eventCount > 0
        ? `未开启（${eventCount} 条）`
        : comicCount > 0
          ? `未开启（${comicCount} 漫）`
          : '未开启';
    return { text, tone: failed ? 'warn' : 'default', title: formatTitle() };
  }

  const manualGlobally = input.analysisMode === 'manual';
  title.push(
    input.autoAnalyze
      ? manualGlobally
        ? '自动整理已开启（仅本群，全局默认手动）'
        : '自动整理已开启'
      : manualGlobally
        ? '已开启（全局默认手动）'
        : '已开启（手动整理）',
  );
  if (input.autoComic && !input.imageConfigured) title.push('未配置生图模型，暂不能自动生图');
  if (!s) return { text: '已开启', tone: 'default', title: formatTitle() };

  appendDetails();
  if (failed) {
    return {
      text: eventCount > 0 ? `${eventCount} 条（失败）` : '整理失败',
      tone: 'danger',
      title: formatTitle(),
    };
  }
  if (eventCount > 0 && comicCount > 0)
    return {
      text: `${eventCount} 条、${comicCount} 漫画`,
      tone: 'default',
      title: formatTitle(),
    };
  if (eventCount > 0)
    return {
      text: hasPendingGap ? `${eventCount} 条（待补）` : `${eventCount} 条事件`,
      tone: 'default',
      title: formatTitle(),
    };
  if (comicCount > 0)
    return { text: `${comicCount} 张漫画`, tone: 'default', title: formatTitle() };
  if (failedComicCount > 0) return { text: '漫画失败', tone: 'warn', title: formatTitle() };
  if (pendingComicCount > 0) return { text: '漫画未完成', tone: 'warn', title: formatTitle() };
  if (hasPendingGap) return { text: '待补整理', tone: 'warn', title: formatTitle() };
  if (s.lastSuccessfulCheckAt != null)
    return { text: '暂无事件', tone: 'default', title: formatTitle() };
  return {
    text: !input.autoAnalyze ? '手动整理' : '待整理',
    tone: 'default',
    title: formatTitle(),
  };
}
