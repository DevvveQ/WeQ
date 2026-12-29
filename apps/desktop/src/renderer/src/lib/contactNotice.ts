import { eventTimeFormatter } from '@weq/time';
import type { ContactRequest, GroupJoinRequest, User } from '../im-template/template/types';
import { notificationInlineText } from '../../../shared/notification_copy';
import { groupNoticeSequenceId, type NoticeOperationWire } from '../../../shared/contact_notices';

/** QQ 会把自己发起的好友申请验证语固定写成该占位文案，展示层按空留言处理。 */
const DEFAULT_OUTGOING_FRIEND_MESSAGE = '请求添加对方为好友';

export function visibleFriendNoticeMessage(
  notice: Pick<ContactRequest, 'direction' | 'message'>,
): string {
  const trimmed = notice.message?.trim() ?? '';
  if (!trimmed) return '';
  if (notice.direction === 'outgoing' && trimmed === DEFAULT_OUTGOING_FRIEND_MESSAGE) return '';
  return trimmed;
}

export function friendNoticeSourceText(
  notice: Pick<ContactRequest, 'source' | 'sourceGroup'>,
): string {
  const source = notice.source?.trim() ?? '';
  const groupName = notice.sourceGroup?.id ? notice.sourceGroup.name || notice.sourceGroup.id : '';
  return source && groupName ? `${source}（${groupName}）` : source || groupName;
}

export function friendNoticeCopy(notice: ContactRequest) {
  const name = notificationInlineText(notice.user.displayName, 24);
  const person = !name || name === notice.user.id ? '对方' : name;
  const title =
    notice.direction === 'incoming'
      ? notice.status === 'accepted'
        ? `已同意 ${person} 的好友申请`
        : notice.status === 'rejected'
          ? `已拒绝 ${person} 的好友申请`
          : notice.status === 'cancelled'
            ? `${person}已撤回好友申请`
            : `${person}申请加你为好友`
      : notice.status === 'accepted'
        ? `${person}已同意你的好友申请`
        : notice.status === 'rejected'
          ? `${person}未同意你的好友申请`
          : `发给 ${person} 的好友申请`;
  return {
    title,
    summary: notificationInlineText(
      visibleFriendNoticeMessage(notice) || friendNoticeSourceText(notice),
      100,
    ),
  };
}

export function groupNoticeCopy(notice: GroupJoinRequest) {
  const name = notificationInlineText(notice.user.displayName, 20);
  const person = !name || name === notice.user.id ? '一位成员' : name;
  const group = notificationInlineText(notice.group.name, 28);
  const applying = notice.action === '申请加入';
  const title = applying ? `${person}申请加入群聊` : `${person}${notice.action}`;
  const status =
    applying && notice.handleState === 'agreed'
      ? '已同意'
      : applying && notice.handleState === 'refused'
        ? '已拒绝'
        : '';
  return {
    title,
    summary: [
      group,
      status,
      notificationInlineText(notice.message || notice.systemRemark || '', 100),
    ]
      .filter(Boolean)
      .join('，'),
  };
}

const noticeTime = eventTimeFormatter;

export function formatNoticeTimestamp(value: string): string {
  const time = Date.parse(value);
  return Number.isFinite(time) && time > 0 ? noticeTime.format(time) : '';
}

export function groupNoticeId(notify: { groupUin: string; operatedUid: string; msgTime: number }) {
  return `group-notify:${notify.groupUin}:${notify.operatedUid}:${notify.msgTime}`;
}

export type NoticeOperation = NoticeOperationWire & {
  kind: 'friend' | 'doubtFriend' | 'group' | 'filteredGroup';
};

export type NoticeInbox = {
  operations: NoticeOperation[];
  error?: string | null;
  loading?: boolean;
  onRefresh?: () => void;
};

export type GroupNoticeInbox = NoticeInbox & {
  loading: boolean;
  loadMoreNormal?: () => void;
  loadMoreFiltered?: () => void;
  nextCursorKey?: string;
};

/** 合并本地与在线普通好友申请（按 peerUid + timestamp 去重，保留本地昵称并防止过期在线快照回退本地已处理状态）。 */
export function mergeBuddyRequestWires<
  T extends {
    peerUid: string;
    timestamp: number;
    nick: string;
    verifyMsg: string;
    source: string;
    sourceGroupCode: string;
    status: number;
    isAccepted: number;
    initiator: number;
  },
