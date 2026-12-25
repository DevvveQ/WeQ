import type { PageAvailability, ReportPageDefinition } from '../../types';
import { reportYearUnixRange } from '../../time';
import { computeMateOverlap, type MateOverlapInput } from './aggregate';
import type { MatePageData } from './types';

/**
 * 还没加好友的同路人 —— 在「群」这张地图上，找和你生态位最重叠的陌生人。
 *
 * 计算分两层：
 *
 *  1. **给群定权**。群 g 对另一个群 h 的「重合度」= |members(g) ∩ members(h)|
 *     / |members(g)|：h 把 g 的人全部装下（g ⊆ h）时是 1，一个都不在时是 0。
 *     群的权重是
 *
 *         W(g) = 1 / (1 + Σ_{h≠g} 重合度(g, h))
 *
 *     十个一模一样的群，每个群的其它九个重合度都是 1，W = 1/10 —— 十个复制群
 *     加起来只算一个兴趣；被一个大群完全包含的小群同理，也不会被重复计权。
 *
 *  2. **给人累权**。每个非好友群友把自己所在的群权重加总 —— 他和你共同的
 *     群越「重」（越独立、越不像复制品），分数越高。冠军要同时满足「共同群
 *     ≥2」，只同群一次的人满大街都是，谈不上重合。
 *
 * 群集取「这一年在其中发过言」的群（沿用主场页 countRows 的活跃群口径），
 * 成员名单取本地当前在群成员快照 —— 群成员表没有历史版本，这是能做到的最
 * 忠于口径的近似。
 */
export const matePage: ReportPageDefinition<MatePageData> = {
  manifest: {
    id: 'mate',
    title: '还没加好友的同路人',
    description: '总在不同的群里遇见同一个人——这大概就叫缘分。',
    order: 8,
    version: '0.1.0',
    apiVersion: 1,
    category: '群聊',
    enabledByDefault: true,
  },
  availability: async ({ year, q }): Promise<PageAvailability> => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const counts = await q.overview.countByDirection(startSec, endSec);
    const hasGroupSent = counts.groupSent > 0;
    return {
      available: hasGroupSent,
      reason: hasGroupSent ? undefined : '这段时间你在群里没有发言，讲不出和谁的圈子重叠',
    };
  },
  compute: async ({ year, q, signal }): Promise<MatePageData> => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const ranked = await q.group.countRows(startSec, endSec);
    if (ranked.length === 0) {
      return { year, groupCount: 0, personCount: 0, top: null, more: [] };
    }

    const [memberRows, buddies, self, botUids] = await Promise.all([
      q.group.allActiveMembers(),
      q.buddies.list(),
      q.meta.selfIdentity(),
      q.meta.botUids(),
    ]);

    const input: MateOverlapInput = {
      year,
      groups: ranked.map((row) => ({
        groupCode: row.groupCode,
        groupName: row.groupName,
        memberCount: row.memberCount,
      })),
      memberRows,
      buddies,
      self,
      botUids: [...botUids],
    };

    return q.group.computeMateOverlap
      ? q.group.computeMateOverlap(input, signal)
      : computeMateOverlap(input);
  },
};
