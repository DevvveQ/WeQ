import { formatClock as formatBeijingClock } from '@weq/time';

export function formatTheaterClock(sec: number): string {
  if (!sec) return '--:--';
  return formatBeijingClock(sec * 1000, 'second') || '--:--';
}
