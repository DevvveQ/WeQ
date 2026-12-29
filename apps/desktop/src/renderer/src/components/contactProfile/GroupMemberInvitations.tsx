import { formatUnixTime } from '@weq/time';
import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { UserPlus, UsersRound, X } from 'lucide-react';
import { contactCardFieldHint } from '@weq/service/contact-card';
import type {
  GroupInvitationPerson,
  GroupJoinRecordSource,
  GroupMemberInvitationRelation,
} from '@weq/service';
import { Avatar } from '../../im-template/template/primitives';
import { avatarFromUin } from '../../lib/avatarResolver';
import { PROFILE_QUERY_OPTIONS } from '../../lib/profileQuery';
import { useGroupReadScope } from '../../hooks/useGroupProfile';
import { client } from '../../trpc/client';
import { AsyncFieldStatusIcon } from '../AsyncFieldStatusIcon';
import { Modal } from '../Dialog';
import { EmptyState } from '../EmptyState';
import { NumericText } from '../NumericText';
import { ProfileAvatar } from '../ProfileAvatar';
import { SegmentedControl } from '../SegmentedControl';
import { ContactRow } from './ContactRow';
import '../../styles/group-invitations.css';

const SOURCE_LABELS: Record<GroupJoinRecordSource, string> = {
  grayTipXml: '入群灰条',
  grayTipGroup: '群系统提示',
  groupNotify: '群通知',
  liveJoin: '实时记录',
};

function formatJoinTime(seconds: number): string {
  return seconds > 1 ? formatUnixTime(seconds, 'minute') : '时间未知';
}

function formatSources(sources: readonly GroupJoinRecordSource[]): string {
  return sources.map((source) => SOURCE_LABELS[source]).join(' / ');
}

function InvitationPersonLink({
  person,
  groupCode,
  groupName,
  showAvatar = false,
}: {
  person: GroupInvitationPerson;
  groupCode: string;
  groupName?: string;
  showAvatar?: boolean;
}) {
  const avatarUrl = person.uin ? avatarFromUin(person.uin) : undefined;
  const identity = person.uid || person.uin;
  if (!identity) {
    return <span className="weq-invitation-person-name">{person.displayName}</span>;
  }
  return (
    <ProfileAvatar
      className="weq-invitation-person-btn"
      target={{
        identity,
        uin: person.uin || undefined,
        name: person.displayName,
        avatarUrl,
        group: { code: groupCode, name: groupName || groupCode },
      }}
    >
      {showAvatar ? (
        <Avatar name={person.displayName} avatarUrl={avatarUrl} seed={person.uin || identity} />
      ) : null}
      <span className="weq-invitation-person-name">{person.displayName}</span>
    </ProfileAvatar>
  );
}

/**
 * 成员资料卡 / 完整资料页「群内资料」中的双向邀请关系行：
 * 摘要展示「由谁邀请入群」与「邀请过谁」，点击打开详细时间线浮窗。
 */
