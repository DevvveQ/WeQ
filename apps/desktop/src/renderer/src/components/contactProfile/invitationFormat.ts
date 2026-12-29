import type { GroupJoinRecordSource } from '@weq/service';
import { formatUnixTime } from '@weq/time';

export const PARTIAL_INVITATIONS_NOTICE =
  '只查到部分记录。其余群消息无法核对，未查到的邀请仍可能存在。';

const SOURCE_LABELS: Record<GroupJoinRecordSource, string> = {
  grayTipXml: '入群灰条',
  grayTipGroup: '群系统提示',
  groupNotify: '群通知',
  liveJoin: '实时记录',
};

export function formatJoinTime(seconds: number): string {
  return seconds > 1 ? formatUnixTime(seconds, 'second') : '时间未知';
}

export function formatSources(sources: readonly GroupJoinRecordSource[]): string {
  return sources.map((source) => SOURCE_LABELS[source]).join(' / ');
}
