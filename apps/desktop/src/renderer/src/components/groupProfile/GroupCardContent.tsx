import { NumericText } from '../NumericText';
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { GroupConversation, GroupMember } from '../../im-template/template/types';
import { Avatar } from '../../im-template/template/primitives';
import { RelationshipDirectoryContext, useGroupRelationship } from '../../lib/contactRelationship';
import type { useGroupProfile } from '../../hooks/useGroupProfile';
import { ContactRow, ContactSection } from '../contactProfile/ContactRow';
import { GroupRelationshipStatus } from '../RelationshipStatus';
import { QQProfileField } from '../QQProfileField';
import { VirtualConversationBadge } from '../VirtualConversationAvatar';
import { openMediaPreview } from '../mediaPreviewStore.shared';
import { GroupFreezeNotice, GroupTags } from './GroupContent';
import { groupCreationDate } from './GroupContent.shared';
import { GroupCardMemberList } from './GroupCardMemberList';
import { GroupInvitationsDialog } from './GroupInvitationsDialog';
import { groupJoinedDate } from '../../lib/groupProfileRows';
import { ContactFieldHistoryButton } from '../contactProfile/ContactFieldHistory';
import { useTabActive } from '../RetainedTabs.shared';
import { useGroupFriendSources } from '../../hooks/useGroupFriendSources';
import type { GroupMemberRelationshipFilter } from '../../../../shared/group_member_order';
import { GroupProfileAvatarEditor } from './GroupProfileAvatarEditor';
import { AsyncFieldStatusIcon, type AsyncFieldStatus } from '../AsyncFieldStatusIcon';
import '../../styles/group-quick-card.css';

type ProfileData = ReturnType<typeof useGroupProfile>;

/** 群名片与完整资料页共用身份正文，历史由宿主的 Provider 提供。 */
export function GroupCardIdentityBody({ conversation }: { conversation: GroupConversation }) {
  const { group, generated } = conversation;
  const relationship = useGroupRelationship(group);
  const editable =
    !generated && relationship === 'member' && /^[1-9]\d{0,9}$/.test(conversation.id);
  const identity = generated?.ownerId ?? group.identityValue;
  return (
    <div className="weq-contact-identity-body weq-profile-data">
      {editable ? (
        <QQProfileField
          field="groupRemark"
          target={conversation.id}
          initial={group.remark || ''}
          valueClassName="weq-profile-identity-remark"
        />
      ) : (
        <ContactRow
          label="备注"
          value={group.remark}
          valueClassName="weq-profile-identity-remark"
        />
      )}
      <ContactRow label={generated ? 'ID' : '群号'} value={identity} number copyValue={identity} />
    </div>
  );
}

/** 群名片与完整资料页共用身份页头，快速名片通过 `omitBody` 把备注与群号放进滚动正文。 */
export function GroupCardIdentity({
  conversation,
  metrics,
  extended,
  omitBody = false,
  profileStatus = 'idle',
  profileError,
  profileRetrying = false,
  onRetryProfile,
}: {
  conversation: GroupConversation;
  metrics: ProfileData['metrics'];
  extended?: ProfileData['extended'];
  omitBody?: boolean;
  profileStatus?: AsyncFieldStatus;
  profileError?: string | null;
  profileRetrying?: boolean;
  onRetryProfile?: () => void;
}) {
  const { group, generated } = conversation;
  const directory = useContext(RelationshipDirectoryContext);
  const relationship = useGroupRelationship(group);
  const role =
    directory?.groups.get(conversation.id)?.role ?? (group.roleKnown ? group.role : null);
  const editable =
    !generated && relationship === 'member' && /^[1-9]\d{0,9}$/.test(conversation.id);
  const name = group.name?.trim() || group.identityValue;
  const freeze = extended?.profile?.freezeState;
  const statusMetrics =
    freeze != null && extended?.updatedAt
      ? {
          ...metrics,
          freezeState: {
            value: freeze,
            updatedAt: extended.updatedAt,
            state: 'ready' as const,
            attemptedAt: extended.updatedAt,
          },
        }
      : metrics;
  return (
    <>
      <header className="weq-profile-hero weq-contact-identity weq-group-quick-identity">
        <div className="weq-group-avatar-tools">
          <button
            type="button"
            className="weq-profile-avatar"
            title="查看群头像"
            aria-label="查看群头像"
            disabled={!group.avatarUrl}
            onClick={() => {
              if (group.avatarUrl)
                openMediaPreview({
                  items: [
                    { key: group.avatarUrl, kind: 'image', src: group.avatarUrl, title: name },
                  ],
                });
            }}
          >
            <Avatar name={name} avatarUrl={group.avatarUrl} seed={group.identityValue} />
            {generated ? <VirtualConversationBadge group /> : null}
          </button>
          <ContactFieldHistoryButton label="头像" />
          {editable && (role === 'owner' || role === 'admin') ? (
            <GroupProfileAvatarEditor groupCode={conversation.id} />
          ) : null}
        </div>
        <div className="weq-profile-heading" data-privacy-sensitive>
          <div className="weq-contact-title-line">
            <div className="weq-contact-name-line">
              {editable ? (
                <div className="weq-profile-name weq-group-quick-name-editor">
                  <QQProfileField
                    field="groupName"
                    target={conversation.id}
                    initial={name}
                    groupRole={role}
                    inline
                  />
                </div>
              ) : (
                <span className="weq-profile-name weq-contact-name">{name}</span>
              )}
              <ContactFieldHistoryButton label="群名称" field="groupName" />
              {profileStatus !== 'idle' || profileError ? (
                <AsyncFieldStatusIcon
                  status={profileError ? 'error' : profileStatus}
                  label="群资料"
                  error={profileError}
                  retrying={profileRetrying}
                  onRetry={onRetryProfile}
                />
              ) : null}
            </div>
          </div>
          {!generated ? <GroupRelationshipStatus group={group} /> : null}
          <div className="weq-group-state-line">
            <GroupFreezeNotice metrics={statusMetrics} />
            <ContactFieldHistoryButton label="冻结状态" />
          </div>
        </div>
      </header>
      {omitBody ? null : <GroupCardIdentityBody conversation={conversation} />}
    </>
  );
}

