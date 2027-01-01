/**
 * 「时光机」北京时间（UTC+8）纯日历与时间戳工具。
 *
 * 零 Node / 宿主依赖，可供前端与服务端共用，确保历史日期切片与时间轴严格按北京时间
 * （UTC+8）计算，不受主机本地时区影响。
 */

export const BEIJING_OFFSET_SECONDS = 8 * 3600;
export const BEIJING_OFFSET_MS = BEIJING_OFFSET_SECONDS * 1000;
export const DAY_SECONDS = 86_400;
export const MAX_VALID_SEND_TIME_SECONDS = 253_402_272_000; // 9999-12-31

export interface TimeMachineCalendarParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface TimeMachineDayRange {
  /** 当日北京时间 00:00:00 对应的 unix 秒（闭区间起点）。 */
  startSec: number;
  /** 次日北京时间 00:00:00 对应的 unix 秒（半开区间上界）。 */
  endSec: number;
  /** 当日北京时间 23:59:59 对应的 unix 秒（闭区间上界）。 */
  endInclusiveSec: number;
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (!Number.isInteger(month) || month < 1 || month > 12) return 0;
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** 严格解析北京时间 YYYY-MM-DD（校验闰年与当月天数）。 */
export function parseBeijingDateKey(
  dateKey: string,
): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || year < 1970 || year > 9999) return null;
  if (month < 1 || month > 12) return null;
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) return null;
  return { year, month, day };
}

/** 将毫秒时间戳转换为严格北京时间（UTC+8）的年月日时分秒。 */
export function beijingCalendarParts(timestampMs: number): TimeMachineCalendarParts {
  const shifted = new Date(timestampMs + BEIJING_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
  };
}

export function formatBeijingDateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function beijingDateKeyFromSec(sec: number): string {
  const { year, month, day } = beijingCalendarParts(sec * 1000);
  return formatBeijingDateKey(year, month, day);
}

/** 北京时间某一日的 unix 秒区间：[00:00:00, 次日 00:00:00) 以及 23:59:59。 */
export function beijingDayRange(dateKey: string): TimeMachineDayRange {
  const parsed = parseBeijingDateKey(dateKey);
  if (!parsed) {
    throw new Error(`无效的北京日期格式：${dateKey}`);
  }
  const startSec =
    Math.floor(Date.UTC(parsed.year, parsed.month - 1, parsed.day) / 1000) - BEIJING_OFFSET_SECONDS;
  const endSec = startSec + DAY_SECONDS;
  return {
    startSec,
    endSec,
    endInclusiveSec: endSec - 1,
  };
}

export function formatBeijingTime(sec: number): string {
  const { hour, minute } = beijingCalendarParts(sec * 1000);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function formatBeijingTimeWithSeconds(sec: number): string {
  const { hour, minute, second } = beijingCalendarParts(sec * 1000);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
}

export function formatBeijingDateTime(sec: number): string {
  const { year, month, day, hour, minute } = beijingCalendarParts(sec * 1000);
  return `${formatBeijingDateKey(year, month, day)} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * 将本地库或历史记录中的时间戳统一归一化为 unix 秒。
 * `collection.db` 与 `contact_field_history` 通常存储毫秒（>= 1e11），而消息与协议大多为秒。
 */
export function normalizeTimestampToSec(raw: number | bigint | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  const num = typeof raw === 'bigint' ? Number(raw) : raw;
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num >= 100_000_000_000 ? Math.floor(num / 1000) : Math.floor(num);
}
