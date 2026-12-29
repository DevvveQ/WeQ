import { resolveContactDisplayName, resolveGroupDisplayName } from '../contact-name';
import type { MateCandidate, MatePageData, MateSharedGroup } from './types';

/** 推荐位数量：冠军之外再排几位（冠军必须占页面主体，长尾小卡最多四张）。 */
const MORE_KEEP = 4;
/** 每个候选展示的共同群上限 —— 六枚已经足够读出「圈子」，再多就是通讯录。 */
const SHARED_GROUPS_KEEP = 6;

export type MateMemberRow = {
  groupCode: string;
  uid: string;
  uin: string;
  nick: string;
  card: string;
};

export type MateGroupMeta = {
  groupCode: string;
  groupName: string;
  memberCount: number;
};

export type MateOverlapInput = {
  year: number;
  groups: readonly MateGroupMeta[];
  memberRows: readonly MateMemberRow[];
  buddies: ReadonlyArray<{ uid: string; uin: string }>;
  self: { uid: string; uin: string };
  botUids: readonly string[];
};

/** 成员在跨群聚合里的稳定键：uid 优先，老记录退到 QQ 号。 */
function memberKey(row: MateMemberRow): string {
  const uid = String(row.uid ?? '').trim();
  if (uid) return uid;
  const uin = String(row.uin ?? '').trim();
  return /^\d+$/.test(uin) ? `uin:${uin}` : '';
}

/** 展示名：全局昵称优先，群名片兜底。 */
function cleanName(row: MateMemberRow): string {
  const nick = String(row.nick ?? '').trim();
  if (nick) return nick;
  return String(row.card ?? '').trim();
}

/** 浮点只保留展示/落盘需要的三位，避免 JSON 里拖一长串小数。 */
function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * 纯内存跨群重合度聚合（可运行在 Worker 线程中）。
 *
 * 两遍扫描避免为 90%+ 仅同群一次的陌生人保留 `MemberRow[]` 和昵称统计：
 *  1. 仅按群去重 `memberKey` 并计数每人出现在几个口径群中，算出各群独立权重；
 *  2. 仅对非好友、非机器人、非自己且 `sharedCount >= 2` 的真正候选人累权并归集名称与共同群号。
 */
