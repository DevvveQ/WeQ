import { setNowProvider } from '@weq/time';
import { create } from 'zustand';
import type { MainView } from '../im-template/template/types';
import type {
  TimeMachineAccountBinding,
  TimeMachineDayTimeline,
} from '../views/time-machine/types';

/**
 * 全局「时光机」（Time Machine）虚拟时钟与只读时间态。
 *
 * 所有日期键与时间戳严格采用北京时间（UTC+8），与后端 SQLite 切片口径一致。
 * 开启时将 `@weq/time` 虚拟时钟切至 `asOfSec * 1000`，退出时恢复 `Date.now()`，
 * 让所有真实页面原样呈现目标时刻的世界。
 */

export const BEIJING_OFFSET_SEC = 8 * 3600;
export const SECONDS_PER_DAY = 86_400;
export const DAY_LAST_SECOND_OFFSET = SECONDS_PER_DAY - 1; // 23:59:59

/** 回放倍速：1x / 10x / 60x / 按事件推进。 */
export const TIME_MACHINE_SPEEDS = [1, 10, 60, 'event'] as const;
export type TimeMachineSpeed = (typeof TIME_MACHINE_SPEEDS)[number];

export const TIME_MACHINE_SPEED_LABELS: Record<TimeMachineSpeed, string> = {
  1: '1x',
  10: '10x',
  60: '60x',
  event: '按事件',
};

export interface TimeMachineExitTarget {
  kind: 'c2c' | 'group' | 'dataline';
  conv: string;
  name?: string;
  msgId?: string;
  msgSeq?: string;
}

export interface TimeMachineSessionContext {
  binding: TimeMachineAccountBinding | null;
  hiddenConvs: string[];
  deletedConvs: string[];
}

export const TIME_MACHINE_EXIT_EVENT = 'weq:time-machine-exit';

export interface TimeMachineExitEventDetail {
  jumpToConv: TimeMachineExitTarget | null;
  returnView: MainView | null;
}

const WEEKDAY_NAMES = [
  '星期日',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六',
] as const;

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(n: number): string {
  return String(Math.floor(n)).padStart(2, '0');
}

