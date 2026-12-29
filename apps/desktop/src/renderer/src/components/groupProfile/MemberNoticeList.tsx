import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import {
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useGroupMemberNotices } from '../../hooks/useGroupMemberNotices';
import {
  accountBinding,
  accountNotificationsReady,
  accountReadFailed,
  currentAccountScope,
  retryAccountRead,
  subscribeAccountRecords,
} from '../../lib/clientPreferences';
import { RelationshipDirectoryContext } from '../../lib/contactRelationship';
import { PROFILE_QUERY_OPTIONS } from '../../lib/profileQuery';
import { client } from '../../trpc/client';
import { Modal } from '../Dialog';
import { SegmentedControl } from '../SegmentedControl';
import { MemberNoticeChoice, MemberNoticeHelp, type NoticeMember } from './MemberNoticeButton';
import { currentNoticeMembers, validNoticeMember } from '../../../../shared/member_notice_identity';

const PAGE_SIZE = 40;
const tabs = [
  { value: 'all', label: '全部' },
  { value: 'focus', label: '特别关注' },
  { value: 'shield', label: '已屏蔽' },
  { value: 'qqMarked', label: 'QQ 标记' },
] as const;
type Tab = (typeof tabs)[number]['value'];

export function MemberNoticeList({
  groupCode,
  anchor,
  onClose,
}: {
  groupCode: string;
  anchor: HTMLElement;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<Tab>('all');
  const [page, setPage] = useState(0);
  const [keyword, setKeyword] = useState('');
  const [needle, setNeedle] = useState('');
  const [openedScope] = useState(currentAccountScope);
  const scope = useSyncExternalStore(subscribeAccountRecords, currentAccountScope);
  const ready = useSyncExternalStore(subscribeAccountRecords, accountNotificationsReady);
  const readFailed = useSyncExternalStore(subscribeAccountRecords, accountReadFailed);
  const directory = useContext(RelationshipDirectoryContext);
  const binding = accountBinding();
  const notices = useGroupMemberNotices(groupCode);
  const titleId = useId();
  const list = useRef<HTMLUListElement>(null);
  // 直接由保存的 UID 分页，成员资料缺失或已退群也能解除原有选择。
  const local = tab === 'focus' || tab === 'shield';
  const saved = useMemo(() => {
    if (!local) return [];
    const uids: string[] = [];
    for (const [uid, value] of notices) if (value === tab) uids.push(uid);
    return uids;
  }, [notices, tab, local]);
  const offset = page * PAGE_SIZE;
  const uids = saved.slice(offset, offset + PAGE_SIZE);
  const waiting = !local && needle !== keyword.trim();
  const enabled = Boolean(binding && openedScope === scope && ready);
  const query = useQuery({
    ...PROFILE_QUERY_OPTIONS,
    staleTime: 0,
    cacheTime: 0,
    refetchOnMount: 'always',
    queryKey: ['group-member-notices', scope, groupCode, tab, page, local ? uids : needle],
    enabled: enabled && !waiting && (!local || uids.length > 0),
    queryFn: async () => {
      if (local) {
        const members = await client.account.getGroupMembersByUids.query({
          ...binding!,
          groupCode,
          uids,
        });
        const byUid = currentNoticeMembers(groupCode, members);
        return {
          rows: uids.map((uid) => {
            const current = byUid.get(uid);
            if (current) return current;
            // 单条退群或号码缺失的原记录可帮助辨认旧设置，多条冲突时只显示 UID。
            const old = members.filter(
              (row) =>
                row.uid === uid && (row.groupCode === undefined || row.groupCode === groupCode),
            );
            return old.length === 1 ? old[0]! : { uid };
          }) as NoticeMember[],
          total: saved.length,
        };
      }
      const roster = await client.account.groupMemberRoster.query({
        ...binding!,
        groupCode,
        keyword: needle,
        noticeView: tab,
        limit: PAGE_SIZE,
        offset,
      });
      return {
        rows: roster.members.map(({ member, displayName }) => ({
          ...member,
          nick: displayName || member.nick,
        })),
        total: roster.total,
      };
    },
  });
  const total = local ? saved.length : (query.data?.total ?? 0);
  const last = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
  useEffect(() => {
    if (needle === keyword.trim()) return;
    const timer = setTimeout(() => {
      setNeedle(keyword.trim());
      setPage(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [keyword, needle]);
  useEffect(() => {
    if ((local || query.data) && page > last) setPage(last);
  }, [page, last, local, query.data]);
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [tab, page, needle]);
  useEffect(() => {
    if (scope !== openedScope) onClose();
  }, [scope, openedScope, onClose]);
  useEffect(
    () => () => {
      if (anchor.isConnected) anchor.focus({ preventScroll: true });
    },
    [anchor],
  );

  const loading = waiting || query.isFetching;
  const rows: NoticeMember[] =
    !enabled || loading
      ? []
      : ((!query.isError ? query.data?.rows : undefined) ??
        (local ? uids.map((uid) => ({ uid })) : []));
  return (
    <Modal
      presentation="popover"
      anchor={anchor}
      anchorPlacement="side"
      labelledBy={titleId}
      title="特别关注与屏蔽"
      className="weq-member-notice-popover weq-member-notice-list"
      onClose={onClose}
    >
      <header className="weq-group-member-list-header">
        <h3 id={titleId}>特别关注与屏蔽</h3>
        <button
          type="button"
          className="weq-group-member-list-close"
          aria-label="关闭成员提醒设置"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </header>
      <SegmentedControl
        label="筛选本群成员"
        value={tab}
        options={tabs}
        onChange={(next) => {
          setTab(next);
          setPage(0);
          setKeyword('');
          setNeedle('');
        }}
      />
      {!local ? (
        <input
          className="weq-group-member-list-search"
          type="search"
          maxLength={512}
          aria-label="搜索本群成员"
          placeholder="搜索昵称、群名片或 QQ 号"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
      ) : null}
      {tab === 'qqMarked' ? (
        <p className="weq-member-notice-help">
          QQ 资料中的关注标记可能来自好友特别关心。仅供参考，未自动开启本群提醒。
        </p>
      ) : null}
      {query.isError ? (
        <div role="alert">
          成员资料读取失败。
          <button type="button" className="weq-set-btn" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      ) : null}
      {readFailed ? (
        <div role="alert">
          成员提醒设置读取失败。
          <button type="button" className="weq-set-btn" onClick={retryAccountRead}>
            重试
          </button>
        </div>
      ) : !enabled || loading ? (
        <p role="status">正在读取…</p>
      ) : null}
      {enabled && !loading && !query.isError && rows.length === 0 ? (
        <p role="status">
          {tab === 'focus'
            ? '本群还没有特别关注的成员'
            : tab === 'shield'
              ? '本群还没有屏蔽的成员'
              : tab === 'qqMarked'
                ? '未读到 QQ 关注标记'
                : '没有匹配的群成员'}
        </p>
      ) : null}
      <ul className="weq-member-notice-rows" aria-label="成员提醒设置" ref={list}>
        {rows.map((member) => {
          const mode = notices.get(member.uid);
          const self =
            directory?.selfUid === member.uid || member.uin === binding?.expectedAccountUin;
          const missing = !validNoticeMember(groupCode, member);
          return (
            <li key={member.uid}>
              <div className="weq-member-notice-identity" data-privacy-sensitive="">
                <strong>{member.card?.trim() || member.nick?.trim() || member.uid}</strong>
                <small>
                  {missing ? '无当前成员资料' : member.uin}
                  {member.specialConcerned === 2 ? ' · QQ 关注标记' : ''}
                </small>
              </div>
              {!self || mode ? (
                <MemberNoticeChoice
                  scope={scope}
                  groupCode={groupCode}
                  member={member}
                  ready={enabled}
                  mode={mode}
                  restoreOnly={self || missing}
                />
              ) : (
                <small>我</small>
              )}
            </li>
          );
        })}
      </ul>
      {page > 0 || last > 0 ? (
        <div className="weq-member-notice-pager">
          <button
            type="button"
            className="weq-set-btn"
            disabled={!page}
            onClick={() => setPage(page - 1)}
          >
            上一页
          </button>
          <span>
            {page + 1} / {last + 1} 页 · 共 {total} 人
          </span>
          <button
            type="button"
            className="weq-set-btn"
            disabled={page >= last}
            onClick={() => setPage(page + 1)}
          >
            下一页
          </button>
        </div>
      ) : null}
      <MemberNoticeHelp />
    </Modal>
  );
}