>(local: readonly T[], online?: readonly T[]): T[] {
  if (!online?.length) return [...local];
  const byKey = new Map<string, T>();
  for (const row of local) {
    byKey.set(`${row.peerUid}:${row.timestamp}`, row);
  }
  for (const row of online) {
    const key = `${row.peerUid}:${row.timestamp}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, row);
      continue;
    }
    const keepLocalDecided = existing.initiator === 1 && row.initiator === 0;
    byKey.set(key, {
      ...row,
      ...(keepLocalDecided
        ? {
            status: existing.status,
            isAccepted: existing.isAccepted,
            initiator: existing.initiator,
          }
        : {}),
      nick: existing.nick || row.nick,
      verifyMsg: row.verifyMsg || existing.verifyMsg,
      source: row.source || existing.source,
      sourceGroupCode:
        row.sourceGroupCode && row.sourceGroupCode !== '0'
          ? row.sourceGroupCode
          : existing.sourceGroupCode,
    });
  }
  return [...byKey.values()].sort((a, b) => b.timestamp - a.timestamp);
}

export function groupNoticeReadId(notice: Pick<GroupJoinRequest, 'id' | 'sequence' | 'isDoubt'>) {
  return notice.sequence && /^[1-9]\d{0,19}$/.test(notice.sequence)
    ? groupNoticeSequenceId(notice.sequence, Boolean(notice.isDoubt))
    : notice.id;
}

export function noticeBadgeList<T extends ContactRequest | GroupJoinRequest>(
  notices: T[],
  operations: NoticeOperation[],
  self?: Pick<User, 'uid' | 'identityValue'>,
) {
  const { remaining } = bindNoticeOperations(notices, operations);
  const legacyIds = new Map<string, string>();
  const ids: string[] = [];
  for (const notice of notices) {
    // 发出申请本身不提醒；对方处理后的结果仍按原有规则计入未读。
    if ('direction' in notice) {
      if (
        notice.direction === 'outgoing' &&
        (notice.status === 'pending' || notice.status === 'unknown')
      )
        continue;
    } else if (
      notice.action === '申请加入' &&
      (notice.handleState === 'pending' || notice.handleState === 'none') &&
      ((self?.uid && notice.user.id === self.uid) ||
        (self?.identityValue &&
          notice.user.identityLabel === 'QQ' &&
          notice.user.identityValue === self.identityValue))
    )
      continue;
    const id = 'direction' in notice ? notice.id : groupNoticeReadId(notice);
    if (id !== notice.id) legacyIds.set(id, notice.id);
    ids.push(id);
  }
  for (const { noticeId } of remaining) if (noticeId) ids.push(noticeId);
  return { ids, legacyIds };
}

export function confirmedGroupNoticeReads(
  ids: string[],
  normal?: string | null,
  filtered?: string | null,
) {
  const normalThrough = normal == null ? null : BigInt(normal);
  const filteredThrough = filtered == null ? null : BigInt(filtered);
  return new Set(
    ids.filter((id) => {
      const identity = /^group-notify-seq:(normal|filtered):(\d{1,20})$/.exec(id);
      if (!identity?.[2]) return false;
      const through = identity[1] === 'normal' ? normalThrough : filteredThrough;
      return through !== null && BigInt(identity[2]) <= through;
    }),
  );
}

export function latestNormalNoticeSequence(
  notices: GroupJoinRequest[],
  onlineOnly: NoticeOperation[],
): string | undefined {
  let latest = 0n;
  const sequences = [
    ...notices.filter((notice) => !notice.isDoubt).map((notice) => notice.sequence),
    ...onlineOnly.filter((notice) => notice.kind === 'group').map((notice) => notice.sequence),
  ];
  for (const sequence of sequences) {
    if (!sequence || !/^[1-9]\d{0,19}$/.test(sequence)) continue;
    const value = BigInt(sequence);
    if (value > latest && value <= 0xffffffffffffffffn) latest = value;
  }
  return latest > 0n ? latest.toString() : undefined;
}

/** 同一个人的多次申请只把最新一张待处理卡片绑定到当前在线请求。 */
export function bindNoticeOperations<T extends ContactRequest | GroupJoinRequest>(
  notices: T[],
  operations: NoticeOperation[],
): { cards: Array<{ notice: T; operation?: NoticeOperation }>; remaining: NoticeOperation[] } {
  const unique = new Map<string, NoticeOperation>();
  for (const operation of operations) {
    const key = operation.noticeId ?? `${operation.kind}:${operation.token}`;
    if (!unique.has(key) || operation.kind === 'doubtFriend') unique.set(key, operation);
  }
  const remaining = new Set(unique.values());
  const cards = notices.map((notice) => ({
    notice,
    operation: undefined as NoticeOperation | undefined,
  }));
  for (const card of [...cards].sort((a, b) =>
    b.notice.createdAt.localeCompare(a.notice.createdAt),
  )) {
    const n = card.notice;
    const candidate = [...remaining].find((op) => {
      const sameUser =
        (Boolean(op.uid) && op.uid === n.user.id) ||
        (Boolean(op.uin) && op.uin === n.user.identityValue);
      if ('direction' in n)
        return (
          sameUser &&
          n.direction === 'incoming' &&
          n.status === 'pending' &&
          !op.groupId &&
          (!op.noticeId?.startsWith('buddy-request:') || op.noticeId === n.id)
        );
      return (
        n.action === '申请加入' &&
        n.handleState === 'pending' &&
        op.groupId === n.group.id &&
        Boolean(n.isDoubt) === (op.kind === 'filteredGroup') &&
        (n.sequence && op.sequence ? n.sequence === op.sequence : sameUser)
      );
    });
    if (candidate) {
      card.operation = candidate;
      remaining.delete(candidate);
    }
  }
  return { cards, remaining: [...remaining] };
}