export function GroupCardContent({
  conversation,
  metrics,
  joinedAt,
  ownerUid,
  onOpenMember,
  onOpenMembers,
  full = false,
  memberCountKnown = false,
}: {
  conversation: GroupConversation;
  metrics: ProfileData['metrics'];
  joinedAt?: number | null;
  ownerUid?: string;
  onOpenMember: (member: GroupMember, anchor: { x: number; y: number }) => void;
  onOpenMembers?: (relationship?: GroupMemberRelationshipFilter) => void;
  full?: boolean;
  memberCountKnown?: boolean;
}) {
  const { group, generated } = conversation;
  const [list, setList] = useState<{
    kind: 'members' | 'friends' | 'nonfriends';
    anchor: HTMLElement;
  } | null>(null);
  const [invitationsAnchor, setInvitationsAnchor] = useState<HTMLElement | null>(null);
  const active = useTabActive();
  useEffect(() => {
    if (!active) {
      setList(null);
      setInvitationsAnchor(null);
    }
  }, [active]);
  const friend = metrics?.friendCount;
  const friendCount =
    typeof friend?.value === 'number' &&
    Number.isInteger(friend.value) &&
    friend.value >= 0 &&
    (friend.updatedAt ?? 0) > 0
      ? friend.value
      : null;
  const created = groupCreationDate(group.createTime);
  const joined = !generated ? groupJoinedDate(joinedAt) : null;
  const hasTags = Boolean(
    group.labels?.trim() ||
      group.customLabels?.some((label) => label.trim()) ||
      group.customLabelRecords?.some((record) => record.content?.trim()),
  );
  const count =
    group.memberCount > 0 || generated || memberCountKnown ? `${group.memberCount} 人` : null;
  return (
    <div className="weq-profile-data weq-contact-sections weq-group-quick-sections">
      {full || group.description?.trim() || hasTags || created || joined ? (
        <ContactSection title="基本资料">
          {full ? (
            <ContactRow label="简介" value={group.description} historyField="description" />
          ) : group.description?.trim() ? (
            <ContactRow label="简介">
              <GroupCardDescription text={group.description} />
            </ContactRow>
          ) : null}
          <ContactRow
            label="创建时间"
            value={created ? <NumericText>{created}</NumericText> : null}
          />
          <ContactRow
            label="我的入群时间"
            value={joined ? <NumericText>{joined}</NumericText> : null}
          />
          {full ? (
            <>
              <ContactRow label="群地点" value={group.addressName} />
              <ContactRow label="入群问题" value={group.entranceQ} />
            </>
          ) : null}
          {full || hasTags ? (
            <ContactRow label="标签" empty={!hasTags}>
              <GroupTags group={group} members={conversation.members} />
            </ContactRow>
          ) : null}
        </ContactSection>
      ) : null}
      <ContactSection title="成员" anchor="members">
        <ContactRow
          label="群容量"
          value={
            group.maxMemberCount ? <NumericText>{`${group.maxMemberCount} 人`}</NumericText> : null
          }
        />
        <ContactRow label="群成员数">
          <button
            type="button"
            className="weq-profile-data-action"
            aria-label="查看群成员列表"
            title="群成员列表"
            onClick={(event) =>
              onOpenMembers
                ? onOpenMembers('all')
                : setList({ kind: 'members', anchor: event.currentTarget })
            }
          >
            {count ? <NumericText>{count}</NumericText> : '群成员'}
          </button>
        </ContactRow>
        {!generated ? (
          <>
            <GroupCardFriendRows
              conversation={conversation}
              ownerUid={ownerUid}
              friendCount={friendCount}
              onOpenMember={onOpenMember}
              onOpenMembers={onOpenMembers}
              onOpenList={(kind, anchor) => setList({ kind, anchor })}
            />
            <ContactRow label="入群邀请关系">
              <button
                type="button"
                className="weq-profile-data-action"
                aria-label="查看本群入群邀请关系"
                title="查看成员由谁邀请及邀请过谁"
                onClick={(event) => {
                  const button = event.currentTarget;
                  setInvitationsAnchor((prev) => (prev === button ? null : button));
                }}
              >
                查看邀请记录
              </button>
            </ContactRow>
          </>
        ) : null}
      </ContactSection>
      {list ? (
        <GroupCardMemberList
          key={list.kind}
          conversation={conversation}
          ownerUid={ownerUid}
          kind={list.kind}
          anchor={list.anchor}
          onClose={() => setList(null)}
          onOpenMember={onOpenMember}
        />
      ) : null}
      {invitationsAnchor ? (
        <GroupInvitationsDialog
          groupCode={conversation.id}
          groupName={group.name}
          anchor={invitationsAnchor}
          onClose={() => setInvitationsAnchor(null)}
        />
      ) : null}
    </div>
  );
}

