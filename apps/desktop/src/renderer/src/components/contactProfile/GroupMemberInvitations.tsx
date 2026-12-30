import { formatSources, PARTIAL_INVITATIONS_NOTICE, formatJoinTime } from './invitationFormat';
import { GroupInvitationScanBar } from './GroupInvitationScanBar';
import { InvitationPersonLink, InvitationMessageTime, InvitationTimes } from './InvitationEvidence';
import { readMemberHistory } from './memberHistoryRead';
import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { UserPlus, UsersRound, X } from 'lucide-react';
import { contactCardFieldHint } from '@weq/service/contact-card';
import type { GroupMemberInvitationRelation } from '@weq/service';
import type { QQWriteBinding } from '../../hooks/useQQWriteSession';
import {
  groupInvitationRefetchInterval,
  readGroupInvitationScan,
  type GroupInvitationScanMeta,
} from '../../lib/groupInvitationScan';
import { PROFILE_QUERY_OPTIONS } from '../../lib/profileQuery';
import { useGroupReadScope } from '../../hooks/useGroupProfile';
import { client } from '../../trpc/client';
import { AsyncFieldStatusIcon } from '../AsyncFieldStatusIcon';
import { Modal } from '../Dialog';
import { EmptyState } from '../EmptyState';
import { NumericText } from '../NumericText';
import { SegmentedControl } from '../SegmentedControl';
import { ContactRow } from './ContactRow';
import '../../styles/group-invitations.css';

/**
 * 成员资料卡 / 完整资料页「群内资料」中的双向邀请关系行：
 * 摘要展示「由谁邀请入群」与「邀请过谁」，点击打开详细时间线浮窗。
 */
export function GroupMemberInvitationsRow({
  groupCode,
  groupName,
  uid,
  memberName,
  onNavigate,
  joinTime,
}: {
  groupCode: string;
  groupName?: string;
  uid: string;
  memberName: string;
  onNavigate?: () => void;
  joinTime?: number;
}) {
  const { active, binding, key } = useGroupReadScope();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const valid = /^[1-9]\d{0,14}$/.test(groupCode) && /^u_[A-Za-z0-9_-]+$/.test(uid);
  const query = useQuery({
    ...PROFILE_QUERY_OPTIONS,
    staleTime: 0,
    refetchOnMount: 'always',
    queryKey: ['group-member-invitations', key, groupCode, uid, joinTime ?? 0],
    queryFn: ({ signal }) =>
      readMemberHistory(binding!, signal, (readWindow) =>
        client.account.getGroupMemberInvitations.query(
          { ...binding!, groupCode, uid, readWindow },
          { signal },
        ),
      ),
    enabled: active && valid && Boolean(binding),
    refetchInterval: (value) => groupInvitationRefetchInterval(value),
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
  const scan = readGroupInvitationScan(data);
  const scanIncomplete = Boolean(scan && !scan.complete);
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
    data.invitedCount > 0
      ? `邀请过 ${data.invitedCount} 人`
      : data.grayTipsPartial || scanIncomplete
        ? '已查范围内未见邀请'
        : '未查到邀请他人';

  return (
    <>
      <ContactRow
        label="邀请关系"
        hint={contactCardFieldHint('groupInvitations')}
        onActivate={(button) => {
          if (!anchor) void query.refetch({ cancelRefetch: false });
          setAnchor((prev) => (prev === button ? null : button));
        }}
        activateTitle="查看双向邀请与入群记录"
      >
        <span className="weq-group-invite-summary">
          {data.grayTipsPartial ? <span>只查到部分记录</span> : null}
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
          {scanIncomplete ? (
            <span className="weq-group-card-diff-hint">
              {scan?.taskStatus === 'running' ? '（历史扫描中）' : '（点击补全历史）'}
            </span>
          ) : null}
        </span>
      </ContactRow>
      {anchor ? (
        <GroupMemberInvitationsDialog
          key={`${key}:${groupCode}`}
          data={data}
          scan={scan}
          binding={binding}
          active={active}
          autoStart={!query.isFetching}
          onRefresh={() => query.refetch()}
          groupName={groupName}
          memberName={memberName}
          onNavigate={onNavigate}
          anchor={anchor}
          onClose={() => setAnchor(null)}
        />
      ) : null}
    </>
  );
}

export function GroupMemberInvitationsDialog({
  data,
  scan,
  binding = null,
  active = true,
  autoStart = true,
  onRefresh,
  groupName,
  memberName,
  onNavigate,
  anchor,
  onClose,
}: {
  data: GroupMemberInvitationRelation;
  scan?: GroupInvitationScanMeta;
  binding?: QQWriteBinding | null;
  active?: boolean;
  autoStart?: boolean;
  onRefresh?: () => unknown;
  groupName?: string;
  memberName: string;
  onNavigate?: () => void;
  anchor: HTMLElement;
  onClose: () => void;
}) {
  const titleId = useId();
  const locate = () => {
    onClose();
    onNavigate?.();
  };
  const [tab, setTab] = useState<'incoming' | 'outgoing'>(
    data.joinHistory.length === 0 && data.invitedMembers.length > 0 ? 'outgoing' : 'incoming',
  );
  const scanIncomplete = Boolean(scan && !scan.complete);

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

      <GroupInvitationScanBar
        binding={binding}
        groupCode={data.groupCode}
        groupName={groupName}
        scan={scan}
        active={active}
        autoStart={autoStart}
        onRefresh={() => onRefresh?.()}
        onBackground={onClose}
      />

      {data.grayTipsPartial ? (
        <p className="weq-invitations-notice" role="status">
          {PARTIAL_INVITATIONS_NOTICE}
        </p>
      ) : null}

      {tab === 'incoming' ? (
        <div className="weq-invitations-body" role="tabpanel" aria-label="入群来源">
          {data.currentJoinConflict ? (
            <p className="weq-invitations-notice" role="status">
              本次入群附近的记录互相冲突，无法确认来源。下方保留各条记录。
            </p>
          ) : null}
          {data.missingCurrentJoinRecord && !data.grayTipsPartial && !scanIncomplete ? (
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
              title={
                data.grayTipsPartial || scanIncomplete
                  ? '已查范围内没有入群记录'
                  : '暂无本地入群记录'
              }
              body={
                scanIncomplete
                  ? '历史记录尚未扫描完成。'
                  : '缺少对应的本地入群灰条或审核通知，无法确认邀请人。'
              }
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
                    <InvitationMessageTime
                      record={record}
                      groupCode={data.groupCode}
                      groupName={groupName}
                      onNavigate={locate}
                    />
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
              title={
                data.grayTipsPartial || scanIncomplete
                  ? '已查范围内没有邀请记录'
                  : '暂无本地邀请记录'
              }
              body={
                data.grayTipsPartial || scanIncomplete
                  ? undefined
                  : '本地入群灰条与实时记录中未查到该成员邀请他人入群。'
              }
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
                  <div className="weq-invitation-time">
                    <InvitationTimes
                      item={item}
                      groupCode={data.groupCode}
                      groupName={groupName}
                      onNavigate={locate}
                    />
                  </div>
                </div>
                <div className="weq-invitation-meta">
                  {item.member.uin ? (
                    <span className="weq-invitation-meta-pair">
                      <span className="weq-invitation-meta-label">QQ</span>
                      <NumericText>{item.member.uin}</NumericText>
                    </span>
                  ) : null}
                  {!item.member.inGroup ? (
                    <span className="weq-invitation-tag">
                      {item.member.membership === 'unknown' ? '名册未确认' : '已退群'}
                    </span>
                  ) : null}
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
