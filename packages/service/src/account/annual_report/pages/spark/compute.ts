import type { PageAvailability, ReportPageDefinition } from '../../types';
import {
  reportCalendarParts,
  reportCalendarStart,
  reportTimePhrase,
  reportYearUnixRange,
} from '../../time';
import { segmentWords } from '../../../text_segment';
import type { C2cMsg } from '@weq/db';
import { resolveContactDisplayName } from '../contact-name';
import { summarizeSparkTallies } from './aggregate';
import type { SparkBest, SparkPageData, SparkTopDay } from './types';

/**
 * 私聊火花 —— 一份只属于 c2c 的高光页。
 *
 * 数据路径刻意不在这里写任何 SQL：所有底层聚合都在 `@weq/db` 的
 * `C2cMsgDb.peerDayTallies`（一次无正文扫描，按「会话 × 本地日」出桶）。
 * 页面把桶里的数据组装成四个故事：
 *
 *  1. **最忙的一天** —— 全部私聊中单会话单日合计条数最高者；
 *  2. **绿墙** —— 自己每天发过的私聊条数（自然年口径出一张当年墙；历史以来
 *     口径按年下发，前端可逐年切换）；
 *  3. **自己** —— 发过消息的总天数 + 最长连续发言；
 *  4. **火花** —— 同一个人双方天天都有消息的最长连续天数。
 *
 * 只有「自己发出过至少一条私聊」才出现在 deck 里：全部指标都建立在
 * 自己的发言上，别人单方面发的私聊不构成这份高光。
 */
export const sparkPage: ReportPageDefinition<SparkPageData> = {
  manifest: {
    id: 'spark',
    title: '私聊火花',
    description: '聊得最滚烫的那一天，烧得最久的那段火花。',
    order: 3,
    version: '0.1.1',
    apiVersion: 1,
    category: '私聊',
    enabledByDefault: true,
  },
  availability: async ({ year, q }): Promise<PageAvailability> => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const counts = await q.overview.countByDirection(startSec, endSec);
    const hasC2cSent = counts.c2cSent > 0;
    return {
      available: hasC2cSent,
      reason: hasC2cSent ? undefined : `${reportTimePhrase(year)}你没有发出过私聊消息`,
    };
  },
  compute: async ({ year, q, signal }) => {
    const { startSec, endSec } = reportYearUnixRange(year);

    /**
     * 滚动补足：当年只过了几个月时，绿墙的「近一年」往前接到去年 ——
     * 窗口 = [去年 (当前月+1) 月 1 日, 今年当前月月末]，始终覆盖近 12 个
     * 月，而不是一整年只剩头几个月的稀疏墙。往年报告与当年 12 月都是
     * 完整自然年，不需要滚动。
     */
    const { year: thisYear, month: thisMonth } = reportCalendarParts();
    const rolling =
      year === thisYear && thisMonth < 12
        ? { fromYear: year - 1, fromMonth: thisMonth + 1, toYear: year, toMonth: thisMonth }
        : null;

    // 滚动补足合并为单次连续时间窗扫描，避免同一页对 c2c_msg_table 扫两遍。
    const queryStart = rolling
      ? Math.floor(reportCalendarStart(rolling.fromYear, rolling.fromMonth).getTime() / 1000)
      : startSec;
    const tallies = await q.c2c.peerDayTallies(queryStart, endSec);

    const summary = q.c2c.summarizeSparkTallies
      ? await q.c2c.summarizeSparkTallies({ year, rolling, tallies }, signal)
      : summarizeSparkTallies({ year, rolling, tallies });

    const { bestRow } = summary;
    const spark: SparkBest | null = summary.spark
      ? {
          days: summary.spark.days,
          peerUid: summary.spark.peerUid,
          peerUin: '',
          peerName: '',
        }
      : null;

    // 需要显示名字的只有两个会话：最忙那天 + 最长火花（可能是同一个）。
    const wantedUids = new Set<string>();
    if (bestRow) wantedUids.add(bestRow.peerUid);
    if (spark) wantedUids.add(spark.peerUid);
    const profiles = await q.c2c.peerProfiles([...wantedUids]);
    const byUid = new Map(profiles.map((p) => [p.uid, p]));
    const displayName = (uid: string): string => {
      const profile = byUid.get(uid);
      return resolveContactDisplayName({
        names: [profile?.remark, profile?.nick],
        uin: profile?.uin,
        role: 'friend',
      });
    };

    let topDay: SparkTopDay | null = null;
    if (bestRow) {
      const [topYear, topMonth, topDayOfMonth] = bestRow.date.split('-').map(Number);
      const from = reportCalendarStart(topYear!, topMonth!, topDayOfMonth!);
      const to = reportCalendarStart(topYear!, topMonth!, topDayOfMonth! + 1);
      const fromSec = from.getTime() / 1000;
      const toSec = to.getTime() / 1000;
      const words = q.c2c.topWordsInWindow
        ? await q.c2c.topWordsInWindow(bestRow.peerUid, fromSec, toSec, 1, signal)
        : topWords(await q.c2c.peerMessagesInWindow(bestRow.peerUid, fromSec, toSec), 1);
      topDay = {
        date: bestRow.date,
        year: topYear!,
        month: topMonth!,
        day: topDayOfMonth!,
        peerUid: bestRow.peerUid,
        peerUin: byUid.get(bestRow.peerUid)?.uin ?? '',
        peerName: displayName(bestRow.peerUid),
        total: bestRow.total,
        mine: bestRow.mine,
        words,
      };
    }

    if (spark) {
      spark.peerUin = byUid.get(spark.peerUid)?.uin ?? '';
      spark.peerName = displayName(spark.peerUid);
    }

    return {
      year,
      wallYears: summary.wallYears,
      wallYear: summary.wallYear,
      wallWindow: summary.wallWindow,
      wallDays: summary.wallDays,
      topDay,
      sentTotal: summary.sentTotal,
      activeDays: summary.activeDays,
      longestSelfRun: summary.longestSelfRun,
      spark,
    };
  },
};

/** 那几天的正文 → 去掉虚词后的高频词。 */
function topWords(messages: C2cMsg[], n: number): string[] {
  const counts = new Map<string, number>();
  for (const message of messages) {
    for (const element of message.elements) {
      if (element.kind !== 'text') continue;
      const content = 'textContent' in element ? element.textContent : '';
      if (!content) continue;
      for (const word of segmentWords(String(content))) {
        counts.set(word, (counts.get(word) ?? 0) + 1);
      }
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n)
    .map(([word]) => word);
}
