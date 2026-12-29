import { decodeBody, type C2cPeerDayTally } from '@weq/db';
import { segmentWords } from '../../../text_segment';
import { dayIndex, longestRun } from '../../day_runs';
import type { SparkPageData, SparkWallDay } from './types';

export type SparkWallWindow = NonNullable<SparkPageData['wallWindow']>;

export type SparkTallyInput = {
  year: number;
  rolling: SparkWallWindow | null;
  tallies: readonly C2cPeerDayTally[];
};

export type SparkTallySummary = {
  wallYears: number[];
  wallYear: number;
  wallWindow: SparkWallWindow | null;
  wallDays: SparkWallDay[];
  sentTotal: number;
  activeDays: number;
  longestSelfRun: number;
  bestRow: { peerUid: string; date: string; total: number; mine: number } | null;
  spark: { days: number; peerUid: string } | null;
};

/**
 * 纯内存私聊火花日桶聚合（可运行在 Worker 线程中）：
 * 产出绿墙、最长连续发言、最忙一天与最长双向火花。
 */
export function summarizeSparkTallies(input: SparkTallyInput): SparkTallySummary {
  const { year, rolling, tallies } = input;
  /** 仅报告口径内（不含 rolling 去年补足段）且自己真正发过言（mine > 0）的日期。 */
  const selfByDate = new Map<string, number>();
  /** 绿墙展示用的自己发言日期（rolling 时允许包含去年补足段，同样只收 mine > 0）。 */
  const wallSelfByDate = new Map<string, number>();
  const peerBuckets = new Map<string, number[]>();
  let sentTotal = 0;
  let bestTotal = 0;
  let bestMine = 0;
  let bestRow: { peerUid: string; date: string; total: number; mine: number } | null = null;

  /** 主指标（最忙一天 / 火花 / 发言总量 / 开口天数 / 最长连续发言）始终只算报告口径内的天数。 */
  const inReportWindow = (date: string): boolean => {
    const rowYear = Number(date.slice(0, 4));
    return year === 0 || rowYear === year;
  };

  for (const row of tallies) {
    if (!row.date || !row.peerUid) continue;
    const countsForStats = inReportWindow(row.date);
    if (countsForStats) {
      sentTotal += row.mine;
      if (row.mine > 0) {
        selfByDate.set(row.date, (selfByDate.get(row.date) ?? 0) + row.mine);
      }
      if (row.mine > 0 && row.total > row.mine) {
        const days = peerBuckets.get(row.peerUid);
        if (days) days.push(dayIndex(row.date));
        else peerBuckets.set(row.peerUid, [dayIndex(row.date)]);
      }
      if (
        row.total > bestTotal ||
        (row.total === bestTotal && row.mine > bestMine) ||
        (row.total === bestTotal && row.mine === bestMine && row.date > (bestRow?.date ?? ''))
      ) {
        bestTotal = row.total;
        bestMine = row.mine;
        bestRow = row;
      }
    }
    if (row.mine <= 0) continue;
    // 绿墙吃整个窗口（含去年补足段）：滚动时把窗口外未来的日期也挡掉；非滚动时仍严守报告年份。
    if (rolling) {
      const y = Number(row.date.slice(0, 4));
      const m = Number(row.date.slice(5, 7));
      const before = y < rolling.fromYear || (y === rolling.fromYear && m < rolling.fromMonth);
      const after = y > rolling.toYear || (y === rolling.toYear && m > rolling.toMonth);
      if (before || after) continue;
    } else if (!countsForStats) {
      continue;
    }
    wallSelfByDate.set(row.date, (wallSelfByDate.get(row.date) ?? 0) + row.mine);
  }

  // 绿墙：自己发过消息的每一天，按 (year, date) 升序。
  const wallDays: SparkWallDay[] = [];
  const wallYears = new Set<number>();
  for (const [date, count] of [...wallSelfByDate.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const [y, m, d] = date.split('-').map(Number);
    if (!y || !m || !d) continue;
    wallDays.push({ year: y, month: m, day: d, count });
    wallYears.add(y);
  }
  const sortedYears = [...wallYears].sort((a, b) => a - b);
  const wallYear = year > 0 && sortedYears.includes(year) ? year : (sortedYears.at(-1) ?? 0);
  const wallWindow = rolling && wallYear === year ? rolling : null;

  // 自己：报告口径内真正发过消息的天数 + 最长连续发言。
  const activeDays = selfByDate.size;
  const sortedSelfDates = [...selfByDate.keys()].sort();
  const longestSelfRun = longestRun(sortedSelfDates.map((date) => dayIndex(date)));

  // 火花：每个会话找「双方当天都有消息」的连续段。
  let spark: { days: number; peerUid: string } | null = null;
  for (const [peerUid, mutualDays] of peerBuckets) {
    const best = longestRun([...new Set(mutualDays)].sort((a, b) => a - b));
    if (best > (spark?.days ?? 0)) {
      spark = { days: best, peerUid };
    }
  }

  return {
    wallYears: sortedYears,
    wallYear,
    wallWindow,
    wallDays,
    sentTotal,
    activeDays,
    longestSelfRun,
    bestRow,
    spark,
  };
}

/** 解码原始 40800 正文并提取高频词（可运行在 Worker 线程中）。 */
export function extractTopWordsFromBodies(bodies: readonly Uint8Array[], limit: number): string[] {
  const counts = new Map<string, number>();
  for (const body of bodies) {
    for (const element of decodeBody(body)) {
      if (element.kind !== 'text') continue;
      const content = element.textContent;
      if (!content) continue;
      for (const word of segmentWords(String(content))) {
        counts.set(word, (counts.get(word) ?? 0) + 1);
      }
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([word]) => word);
}
