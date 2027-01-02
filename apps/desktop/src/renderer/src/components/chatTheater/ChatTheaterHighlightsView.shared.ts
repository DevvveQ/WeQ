import { formatClock as formatBeijingClock, formatDate as formatBeijingDate } from '@weq/time';

export function formatClipTimeRange(startSec: number, endSec: number): string {
  const startMs = startSec * 1000;
  const endMs = endSec * 1000;
  const ymd = formatBeijingDate(startMs);
  const hm1 = formatBeijingClock(startMs, 'minute');
  const hm2 = formatBeijingClock(endMs, 'minute');
  return `${ymd} ${hm1}–${hm2}`;
}
