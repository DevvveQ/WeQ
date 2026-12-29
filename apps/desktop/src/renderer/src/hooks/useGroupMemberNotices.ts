import { useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { groupMemberNotice, type GroupMemberNotice } from '@weq/service/notification-settings';
import {
  accountBinding,
  isAccountStateReady,
  sharedAccountRecords,
  subscribeAccountRecords,
} from '../lib/clientPreferences';

type NoticeMap = ReadonlyMap<string, GroupMemberNotice>;
const emptyNotices: NoticeMap = new Map();
// 同一账号快照只整理一次。聊天窗口只订阅自己的群，普通会话不随账号状态更新重绘。
const noticeIndex = new WeakMap<object, Map<string, NoticeMap>>();
function readNotices(groupCode: string, expectedUin?: string): NoticeMap {
  const binding = accountBinding();
  if (
    !binding ||
    !groupCode ||
    (expectedUin && binding.expectedAccountUin !== expectedUin) ||
    !isAccountStateReady()
  )
    return emptyNotices;
  const records = sharedAccountRecords('notifications');
  let index = noticeIndex.get(records);
  if (!index) {
    const groups = new Map<string, Map<string, GroupMemberNotice>>();
    for (const key of Object.keys(records)) {
      if (!key.startsWith('member:')) continue;
      const [, code, uid] = key.split(':');
      if (!code || !uid) continue;
      const mode = groupMemberNotice(records, code, uid);
      if (!mode) continue;
      const members = groups.get(code) ?? new Map<string, GroupMemberNotice>();
      members.set(uid, mode);
      groups.set(code, members);
    }
    index = groups;
    noticeIndex.set(records, index);
  }
  return index.get(groupCode) ?? emptyNotices;
}

export function useGroupMemberNotices(groupCode: string, expectedUin?: string) {
  const snapshot = useShallow<void, NoticeMap>(() => readNotices(groupCode, expectedUin));
  return useSyncExternalStore(subscribeAccountRecords, snapshot);
}
