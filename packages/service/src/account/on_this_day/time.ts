/**
 * 「那年今日」与「时光日历」北京时间（UTC+8）纯日历工具。
 *
 * 零 Node / 宿主依赖，浏览器渲染进程可直接从 `@weq/service/on-this-day` 导入，
 * 确保服务端切片与前端展示完全同口径，不受主机本地时区偏移影响。
 */

export const BEIJING_OFFSET_SECONDS = 8 * 3600;
export const BEIJING_OFFSET_MS = BEIJING_OFFSET_SECONDS * 1000;
export const DAY_SECONDS = 86_400;
export const MAX_VALID_SEND_TIME_SECONDS = 253_402_272_000; // 9999-12-31

export interface BeijingCalendarParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (!Number.isInteger(month) || month < 1 || month > 12) return 0;
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** 校验月-日是否合法（2 月允许 29 日，跨年切片时仅在闰年命中）。 */
export function isValidMonthDay(month: number, day: number): boolean {
  if (!Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12) return false;
  const maxDay = month === 2 ? 29 : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day >= 1 && day <= maxDay;
}

/** 将秒或毫秒时间戳安全归一化为 unix 秒；无效或越界返回 0。 */
export function normalizeUnixSeconds(raw: number | bigint | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  const n = typeof raw === 'bigint' ? Number(raw) : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // 大于 1e11 视为毫秒时间戳（2001-09-09 起均为 13 位毫秒）
  const sec = n >= 100_000_000_000 ? Math.floor(n / 1000) : Math.floor(n);
  if (sec <= 0 || sec >= MAX_VALID_SEND_TIME_SECONDS) return 0;
  return sec;
}

/** 将毫秒时间戳转换为严格北京时间（UTC+8）的年月日时分秒。 */
export function beijingCalendarParts(timestampMs: number): BeijingCalendarParts {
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

/** 北京时间某一天的半开 unix 秒区间：[当日 00:00:00+08:00, 次日 00:00:00+08:00)。 */
export function beijingDayUnixRange(
  year: number,
  month: number,
  day: number,
): { startSec: number; endSec: number } {
  const startSec = Math.floor(Date.UTC(year, month - 1, day) / 1000) - BEIJING_OFFSET_SECONDS;
  return { startSec, endSec: startSec + DAY_SECONDS };
}

/** 北京时间某一整月的半开 unix 秒区间：[当月 1 日 00:00+08:00, 次月 1 日 00:00+08:00)。 */
export function beijingMonthUnixRange(
  year: number,
  month: number,
): { startSec: number; endSec: number; days: number } {
  const days = daysInMonth(year, month);
  const startSec = Math.floor(Date.UTC(year, month - 1, 1) / 1000) - BEIJING_OFFSET_SECONDS;
  return { startSec, endSec: startSec + days * DAY_SECONDS, days };
}

/** SQLite `("40050" + 28800) / 86400` 对应的整日序号还原为北京年月日。 */
export function beijingDayNumberToParts(dayNumber: number): {
  year: number;
  month: number;
  day: number;
} {
  const date = new Date(dayNumber * DAY_SECONDS * 1000);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

export function formatBeijingDateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function formatBeijingYmdCompact(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
}

export function formatBeijingMonthDay(month: number, day: number): string {
  return `${month} 月 ${day} 日`;
}

export function formatBeijingTime(sendTimeSec: number): string {
  const { hour, minute } = beijingCalendarParts(sendTimeSec * 1000);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function formatEraLabel(year: number, currentYear: number): string {
  const diff = currentYear - year;
  if (diff <= 0) return '今年';
  if (diff === 1) return '1 年前';
  return `${diff} 年前`;
}

export function formatCapsuleEraLabel(year: number, currentYear: number): string {
  const diff = currentYear - year;
  if (diff <= 0) return '今天的回忆';
  if (diff === 1) return '1 年前的今天';
  return `${diff} 年前的今天`;
}