export function GroupMemberInvitationsRow({
  groupCode,
  groupName,
  uid,
  memberName,
  joinTime,
}: {
  groupCode: string;
  groupName?: string;
  uid: string;
  memberName: string;
  joinTime?: number;
}) {
  const { active, binding, key } = useGroupReadScope();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const valid = /^[1-9]\d{0,14}$/.test(groupCode) && /^u_[A-Za-z0-9_-]+$/.test(uid);
  const query = useQuery({
    ...PROFILE_QUERY_OPTIONS,
    queryKey: ['group-member-invitations', key, groupCode, uid, joinTime ?? 0],
    queryFn: () =>
      client.account.getGroupMemberInvitations.query({
        ...binding!,
        groupCode,
        uid,
      }),
    enabled: active && valid && Boolean(binding),
  });

  if (!valid) return null;
  if (query.error) {
    return (
      <ContactRow label="邀请关系" hint={contactCardFieldHint('groupInvitations')}>
        <AsyncFieldStatusIcon
          status="error"
          label="邀请关系"
          error="邀请关系读取失败"
          retrying={query.isFetching}
          onRetry={() => void query.refetch()}
        />
      </ContactRow>
    );
  }
  if (!query.data) {
    return query.isFetching ? (
      <ContactRow label="邀请关系" hint={contactCardFieldHint('groupInvitations')}>
        <AsyncFieldStatusIcon status="loading" label="邀请关系" />
      </ContactRow>
    ) : null;
  }

  const data = query.data;
  const incomingSummary =
    data.currentJoinStatus === 'invited'
      ? data.currentJoin?.inviter
        ? `由 ${data.currentJoin.inviter.displayName} 邀请`
        : '受邀入群（邀请人未知）'
      : data.currentJoinStatus === 'approved'
        ? data.currentJoin?.approver
          ? `申请获批（审核：${data.currentJoin.approver.displayName}）`
          : '申请获批'
        : '入群来源未知';
  const outgoingSummary =
    data.invitedCount > 0 ? `邀请过 ${data.invitedCount} 人` : '未查到邀请他人';

  return (
    <>
      <ContactRow
        label="邀请关系"
        hint={contactCardFieldHint('groupInvitations')}
        onActivate={(button) => setAnchor((prev) => (prev === button ? null : button))}
        activateTitle="查看双向邀请与入群记录"
      >
        <span className="weq-group-invite-summary">
          <span>{incomingSummary}</span>
          {data.joinHistory.length > 1 ? (
            <span className="weq-group-card-diff-hint">
              <NumericText>{`（${data.joinHistory.length} 次入群）`}</NumericText>
            </span>
          ) : null}
          <span className="weq-group-invite-summary-sep" aria-hidden>
            ·
          </span>
          <span>
            <NumericText>{outgoingSummary}</NumericText>
          </span>
        </span>
      </ContactRow>
      {anchor ? (
        <GroupMemberInvitationsDialog
          data={data}
          groupName={groupName}
          memberName={memberName}
          anchor={anchor}
          onClose={() => setAnchor(null)}
        />
      ) : null}
    </>
  );
}

