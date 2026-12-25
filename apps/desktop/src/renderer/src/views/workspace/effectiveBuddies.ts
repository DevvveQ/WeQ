import type { BuddyWire } from './types';

export interface OnlineRosterFriend {
  uid: string;
  uin: string;
  categoryId?: number;
}

export interface EffectiveBuddiesResult {
  buddies: BuddyWire[] | undefined;
  usedOnlineFallback: boolean;
  friendsComplete: boolean;
}

/**
 * 本地 `buddy_list` 正常非空时优先保持原数组引用；仅在本地读取失败或已拉取为空，
 * 且当前账号在线（非静态备份、非离线且账号与数据源绑定一致）时回退在线好友名册。
 */
export function resolveEffectiveBuddies({
  localBuddies,
  localError,
  localFetched,
  onlineRosterFriends,
  onlineRosterPartial = false,
  onlineFallbackAllowed,
}: {
  localBuddies: readonly BuddyWire[] | undefined;
  localError: unknown;
  localFetched: boolean;
  onlineRosterFriends: readonly OnlineRosterFriend[] | undefined;
  onlineRosterPartial?: boolean;
  onlineFallbackAllowed: boolean;
}): EffectiveBuddiesResult {
  if (localBuddies && localBuddies.length > 0) {
    return {
      buddies: localBuddies as BuddyWire[],
      usedOnlineFallback: false,
      friendsComplete: localBuddies.length < 2000,
    };
  }
  const canFallback =
    onlineFallbackAllowed &&
    (Boolean(localError) || (localFetched && (localBuddies?.length ?? 0) === 0));
  if (canFallback && onlineRosterFriends && onlineRosterFriends.length > 0) {
    const mapped: BuddyWire[] = [];
    const seen = new Set<string>();
    for (const row of onlineRosterFriends) {
      if (!row.uid || seen.has(row.uid)) continue;
      seen.add(row.uid);
      mapped.push({
        uid: row.uid,
        qid: '',
        uin: row.uin || '0',
        categoryId: row.categoryId ?? 0,
      });
    }
    if (mapped.length > 0) {
      return {
        buddies: mapped,
        usedOnlineFallback: true,
        friendsComplete: !onlineRosterPartial,
      };
    }
  }
  return {
    buddies: localBuddies as BuddyWire[] | undefined,
    usedOnlineFallback: false,
    friendsComplete: !localError && localBuddies !== undefined && localBuddies.length < 2000,
  };
}
