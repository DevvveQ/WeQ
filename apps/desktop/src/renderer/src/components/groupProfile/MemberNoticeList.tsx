import { useInfiniteQuery } from '@tanstack/react-query';
import {
  BellRing,
  EyeOff,
  Info,
  RotateCcw,
  Search,
  SearchX,
  Sparkles,
  UsersRound,
  X,
} from 'lucide-react';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { groupMemberNoticeKey, type GroupMemberNotice } from '@weq/service/notification-settings';
import { displayGroupMemberName, groupMemberCollator } from '../../../../shared/group_member_order';
import { currentNoticeMembers, validNoticeMember } from '../../../../shared/member_notice_identity';
import { useGroupMemberNotices } from '../../hooks/useGroupMemberNotices';
import { Avatar, GroupMembersSkeleton } from '../../im-template/template/primitives';
import type { GroupMember } from '../../im-template/template/types';
import { avatarFromUin } from '../../lib/avatarResolver';
import {
  accountBinding,
  accountNotificationsReady,
  accountReadFailed,
  currentAccountScope,
  retryAccountRead,
  subscribeAccountRecords,
} from '../../lib/clientPreferences';
import { RelationshipDirectoryContext } from '../../lib/contactRelationship';
import {
  saveGroupMemberNotice,
  type GroupMemberNoticeChoice,
} from '../../lib/groupMemberNoticeActions';
import { PROFILE_QUERY_OPTIONS } from '../../lib/profileQuery';
import { client } from '../../trpc/client';
import { AsyncFieldStatusIcon } from '../AsyncFieldStatusIcon';
import { Modal } from '../Dialog';
import { EmptyState } from '../EmptyState';
import { NumericText } from '../NumericText';
import { SegmentedControl } from '../SegmentedControl';
import type { NoticeMember } from './MemberNoticeButton';
import '../../styles/group-quick-card.css';
import '../../styles/group-member-notices.css';

const ROSTER_PAGE_SIZE = 60;
const LOCAL_BATCH_SIZE = 200;

type PrimaryTab = 'all' | 'focus' | 'shield';
type Tab = PrimaryTab | 'qqMarked';

interface NoticeRowMember extends NoticeMember {
  groupCode?: string;
  remark?: string | null;
  displayName?: string;
  adminFlag?: number;
  joinTime?: number;
  lastSpeakTime?: number;
  muteUntil?: number;
  memberLevel?: number;
  titleDisplay?: number | null;
  customTitle?: string | null;
}

interface UndoEntry {
  uid: string;
  uin: string;
  displayName: string;
  from: GroupMemberNoticeChoice;
  to: GroupMemberNoticeChoice;
  restoreOnly: boolean;
}

function resolveMemberName(member: NoticeRowMember): string {
  return (
    member.displayName?.trim() ||
    displayGroupMemberName(member.card, member.remark, member.nick, member.uin ?? '') ||
    member.uid
  );
}

function toGroupMember(member: NoticeRowMember, ownerUid?: string): GroupMember {
  const uin = member.uin ?? '';
  const displayName = resolveMemberName(member);
  return {
    id: member.uid,
    username: member.uid,
    identityLabel: 'QQ',
    identityValue: uin,
    uin,
    nick: member.nick ?? '',
    card: member.card ?? '',
    remark: member.remark ?? undefined,
    displayName,
    avatarUrl: uin ? avatarFromUin(uin) : null,
    role: member.uid === ownerUid ? 'owner' : (member.adminFlag ?? 0) > 0 ? 'admin' : 'member',
    joinedAt:
      member.joinTime && member.joinTime > 0 ? new Date(member.joinTime * 1000).toISOString() : '',
    lastSpeakAt:
      member.lastSpeakTime && member.lastSpeakTime > 0
        ? new Date(member.lastSpeakTime * 1000).toISOString()
        : null,
    muteUntil:
      member.muteUntil && member.muteUntil > 0
        ? new Date(member.muteUntil * 1000).toISOString()
        : null,
    memberLevel: member.memberLevel ?? 0,
    levelName: member.memberLevel && member.memberLevel > 0 ? `Lv${member.memberLevel}` : null,
    memberFlag: member.memberFlag,
    titleDisplay: member.titleDisplay ?? null,
    customTitle: member.customTitle ?? null,
    specialConcerned: member.specialConcerned,
    specialShield: member.specialShield,
  };
}