export function GroupMemberInvitationsDialog({
  data,
  groupName,
  memberName,
  anchor,
  onClose,
}: {
  data: GroupMemberInvitationRelation;
  groupName?: string;
  memberName: string;
  anchor: HTMLElement;
  onClose: () => void;
}) {
  const titleId = useId();
  const [tab, setTab] = useState<'incoming' | 'outgoing'>(
    data.joinHistory.length === 0 && data.invitedMembers.length > 0 ? 'outgoing' : 'incoming',
  );

  return (
    <Modal
      presentation="popover"
      anchor={anchor}
      anchorPlacement="side"
      labelledBy={titleId}
      title="成员邀请关系"
      className="weq-invitations-dialog"
      onClose={onClose}
    >
      <header className="weq-invitations-header">
        <div className="weq-invitations-title">
          <h3 id={titleId}>邀请关系 · {memberName}</h3>
          <p className="weq-invitations-subtitle">
            {groupName ? `${groupName}（${data.groupCode}）` : data.groupCode}
          </p>
        </div>
        <button
          type="button"
          className="weq-invitations-close"
          aria-label="关闭邀请关系"
          title="关闭邀请关系"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </header>

      <SegmentedControl
        label="邀请关系视角"
        value={tab}
        onChange={(next) => setTab(next === 'outgoing' ? 'outgoing' : 'incoming')}
        options={[
          {
            value: 'incoming',
            label: `入群来源（${data.joinHistory.length}）`,
          },
          {
            value: 'outgoing',
            label: `TA 邀请过（${data.invitedCount}）`,
          },
        ]}
      />

      {tab === 'incoming' ? (
        <div className="weq-invitations-body" role="tabpanel" aria-label="入群来源">
          {data.missingCurrentJoinRecord ? (
            <p className="weq-invitations-notice" role="status">
              本次入群（<NumericText>{formatJoinTime(data.target.joinTime)}</NumericText>
              ）缺少本地入群灰条或通知记录，来源标记为未知。
            </p>
          ) : null}
          {!data.grayTipTableAvailable ? (
            <p className="weq-invitations-notice" role="status">
              当前数据源不包含群消息表，仅基于本地群通知与实时记录核对。
            </p>
          ) : null}
          {data.joinHistory.length === 0 ? (
            <EmptyState
              compact
              icon={<UserPlus />}
              title="暂无本地入群记录"
              body="缺少对应的本地入群灰条或审核通知，无法确认邀请人。"
            />
          ) : (
            data.joinHistory.map((record) => (
              <article key={record.id} className="weq-invitation-card">
                <div className="weq-invitation-card-head">
                  <span
                    className={`weq-invitation-tag${record.method === 'invite' ? ' is-invite' : ''}`}
                  >
                    {record.method === 'invite'
                      ? '受邀入群'
                      : record.method === 'approve'
                        ? '申请获批'
                        : '来源未知'}
                  </span>
                  <span className="weq-invitation-time">
                    {record.isCurrentJoin ? '本次入群 · ' : '历史入群 · '}
                    <NumericText>{formatJoinTime(record.joinedAt)}</NumericText>
                  </span>
                </div>
                <div className="weq-invitation-meta">
                  <span className="weq-invitation-meta-pair">
                    <span className="weq-invitation-meta-label">邀请人</span>
                    {record.inviter ? (
                      <InvitationPersonLink
                        person={record.inviter}
                        groupCode={data.groupCode}
                        groupName={groupName}
                      />
                    ) : (
                      <span>{record.method === 'invite' ? '未知' : '无'}</span>
                    )}
                  </span>
                  {record.approver ? (
                    <span className="weq-invitation-meta-pair">
                      <span className="weq-invitation-meta-label">审核人</span>
                      <InvitationPersonLink
                        person={record.approver}
                        groupCode={data.groupCode}
                        groupName={groupName}
                      />
                    </span>
                  ) : null}
                  <span className="weq-invitation-meta-pair">
                    <span className="weq-invitation-meta-label">依据</span>
                    <span>{formatSources(record.sources)}</span>
                  </span>
                </div>
              </article>
            ))
          )}
        </div>
      ) : (
        <div className="weq-invitations-body" role="tabpanel" aria-label="TA 邀请过的成员">
          {data.invitedMembers.length === 0 ? (
            <EmptyState
              compact
              icon={<UsersRound />}
              title="暂无本地邀请记录"
              body="本地入群灰条与实时记录中未查到该成员邀请他人入群。"
            />
          ) : (
            data.invitedMembers.map((item) => (
              <article
                key={item.member.uid || item.member.uin || item.member.displayName}
                className="weq-invitation-card"
              >
                <div className="weq-invitation-card-head">
                  <InvitationPersonLink
                    person={item.member}
                    groupCode={data.groupCode}
                    groupName={groupName}
                    showAvatar
                  />
                  <span className="weq-invitation-time">
                    <NumericText>{formatJoinTime(item.latestJoinedAt)}</NumericText>
                  </span>
                </div>
                <div className="weq-invitation-meta">
                  {item.member.uin ? (
                    <span className="weq-invitation-meta-pair">
                      <span className="weq-invitation-meta-label">QQ</span>
                      <NumericText>{item.member.uin}</NumericText>
                    </span>
                  ) : null}
                  {!item.member.inGroup ? <span className="weq-invitation-tag">已退群</span> : null}
                  {item.inviteCount > 1 ? (
                    <span className="weq-invitation-tag is-invite">
                      <NumericText>{`共邀请 ${item.inviteCount} 次`}</NumericText>
                    </span>
                  ) : null}
                  {item.approver ? (
                    <span className="weq-invitation-meta-pair">
                      <span className="weq-invitation-meta-label">审核人</span>
                      <InvitationPersonLink
                        person={item.approver}
                        groupCode={data.groupCode}
                        groupName={groupName}
                      />
                    </span>
                  ) : null}
                </div>
              </article>
            ))
          )}
        </div>
      )}
    </Modal>
  );
}
