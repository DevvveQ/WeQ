import type { PageAvailability, ReportPageDefinition } from '../../types';
import { reportTimePhrase, reportYearUnixRange } from '../../time';
import type { C2cInitiationTally } from '@weq/db';
import { resolveContactDisplayName } from '../contact-name';
import type { OpenerEntry, OpenersPageData } from './types';

/**
 * 占比榜（「你发起占比最高」/「TA 发起占比最高」）的默认样本门槛与阶梯放宽序列：
 * 默认要求至少 10 场对话，避免 4/4 = 100% 这类低频联系人霸榜；当所有联系人均不足
 * 10 场时按 5 → 3 → 1 阶梯放宽，保证小年份或轻度用户不会出现空卡。
 */
const RATIO_MIN_STARTS_LADDER = [10, 5, 3, 1] as const;

/**
 * 「最接近一半」的阶梯样本门槛：优先 ≥10 场，不足时退回最低 4 场
 * （少于 4 场不足以证明两个人「互相想到」的均衡倾向）。
 */
const BALANCE_MIN_STARTS_LADDER = [10, 4] as const;

function pickWithThresholdLadder(
  sorted: readonly C2cInitiationTally[],
  ladder: readonly number[],
  excludeUids: ReadonlySet<string> = new Set(),
): C2cInitiationTally | null {
  for (const minStarts of ladder) {
    const picked = sorted.find(
      (tally) => tally.total >= minStarts && !excludeUids.has(tally.peerUid),
    );
    if (picked) return picked;
  }
  if (excludeUids.size > 0) {
    for (const minStarts of ladder) {
      const picked = sorted.find((tally) => tally.total >= minStarts);
      if (picked) return picked;
    }
  }
  return null;
}

/**
 * 排除已知机器人与账号自身，不再按 `buddy_list` 一刀切——已删好友、临时会话等
 * 真实双向私聊同样计入；公众号/服务号/数据线/AI助手已在 `initiationTallies` 按 40010 排除。
 */
async function excludedPeerUids(q: import('../../types').ReportQueries): Promise<Set<string>> {
  const excluded = new Set<string>();
  try {
    const bots = await q.meta?.botUids?.();
    if (bots) for (const uid of bots) if (uid) excluded.add(uid);
  } catch {
    // 机器人名录缺失时退回不过滤
  }
  try {
    const self = await q.meta?.selfIdentity?.();
    if (self?.uid) excluded.add(self.uid);
  } catch {
    // 身份读取失败时退回不过滤
  }
  return excluded;
}

/**
 * 谁先开口 —— 一份关于「人先想到人」的统计。
 *
 * 统计单位刻意不是消息：一段持续没超过 {@link CONVERSATION_GAP_SECONDS}
 * （静默 5 小时）的来往，无论中间说了几句，都只算一场「聊天」，而一场聊天
 * 只有一个先开口的人。把每一场记到先开口的那一侧，得到的是主动性的比例，
 * 而不是音量。
 *
 * 底层由 `C2cMsgDb.initiationTallies` 一次扫会话元数据完成（无正文解码），
 * 页面在这里只做三件事：汇总裁体的两方开场次数、挑三位有故事的人、补名字头像。
 */
