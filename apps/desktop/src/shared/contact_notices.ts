export const BUDDY_APPROVAL_CATEGORY_UNCONFIRMED = '好友申请已提交，分组未确认';
export const BUDDY_APPROVAL_PERMISSION_UNCONFIRMED = '好友申请已提交，空间权限未确认';
export const BUDDY_APPROVAL_SETTINGS_UNCONFIRMED = '好友申请已提交，分组与空间权限未确认';

export const QZONE_FRIEND_PERMISSION_LABELS = {
  blocked: '不让 ta 看我的空间',
  hidden: '不看 ta 的空间',
} as const;

export type BuddyApprovalQzonePermission = keyof typeof QZONE_FRIEND_PERMISSION_LABELS;

export function isBuddyApprovalFollowupUnconfirmed(message: string): boolean {
  return (
    message.startsWith(BUDDY_APPROVAL_CATEGORY_UNCONFIRMED) ||
    message.startsWith(BUDDY_APPROVAL_PERMISSION_UNCONFIRMED) ||
    message.startsWith(BUDDY_APPROVAL_SETTINGS_UNCONFIRMED)
  );
}

export type ContactNoticeKind = 'friend' | 'group' | 'buddy';

export type NoticeOperationWire = {
  token: string;
  noticeId?: string;
  sequence?: string;
  inboxCursor?: string;
  uid: string;
  uin: string;
  groupId: string;
  name: string;
  groupName: string;
  message: string;
};

export function groupNoticeSequenceId(sequence: string, filtered: boolean): string {
  return `group-notify-seq:${filtered ? 'filtered' : 'normal'}:${sequence}`;
}

/** 与通知列表使用相同窗口，文件变更不扫描完整历史。 */
export const CONTACT_NOTICE_LIMIT = 2000;