/** 校验 `YYYY-MM-DD` 是否为真实公历日期。 */
export function isValidDateKey(dateKey: string): boolean {
  const m = DATE_KEY_RE.exec(dateKey);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/** 将 Unix 毫秒转换为北京时间 `YYYY-MM-DD`。 */
export function unixMsToBeijingDateKey(ms: number): string {
  const bj = new Date(ms + BEIJING_OFFSET_SEC * 1000);
  return `${bj.getUTCFullYear()}-${pad2(bj.getUTCMonth() + 1)}-${pad2(bj.getUTCDate())}`;
}

/** 获取当前真实北京日期键 `YYYY-MM-DD`（不受虚拟时钟影响）。 */
export function todayBeijingDateKey(nowMs: number = Date.now()): string {
  return unixMsToBeijingDateKey(nowMs);
}

/** 计算北京日期键对应的 Unix 秒边界 `[dayStartSec, dayEndSec]`（含 23:59:59）。 */
export function dateKeyToDayBounds(dateKey: string): {
  dayStartSec: number;
  dayEndSec: number;
  dayEndExclusiveSec: number;
} {
  const safeKey = isValidDateKey(dateKey) ? dateKey : todayBeijingDateKey();
  const [, y, m, d] = DATE_KEY_RE.exec(safeKey)!;
  const utcMidnightMs = Date.UTC(Number(y), Number(m) - 1, Number(d));
  const dayStartSec = Math.floor(utcMidnightMs / 1000) - BEIJING_OFFSET_SEC;
  return {
    dayStartSec,
    dayEndSec: dayStartSec + DAY_LAST_SECOND_OFFSET,
    dayEndExclusiveSec: dayStartSec + SECONDS_PER_DAY,
  };
}

/** 将任意时间戳严格夹紧在目标北京日 `[00:00:00, 23:59:59]` 内。 */
export function clampAsOfSecToDateKey(dateKey: string, asOfSec: number): number {
  const { dayStartSec, dayEndSec } = dateKeyToDayBounds(dateKey);
  if (!Number.isFinite(asOfSec)) return dayEndSec;
  return Math.max(dayStartSec, Math.min(dayEndSec, Math.floor(asOfSec)));
}

/** 将目标日内偏移秒数 `[0, 86399]` 转换为 Unix 秒。 */
export function clockToAsOfSec(dateKey: string, secondsOfDay: number): number {
  const { dayStartSec } = dateKeyToDayBounds(dateKey);
  const clamped = Math.max(0, Math.min(DAY_LAST_SECOND_OFFSET, Math.floor(secondsOfDay)));
  return dayStartSec + clamped;
}

/** 将 `asOfSec` 解析为目标北京日内的时钟信息。 */
export function asOfSecToClock(
  dateKey: string,
  asOfSec: number,
): {
  hour: number;
  minute: number;
  second: number;
  secondsOfDay: number;
  hhmm: string;
  hhmmss: string;
} {
  const { dayStartSec } = dateKeyToDayBounds(dateKey);
  const clamped = clampAsOfSecToDateKey(dateKey, asOfSec);
  const secondsOfDay = Math.max(0, Math.min(DAY_LAST_SECOND_OFFSET, clamped - dayStartSec));
  const hour = Math.floor(secondsOfDay / 3600);
  const minute = Math.floor((secondsOfDay % 3600) / 60);
  const second = secondsOfDay % 60;
  return {
    hour,
    minute,
    second,
    secondsOfDay,
    hhmm: `${pad2(hour)}:${pad2(minute)}`,
    hhmmss: `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`,
  };
}

/** 对北京日期键按天加减。 */
export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const safeKey = isValidDateKey(dateKey) ? dateKey : todayBeijingDateKey();
  const [, y, m, d] = DATE_KEY_RE.exec(safeKey)!;
  const shiftedMs = Date.UTC(Number(y), Number(m) - 1, Number(d) + Math.trunc(deltaDays));
  const dt = new Date(shiftedMs);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** 格式化北京日期展示文案：`YYYY年M月D日 · 星期X`。 */
export function formatBeijingDateLabel(dateKey: string): {
  full: string;
  short: string;
  weekday: string;
  year: number;
  month: number;
  day: number;
} {
  const safeKey = isValidDateKey(dateKey) ? dateKey : todayBeijingDateKey();
  const [, y, m, d] = DATE_KEY_RE.exec(safeKey)!;
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  const weekdayIndex = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const weekday = WEEKDAY_NAMES[weekdayIndex] ?? '';
  const short = `${year}年${month}月${day}日`;
  return {
    full: `${short} · ${weekday}`,
    short,
    weekday,
    year,
    month,
    day,
  };
}

/** 生成一个合理的历史随机北京日期键（后端随机日不可用时的兜底）。 */
export function randomHistoricalDateKey(nowMs: number = Date.now(), minYearsAgo = 4): string {
  const todayKey = todayBeijingDateKey(nowMs);
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const maxDaysBack = Math.max(30, minYearsAgo * 365);
  const offsetDays = 1 + Math.floor(Math.random() * maxDaysBack);
  const candidate = shiftDateKey(todayKey, -offsetDays);
  return candidate <= yesterdayKey ? candidate : yesterdayKey;
}

function syncVirtualClock(active: boolean): void {
  if (active) {
    setNowProvider(() => useTimeMachineStore.getState().asOfSec * 1000);
  } else {
    setNowProvider(null);
  }
}

export interface TimeMachineState {
  active: boolean;
  targetDateKey: string;
  asOfSec: number;
  playing: boolean;
  speed: TimeMachineSpeed;
  /** 共享当日 24h 内存时间轴（`timeMachineLink` 与悬浮胶囊同源消费）。 */
  dayTimeline: TimeMachineDayTimeline | null;
  loadingTimeline: boolean;
  /** 当前账号绑定与过滤会话（由主工作区同步，供拦截层透传）。 */
  sessionContext: TimeMachineSessionContext;
  /** 时光机内当前正在浏览的会话（退出时可顺滑衔接）。 */
  activeConv: TimeMachineExitTarget | null;
  pendingExitTarget: TimeMachineExitTarget | null;
  pendingReturnView: MainView | null;
  returnView: MainView | null;

  enter: (dateKey: string, asOfSec?: number, options?: { returnView?: MainView }) => void;
  exit: (jumpToConv?: TimeMachineExitTarget | null) => void;
  setAsOfSec: (nextSec: number) => void;
  setSecondsOfDay: (secondsOfDay: number) => void;
  stepDay: (deltaDays: number) => void;
  togglePlay: () => void;
  setPlaying: (playing: boolean) => void;
  setSpeed: (speed: TimeMachineSpeed) => void;
  setDayTimeline: (timeline: TimeMachineDayTimeline | null, loading?: boolean) => void;
  setLoadingTimeline: (loading: boolean) => void;
  setSessionContext: (context: TimeMachineSessionContext) => void;
  setActiveConv: (conv: TimeMachineExitTarget | null) => void;
  consumeExitState: () => TimeMachineExitEventDetail;
}

const initialDateKey = todayBeijingDateKey();
const initialBounds = dateKeyToDayBounds(initialDateKey);

export const useTimeMachineStore = create<TimeMachineState>((set, get) => ({
  active: false,
  targetDateKey: initialDateKey,
  asOfSec: initialBounds.dayEndSec,
  playing: false,
  speed: 60,
  dayTimeline: null,
  loadingTimeline: false,
  sessionContext: { binding: null, hiddenConvs: [], deletedConvs: [] },
  activeConv: null,
  pendingExitTarget: null,
  pendingReturnView: null,
  returnView: null,

  enter: (dateKey, asOfSec, options) => {
    const safeKey = isValidDateKey(dateKey) ? dateKey : todayBeijingDateKey();
    const { dayEndSec } = dateKeyToDayBounds(safeKey);
    const resolvedAsOf =
      typeof asOfSec === 'number' && Number.isFinite(asOfSec)
        ? clampAsOfSecToDateKey(safeKey, asOfSec)
        : dayEndSec;
    const prev = get();
    const prevReturnView = prev.active ? prev.returnView : (options?.returnView ?? null);
    const sameDay = prev.dayTimeline?.dateKey === safeKey;
    set({
      active: true,
      targetDateKey: safeKey,
      asOfSec: resolvedAsOf,
      playing: false,
      dayTimeline: sameDay ? prev.dayTimeline : null,
      loadingTimeline: !sameDay,
      pendingExitTarget: null,
      pendingReturnView: null,
      returnView: prevReturnView,
    });
    syncVirtualClock(true);
  },

  exit: (jumpToConv) => {
    const prev = get();
    const resolvedTarget =
      jumpToConv !== undefined
        ? jumpToConv
        : prev.returnView === 'messages' || !prev.returnView
          ? prev.activeConv
          : null;
    const returnView = resolvedTarget ? null : prev.returnView;
    syncVirtualClock(false);
    set({
      active: false,
      playing: false,
      dayTimeline: null,
      loadingTimeline: false,
      activeConv: null,
      pendingExitTarget: resolvedTarget ?? null,
      pendingReturnView: returnView,
      returnView: null,
    });
    if (typeof window !== 'undefined') {
      try {
        window.dispatchEvent(
          new CustomEvent<TimeMachineExitEventDetail>(TIME_MACHINE_EXIT_EVENT, {
            detail: { jumpToConv: resolvedTarget ?? null, returnView },
          }),
        );
      } catch {
        /* ignore in headless envs */
      }
    }
  },

  setAsOfSec: (nextSec) => {
    const { targetDateKey } = get();
    const clamped = clampAsOfSecToDateKey(targetDateKey, nextSec);
    set({ asOfSec: clamped });
  },

  setSecondsOfDay: (secondsOfDay) => {
    const { targetDateKey } = get();
    set({ asOfSec: clockToAsOfSec(targetDateKey, secondsOfDay) });
  },

  stepDay: (deltaDays) => {
    const { targetDateKey, asOfSec } = get();
    const { secondsOfDay } = asOfSecToClock(targetDateKey, asOfSec);
    const nextDateKey = shiftDateKey(targetDateKey, deltaDays);
    const nextAsOf = clockToAsOfSec(nextDateKey, secondsOfDay);
    set({
      targetDateKey: nextDateKey,
      asOfSec: nextAsOf,
      playing: false,
      dayTimeline: null,
      loadingTimeline: true,
    });
  },

  togglePlay: () => {
    const { playing, targetDateKey, asOfSec } = get();
    if (playing) {
      set({ playing: false });
      return;
    }
    const { dayStartSec, dayEndSec } = dateKeyToDayBounds(targetDateKey);
    // 若当前位于当日末尾（默认进入时的 23:59:59），点播放自动从 00:00:00 开始重演这一天。
    const startSec = asOfSec >= dayEndSec - 1 ? dayStartSec : asOfSec;
    set({ playing: true, asOfSec: startSec });
  },

  setPlaying: (playing) => set({ playing }),

  setSpeed: (speed) => set({ speed }),

  setDayTimeline: (dayTimeline, loading = false) => set({ dayTimeline, loadingTimeline: loading }),

  setLoadingTimeline: (loadingTimeline) => set({ loadingTimeline }),

  setSessionContext: (sessionContext) => set({ sessionContext }),

  setActiveConv: (activeConv) => set({ activeConv }),

  consumeExitState: () => {
    const { pendingExitTarget, pendingReturnView } = get();
    if (pendingExitTarget || pendingReturnView) {
      set({ pendingExitTarget: null, pendingReturnView: null });
    }
    return {
      jumpToConv: pendingExitTarget,
      returnView: pendingReturnView,
    };
  },
}));

/** 全局只读守卫：在时光机开启时阻止写操作、已读上报与草稿落库。 */
export function isTimeMachineReadOnly(): boolean {
  return useTimeMachineStore.getState().active;
}

/** 若允许执行常规操作返回 true；若处于时光机只读模式则拦截并返回 false。 */
export function allowLiveMutation(): boolean {
  return !useTimeMachineStore.getState().active;
}
