import { createPinyinMatcher } from '@weq/codec/pinyin-search';
import type { GroupMember } from '@weq/db';
import { formatUnixTime } from '@weq/time';
import { profileTimeSeconds } from '@weqbot/protocol/profile-values';
import { isNonPersonalContact, isPersonalContactMetric } from '../common/contact_metric_meta';
import type { AccountWriteService } from './account_write';
import type { ContactMetricRows } from './contact_metrics';
import type { GroupInfoService } from './group_info';
import type { PeerStatsService } from './peer_stats';
import type { ProfileService } from './profile';
import type { ProfileExtrasService } from './profile_extras';

export type GroupMemberOnlineSortKey =
  | 'level'
  | 'energy'
  | 'likeCount'
  | 'addedAt'
  | 'commonFriends'
  | 'commonGroups';

export type GroupMemberSortKey =
  | 'displayName'
  | 'nick'
  | 'remark'
  | 'uin'
  | 'joinedAt'
  | 'lastSpeakAt'
  | 'memberLevel'
  | 'globalGroupLevel'
  | 'globalGroupPoint'
  | 'age'
  | 'birthday'
  | 'intimacy'
  | 'sigUpdateTime'
  | 'lastMessageAt'
  | 'affinity'
  | GroupMemberOnlineSortKey;

export type GroupMemberOrderComparableValue = string | number | null;

export interface GroupMemberBirthView {
  age: number | null;
  ageOrder: number | null;
  birthdayOrder: number | null;
  dateText: string | null;
  rangeTitle?: string;
}

export interface GroupMemberOrderDirectory {
  cache: {
    rowsFor(keys: readonly string[]): Promise<ContactMetricRows>;
    flush(): Promise<void>;
  };
  localTimes(): Promise<{
    rows: Record<string, { time?: number | null }>;
    done?: boolean;
  }>;
  cachedProfiles(): Array<{ uid: string; affinity: number }>;
}

export interface GroupMemberOrderServices {
  groupInfo: Pick<GroupInfoService, 'listMembersInGroup' | 'getGroupDetail'>;
  profile: Pick<ProfileService, 'profilesByUids' | 'memberNamesByUids' | 'listBuddies'>;
  accountWrite?: Pick<AccountWriteService, 'selfIdentity' | 'friendClue' | 'commonRelationships'>;
  peerStats?: Pick<PeerStatsService, 'getQqLevel' | 'getLikeCount'>;
  profileExtras?: Pick<ProfileExtrasService, 'energy'>;
  contactDirectory?: GroupMemberOrderDirectory;
}

type CachedProfile = Awaited<ReturnType<ProfileService['profilesByUids']>>[number];
export type GroupMemberProfileView = Pick<CachedProfile, 'uid' | 'nick' | 'remark'> &
  Partial<
    Pick<
      CachedProfile,
      | 'birthYear'
      | 'birthMonth'
      | 'birthDay'
      | 'age'
      | 'intimacy'
      | 'sigUpdateTime'
      | 'isBot'
      | 'extInfo'
    >
  >;

export interface GroupMemberOrderHelpers {
  isOnlineSort(sort: GroupMemberSortKey): sort is GroupMemberOnlineSortKey;
  compareValues(
    a: GroupMemberOrderComparableValue,
    b: GroupMemberOrderComparableValue,
    descending: boolean,
  ): number;
  collator: Intl.Collator;
  displayName(
    card: string,
    remark: string | undefined,
    nick: string | undefined,
    uin: string,
  ): string;
  roleOrder(isOwner: boolean, isAdmin: boolean): number;
  resolveDistinctFriendRemark(input: {
    friendRemark?: string;
    autoRemark?: string;
    nick?: string;
    profileNick?: string;
    isFriend?: boolean;
  }): { remark?: string | null };
  currentNoticeMembers(groupCode: string, rows: readonly GroupMember[]): Map<string, GroupMember>;
  resolveBirth(profile: GroupMemberProfileView | undefined): GroupMemberBirthView;
}

export interface OrderedGroupMemberRow {
  member: GroupMember;
  displayName: string;
  profileMismatch?: true;
  remark?: string;
  nick?: string;
  isBot?: true;
  botProfileType?: number;
  sortDetail: { text: string; title?: string; qqLevel?: number } | null;
}

