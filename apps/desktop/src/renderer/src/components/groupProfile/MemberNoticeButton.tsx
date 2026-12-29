import { useContext, useEffect, useId, useState, useSyncExternalStore } from 'react';
import { X } from 'lucide-react';
import {
  groupMemberNotice,
  groupMemberNoticeKey,
  type GroupMemberNotice,
} from '@weq/service/notification-settings';
import {
  accountBinding,
  accountNotificationsReady,
  accountReadFailed,
  currentAccountScope,
  patchAccountRecords,
  retryAccountRead,
  sharedAccountRecords,
  subscribeAccountRecords,
} from '../../lib/clientPreferences';
import { RelationshipDirectoryContext } from '../../lib/contactRelationship';
import { useGroupMemberNotices } from '../../hooks/useGroupMemberNotices';
import { currentNoticeMembers, validNoticeMember } from '../../../../shared/member_notice_identity';
import { client } from '../../trpc/client';
import { Modal } from '../Dialog';
import { SegmentedControl } from '../SegmentedControl';
import { ContactRow } from '../contactProfile/ContactRow';
import '../../styles/group-quick-card.css';
import '../../styles/group-member-notices.css';

export interface NoticeMember {
  uid: string;
  uin?: string;
  card?: string | null;
  nick?: string | null;
  memberFlag?: number;
  specialConcerned?: number;
  specialShield?: number;
}
const choices = [
  { value: 'default', label: '默认' },
  { value: 'focus', label: '特别关注' },
  { value: 'shield', label: '屏蔽' },
] as const;
type Choice = GroupMemberNotice | 'default';

export function MemberNoticeHelp() {
  return (
    <p className="weq-member-notice-help">
      只影响 WeQ
      当前数据源的这个群。关注后按「重点消息」提醒。屏蔽会折叠聊天消息并关闭普通提醒，@我等独立提醒仍生效。选「默认」可恢复。
    </p>
  );
}

