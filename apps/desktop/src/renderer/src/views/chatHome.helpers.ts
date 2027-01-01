import { calendarParts, formatChineseDate } from '@weq/time';

export const MOBILE_TAG_INITIAL_LIMIT = 5;

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

const SOLAR_HOLIDAYS: Readonly<Record<string, string>> = {
  '1-1': '元旦',
  '5-1': '劳动节',
  '6-1': '儿童节',
  '10-1': '国庆节',
};

const LUNAR_HOLIDAYS: Readonly<Record<string, string>> = {
  '1-1': '春节',
  '1-15': '元宵',
  '5-5': '端午',
  '7-7': '七夕',
  '8-15': '中秋',
  '9-9': '重阳',
};

const GENERIC_HITOKOTO_SOURCES = new Set(['网络', '佚名', '未知', '原创', '互联网', '无']);

let lunarFormatter: Intl.DateTimeFormat | null | undefined;

function getLunarMonthDay(ms: number): string | null {
  try {
    if (lunarFormatter === undefined) {
      lunarFormatter = new Intl.DateTimeFormat('en-u-ca-chinese', {
        timeZone: 'Asia/Shanghai',
        month: 'numeric',
        day: 'numeric',
      });
    }
    if (!lunarFormatter) return null;
    const parts = lunarFormatter.formatToParts(new Date(ms));
    const month = parts.find((part) => part.type === 'month')?.value;
    const day = parts.find((part) => part.type === 'day')?.value;
    if (!month || !day || !/^\d+$/.test(month) || !/^\d+$/.test(day)) return null;
    return `${Number(month)}-${Number(day)}`;
  } catch {
    lunarFormatter = null;
    return null;
  }
}

export interface HomeMomentInfo {
  dateText: string;
  weekdayText: string;
  holiday: string | null;
}

/** 格式化主页顶部极轻「此刻坐标」天头（北京时间日期、星期与主要节假日）。 */
export function formatHomeMoment(nowMs: number): HomeMomentInfo | null {
  const parts = calendarParts(nowMs);
  if (!parts) return null;
  const dateText = formatChineseDate(nowMs, false);
  const weekdayText = WEEKDAYS[parts.weekday] ?? '';
  const solarKey = `${parts.month}-${parts.day}`;
  let holiday: string | null = SOLAR_HOLIDAYS[solarKey] ?? null;
  if (!holiday) {
    const lunarKey = getLunarMonthDay(nowMs);
    if (lunarKey && LUNAR_HOLIDAYS[lunarKey]) {
      holiday = LUNAR_HOLIDAYS[lunarKey]!;
    } else if (getLunarMonthDay(nowMs + 86_400_000) === '1-1') {
      holiday = '除夕';
    }
  }
  return { dateText, weekdayText, holiday };
}

export interface SolarRingGeometry {
  pathD: string;
  beadX: number;
  beadY: number;
  clockLabel: string;
}

/**
 * 计算 24 小时日光单环的已流经弧段与当前时刻光珠坐标。
 * 0:00 位于正下方（90°），顺时针推进：6:00 左、12:00 顶、18:00 右。
 */
export function computeSolarRingGeometry(
  hour: number,
  minute: number,
  cx = 120,
  cy = 120,
  r = 96,
): SolarRingGeometry {
  const safeHour = ((Math.floor(hour) % 24) + 24) % 24;
  const safeMinute = Math.max(0, Math.min(59, Math.floor(minute)));
  const frac = (safeHour + safeMinute / 60) / 24;
  const startDeg = 90;
  const sweepDeg = Math.max(4, Math.min(358, frac * 360));
  const endDeg = startDeg + sweepDeg;

  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const sx = cx + r * Math.cos(toRad(startDeg));
  const sy = cy + r * Math.sin(toRad(startDeg));
  const ex = cx + r * Math.cos(toRad(endDeg));
  const ey = cy + r * Math.sin(toRad(endDeg));
  const largeArc = sweepDeg > 180 ? 1 : 0;

  return {
    pathD: `M ${sx.toFixed(2)} ${sy.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${ex.toFixed(2)} ${ey.toFixed(2)}`,
    beadX: Number(ex.toFixed(2)),
    beadY: Number(ey.toFixed(2)),
    clockLabel: `${String(safeHour).padStart(2, '0')}:${String(safeMinute).padStart(2, '0')}`,
  };
}

/** 隐藏「网络 / 佚名 / 未知」等泛出处，仅保留真实作品或作者署名。 */
export function formatHitokotoSource(from: string | null | undefined): string {
  const trimmed = from?.trim() ?? '';
  if (!trimmed || GENERIC_HITOKOTO_SOURCES.has(trimmed)) return '';
  return trimmed;
}