export interface OrderedGroupMembersResult {
  members: OrderedGroupMemberRow[];
  ownerUid?: string;
  total: number;
  rosterComplete: boolean;
  preparing: boolean;
}

const positive = (value?: number | null) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
const knownCount = (value?: number) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const numbers = new Intl.NumberFormat('zh-CN');

export function memberOrderMetric(
  rows: ContactMetricRows,
  member: Pick<GroupMember, 'uid' | 'uin'>,
  sort: GroupMemberOnlineSortKey,
) {
  return rows[`friend:${member.uin}`]?.[sort]?.value ?? rows[`friend:${member.uid}`]?.[sort]?.value;
}

export async function loadGroupRosterProfiles(
  services: Pick<GroupMemberOrderServices, 'profile'>,
  members: readonly GroupMember[],
  sort: GroupMemberSortKey,
) {
  const full =
    ['age', 'birthday', 'intimacy', 'sigUpdateTime'].includes(sort) ||
    isPersonalContactMetric(sort);
  const profiles = new Map<string, GroupMemberProfileView>();
  const mismatches = new Set<string>();
  for (let offset = 0; offset < members.length; offset += 400) {
    const numbersByUid = new Map(
      members.slice(offset, offset + 400).map(({ uid, uin }) => [uid, uin]),
    );
    const ids = [...numbersByUid.keys()];
    const rows = full
      ? await services.profile.profilesByUids(ids)
      : await services.profile.memberNamesByUids(ids);
    for (const row of rows) {
      const number = numbersByUid.get(row.uid);
      if (number === undefined || mismatches.has(row.uid)) continue;
      if (row.uin > 0n && number > 0n && row.uin !== number) {
        // 同 UID 包含其他号码，任何排序都只使用本群资料，避免切换排序后串人。
        mismatches.add(row.uid);
        profiles.delete(row.uid);
      } else profiles.set(row.uid, row);
    }
  }
  return { profiles, mismatches };
}

export async function activeGroupRoster(
  services: Pick<GroupMemberOrderServices, 'groupInfo'>,
  groupCode: string,
  notices = false,
  currentNoticeMembers?: GroupMemberOrderHelpers['currentNoticeMembers'],
): Promise<GroupMember[]> {
  const rows = await services.groupInfo.listMembersInGroup(BigInt(groupCode), -1);
  if (notices && currentNoticeMembers) return [...currentNoticeMembers(groupCode, rows).values()];
  const members = new Map<string, GroupMember>();
  for (const row of rows) {
    if (row.uid.trim() && row.uin > 0n && row.memberFlag !== 1 && !members.has(row.uid))
      members.set(row.uid, row);
  }
  return [...members.values()];
}

function orderValue(
  member: GroupMember,
  profile: GroupMemberProfileView | undefined,
  name: string,
  sort: GroupMemberSortKey,
  metricRows: ContactMetricRows,
  birth: GroupMemberBirthView | undefined,
  messageTime: number | null | undefined,
  affinity: number | undefined,
  isFriend: boolean | undefined,
  helpers: Pick<GroupMemberOrderHelpers, 'resolveDistinctFriendRemark'>,
): GroupMemberOrderComparableValue {
  switch (sort) {
    case 'displayName':
      return name;
    case 'nick':
      return member.nick.trim() || profile?.nick.trim() || null;
    case 'remark':
      return (
        helpers.resolveDistinctFriendRemark({
          friendRemark: profile?.remark,
          autoRemark: member.autoRemark,
          nick: member.nick,
          profileNick: profile?.nick,
          isFriend,
        }).remark ?? null
      );
    case 'uin':
      return String(member.uin);
    case 'joinedAt':
      return member.joinTime > 1 ? member.joinTime : null;
    case 'lastSpeakAt':
      return positive(member.lastSpeakTime);
    case 'memberLevel':
      return positive(member.memberLevel);
    case 'globalGroupLevel': {
      const level = member.globalGroupLevel;
      if (typeof level !== 'number' || !Number.isSafeInteger(level) || level < 0) return null;
      return level > 0 || (member.globalGroupPoint ?? 0) > 0 ? level : null;
    }
    case 'globalGroupPoint': {
      const point = member.globalGroupPoint;
      if (typeof point !== 'number' || !Number.isSafeInteger(point) || point < 0) return null;
      return point > 0 || (member.globalGroupLevel ?? 0) > 0 ? point : null;
    }
    case 'age':
      return birth?.ageOrder ?? null;
    case 'birthday':
      return birth?.birthdayOrder ?? null;
    case 'intimacy':
      return positive(profile?.intimacy);
    case 'sigUpdateTime':
      return profileTimeSeconds(profile?.sigUpdateTime);
    case 'lastMessageAt':
      return positive(messageTime);
    case 'affinity':
      return knownCount(affinity);
  }
  const metric = memberOrderMetric(metricRows, member, sort);
  if (sort === 'commonGroups' && Array.isArray(metric)) return metric.length;
  return typeof metric === 'number' ? knownCount(metric) : null;
}