export function MemberNoticeChoice({
  scope,
  groupCode,
  member,
  mode,
  ready,
  restoreOnly,
}: {
  scope: string;
  groupCode: string;
  member: NoticeMember;
  mode?: GroupMemberNotice;
  ready: boolean;
  restoreOnly?: boolean;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; retry?: Choice }>();
  const key = groupMemberNoticeKey(groupCode, member.uid);
  const name = member.card?.trim() || member.nick?.trim() || member.uin || member.uid;
  const disabled = !ready || !key || saving;
  useEffect(() => setError(undefined), [key, scope, mode]);
  if (restoreOnly && !mode) return <small>无可恢复设置</small>;
  const change = async (value: Choice) => {
    if (disabled || value === (mode ?? 'default') || !key) return;
    setError(undefined);
    setSaving(true);
    const current = () =>
      groupMemberNotice(sharedAccountRecords('notifications'), groupCode, member.uid);
    try {
      const binding = accountBinding();
      if (!binding || !scope || scope !== currentAccountScope() || !accountNotificationsReady())
        throw new Error('账号或数据源已切换，请重新打开');
      if (value !== 'default') {
        // 保存只复核这一个 UID，避开名册和资料卡缓存。失效的本地偏好始终可以解除。
        const rows = await client.account.getGroupMembersByUids.query({
          ...binding,
          groupCode,
          uids: [member.uid],
        });
        const latest = currentNoticeMembers(groupCode, rows).get(member.uid);
        if (
          binding !== accountBinding() ||
          scope !== currentAccountScope() ||
          !accountNotificationsReady()
        )
          throw new Error('账号或数据源已切换，请重新打开');
        if (
          restoreOnly ||
          !latest ||
          latest.uin !== member.uin ||
          latest.uin === binding.expectedAccountUin
        ) {
          setError({ message: '未能确认当前成员身份，请重新打开核对。' });
          return;
        }
      }
      if (current() !== mode) {
        setError({ message: '设置已变化，请核对当前选项。' });
        return;
      }
      await patchAccountRecords('notifications', { [key]: value === 'default' ? null : value });
      if (scope === currentAccountScope() && (current() ?? 'default') !== value)
        setError({ message: '设置已变化，请核对当前选项。' });
    } catch (cause) {
      if (scope === currentAccountScope() && current() === mode) {
        const detail = cause instanceof Error ? cause.message : '';
        const message = /\bE[A-Z]{3,}\b|[/\\]/.test(detail)
          ? '设置未保存，请检查本地存储是否可写。'
          : detail || '设置未保存';
        setError({ message, retry: value });
      }
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="weq-member-notice-choice" aria-busy={saving}>
      {restoreOnly ? (
        <button
          type="button"
          disabled={disabled}
          className="weq-set-btn"
          aria-label={`恢复 ${name} 的本群默认提醒`}
          onClick={() => void change('default')}
        >
          恢复默认
        </button>
      ) : (
        <SegmentedControl
          label={`${name} 的本群提醒`}
          value={ready ? (mode ?? 'default') : null}
          disabled={disabled}
          options={choices}
          onChange={(next) => void change(next)}
        />
      )}
      {error ? (
        <span role="alert">
          {error.message}
          {error.retry ? (
            <button
              className="weq-set-btn"
              type="button"
              disabled={disabled}
              onClick={() => void change(error.retry!)}
            >
              重试
            </button>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

export function MemberNoticeButton({
  groupCode,
  member,
}: {
  groupCode: string;
  member: NoticeMember;
}) {
  const directory = useContext(RelationshipDirectoryContext);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const scope = useSyncExternalStore(subscribeAccountRecords, currentAccountScope);
  const ready = useSyncExternalStore(subscribeAccountRecords, accountNotificationsReady);
  const readFailed = useSyncExternalStore(subscribeAccountRecords, accountReadFailed);
  const mode = useGroupMemberNotices(groupCode).get(member.uid);
  const titleId = useId();
  useEffect(() => setAnchor(null), [groupCode, member.uid, scope]);
  if (
    !scope ||
    !validNoticeMember(groupCode, member) ||
    directory?.selfUid === member.uid ||
    accountBinding()?.expectedAccountUin === member.uin
  )
    return null;
  const label = readFailed
    ? '读取失败，点击重试'
    : ready
      ? choices.find(({ value }) => value === (mode ?? 'default'))?.label
      : '正在读取…';
  return (
    <ContactRow label="本群提醒">
      <button
        type="button"
        className="weq-contact-value"
        disabled={!ready && !readFailed}
        aria-label={`设置本群提醒，当前${label}`}
        aria-expanded={Boolean(anchor)}
        onClick={(event) => (readFailed ? retryAccountRead() : setAnchor(event.currentTarget))}
      >
        {label}
      </button>
      {anchor && !readFailed ? (
        <Modal
          presentation="popover"
          anchor={anchor}
          anchorPlacement="side"
          labelledBy={titleId}
          title="本群提醒"
          className="weq-member-notice-popover"
          onClose={() => setAnchor(null)}
        >
          <header className="weq-group-member-list-header">
            <h3 id={titleId}>本群提醒</h3>
            <button
              type="button"
              className="weq-group-member-list-close"
              aria-label="关闭本群提醒"
              onClick={() => setAnchor(null)}
            >
              <X size={16} />
            </button>
          </header>
          <MemberNoticeChoice
            key={JSON.stringify([scope, groupCode, member.uid])}
            scope={scope}
            groupCode={groupCode}
            member={member}
            mode={mode}
            ready={ready}
          />
          <MemberNoticeHelp />
          <p className="weq-member-notice-help">
            {member.specialConcerned === 2
              ? 'QQ 资料中有关注标记，可能来自好友特别关心。'
              : 'QQ 资料未确认本群特别关注。'}
            QQ 屏蔽状态未确认。
          </p>
        </Modal>
      ) : null}
    </ContactRow>
  );
}
