import type { ConfirmedBotSourceKind } from '@weq/codec';
export interface AnalyticsRange {
  startTime?: number;
  endTime?: number;
  messageIds?: string[];
  /** 群聊报告只排除有明确证据的机器人消息，默认保留所有消息。 */
  excludeBots?: boolean;
  /** 单独按来源筛选，含显式选择的未知来源。启用严格筛选时忽略本项。 */
  excludeBotSources?: readonly ConfirmedBotSourceKind[];
}

export function validateAnalyticsRange(range: AnalyticsRange = {}): AnalyticsRange {
  for (const value of [range.startTime, range.endTime]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      throw new Error('分析时间必须是非负整数秒。');
  }
  if (
    range.startTime !== undefined &&
    range.endTime !== undefined &&
    range.startTime > range.endTime
  )
    throw new Error('分析开始时间不能晚于结束时间。');
  if (
    range.messageIds?.some(
      (id) => !/^(?:roaming:(?:(?:native|protocol):)?[1-9]\d*:)?-?\d+$/.test(id),
    )
  )
    throw new Error('分析消息 ID 必须是本地或漫游消息编号。');
  return {
    startTime: range.startTime,
    endTime: range.endTime,
    ...(range.excludeBots === true ? { excludeBots: true } : {}),
    ...(range.excludeBotSources?.length ? { excludeBotSources: range.excludeBotSources } : {}),
    ...(range.messageIds !== undefined ? { messageIds: [...new Set(range.messageIds)] } : {}),
  };
}

export function analyticsBrowseFilter(range: AnalyticsRange) {
  const valid = validateAnalyticsRange(range);
  return {
    start: valid.startTime,
    end: valid.endTime,
    messageIds: valid.messageIds?.filter((id) => !id.startsWith('roaming:')),
  };
}

export function analyticsDayParts(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const shifted = new Date((seconds + 8 * 3600) * 1000);
  if (!Number.isFinite(shifted.getTime())) return null;
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const date = shifted.getUTCDate();
  return {
    day: `${year}-${String(month).padStart(2, '0')}-${String(date).padStart(2, '0')}`,
    hour: shifted.getUTCHours(),
    dayIndex: Math.floor((seconds + 8 * 3600) / 86400),
  };
}
