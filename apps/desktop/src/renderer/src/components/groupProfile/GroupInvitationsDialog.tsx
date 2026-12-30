import { formatSources, PARTIAL_INVITATIONS_NOTICE } from '../contactProfile/invitationFormat';
import { GroupInvitationScanBar } from '../contactProfile/GroupInvitationScanBar';
import {
  InvitationPersonLink,
  InvitationMessageTime,
  InvitationTimes,
} from '../contactProfile/InvitationEvidence';
import { readMemberHistory } from '../contactProfile/memberHistoryRead';
import { useId, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { SearchX, UserPlus, UsersRound, X } from 'lucide-react';
import type { GroupInvitationPerson, GroupJoinRecordMethod } from '@weq/service';
import {
  groupInvitationRefetchInterval,
  readGroupInvitationScan,
} from '../../lib/groupInvitationScan';
import { PROFILE_QUERY_OPTIONS } from '../../lib/profileQuery';
import { useGroupReadScope } from '../../hooks/useGroupProfile';
import { client } from '../../trpc/client';
import { AsyncFieldStatusIcon } from '../AsyncFieldStatusIcon';
import { Modal } from '../Dialog';
import { EmptyState } from '../EmptyState';
import { NumericText } from '../NumericText';
import { SegmentedControl } from '../SegmentedControl';
import '../../styles/group-invitations.css';

function personMatchesKeyword(person: GroupInvitationPerson | null, needle: string): boolean {
  if (!person) return false;
  return [person.displayName, person.card, person.remark, person.nick, person.uin, person.uid]
    .filter(Boolean)
    .some((field) => field!.toLowerCase().includes(needle));
}

/**
 * 群级双向入群与邀请关系总览浮窗（群管理与群资料页共用）。
 * 支持按邀请人查看「谁邀请过谁」以及按入群时间查看「由谁邀请 / 由谁审核 / 缺记录未知」。
 */
export function GroupInvitationsDialog({
  groupCode,
  groupName,
  anchor,
  onClose,
}: {
  groupCode: string;
  groupName?: string;
  anchor: HTMLElement | null;
  onClose: () => void;
}) {
  const titleId = useId();
  const { active, binding, key } = useGroupReadScope();
  const [tab, setTab] = useState<'inviters' | 'records'>('inviters');
  const [methodFilter, setMethodFilter] = useState<'all' | GroupJoinRecordMethod>('all');
  const [keyword, setKeyword] = useState('');

  const query = useQuery({
    ...PROFILE_QUERY_OPTIONS,
    // 关闭前台窗口后任务可能已暂停，重开先读索引和最新任务状态。
    staleTime: 0,
    refetchOnMount: 'always',
    queryKey: ['group-invitation-overview', key, groupCode],
    queryFn: ({ signal }) =>
      readMemberHistory(binding!, signal, (readWindow) =>
        client.account.getGroupInvitationOverview.query(
          { ...binding!, groupCode, readWindow },
          { signal },
        ),
      ),
    enabled: active && Boolean(binding) && /^[1-9]\d{0,14}$/.test(groupCode),
    refetchInterval: (value) => groupInvitationRefetchInterval(value),
  });

  const needle = keyword.trim().toLowerCase();
  const data = query.data;
  const scan = readGroupInvitationScan(data);
  const partial = data?.grayTipsPartial || (scan && !scan.complete);

  const filteredInviters = useMemo(() => {
    if (!data) return [];
    if (!needle) return data.inviters;
    return data.inviters.filter(
      (entry) =>
        personMatchesKeyword(entry.inviter, needle) ||
        entry.invitees.some((invitee) => personMatchesKeyword(invitee.member, needle)),
    );
  }, [data, needle]);

  const filteredRecords = useMemo(() => {
    if (!data) return [];
    return data.records.filter((record) => {
      if (methodFilter !== 'all' && record.method !== methodFilter) return false;
      if (!needle) return true;
      return (
        personMatchesKeyword(record.member, needle) ||
        personMatchesKeyword(record.inviter, needle) ||
        personMatchesKeyword(record.approver, needle)
      );
    });
  }, [data, methodFilter, needle]);

  return (
    <Modal
      presentation={anchor ? 'popover' : 'modal'}
      anchor={anchor ?? undefined}
      anchorPlacement="side"
      labelledBy={titleId}
      title="入群邀请关系"
      className="weq-invitations-dialog"
      onClose={onClose}
    >
      <header className="weq-invitations-header">
        <div className="weq-invitations-title">
          <h3 id={titleId}>入群邀请关系</h3>
          <p className="weq-invitations-subtitle">
            {groupName ? `${groupName}（${groupCode}）` : groupCode}
          </p>
        </div>
        <AsyncFieldStatusIcon
          status={query.error ? 'error' : query.isFetching ? 'loading' : 'idle'}
          label="入群邀请关系"
          error={query.error ? '读取入群邀请记录失败' : undefined}
          retrying={query.isFetching}
          onRetry={() => void query.refetch()}
        />
        <button
          type="button"
          className="weq-invitations-close"
          aria-label="关闭入群邀请关系"
          title="关闭入群邀请关系"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </header>

      <div className="weq-invitations-toolbar">
        <SegmentedControl
          label="群邀请关系视图"
          value={tab}
          onChange={(next) => setTab(next === 'records' ? 'records' : 'inviters')}
          options={[
            {
              value: 'inviters',
              label: `按邀请人（${data?.stats.uniqueInviters ?? 0}）`,
            },
            {
              value: 'records',
              label: `全部入群记录（${data?.stats.totalJoinRecords ?? 0}）`,
            },
          ]}
        />
        <input
          type="search"
          className="weq-invitations-search"
          aria-label="搜索成员、邀请人或审核人"
          placeholder="搜索成员、邀请人、审核人或 QQ 号"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        {tab === 'records' ? (
          <div className="weq-invitations-filters" role="group" aria-label="入群方式筛选">
            {(
              [
                ['all', `全部 ${data?.stats.totalJoinRecords ?? 0}`],
                ['invite', `受邀 ${data?.stats.inviteRecords ?? 0}`],
                ['approve', `申请获批 ${data?.stats.approvedRecords ?? 0}`],
                ['unknown', `来源未知 ${data?.stats.unknownRecords ?? 0}`],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className="weq-invitations-filter-chip"
                aria-pressed={methodFilter === value}
                onClick={() => setMethodFilter(value)}
              >
                <NumericText>{label}</NumericText>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <GroupInvitationScanBar
        key={`${key}:${groupCode}`}
        binding={binding}
        groupCode={groupCode}
        groupName={groupName}
        scan={scan}
        active={active}
        autoStart={!query.isFetching}
        onRefresh={() => query.refetch()}
        onBackground={onClose}
      />

      {data &&
      (!data.grayTipTableAvailable ||
        data.grayTipsPartial ||
        ((!scan || scan.complete) && data.stats.activeMembersWithoutRecord > 0)) ? (
        <p className="weq-invitations-notice" role="status">
          {!data.grayTipTableAvailable ? '当前数据源不含群消息表，仅显示群通知与实时记录。' : null}
          {data.grayTipsPartial ? PARTIAL_INVITATIONS_NOTICE : null}
          {!data.grayTipsPartial &&
          (!scan || scan.complete) &&
          data.stats.activeMembersWithoutRecord > 0 ? (
            <NumericText>
              {`${data.grayTipTableAvailable ? '' : ' '}另有 ${data.stats.activeMembersWithoutRecord} 位当前成员缺少本地入群记录，保留为来源未知。`}
            </NumericText>
          ) : null}
        </p>
      ) : null}

      <div className="weq-invitations-body">
        {query.isFetching && !data ? (
          <p className="weq-invitations-notice" role="status">
            正在整理本地入群与邀请记录…
          </p>
        ) : tab === 'inviters' ? (
          filteredInviters.length === 0 ? (
            <EmptyState
              compact
              icon={needle ? <SearchX /> : <UsersRound />}
              title={
                needle
                  ? '没有匹配的邀请关系'
                  : partial
                    ? '已查范围内没有邀请记录'
                    : '暂无本地邀请记录'
              }
              body={
                needle
                  ? '尝试更换姓名或 QQ 号关键词。'
                  : '仅在本地存在明确的入群邀请灰条或实时邀请记录时显示邀请人。'
              }
            />
          ) : (
            filteredInviters.map((entry) => (
              <article
                key={entry.inviter.uid || entry.inviter.uin || entry.inviter.displayName}
                className="weq-invitation-card"
              >
                <div className="weq-invitation-card-head">
                  <InvitationPersonLink
                    person={entry.inviter}
                    groupCode={groupCode}
                    groupName={groupName}
                    showAvatar
                  />
                  <span className="weq-invitation-tag is-invite">
                    <NumericText>
                      {entry.invitedEventCount > entry.invitedCount
                        ? `邀请 ${entry.invitedCount} 人（${entry.invitedEventCount} 次）`
                        : `邀请 ${entry.invitedCount} 人`}
                    </NumericText>
                  </span>
                </div>
                <div className="weq-invitation-sublist">
                  {entry.invitees.map((invitee) => (
                    <div
                      key={invitee.member.uid || invitee.member.uin || invitee.member.displayName}
                      className="weq-invitation-subrow"
                    >
                      <span className="weq-invitation-meta-pair">
                        <InvitationPersonLink
                          person={invitee.member}
                          groupCode={groupCode}
                          groupName={groupName}
                        />
                        {!invitee.member.inGroup ? (
                          <span className="weq-invitation-tag">
                            {invitee.member.membership === 'unknown' ? '名册未确认' : '已退群'}
                          </span>
                        ) : null}
                        {invitee.inviteCount > 1 ? (
                          <span className="weq-invitation-tag">
                            <NumericText>{`${invitee.inviteCount} 次`}</NumericText>
                          </span>
                        ) : null}
                        {invitee.approver ? (
                          <span className="weq-invitation-meta-label">
                            审核：{invitee.approver.displayName}
                          </span>
                        ) : null}
                      </span>
                      <div className="weq-invitation-time">
                        <InvitationTimes
                          item={invitee}
                          groupCode={groupCode}
                          groupName={groupName}
                          onNavigate={onClose}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </article>
            ))
          )
        ) : filteredRecords.length === 0 ? (
          <EmptyState
            compact
            icon={needle ? <SearchX /> : <UserPlus />}
            title={
              needle
                ? '没有匹配的入群记录'
                : partial
                  ? '已查范围内没有入群记录'
                  : '暂无本地入群记录'
            }
          />
        ) : (
          filteredRecords.map((record) => (
            <article key={record.id} className="weq-invitation-card">
              <div className="weq-invitation-card-head">
                <InvitationPersonLink
                  person={record.member}
                  groupCode={groupCode}
                  groupName={groupName}
                  showAvatar
                />
                <span
                  className={`weq-invitation-tag${record.method === 'invite' ? ' is-invite' : ''}`}
                >
                  {record.method === 'invite'
                    ? '受邀入群'
                    : record.method === 'approve'
                      ? '申请获批'
                      : '来源未知'}
                </span>
              </div>
              <div className="weq-invitation-meta">
                {record.currentConflict ? (
                  <span className="weq-invitation-tag">本次来源有冲突</span>
                ) : null}
                {record.inviter ? (
                  <span className="weq-invitation-meta-pair">
                    <span className="weq-invitation-meta-label">邀请人</span>
                    <InvitationPersonLink
                      person={record.inviter}
                      groupCode={groupCode}
                      groupName={groupName}
                    />
                  </span>
                ) : null}
                {record.approver ? (
                  <span className="weq-invitation-meta-pair">
                    <span className="weq-invitation-meta-label">审核人</span>
                    <InvitationPersonLink
                      person={record.approver}
                      groupCode={groupCode}
                      groupName={groupName}
                    />
                  </span>
                ) : null}
                <span className="weq-invitation-meta-pair">
                  <span className="weq-invitation-meta-label">依据</span>
                  <span>{formatSources(record.sources)}</span>
                </span>
                <span className="weq-invitation-time">
                  <InvitationMessageTime
                    record={record}
                    groupCode={groupCode}
                    groupName={groupName}
                    onNavigate={onClose}
                  />
                </span>
              </div>
            </article>
          ))
        )}
      </div>
    </Modal>
  );
}
