import type { PageAvailability, ReportPageDefinition } from '../../types';
import { reportTimePhrase, reportYearUnixRange } from '../../time';
import { resolveGroupDisplayName } from '../contact-name';
import type { HomeGroupCard, HomeGroupTop, HomePageData } from './types';

/**
 * 我的主场 —— 用「自己发出的条数」给这一年待过的群排名，产出前 8 群轮盘与冠军群信息。
 *
 * 数据只扫元数据，不解码消息正文：
 *  1. **排行**：按「群 × 方向」的轻量统计（包含已退/解散群），群资料缺失时优雅兜底为 `群 <群号>`；
 *  2. **轮盘曲线**：前 8 群的周发言趋势（sparkline），查询失败时降级为全 0 序列；
 *  3. **冠军群身份**：补查我在这个群里的等级与头衔（已退群查不到时优雅降级）；
 *     屏幕端与新版导出均不再渲染 `top.topics`，故停算全群正文分词，固定返回 `topics: []` 保持契约兼容。
 *
 * 显示门槛只认群聊发言（发过 ≥1 条群消息），私聊再多也不让这页出现在 deck 里。
 */
export const homePage: ReportPageDefinition<HomePageData> = {
  manifest: {
    id: 'home',
    title: '我的主场',
    description: '这一年，你把哪个群聊成了自己的主场。',
    order: 7,
    version: '0.2.2',
    apiVersion: 1,
    category: '群聊',
    enabledByDefault: true,
  },
  resolveManifest: (year) => ({
    description: `${reportTimePhrase(year)}，你把哪个群聊成了自己的主场。`,
  }),
  availability: async ({ year, q }): Promise<PageAvailability> => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const counts = await q.overview.countByDirection(startSec, endSec);
    const hasGroupSent = counts.groupSent > 0;
    return {
      available: hasGroupSent,
      reason: hasGroupSent ? undefined : `${reportTimePhrase(year)}你没有发出过群聊消息`,
    };
  },
  compute: async ({ year, q, signal }): Promise<HomePageData> => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const ranked = await q.group.countRows(startSec, endSec);
    const groupSentTotal = ranked.reduce((sum, row) => sum + row.sentCount, 0);

    if (ranked.length === 0) {
      return {
        year,
        groups: [],
        activeGroupCount: 0,
        groupSentTotal,
        top: null,
      };
    }

    // 轮盘卡片：前 8 个群 + 一年内的周消息曲线（只扫群号 / 发送时间）。
    const cardLeads = ranked.slice(0, 8);
    let weeklyRows: Array<{ groupCode: string; week: number; count: number }> = [];
    try {
      weeklyRows = await q.group.weeklyCounts(
        cardLeads.map((row) => row.groupCode),
        startSec,
        endSec,
      );
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
      // sparkline 只是装饰：查询失败不能把整页弄没，卡片仍显示数字。
      weeklyRows = [];
    }
    const spanWeeks = reportWeekSpan(startSec, endSec, weeklyRows);
    const keepWeeks = Math.min(53, spanWeeks);
    const weekBase = spanWeeks - keepWeeks;
    const weeklyByCode = new Map<string, number[]>();
    for (const row of weeklyRows) {
      const index = row.week - weekBase;
      if (index < 0 || index >= keepWeeks) continue;
      let series = weeklyByCode.get(row.groupCode);
      if (!series) {
        series = new Array<number>(keepWeeks).fill(0);
        weeklyByCode.set(row.groupCode, series);
      }
      series[index] = (series[index] ?? 0) + row.count;
    }
    const groups: HomeGroupCard[] = cardLeads.map((row) => ({
      groupCode: row.groupCode,
      groupName: resolveGroupDisplayName(row.groupName, row.groupCode),
      sentCount: row.sentCount,
      totalCount: row.totalCount,
      memberCount: row.memberCount ?? 0,
      weekly: weeklyByCode.get(row.groupCode) ?? new Array<number>(keepWeeks).fill(0),
    }));

    const lead = ranked[0]!;
    let standing: Awaited<ReturnType<typeof q.group.standing>> = null;
    try {
      standing = await q.group.standing(lead.groupCode);
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
      standing = null;
    }
    const top: HomeGroupTop = {
      groupCode: lead.groupCode,
      groupName: resolveGroupDisplayName(lead.groupName, lead.groupCode),
      groupTotal: lead.totalCount,
      sentCount: lead.sentCount,
      memberCount: lead.memberCount ?? 0,
      memberLevel: standing?.memberLevel ?? 0,
      levelName: standing?.levelName ?? '',
      customTitle: standing?.customTitle ?? '',
      role: standing?.role ?? 'member',
      // 屏幕端与新版导出均不消费 topics，避免扫描冠军群全量正文耗时。
      topics: [],
    };

    return {
      year,
      groups,
      activeGroupCount: ranked.length,
      groupSentTotal,
      top,
    };
  },
};

/** 报告窗口覆盖多少个「周一起点」——与 countWeeklyByGroups 的北京时间 (+28800) 整数周口径一致。 */
export function reportWeekSpan(
  startSec: number,
  endSec: number,
  weeklyRows: ReadonlyArray<{ week: number }> = [],
): number {
  if (startSec > 0 && endSec > startSec) {
    return Math.max(1, reportWeekIndex(endSec - 1) - reportWeekIndex(startSec) + 1);
  }
  return Math.max(1, weeklyRows.reduce((max, row) => Math.max(max, row.week), 0) + 1);
}

function reportWeekIndex(seconds: number): number {
  const day = Math.floor((seconds + 28800) / 86400);
  return Math.floor((day + 3) / 7);
}
