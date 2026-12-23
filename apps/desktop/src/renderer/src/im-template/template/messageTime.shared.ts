import { calendarParts } from '@weq/time';

const messageTimeDividerIntervalMs = 5 * 60 * 1000;

export function shouldShowMessageTime(
  previous: string | number | undefined,
  current: string | number,
) {
  if (previous === undefined) {
    return true;
  }

  const previousTime = typeof previous === 'number' ? previous : Date.parse(previous);
  const currentTime = typeof current === 'number' ? current : Date.parse(current);
  if (!Number.isFinite(previousTime) || !Number.isFinite(currentTime)) {
    return false;
  }

  return currentTime - previousTime >= messageTimeDividerIntervalMs;
}

/** 按北京时间自然日判断两条消息是否处于同一天（供跨时间分割线但不跨日折叠使用）。 */
export function isSameMessageCalendarDay(
  previous: string | number | undefined,
  current: string | number,
): boolean {
  if (previous === undefined) return false;
  const previousParts = calendarParts(previous);
  const currentParts = calendarParts(current);
  if (!previousParts || !currentParts) return false;
  return previousParts.dayIndex === currentParts.dayIndex;
}