function orderDetail(
  sort: GroupMemberSortKey,
  value: GroupMemberOrderComparableValue,
  options?: {
    birth?: GroupMemberBirthView;
    displayName?: string;
    isFriend?: boolean;
    isSelf?: boolean;
  },
): { text: string; title?: string; qqLevel?: number } | null {
  if (sort === 'displayName') return null;
  if (options?.birth) {
    const birth = options.birth;
    const date = birth.dateText;
    const age = birth.age === null ? '' : `${birth.age} 岁`;
    return {
      text: date ? (age ? `${date}（${age}）` : date) : age || '未读取',
      title: birth.rangeTitle,
    };
  }
  if (sort === 'remark') {
    if (typeof value === 'string') {
      if (options?.displayName && value === options.displayName) return null;
      return { text: `好友备注：${value}` };
    }
    if (options?.isSelf) return null;
    if (options?.isFriend === false) return { text: '非好友' };
    if (options?.isFriend === true) return { text: '未设置备注' };
    return { text: '未读取' };
  }
  if (sort === 'nick') {
    if (typeof value === 'string') {
      if (options?.displayName && value === options.displayName) return null;
      return { text: `昵称：${value}` };
    }
    return { text: '未读取' };
  }
  if (value === null) return { text: '未读取' };
  if (sort === 'level' && typeof value === 'number')
    return { text: numbers.format(value), qqLevel: value };
  const display =
    typeof value === 'number'
      ? ['joinedAt', 'lastSpeakAt', 'sigUpdateTime', 'lastMessageAt', 'addedAt'].includes(sort)
        ? formatUnixTime(value, 'minute')
        : sort === 'memberLevel'
          ? `Lv${value}`
          : sort === 'globalGroupLevel'
            ? `原群魅力 Lv.${value}`
            : sort === 'globalGroupPoint'
              ? `${numbers.format(value)} 积分`
              : numbers.format(value)
      : value;
  return { text: display };
}

