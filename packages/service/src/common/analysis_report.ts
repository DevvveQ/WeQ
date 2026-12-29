import { formatDate, unixDate } from '@weq/time';

/** 从真实范围生成文案，旧报告中冗余的 period 不作为范围依据。 */
export function analysisPeriod(request: {
  scope: {
    startTime?: number;
    endTime?: number;
    messageIds?: readonly string[];
    excludeBots?: boolean;
  };
}): string {
  const { startTime, endTime, messageIds } = request.scope;
  const dates =
    startTime !== undefined || endTime !== undefined
      ? `${startTime === undefined ? '最早' : formatDate(unixDate(startTime))} 至 ${endTime === undefined ? '最新' : formatDate(unixDate(endTime))}（北京时间）`
      : '';
  const period =
    messageIds !== undefined
      ? `已选 ${messageIds.length} 条消息${dates ? `，${dates}` : ''}`
      : dates || '全部本地历史';
  return request.scope.excludeBots ? `${period} · 排除已确认的机器人消息` : period;
}