function GroupCardFriendRows({
  conversation,
  ownerUid,
  friendCount,
  onOpenMember,
  onOpenMembers,
  onOpenList,
}: Pick<
  Parameters<typeof GroupCardContent>[0],
  'conversation' | 'ownerUid' | 'onOpenMember' | 'onOpenMembers'
> & {
  friendCount: number | null;
  onOpenList: (kind: 'friends' | 'nonfriends', anchor: HTMLElement) => void;
}) {
  const sources = useGroupFriendSources(conversation.id);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const { scope } = sources;
  useEffect(() => setAnchor(null), [scope]);
  const nonFriendCount = sources.data?.nonFriendCount;
  const nonFriendText =
    typeof nonFriendCount === 'number'
      ? `${nonFriendCount}${sources.data?.rosterComplete ? '' : '+'} 人`
      : null;
  const value = /^\d+\+?$/.test(sources.text) ? `${sources.text} 人` : sources.text;
  return (
    <>
      <ContactRow label="群内好友数">
        <button
          type="button"
          className="weq-profile-data-action"
          aria-label="查看群内好友列表"
          title="群内好友列表"
          onClick={(event) =>
            onOpenMembers ? onOpenMembers('friend') : onOpenList('friends', event.currentTarget)
          }
        >
          {friendCount === null ? '群内好友' : <NumericText>{`${friendCount} 人`}</NumericText>}
        </button>
      </ContactRow>
      <ContactRow label="群内非好友数">
        <button
          type="button"
          className="weq-profile-data-action"
          aria-label="查看群内非好友列表"
          title={
            sources.data && !sources.data.rosterComplete
              ? '本地成员名单尚未完整，仅显示已读取的非好友数量'
              : '群内非好友列表'
          }
          onClick={(event) =>
            onOpenMembers
              ? onOpenMembers('nonfriend')
              : onOpenList('nonfriends', event.currentTarget)
          }
        >
          {nonFriendText === null ? '群内非好友' : <NumericText>{nonFriendText}</NumericText>}
        </button>
      </ContactRow>
      <ContactRow label="在本群添加的好友数">
        <button
          type="button"
          className="weq-profile-data-action"
          disabled={sources.disabled}
          aria-label={`在本群添加的好友数：${value}`}
          title={sources.reason ?? (sources.settled ? '在本群添加的好友列表' : undefined)}
          onClick={(event) => {
            const button = event.currentTarget;
            sources.activate(() => setAnchor(button));
          }}
        >
          <NumericText>{value}</NumericText>
        </button>
        {anchor && sources.data ? (
          <GroupCardMemberList
            key={scope}
            conversation={conversation}
            ownerUid={ownerUid}
            kind="addedFriends"
            includedUids={new Set(sources.data.addedUids)}
            notice={sources.partialNotice}
            anchor={anchor}
            onClose={() => setAnchor(null)}
            onOpenMember={onOpenMember}
          />
        ) : null}
      </ContactRow>
    </>
  );
}

function GroupCardDescription({ text }: { text: string }) {
  const content = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const element = content.current;
    if (!element) return;
    const measure = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
      setOverflow(element.scrollHeight > lineHeight * 3 + 1);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [text]);
  return (
    <div className="weq-group-description">
      <p ref={content} className={expanded ? undefined : 'is-clamped'}>
        {text}
      </p>
      {overflow ? (
        <button
          type="button"
          className="weq-group-text-action"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '收起' : '展开'}
        </button>
      ) : null}
    </div>
  );
}