export async function queryOrderedGroupMembers(
  services: GroupMemberOrderServices,
  input: {
    groupCode: string;
    keyword: string;
    relationship?: 'all' | 'friend' | 'nonfriend';
    noticeView?: 'all' | 'qqMarked';
    selfUin?: string;
    sort: GroupMemberSortKey;
    descending: boolean;
    prioritizeAdmins: boolean;
    limit: number | 'all';
    offset: number;
  },
  helpers: GroupMemberOrderHelpers,
): Promise<OrderedGroupMembersResult> {
  const { groupCode, keyword, sort, descending, prioritizeAdmins, offset, limit } = input;
  const relationship = input.relationship ?? 'all';
  const directory = services.contactDirectory;
  const needBuddies = relationship !== 'all' || sort === 'remark';
  const [roster, detail, buddies] = await Promise.all([
    activeGroupRoster(services, groupCode, Boolean(input.noticeView), helpers.currentNoticeMembers),
    services.groupInfo.getGroupDetail(BigInt(groupCode)),
    needBuddies && typeof services.profile.listBuddies === 'function'
      ? services.profile.listBuddies()
      : undefined,
  ]);
  const self = needBuddies ? services.accountWrite?.selfIdentity?.() : undefined;
  const selfUid = self?.uid || '';
  const selfUin = self?.uin || input.selfUin || '';
  const buddyUids = buddies ? new Set(buddies.map((row) => row.uid).filter(Boolean)) : undefined;
  const buddyUins = buddies
    ? new Set(
        buddies
          .filter((row) => row.uin > 0n && String(row.uin) !== selfUin)
          .map((row) => String(row.uin)),
      )
    : undefined;
  const source =
    input.noticeView === 'qqMarked'
      ? roster.filter((member) => member.specialConcerned === 2)
      : roster;
  const candidates =
    relationship === 'all'
      ? source
      : source.filter((member) => {
          const uin = String(member.uin);
          if ((selfUid && member.uid === selfUid) || (selfUin && uin === selfUin)) return false;
          const isFriend = Boolean(buddyUids?.has(member.uid) || buddyUins?.has(uin));
          return relationship === 'friend' ? isFriend : !isFriend;
        });
  const [{ profiles, mismatches }, metrics, times, affinities] = await Promise.all([
    loadGroupRosterProfiles(services, candidates, sort),
    helpers.isOnlineSort(sort) && directory
      ? directory.cache.rowsFor(
          candidates.flatMap(({ uid, uin }) => [`friend:${uid}`, `friend:${uin}`]),
        )
      : undefined,
    sort === 'lastMessageAt' ? directory?.localTimes() : undefined,
    sort === 'affinity' ? directory?.cachedProfiles() : undefined,
  ]);
  const affinityByUid = new Map(affinities?.map((row) => [row.uid, row.affinity]));
  const needle = keyword.toLowerCase();
  const matcher = createPinyinMatcher(keyword);
  const ordered = candidates.flatMap((member) => {
    const profile = profiles.get(member.uid);
    const nick = member.nick.trim() || profile?.nick.trim();
    const name =
      relationship === 'friend'
        ? profile?.remark?.trim() || nick || String(member.uin)
        : helpers.displayName(member.card, profile?.remark, nick, String(member.uin));
    if (
      needle &&
      ![name, member.card, nick, String(member.uin)].some((text) =>
        text?.toLowerCase().includes(needle),
      ) &&
      !matcher?.rankWithPreferredName(name, nick ?? '')
    )
      return [];
    const birth = sort === 'age' || sort === 'birthday' ? helpers.resolveBirth(profile) : undefined;
    const inapplicable =
      (isPersonalContactMetric(sort) && isNonPersonalContact(profile)) ||
      (mismatches.has(member.uid) &&
        (helpers.isOnlineSort(sort) || sort === 'lastMessageAt' || sort === 'affinity'));
    const uin = String(member.uin);
    const isSelf = Boolean((selfUid && member.uid === selfUid) || (selfUin && uin === selfUin));
    const isFriend =
      relationship === 'friend'
        ? true
        : relationship === 'nonfriend'
          ? false
          : buddyUids || buddyUins
            ? !isSelf && Boolean(buddyUids?.has(member.uid) || buddyUins?.has(uin))
            : undefined;
    const value = inapplicable
      ? null
      : orderValue(
          member,
          profile,
          name,
          sort,
          metrics ?? {},
          birth,
          times?.rows[member.uid]?.time ?? times?.rows[String(member.uin)]?.time,
          affinityByUid.get(member.uid),
          isFriend,
          helpers,
        );
    const role = prioritizeAdmins
      ? helpers.roleOrder(detail?.ownerUid === member.uid, member.adminFlag > 0)
      : 0;
    return [{ member, name, birth, value, role, inapplicable, isFriend, isSelf }];
  });
  ordered.sort(
    (a, b) =>
      a.role - b.role ||
      helpers.compareValues(a.value, b.value, descending) ||
      (sort === 'birthday'
        ? helpers.compareValues(a.birth?.ageOrder ?? null, b.birth?.ageOrder ?? null, descending)
        : 0) ||
      helpers.collator.compare(a.name, b.name) ||
      a.member.uid.localeCompare(b.member.uid),
  );
  return {
    members: ordered
      .slice(offset, limit === 'all' ? undefined : offset + limit)
      .map(({ member, name, birth, value, inapplicable, isFriend, isSelf }) => ({
        member,
        displayName: name,
        ...(mismatches.has(member.uid) ? { profileMismatch: true as const } : {}),
        remark: profiles.get(member.uid)?.remark,
        nick: member.nick.trim() || profiles.get(member.uid)?.nick,
        isBot: profiles.get(member.uid)?.isBot ? (true as const) : undefined,
        botProfileType: profiles.get(member.uid)?.extInfo?.botType,
        sortDetail: inapplicable
          ? null
          : orderDetail(sort, value, { birth, displayName: name, isFriend, isSelf }),
      })),
    ownerUid: detail?.ownerUid,
    total: ordered.length,
    rosterComplete: Boolean(
      detail?.memberCount && detail.memberCount > 0 && roster.length === detail.memberCount,
    ),
    preparing: times?.done === false,
  };
}