export const openersPage: ReportPageDefinition<OpenersPageData> = {
  manifest: {
    id: 'openers',
    title: '谁先开口',
    description: '每场聊天都有一个先开口的人。这一年，是谁总先想起谁。',
    order: 6,
    version: '0.1.1',
    apiVersion: 1,
    category: '私聊',
    enabledByDefault: true,
  },
  resolveManifest: (year) => ({
    description: `每场聊天都有一个先开口的人。${reportTimePhrase(year)}，是谁总先想起谁。`,
  }),
  availability: async ({ year, q }): Promise<PageAvailability> => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const counts = await q.overview.countByDirection(startSec, endSec);
    const hasC2cSent = counts.c2cSent > 0;
    return {
      available: hasC2cSent,
      reason: hasC2cSent ? undefined : `${reportTimePhrase(year)}你没有发出过私聊消息`,
    };
  },
  compute: async ({ year, q }) => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const [tallies, excluded] = await Promise.all([
      q.c2c.initiationTallies(startSec, endSec),
      excludedPeerUids(q),
    ]);
    const candidates = tallies.filter((tally) => {
      if (tally.total <= 0 || (tally.mine <= 0 && tally.theirs <= 0)) return false;
      if (excluded.has(tally.peerUid)) return false;
      // 带消息方向计数时要求双向发过消息，排除从未回复过的单向陌生人/推送。
      if (tally.myMessages !== undefined && tally.theirMessages !== undefined) {
        return tally.myMessages > 0 && tally.theirMessages > 0;
      }
      return true;
    });

    const peerCount = candidates.length;
    const selfStarts = candidates.reduce((sum, tally) => sum + tally.mine, 0);
    const peerStarts = candidates.reduce((sum, tally) => sum + tally.theirs, 0);
    const totalStarts = selfStarts + peerStarts;
    const selfRatio = totalStarts > 0 ? selfStarts / totalStarts : 0;

    // ── 三位朋友 ────────────────────────────────────────────────
    // 「你发起占比最高」按我的发起率排 —— 率才是一段关系里主动性的方向；
    // 通过阶梯样本门槛（默认 ≥10 场，不足自动放宽）过滤低频 100% 噪声。
    const byMine = candidates
      .filter((tally) => tally.mine > 0)
      .sort(
        (a, b) =>
          b.mine / b.total - a.mine / a.total ||
          b.total - a.total ||
          b.mine - a.mine ||
          a.peerUid.localeCompare(b.peerUid),
      );
    // 「TA 发起占比最高」同理，按对方发起率排。
    const byTheirs = candidates
      .filter((tally) => tally.theirs > 0)
      .sort(
        (a, b) =>
          b.theirs / b.total - a.theirs / a.total ||
          b.total - a.total ||
          b.theirs - a.theirs ||
          a.peerUid.localeCompare(b.peerUid),
      );
    // 「最接近一半」按 |我的比例 - 0.5| 排；同样接近时取聊得更久的那位。
    const byBalance = candidates
      .filter((tally) => tally.mine > 0 && tally.theirs > 0)
      .sort((a, b) => {
        const diff = Math.abs(a.mine / a.total - 0.5) - Math.abs(b.mine / b.total - 0.5);
        return (
          diff ||
          b.total - a.total ||
          Math.abs(b.mine - b.theirs) - Math.abs(a.mine - a.theirs) ||
          a.peerUid.localeCompare(b.peerUid)
        );
      });

    const mostMineTally = pickWithThresholdLadder(byMine, RATIO_MIN_STARTS_LADDER);
    const excludeForPeer = new Set<string>(mostMineTally ? [mostMineTally.peerUid] : []);
    const mostPeerTally = pickWithThresholdLadder(
      byTheirs,
      RATIO_MIN_STARTS_LADDER,
      excludeForPeer,
    );
    const excludeForBalance = new Set<string>();
    if (mostMineTally) excludeForBalance.add(mostMineTally.peerUid);
    if (mostPeerTally) excludeForBalance.add(mostPeerTally.peerUid);
    const balancedTally = pickWithThresholdLadder(
      byBalance,
      BALANCE_MIN_STARTS_LADDER,
      excludeForBalance,
    );

    const wantedUids = new Set<string>();
    if (mostMineTally) wantedUids.add(mostMineTally.peerUid);
    if (mostPeerTally) wantedUids.add(mostPeerTally.peerUid);
    if (balancedTally) wantedUids.add(balancedTally.peerUid);
    const profiles = await q.c2c.peerProfiles([...wantedUids]);
    const profileByUid = new Map(profiles.map((profile) => [profile.uid, profile]));
    const displayName = (uid: string): string => {
      const profile = profileByUid.get(uid);
      return resolveContactDisplayName({
        names: [profile?.remark, profile?.nick],
        uin: profile?.uin,
        role: 'friend',
      });
    };
    const entry = (tally: C2cInitiationTally): OpenerEntry => {
      const profile = profileByUid.get(tally.peerUid);
      return {
        peerUid: tally.peerUid,
        peerUin: profile?.uin ?? '',
        peerName: displayName(tally.peerUid),
        selfStarts: tally.mine,
        peerStarts: tally.theirs,
        totalStarts: tally.total,
        selfRatio: tally.total > 0 ? Math.round((tally.mine / tally.total) * 10000) / 10000 : 0,
      };
    };

    return {
      year,
      peerCount,
      totalStarts,
      selfStarts,
      peerStarts,
      selfRatio,
      mostMine: mostMineTally ? entry(mostMineTally) : null,
      balanced: balancedTally ? entry(balancedTally) : null,
      mostPeer: mostPeerTally ? entry(mostPeerTally) : null,
    };
  },
};
