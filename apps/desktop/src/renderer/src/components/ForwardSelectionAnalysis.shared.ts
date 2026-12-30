import { calendarParts } from '@weq/time';
import {
  forwardSenderKey,
  forwardSenderName,
  forwardSenderRealUin,
  isFullSanitizedForwardRecord,
  type ForwardEntry,
} from '../lib/forwardRecordActions';

const MEDIA_LABELS: Record<string, string> = {
  pic: '图片',
  ptt: '语音',
  video: '视频',
  bubbleVideo: '圆形视频',
  file: '文件',
  mface: '商城表情',
};

export function summarizeForwardSelection(entries: readonly ForwardEntry[]) {
  const people = new Map<string, { name: string; uin: string; count: number }>();
  const hours: Record<number, number> = {};
  const media = new Map<string, number>();
  let first = Infinity;
  let last = 0;
  let undated = 0;
  let anonymousCount = 0;
  for (const entry of entries) {
    if (isFullSanitizedForwardRecord(entry.record)) {
      anonymousCount++;
    } else {
      const key = forwardSenderKey(entry);
      const person = people.get(key) ?? {
        name: forwardSenderName(entry.record),
        uin: forwardSenderRealUin(entry.record) ?? '',
        count: 0,
      };
      person.count++;
      people.set(key, person);
    }
    if (entry.sendTimeMs > 0) {
      first = Math.min(first, entry.sendTimeMs);
      last = Math.max(last, entry.sendTimeMs);
      const hour = calendarParts(entry.sendTimeMs)?.hour;
      if (hour !== undefined) hours[hour] = (hours[hour] ?? 0) + 1;
    } else undated++;
    for (const el of entry.record.elements) {
      const label = MEDIA_LABELS[el.type ?? ''];
      if (label) media.set(label, (media.get(label) ?? 0) + 1);
    }
  }
  return {
    people: [...people].sort((a, b) => b[1].count - a[1].count),
    anonymousCount,
    hours,
    media,
    first,
    last,
    undated,
  };
}