function matchesLocalKeyword(member: NoticeRowMember, needle: string): boolean {
  if (!needle) return true;
  return [
    resolveMemberName(member),
    member.card,
    member.remark,
    member.nick,
    member.uin,
    member.uid,
  ].some((value) => value?.toLowerCase().includes(needle));
}

function MemberNoticeRowActions({
  scope,
  groupCode,
  member,
  displayName,
  mode,
  ready,
  restoreOnly,
  onSaved,
}: {
  scope: string;
  groupCode: string;
  member: NoticeRowMember;
  displayName: string;
  mode?: GroupMemberNotice;
  ready: boolean;
  restoreOnly?: boolean;
  onSaved?: (change: {
    member: NoticeRowMember;
    displayName: string;
    from: GroupMemberNoticeChoice;
    to: GroupMemberNoticeChoice;
    restoreOnly: boolean;
  }) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; retry?: GroupMemberNoticeChoice }>();
  const key = groupMemberNoticeKey(groupCode, member.uid);
  const disabled = !ready || !key || saving;
  useEffect(() => setError(undefined), [key, scope, mode]);
  if (restoreOnly && !mode) return <small className="weq-member-notice-muted">无可恢复设置</small>;

  const change = async (value: GroupMemberNoticeChoice) => {
    const previous: GroupMemberNoticeChoice = mode ?? 'default';
    if (disabled || value === previous || !key) return;
    setError(undefined);
    setSaving(true);
    try {
      const result = await saveGroupMemberNotice({
        scope,
        groupCode,
        uid: member.uid,
        expectedUin: member.uin ?? '',
        currentMode: mode,
        value,
        restoreOnly,
      });
      if (result.ok) {
        onSaved?.({
          member,
          displayName,
          from: previous,
          to: value,
          restoreOnly: Boolean(restoreOnly),
        });
      } else if (result.message) {
        setError({ message: result.message, retry: result.retryable ? value : undefined });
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
          className="weq-member-notice-toggle is-restore"
          aria-label={`恢复 ${displayName} 的本群默认提醒`}
          onClick={() => void change('default')}
        >
          恢复默认
        </button>
      ) : (
        <div
          className="weq-member-notice-toggles"
          role="group"
          aria-label={`${displayName} 的本群提醒`}
        >
          <button
            type="button"
            className="weq-member-notice-toggle is-focus"
            aria-pressed={mode === 'focus'}
            disabled={disabled}
            title={
              mode === 'focus'
                ? '点击取消特别关注，恢复本群默认提醒'
                : '设为特别关注，按「重点消息」提醒'
            }
            onClick={() => void change(mode === 'focus' ? 'default' : 'focus')}
          >
            <BellRing size={13} aria-hidden />
            <span>特别关注</span>
          </button>
          <button
            type="button"
            className="weq-member-notice-toggle is-shield"
            aria-pressed={mode === 'shield'}
            disabled={disabled}
            title={
              mode === 'shield'
                ? '点击取消屏蔽，恢复本群默认提醒'
                : '屏蔽此人消息，折叠发言并关闭普通提醒'
            }
            onClick={() => void change(mode === 'shield' ? 'default' : 'shield')}
          >
            <EyeOff size={13} aria-hidden />
            <span>屏蔽</span>
          </button>
        </div>
      )}
      {error ? (
        <span className="weq-member-notice-row-error" role="alert">
          {error.message}
          {error.retry ? (
            <button
              className="weq-member-notice-inline-btn"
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

export function MemberNoticeList({
  groupCode,
  anchor,
  ownerUid,
  onClose,
  onOpenMember,
}: {
  groupCode: string;
  anchor: HTMLElement;
  ownerUid?: string;
  onClose: () => void;
  onOpenMember?: (member: GroupMember, anchor: { x: number; y: number }) => void;
}) {
  const notices = useGroupMemberNotices(groupCode);
  const [tab, setTab] = useState<Tab>(() => {
    let hasFocus = false;
    let hasShield = false;
    for (const value of notices.values()) {
      if (value === 'focus') hasFocus = true;
      else if (value === 'shield') hasShield = true;
    }
    return hasFocus ? 'focus' : hasShield ? 'shield' : 'all';
  });
  const [keyword, setKeyword] = useState('');
  const [needle, setNeedle] = useState('');
  const [showHelp, setShowHelp] = useState(false);
  const [undo, setUndo] = useState<UndoEntry | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoError, setUndoError] = useState('');
  const [bulkApplying, setBulkApplying] = useState(false);
  const [bulkStatus, setBulkStatus] = useState('');
  const [openedScope] = useState(currentAccountScope);
  const scope = useSyncExternalStore(subscribeAccountRecords, currentAccountScope);
  const ready = useSyncExternalStore(subscribeAccountRecords, accountNotificationsReady);
  const readFailed = useSyncExternalStore(subscribeAccountRecords, accountReadFailed);
  const directory = useContext(RelationshipDirectoryContext);
  const binding = accountBinding();
  const titleId = useId();
  const listRef = useRef<HTMLUListElement>(null);

  const { focusUids, shieldUids } = useMemo(() => {
    const focus: string[] = [];
    const shield: string[] = [];
    for (const [uid, value] of notices) {
      if (value === 'focus') focus.push(uid);
      else if (value === 'shield') shield.push(uid);
    }
    return { focusUids: focus, shieldUids: shield };
  }, [notices]);

  const local = tab === 'focus' || tab === 'shield';
  const savedUids = tab === 'focus' ? focusUids : tab === 'shield' ? shieldUids : [];
  const waiting = !local && needle !== keyword.trim();
  const enabled = Boolean(binding && openedScope === scope && ready);
  const cacheKey = `${scope}:${groupCode}`;

  // 本地已设置名单按 UID 增量解析并保留在本次浮层生命周期内：
  // 取消或切换单个成员时不触发整页重载和闪白，重开浮层自动清空重查最新成员表。
  const [localCache, setLocalCache] = useState<{
    key: string;
    byUid: Map<string, NoticeRowMember>;
  }>(() => ({ key: cacheKey, byUid: new Map() }));
  const [localFetching, setLocalFetching] = useState(false);
  const [localError, setLocalError] = useState(false);
  const [localRetryTick, setLocalRetryTick] = useState(0);

  const activeLocalMap = useMemo(
    () => (localCache.key === cacheKey ? localCache.byUid : new Map<string, NoticeRowMember>()),
    [localCache, cacheKey],
  );
  const missingLocalUids = useMemo(
    () => (local ? savedUids.filter((uid) => !activeLocalMap.has(uid)) : []),
    [local, savedUids, activeLocalMap],
  );
  const missingBatchKey = missingLocalUids.slice(0, LOCAL_BATCH_SIZE).join('\n');

  useEffect(() => {
    if (!enabled || !local || !binding || !missingBatchKey) {
      setLocalFetching(false);
      return;
    }
    const batch = missingBatchKey.split('\n');
    let cancelled = false;
    setLocalFetching(true);
    setLocalError(false);
    void (async () => {
      try {
        const [members, profiles] = await Promise.all([
          client.account.getGroupMembersByUids.query({
            ...binding,
            groupCode,
            uids: batch,
          }),
          typeof client.account.getProfilesByUids?.query === 'function'
            ? client.account.getProfilesByUids
                .query({ ...binding, uids: batch })
                .catch(
                  () => [] as Array<{ uid: string; remark?: string | null; nick?: string | null }>,
                )
            : Promise.resolve(
                [] as Array<{ uid: string; remark?: string | null; nick?: string | null }>,
              ),
        ]);
        if (cancelled) return;
        const byUid = currentNoticeMembers(groupCode, members);
        const profileByUid = new Map(profiles.map((profile) => [profile.uid, profile]));
        setLocalCache((prev) => {
          const next =
            prev.key === cacheKey ? new Map(prev.byUid) : new Map<string, NoticeRowMember>();
          for (const uid of batch) {
            const current = byUid.get(uid);
            const profile = profileByUid.get(uid);
            if (current) {
              next.set(uid, {
                ...current,
                remark: profile?.remark ?? undefined,
                nick: current.nick?.trim() || profile?.nick?.trim() || current.nick,
              });
            } else {
              // 单条退群或号码缺失的原记录可帮助辨认旧设置，多条冲突时只显示 UID。
              const old = members.filter(
                (row) =>
                  row.uid === uid && (row.groupCode === undefined || row.groupCode === groupCode),
              );
              next.set(uid, old.length === 1 ? old[0]! : { uid });
            }
          }
          return { key: cacheKey, byUid: next };
        });
      } catch {
        if (!cancelled) setLocalError(true);
      } finally {
        if (!cancelled) setLocalFetching(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, local, binding, groupCode, cacheKey, missingBatchKey, localRetryTick]);

  const rosterQuery = useInfiniteQuery({
    ...PROFILE_QUERY_OPTIONS,
    staleTime: 0,
    cacheTime: 0,
    refetchOnMount: 'always',
    queryKey: ['group-member-notices-roster', scope, groupCode, tab, needle],
    enabled: enabled && !local && !waiting,
    queryFn: async ({ pageParam = 0 }) => {
      const roster = await client.account.groupMemberRoster.query({
        ...binding!,
        groupCode,
        keyword: needle,
        noticeView: tab as 'all' | 'qqMarked',
        limit: ROSTER_PAGE_SIZE,
        offset: pageParam,
      });
      return {
        rows: roster.members.map(
          ({ member, displayName, remark }): NoticeRowMember => ({
            ...member,
            remark: remark ?? undefined,
            displayName: displayName || undefined,
          }),
        ),
        total: roster.total,
        offset: pageParam,
      };
    },
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((count, page) => count + page.rows.length, 0);
      return last.rows.length > 0 && loaded < last.total ? loaded : undefined;
    },
  });

  useEffect(() => {
    if (needle === keyword.trim()) return;
    const timer = setTimeout(() => setNeedle(keyword.trim()), 250);
    return () => clearTimeout(timer);
  }, [keyword, needle]);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [tab, needle]);

  useEffect(() => {
    setBulkStatus('');
  }, [tab, scope, groupCode]);

  useEffect(() => {
    if (scope !== openedScope) onClose();
  }, [scope, openedScope, onClose]);

  useEffect(
    () => () => {
      if (anchor.isConnected) anchor.focus({ preventScroll: true });
    },
    [anchor],
  );

  const isSelfMember = useCallback(
    (member: NoticeRowMember) =>
      directory?.selfUid === member.uid ||
      Boolean(binding?.expectedAccountUin && member.uin === binding.expectedAccountUin),
    [directory?.selfUid, binding?.expectedAccountUin],
  );

  const localRows = useMemo<NoticeRowMember[]>(() => {
    if (!local || !enabled) return [];
    const normalizedNeedle = keyword.trim().toLowerCase();
    const items: NoticeRowMember[] = [];
    for (const uid of savedUids) {
      const resolved = activeLocalMap.get(uid);
      if (resolved) items.push(resolved);
      else if (localError) items.push({ uid });
    }
    const filtered = normalizedNeedle
      ? items.filter((member) => matchesLocalKeyword(member, normalizedNeedle))
      : items;
    return filtered.sort((a, b) => {
      const aMissing = !validNoticeMember(groupCode, a) ? 1 : 0;
      const bMissing = !validNoticeMember(groupCode, b) ? 1 : 0;
      if (aMissing !== bMissing) return aMissing - bMissing;
      return (
        groupMemberCollator.compare(resolveMemberName(a), resolveMemberName(b)) ||
        a.uid.localeCompare(b.uid)
      );
    });
  }, [local, enabled, savedUids, activeLocalMap, localError, keyword, groupCode]);

  const refreshingFirstPage = !local && rosterQuery.isFetching && !rosterQuery.isFetchingNextPage;

  const remoteRows = useMemo<NoticeRowMember[]>(() => {
    if (local || !enabled || waiting || refreshingFirstPage || !rosterQuery.data) return [];
    const seen = new Set<string>();
    const items: NoticeRowMember[] = [];
    for (const page of rosterQuery.data.pages) {
      for (const member of page.rows) {
        if (seen.has(member.uid)) continue;
        seen.add(member.uid);
        // 过滤当前账号自己，除非存在历史脏数据需要恢复默认。
        if (isSelfMember(member) && !notices.has(member.uid)) continue;
        items.push(member);
      }
    }
    return items;
  }, [local, enabled, waiting, refreshingFirstPage, rosterQuery.data, isSelfMember, notices]);

  const rows = local ? localRows : remoteRows;
  const initialLoading = !enabled
    ? !readFailed
    : local
      ? localFetching && rows.length === 0 && savedUids.length > 0
      : waiting || refreshingFirstPage;
  const queryError = local ? localError : rosterQuery.isError;
  const isRefreshing = local ? localFetching : rosterQuery.isFetching;

  const fetchNextRosterPage = useCallback(() => {
    if (
      !local &&
      enabled &&
      !waiting &&
      rosterQuery.hasNextPage &&
      !rosterQuery.isFetching &&
      !rosterQuery.isError
    ) {
      void rosterQuery.fetchNextPage();
    }
  }, [local, enabled, waiting, rosterQuery]);

  // 过滤自身等导致首屏条目不足以产生滚动条时自动补拉下一页，全程无需手动翻页。
  useEffect(() => {
    if (
      !local &&
      enabled &&
      !waiting &&
      rosterQuery.hasNextPage &&
      !rosterQuery.isFetching &&
      !rosterQuery.isError &&
      remoteRows.length < 15
    ) {
      void rosterQuery.fetchNextPage();
    }
  }, [local, enabled, waiting, rosterQuery, remoteRows.length]);

  const retryLoad = () => {
    if (local) setLocalRetryTick((tick) => tick + 1);
    else void rosterQuery.refetch();
  };

  const qqMarkFocusCandidates = useMemo(() => {
    if (tab !== 'qqMarked') return [];
    return remoteRows.filter(
      (member) =>
        !isSelfMember(member) &&
        validNoticeMember(groupCode, member) &&
        notices.get(member.uid) !== 'focus',
    );
  }, [tab, remoteRows, isSelfMember, groupCode, notices]);

  const handleBulkFocusQqMarked = async () => {
    if (!enabled || bulkApplying || qqMarkFocusCandidates.length === 0) return;
    setBulkApplying(true);
    setBulkStatus('');
    let succeeded = 0;
    let failed = 0;
    try {
      for (const member of qqMarkFocusCandidates) {
        if (currentAccountScope() !== openedScope) break;
        const result = await saveGroupMemberNotice({
          scope,
          groupCode,
          uid: member.uid,
          expectedUin: member.uin ?? '',
          currentMode: notices.get(member.uid),
          value: 'focus',
        });
        if (result.ok) succeeded += 1;
        else failed += 1;
      }
      if (currentAccountScope() === openedScope) {
        setBulkStatus(
          failed > 0
            ? `已设为特别关注 ${succeeded} 人，${failed} 人未确认成员身份`
            : `已将 ${succeeded} 位成员设为特别关注`,
        );
      }
    } finally {
      setBulkApplying(false);
    }
  };

  const handleRowSaved = useCallback(
    ({
      member,
      displayName,
      from,
      to,
      restoreOnly,
    }: {
      member: NoticeRowMember;
      displayName: string;
      from: GroupMemberNoticeChoice;
      to: GroupMemberNoticeChoice;
      restoreOnly: boolean;
    }) => {
      if ((tab === 'focus' || tab === 'shield') && to !== tab) {
        setUndoError('');
        setUndo({
          uid: member.uid,
          uin: member.uin ?? '',
          displayName,
          from,
          to,
          restoreOnly,
        });
      }
    },
    [tab],
  );

  const handleUndo = async () => {
    if (!undo || undo.restoreOnly || undoBusy || !enabled) return;
    setUndoBusy(true);
    setUndoError('');
    try {
      const result = await saveGroupMemberNotice({
        scope,
        groupCode,
        uid: undo.uid,
        expectedUin: undo.uin,
        currentMode: notices.get(undo.uid),
        value: undo.from,
      });
      if (result.ok) setUndo(null);
      else setUndoError(result.message || '撤销失败');
    } finally {
      setUndoBusy(false);
    }
  };

  const switchTab = (next: Tab) => {
    setTab(next);
    setUndo(null);
    setUndoError('');
  };

  const primaryTabs = useMemo(
    () =>
      [
        {
          value: 'all',
          label: '全部',
        },
        {
          value: 'focus',
          label: (
            <span className="weq-member-notice-tab-label">
              <span>特别关注</span>
              {focusUids.length > 0 ? (
                <span className="weq-member-notice-tab-count">
                  <NumericText>{focusUids.length}</NumericText>
                </span>
              ) : null}
            </span>
          ),
        },
        {
          value: 'shield',
          label: (
            <span className="weq-member-notice-tab-label">
              <span>已屏蔽</span>
              {shieldUids.length > 0 ? (
                <span className="weq-member-notice-tab-count">
                  <NumericText>{shieldUids.length}</NumericText>
                </span>
              ) : null}
            </span>
          ),
        },
      ] as const,
    [focusUids.length, shieldUids.length],
  );

  const trimmedKeyword = keyword.trim();
  const undoSummary = undo
    ? undo.to === 'default'
      ? undo.from === 'shield'
        ? `已取消屏蔽「${undo.displayName}」`
        : `已取消特别关注「${undo.displayName}」`
      : undo.to === 'shield'
        ? `已将「${undo.displayName}」改为屏蔽`
        : `已将「${undo.displayName}」改为特别关注`
    : '';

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
        <div className="weq-member-notice-title-wrap">
          <h3 id={titleId}>特别关注与屏蔽</h3>
          <AsyncFieldStatusIcon
            status={queryError ? 'error' : isRefreshing ? 'loading' : 'idle'}
            label="成员提醒名单"
            error={queryError ? '成员资料读取失败' : undefined}
            retrying={isRefreshing}
            onRetry={retryLoad}
          />
        </div>
        <div className="weq-member-notice-header-actions">
          <button
            type="button"
            className="weq-group-member-list-close"
            aria-label="查看提醒规则说明"
            aria-expanded={showHelp}
            title="规则说明"
            onClick={() => setShowHelp((prev) => !prev)}
          >
            <Info size={15} />
          </button>
          <button
            type="button"
            className="weq-group-member-list-close"
            aria-label="关闭成员提醒设置"
            title="关闭"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
      </header>

      {showHelp ? (
        <p className="weq-member-notice-help weq-member-notice-help-box">
          仅在当前 WeQ 账号的本群生效，不会写回
          QQ。特别关注按「重点消息」提醒；屏蔽会折叠此人发言并关闭普通提醒（@我等仍生效）。再次点击高亮按钮即可恢复默认。
        </p>
      ) : null}

      <div className="weq-member-notice-toolbar">
        <SegmentedControl<PrimaryTab>
          label="筛选本群成员"
          value={tab === 'qqMarked' ? null : tab}
          options={primaryTabs}
          onChange={switchTab}
        />
        <button
          type="button"
          className="weq-member-notice-ref-btn"
          aria-pressed={tab === 'qqMarked'}
          title="查看 QQ 资料中的关注标记（仅供参考，未自动开启本群提醒）"
          onClick={() => switchTab(tab === 'qqMarked' ? 'all' : 'qqMarked')}
        >
          <Sparkles size={13} aria-hidden />
          <span>QQ 标记</span>
        </button>
      </div>

      <div className="group-info-member-search weq-member-notice-search">
        <Search size={13} aria-hidden />
        <input
          type="text"
          autoFocus
          maxLength={512}
          aria-label="搜索本群成员"
          placeholder="搜索群名片、备注、昵称或 QQ 号"
          spellCheck={false}
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        {keyword ? (
          <button
            type="button"
            className="group-info-member-search-clear"
            title="清除搜索"
            aria-label="清除搜索"
            onClick={() => {
              setKeyword('');
              setNeedle('');
            }}
          >
            <X size={12} />
          </button>
        ) : null}
      </div>

      {tab === 'qqMarked' ? (
        <div className="weq-member-notice-ref-banner">
          <p className="weq-member-notice-help">
            来自 QQ 资料的关注标记（可能含好友特别关心），仅供参考，未自动开启本群提醒。
          </p>
          {qqMarkFocusCandidates.length > 0 ? (
            <button
              type="button"
              className="weq-member-notice-inline-btn"
              disabled={!enabled || bulkApplying}
              onClick={() => void handleBulkFocusQqMarked()}
            >
              {bulkApplying ? '正在设置…' : `全部设为特别关注（${qqMarkFocusCandidates.length}）`}
            </button>
          ) : null}
          {bulkStatus ? (
            <small className="weq-member-notice-bulk-status" role="status">
              {bulkStatus}
            </small>
          ) : null}
        </div>
      ) : null}

      {readFailed ? (
        <div className="weq-member-notice-alert" role="alert">
          <span>成员提醒设置读取失败。</span>
          <button type="button" className="weq-member-notice-inline-btn" onClick={retryAccountRead}>
            重试
          </button>
        </div>
      ) : null}

      {queryError && rows.length === 0 ? (
        <div className="weq-member-notice-alert" role="alert">
          <span>成员资料读取失败。</span>
          <button type="button" className="weq-member-notice-inline-btn" onClick={retryLoad}>
            重试
          </button>
        </div>
      ) : null}

      <div className="weq-member-notice-body">
        {initialLoading ? (
          <div role="status" aria-label="正在读取成员列表">
            <GroupMembersSkeleton rows={6} />
          </div>
        ) : enabled && !queryError && rows.length === 0 ? (
          <EmptyState
            compact
            role="status"
            icon={trimmedKeyword ? <SearchX /> : <UsersRound />}
            title={
              trimmedKeyword
                ? '没有匹配的群成员'
                : tab === 'focus'
                  ? '本群还没有特别关注的成员'
                  : tab === 'shield'
                    ? '本群还没有屏蔽的成员'
                    : tab === 'qqMarked'
                      ? '未读到 QQ 关注标记'
                      : '没有可设置的群成员'
            }
            action={
              trimmedKeyword && tab !== 'all' ? (
                <button
                  type="button"
                  className="weq-member-notice-inline-btn"
                  onClick={() => switchTab('all')}
                >
                  在全部成员中搜索
                </button>
              ) : !trimmedKeyword && (tab === 'focus' || tab === 'shield') ? (
                <button
                  type="button"
                  className="weq-member-notice-inline-btn"
                  onClick={() => switchTab('all')}
                >
                  从全部成员添加
                </button>
              ) : undefined
            }
          />
        ) : (
          <ul
            className="weq-member-notice-rows"
            aria-label="成员提醒设置"
            ref={listRef}
            onScroll={(event) => {
              const element = event.currentTarget;
              if (element.scrollHeight - element.scrollTop - element.clientHeight < 80) {
                fetchNextRosterPage();
              }
            }}
          >
            {rows.map((member) => {
              const mode = notices.get(member.uid);
              const self = isSelfMember(member);
              const missing = !validNoticeMember(groupCode, member);
              const displayName = resolveMemberName(member);
              const canOpenProfile = Boolean(onOpenMember && !missing);
              const uin = member.uin ?? '';
              const identityContent = (
                <>
                  <Avatar
                    name={displayName}
                    avatarUrl={uin ? avatarFromUin(uin) : null}
                    seed={uin || member.uid}
                    resolution="small"
                  />
                  <span className="weq-member-notice-identity" data-privacy-sensitive="">
                    <span className="weq-member-notice-name-line">
                      <strong>{displayName}</strong>
                      {member.specialConcerned === 2 && tab !== 'qqMarked' ? (
                        <span className="weq-member-notice-qq-tag" title="QQ 资料中存在关注标记">
                          QQ 关注
                        </span>
                      ) : null}
                    </span>
                    <small>{missing ? '无当前成员资料' : <NumericText>{uin}</NumericText>}</small>
                  </span>
                </>
              );
              return (
                <li key={member.uid} data-mode={mode ?? 'default'}>
                  {canOpenProfile ? (
                    <button
                      type="button"
                      className="weq-member-notice-person is-clickable"
                      title={`查看 ${displayName} 的资料`}
                      aria-label={`查看 ${displayName} 的资料`}
                      onClick={(event) => {
                        const rect = event.currentTarget.getBoundingClientRect();
                        onOpenMember?.(toGroupMember(member, ownerUid), {
                          x: rect.right,
                          y: rect.bottom,
                        });
                      }}
                    >
                      {identityContent}
                    </button>
                  ) : (
                    <div className="weq-member-notice-person">{identityContent}</div>
                  )}
                  <MemberNoticeRowActions
                    scope={scope}
                    groupCode={groupCode}
                    member={member}
                    displayName={displayName}
                    ready={enabled}
                    mode={mode}
                    restoreOnly={self || missing}
                    onSaved={handleRowSaved}
                  />
                </li>
              );
            })}
            {!local && rosterQuery.isFetchingNextPage ? (
              <li className="weq-member-notice-more-hint" role="status">
                正在加载更多成员…
              </li>
            ) : null}
          </ul>
        )}
      </div>

      {undo ? (
        <div className="weq-member-notice-undo" role="status">
          <span>{undoError || undoSummary}</span>
          <div className="weq-member-notice-undo-actions">
            {!undo.restoreOnly ? (
              <button
                type="button"
                className="weq-member-notice-inline-btn"
                disabled={undoBusy || !enabled}
                onClick={() => void handleUndo()}
              >
                <RotateCcw size={12} aria-hidden />
                <span>{undoBusy ? '正在撤销…' : '撤销'}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="weq-member-notice-undo-close"
              aria-label="关闭提示"
              onClick={() => {
                setUndo(null);
                setUndoError('');
              }}
            >
              <X size={13} />
            </button>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
