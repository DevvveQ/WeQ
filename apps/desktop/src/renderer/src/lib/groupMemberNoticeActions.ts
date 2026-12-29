import {
  groupMemberNotice,
  groupMemberNoticeKey,
  type GroupMemberNotice,
} from '@weq/service/notification-settings';
import { currentNoticeMembers } from '../../../shared/member_notice_identity';
import { client } from '../trpc/client';
import {
  accountBinding,
  accountNotificationsReady,
  currentAccountScope,
  patchAccountRecords,
  sharedAccountRecords,
} from './clientPreferences';

export type GroupMemberNoticeChoice = GroupMemberNotice | 'default';

export type SaveGroupMemberNoticeResult =
  | { ok: true; value: GroupMemberNoticeChoice }
  | { ok: false; message: string; retryable: boolean };

export async function saveGroupMemberNotice({
  scope,
  groupCode,
  uid,
  expectedUin,
  currentMode,
  value,
  restoreOnly = false,
}: {
  scope: string;
  groupCode: string;
  uid: string;
  /** 若调用方持有目标 QQ 号则要求与最新成员表一致；未传时仍核对当前群内唯一有效现成员。 */
  expectedUin?: string;
  currentMode?: GroupMemberNotice;
  value: GroupMemberNoticeChoice;
  restoreOnly?: boolean;
}): Promise<SaveGroupMemberNoticeResult> {
  const key = groupMemberNoticeKey(groupCode, uid);
  if (!key || value === (currentMode ?? 'default')) {
    return { ok: true, value: currentMode ?? 'default' };
  }
  const current = () => groupMemberNotice(sharedAccountRecords('notifications'), groupCode, uid);
  try {
    const binding = accountBinding();
    if (!binding || !scope || scope !== currentAccountScope() || !accountNotificationsReady()) {
      throw new Error('账号或数据源已切换，请重新打开');
    }
    if (value !== 'default') {
      // 保存只复核这一个 UID，避开名册和资料卡缓存。失效的本地偏好始终可以解除。
      const rows = await client.account.getGroupMembersByUids.query({
        ...binding,
        groupCode,
        uids: [uid],
      });
      const latest = currentNoticeMembers(groupCode, rows).get(uid);
      if (
        binding !== accountBinding() ||
        scope !== currentAccountScope() ||
        !accountNotificationsReady()
      ) {
        throw new Error('账号或数据源已切换，请重新打开');
      }
      if (
        restoreOnly ||
        !latest ||
        (expectedUin !== undefined && latest.uin !== expectedUin) ||
        latest.uin === binding.expectedAccountUin
      ) {
        return { ok: false, message: '未能确认当前成员身份，请重新打开核对。', retryable: false };
      }
    }
    if (current() !== currentMode) {
      return { ok: false, message: '设置已变化，请核对当前选项。', retryable: false };
    }
    await patchAccountRecords('notifications', { [key]: value === 'default' ? null : value });
    if (scope === currentAccountScope() && (current() ?? 'default') !== value) {
      return { ok: false, message: '设置已变化，请核对当前选项。', retryable: false };
    }
    return { ok: true, value };
  } catch (cause) {
    if (scope === currentAccountScope() && current() === currentMode) {
      const detail = cause instanceof Error ? cause.message : '';
      const message = /\bE[A-Z]{3,}\b|[/\\]/.test(detail)
        ? '设置未保存，请检查本地存储是否可写。'
        : detail || '设置未保存';
      return { ok: false, message, retryable: true };
    }
    return { ok: false, message: '', retryable: false };
  }
}