export interface FetchGroupMemberOrderMetricsResult {
  total: number;
  done: number;
  failed: number;
  errors: string[];
}

export async function fetchGroupMemberOrderMetrics(
  services: GroupMemberOrderServices & {
    contactDirectory: GroupMemberOrderDirectory;
    accountWrite: Pick<AccountWriteService, 'selfIdentity' | 'friendClue' | 'commonRelationships'>;
    peerStats: Pick<PeerStatsService, 'getQqLevel' | 'getLikeCount'>;
    profileExtras: Pick<ProfileExtrasService, 'energy'>;
  },
  options: {
    selfUin: string;
    groupCode: string;
    sort: GroupMemberOnlineSortKey;
    checkAccount: () => void;
    formatError: (error: unknown) => string;
    onProgress?: (done: number, total: number) => void;
  },
): Promise<FetchGroupMemberOrderMetricsResult> {
  const { selfUin, groupCode, sort, checkAccount, formatError, onProgress } = options;
  const directory = services.contactDirectory;
  const roster = await activeGroupRoster(services, groupCode);
  const friendUids =
    sort === 'addedAt'
      ? new Set((await services.profile.listBuddies()).map((row) => row.uid))
      : null;
  const profiles = isPersonalContactMetric(sort)
    ? await loadGroupRosterProfiles(services, roster, sort)
    : null;
  const members = roster.filter((row) => {
    if (String(row.uin) === selfUin || !/^u_[\w-]+$/.test(row.uid)) return false;
    if (friendUids && !friendUids.has(row.uid)) return false;
    return (
      !profiles?.mismatches.has(row.uid) && !isNonPersonalContact(profiles?.profiles.get(row.uid))
    );
  });
  const rows = await directory.cache.rowsFor(
    members.flatMap(({ uid, uin }) => [`friend:${uid}`, `friend:${uin}`]),
  );
  const needed = members.filter((member) => memberOrderMetric(rows, member, sort) == null);
  let done = 0;
  let failed = 0;
  const errors = new Set<string>();
  checkAccount();
  for (let offset = 0; offset < needed.length; offset += 4) {
    checkAccount();
    await Promise.all(
      needed.slice(offset, offset + 4).map(async ({ uid, uin }) => {
        try {
          const target = String(uin);
          switch (sort) {
            case 'level':
              await services.peerStats.getQqLevel(target, 1);
              break;
            case 'energy':
              await services.profileExtras.energy(target, 1);
              break;
            case 'likeCount':
              await services.peerStats.getLikeCount(uid, 1);
              break;
            case 'addedAt':
              await services.accountWrite.friendClue(uid, 1);
              break;
            default: {
              const common = await services.accountWrite.commonRelationships(
                target,
                1,
                'attributes',
              );
              if (sort === 'commonGroups' && common.groupError) throw new Error(common.groupError);
            }
          }
          const value = memberOrderMetric(
            await directory.cache.rowsFor([`friend:${uid}`, `friend:${uin}`]),
            { uid, uin },
            sort,
          );
          if (value == null) throw new Error('QQ 未返回该字段');
        } catch (error) {
          failed++;
          if (errors.size < 5) errors.add(formatError(error));
        }
        done++;
        onProgress?.(done, needed.length);
      }),
    );
  }
  checkAccount();
  await directory.cache.flush();
  checkAccount();
  return { total: needed.length, done, failed, errors: [...errors] };
}