export function computeMateOverlap(input: MateOverlapInput): MatePageData {
  const { year, groups: rankedGroups, memberRows, buddies, self, botUids } = input;
  if (rankedGroups.length === 0) {
    return { year, groupCount: 0, personCount: 0, top: null, more: [] };
  }

  const byCode = new Map(rankedGroups.map((row) => [row.groupCode, row]));
  const selfKeys = new Set<string>();
  if (self.uid) selfKeys.add(self.uid);
  if (self.uin) selfKeys.add(`uin:${self.uin}`);

  const friendKeys = new Set<string>();
  for (const buddy of buddies) {
    if (buddy.uid) friendKeys.add(buddy.uid);
    if (buddy.uin) friendKeys.add(`uin:${buddy.uin}`);
  }
  const botKeys = new Set<string>(botUids);
  const excluded = (key: string): boolean =>
    friendKeys.has(key) || botKeys.has(key) || selfKeys.has(key);

  /** 第一遍：按群去重成员键（自动跳过自己），不保留 MemberRow 对象。 */
  const groupMemberKeys = new Map<string, Set<string>>();
  const memberGroupCount = new Map<string, number>();
  for (const row of memberRows) {
    if (!byCode.has(row.groupCode)) continue;
    const key = memberKey(row);
    if (!key || selfKeys.has(key)) continue;
    let set = groupMemberKeys.get(row.groupCode);
    if (!set) {
      set = new Set<string>();
      groupMemberKeys.set(row.groupCode, set);
    }
    if (!set.has(key)) {
      set.add(key);
      memberGroupCount.set(key, (memberGroupCount.get(key) ?? 0) + 1);
    }
  }

  const groupCodes = [...groupMemberKeys.keys()];
  let personCount = 0;
  for (const key of memberGroupCount.keys()) {
    if (!excluded(key)) personCount += 1;
  }

  if (groupCodes.length < 2) {
    return {
      year,
      groupCount: groupCodes.length,
      personCount,
      top: null,
      more: [],
    };
  }

  const weights = new Map<string, number>();
  for (const groupCode of groupCodes) {
    const set = groupMemberKeys.get(groupCode)!;
    let memberships = 0;
    for (const key of set) memberships += memberGroupCount.get(key) ?? 0;
    // Σ_{h≠g} |g∩h| / |g| = (Σ_成员 成员所在群数 − |g|) / |g|
    const overlap = set.size > 0 ? (memberships - set.size) / set.size : 0;
    weights.set(groupCode, 1 / (1 + overlap));
  }

  type CandidateAgg = {
    uid: string;
    uin: string;
    score: number;
    sharedCount: number;
    seenGroups: Set<string>;
    groupCodes: string[];
    nameCounts: Map<string, number>;
  };

  /** 第二遍：仅为共同群数 ≥2 的非排除候选累积得分、群号与名称。 */
  const candidateMap = new Map<string, CandidateAgg>();
  for (const row of memberRows) {
    if (!groupMemberKeys.has(row.groupCode)) continue;
    const key = memberKey(row);
    if (!key || (memberGroupCount.get(key) ?? 0) < 2 || excluded(key)) continue;
    let agg = candidateMap.get(key);
    if (!agg) {
      agg = {
        uid: row.uid,
        uin: row.uin,
        score: 0,
        sharedCount: 0,
        seenGroups: new Set<string>(),
        groupCodes: [],
        nameCounts: new Map<string, number>(),
      };
      candidateMap.set(key, agg);
    }
    if (!agg.uin && row.uin) agg.uin = row.uin;
    if (agg.seenGroups.has(row.groupCode)) continue;
    agg.seenGroups.add(row.groupCode);
    agg.score += weights.get(row.groupCode) ?? 0;
    agg.sharedCount += 1;
    agg.groupCodes.push(row.groupCode);
    const name = cleanName(row);
    if (name) agg.nameCounts.set(name, (agg.nameCounts.get(name) ?? 0) + 1);
  }

  const candidates = [...candidateMap.values()].sort(
    (a, b) =>
      b.score - a.score ||
      b.sharedCount - a.sharedCount ||
      String(a.uid || a.uin).localeCompare(String(b.uid || b.uin)),
  );

  const toCandidate = (person: CandidateAgg): MateCandidate => {
    const groupsOf = person.groupCodes
      .map((groupCode) => {
        const meta = byCode.get(groupCode);
        const sharedGroup: MateSharedGroup = {
          groupCode,
          groupName: resolveGroupDisplayName(meta?.groupName, groupCode),
          memberCount: meta?.memberCount ?? groupMemberKeys.get(groupCode)?.size ?? 0,
          weight: weights.get(groupCode) ?? 0,
        };
        return sharedGroup;
      })
      .sort((a, b) => b.weight - a.weight || a.groupCode.localeCompare(b.groupCode))
      .slice(0, SHARED_GROUPS_KEEP);

    const bestName = [...person.nameCounts.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'),
    )[0]?.[0];
    return {
      uid: person.uid,
      uin: person.uin,
      name: resolveContactDisplayName({
        names: [bestName],
        uin: person.uin,
        role: 'group-member',
      }),
      score: round3(person.score),
      sharedCount: person.sharedCount,
      groups: groupsOf,
    };
  };

  const top = candidates[0] ? toCandidate(candidates[0]) : null;
  const more = candidates.slice(1, 1 + MORE_KEEP).map((person) => toCandidate(person));
  return {
    year,
    groupCount: groupCodes.length,
    personCount,
    top,
    more,
  };
}
