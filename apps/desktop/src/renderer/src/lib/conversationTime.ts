import {
  formatConversationTime as compact,
  formatListTimestamp,
  getNow,
  timeDate,
} from '@weq/time';

/** 紧凑会话时间按北京自然日分段，完整值由时间提示提供。 */
export function formatConversationTime(
  value: string | undefined,
  now: Date | number = getNow(),
): string {
  return compact(value, now);
}

export function formatConversationTimestamp(
  value: string | undefined,
  now: Date | number = getNow(),
): string {
  const date = timeDate(value);
  return date && date.getTime() > 0 ? formatListTimestamp(date, now) : '';
}
