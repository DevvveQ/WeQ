import * as timeFormat from '@weq/time';
import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import {
  ArrowLeft,
  CalendarDays,
  ListTodo,
  RefreshCw,
  Search,
  UserRound,
  UserRoundSearch,
  X,
} from 'lucide-react';
import { ConversationOverviewCalendar } from '../../components/ConversationOverviewCalendar';
import { EmptyState } from '../../components/EmptyState';
import { InlineAlert } from '../../components/InlineAlert';
import { LoadingIndicator } from '../../components/LoadingIndicator';
import { PageShell } from '../../components/PageShell';
import { QqAvatar } from '../../components/QqAvatar';
import { useTabActive } from '../../components/RetainedTabs.shared';
import { SegmentedControl } from '../../components/SegmentedControl';
import { TimeLabel } from '../../components/TimeLabel';
import { WindowedList } from '../../components/WindowedList';
import type { CalendarTaskOpening, PersonCalendarOpening } from '../../lib/calendarNavigation';
import { filterByName } from '../../lib/nameSearch';
import { trpc } from '../../trpc/client';
import {
  CALENDAR_WORKSPACE_MODES,
  calendarPersonIdentityKey,
  isDirectQqSearchQuery,
  mergeCalendarContactOptions,
  type CalendarContactOption,
  type CalendarWorkspaceMode,
  type CalendarWorkspacePageProps,
} from './CalendarWorkspacePage.shared';
import './calendar-workspace.css';

const LazyOnThisDayView = lazy(() =>
  import('../on-this-day/OnThisDayView').then((mod) => ({ default: mod.OnThisDayView })),
);

class OnThisDayErrorBoundary extends Component<
  { resetKey: string; onFallbackOverview: () => void; children: ReactNode },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // 边界内隔离异常，避免击穿会话日历页。
  }

  override componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="weq-calendar-picker-placeholder" role="alert">
        <p>那年今日暂时无法展示，请重试或切回全会话日历。</p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="weq-calendar-inline-btn"
            onClick={() => this.setState({ error: null })}
          >
            <RefreshCw size={14} aria-hidden />
            <span>重试加载</span>
          </button>
          <button
            type="button"
            className="weq-calendar-inline-btn"
            onClick={this.props.onFallbackOverview}
          >
            <span>返回全会话</span>
          </button>
        </div>
      </div>
    );
  }
}

interface PeerDirectoryRow {
  uid: string;
  uin: string;
  name: string;
  source: 'directory' | 'messages';
  lastMessageTime?: number;
}

interface ProfileDirectoryRow {
  uid: string;
  uin: string;
  nick: string;
  remark: string;
  avatarUrl: string;
}

function relativeTime(seconds: number): string {
  return seconds ? timeFormat.formatRelativeTime(timeFormat.unixDate(seconds)) : '';
}

function toPersonOpening(option: CalendarContactOption): PersonCalendarOpening {
  return {
    uid: option.uid,
    uin: option.uin,
    name: option.name,
    avatarUrl: option.avatarUrl,
    allowOnlineCommon: option.allowOnlineCommon ?? true,
    knownGroupCodes: option.knownGroupCodes,
  };
}

export function CalendarWorkspacePage({
  targets = [],
  knownTargets,
  ready = true,
  directoryError,
  sourceRevision,
  binding,
  preview,
  initialMode,
  requestRevision,
  person,
  task,
  contacts,
  onLocate,
  onTaskDismiss,
  onPersonChange,
  returnLabel = '返回原处',
  onReturn,
  onLocateMessage,
  onOpenGapPreview,
  onOpenConversation,
}: CalendarWorkspacePageProps) {
  const titleId = useId();
  const tabActive = useTabActive();
  const bindingScopeKey = binding
    ? `${binding.expectedAccountUin}:${binding.expectedAccountConfigId}`
    : '';
  const [activeTask, setActiveTask] = useState<CalendarTaskOpening | null>(() => task ?? null);
  const [mode, setMode] = useState<CalendarWorkspaceMode>(
    () => initialMode ?? (person ? 'person' : 'overview'),
  );
  const [selectedPerson, setSelectedPerson] = useState<PersonCalendarOpening | null>(
    () => person ?? null,
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [onThisDayJump, setOnThisDayJump] = useState<{
    month: number;
    day: number;
    revision: number;
  } | null>(null);
  const [calendarDayJump, setCalendarDayJump] = useState<{
    day: string;
    revision: number;
  } | null>(null);
  const previousScopeKey = useRef(bindingScopeKey);

  useEffect(() => {
    if (previousScopeKey.current === bindingScopeKey) return;
    previousScopeKey.current = bindingScopeKey;
    setActiveTask(task ?? null);
    setSelectedPerson(person ?? null);
    setMode(initialMode ?? (person ? 'person' : 'overview'));
    setPickerOpen(false);
    setSearchQuery('');
    setOnThisDayJump(null);
    setCalendarDayJump(null);
  }, [bindingScopeKey, initialMode, person, task]);

  const appliedSignature = useRef<string | undefined>(undefined);
  const externalSignature = JSON.stringify([
    requestRevision ?? 0,
    task?.taskId ?? null,
    calendarPersonIdentityKey(person),
    initialMode ?? null,
  ]);
  useEffect(() => {
    if (appliedSignature.current === undefined) {
      appliedSignature.current = externalSignature;
      return;
    }
    if (appliedSignature.current === externalSignature) return;
    appliedSignature.current = externalSignature;
    setOnThisDayJump(null);
    setCalendarDayJump(null);

    if (task) {
      setActiveTask(task);
      setPickerOpen(false);
      return;
    }
    setActiveTask(null);
    if (person) {
      setSelectedPerson(person);
      setMode('person');
      setPickerOpen(false);
      return;
    }
    if (initialMode) {
      setMode(initialMode);
      if (initialMode !== 'person') setPickerOpen(false);
    }
  }, [externalSignature, initialMode, person, task]);

  const showPicker = !activeTask && mode === 'person' && (!selectedPerson || pickerOpen);
  const accountUin = binding?.expectedAccountUin ?? '';
  const pickerDataEnabled = tabActive && showPicker && Boolean(accountUin);

  const peerDirectory = trpc.account.analysisPeerDirectory.useQuery(
    { expectedAccountUin: accountUin },
    { enabled: pickerDataEnabled, staleTime: 30_000, refetchOnWindowFocus: false },
  );
  const profileDirectory = trpc.account.listProfiles.useQuery(
    { limit: 1000 },
    { enabled: pickerDataEnabled, staleTime: 60_000, refetchOnWindowFocus: false },
  );

  const personTargetsQuery = trpc.account.calendarOverview.personTargets.useQuery(
    {
      expectedAccountUin: binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: binding?.expectedAccountConfigId ?? '',
      uid: selectedPerson?.uid,
      uin: selectedPerson?.uin,
      allowOnlineCommon: Boolean(selectedPerson?.allowOnlineCommon),
      knownGroupCodes: selectedPerson?.knownGroupCodes,
    },
    {
      enabled: tabActive && !activeTask && mode === 'person' && Boolean(selectedPerson && binding),
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  );

  const referenceTargets = knownTargets ?? targets;

  const fallbackTargetContacts = useMemo<CalendarContactOption[]>(
    () =>
      referenceTargets
        .filter((target) => target.kind === 'c2c')
        .map((target) => ({
          uid: target.conv,
          name: target.name,
          avatarUrl: target.avatar,
          detail: target.conv,
        })),
    [referenceTargets],
  );

  const peerContacts = useMemo<CalendarContactOption[]>(() => {
    const rows = (peerDirectory.data ?? []) as PeerDirectoryRow[];
    return rows.map((row) => ({
      uid: row.uid || undefined,
      uin: row.uin || undefined,
      name: row.name,
      detail: row.uin || row.uid || '',
      badge: row.source === 'messages' ? '仅本地记录' : '好友',
      lastMessageTime: row.lastMessageTime ?? 0,
    }));
  }, [peerDirectory.data]);

  const profileContacts = useMemo<CalendarContactOption[]>(() => {
    const rows = (profileDirectory.data ?? []) as ProfileDirectoryRow[];
    return rows.map((row) => ({
      uid: row.uid || undefined,
      uin: row.uin || undefined,
      name: row.remark || row.nick || row.uin || row.uid,
      avatarUrl: row.avatarUrl || null,
      detail: row.uin || row.uid || '',
      badge: '群成员/联系人',
    }));
  }, [profileDirectory.data]);

  const allContacts = useMemo(
    () =>
      mergeCalendarContactOptions([
        contacts ?? [],
        peerContacts,
        profileContacts,
        fallbackTargetContacts,
      ]),
    [contacts, fallbackTargetContacts, peerContacts, profileContacts],
  );

  const filteredContacts = useMemo(() => {
    const base = filterByName(
      allContacts,
      searchQuery,
      (item) => [item.name],
      (item, needle) =>
        [item.name, item.uin, item.uid, item.detail, item.badge]
          .filter(Boolean)
          .join('\n')
          .toLocaleLowerCase()
          .includes(needle),
    );
    const trimmed = searchQuery.trim();
    if (
      isDirectQqSearchQuery(trimmed) &&
      !base.some((item) => item.uin === trimmed || item.uid === trimmed)
    ) {
      return [
        {
          uin: trimmed,
          name: `QQ ${trimmed}`,
          detail: '按 QQ 号查找私聊与共同群',
          badge: '直接查找',
          allowOnlineCommon: true,
        },
        ...base,
      ];
    }
    return base;
  }, [allContacts, searchQuery]);

  const resolvedPerson = useMemo<PersonCalendarOpening | undefined>(() => {
    if (!selectedPerson) return undefined;
    return {
      ...selectedPerson,
      uid: personTargetsQuery.data?.uid || selectedPerson.uid,
      uin: personTargetsQuery.data?.uin || selectedPerson.uin,
    };
  }, [selectedPerson, personTargetsQuery.data?.uid, personTargetsQuery.data?.uin]);

  const pickerViewport = useRef<HTMLDivElement>(null);
  const [pickerHeight, setPickerHeight] = useState(420);
  useLayoutEffect(() => {
    const element = pickerViewport.current;
    if (!element) return;
    const measure = () => setPickerHeight(element.clientHeight || 420);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [showPicker]);

  const handleModeChange = useCallback(
    (next: CalendarWorkspaceMode) => {
      if (activeTask) {
        setActiveTask(null);
        onTaskDismiss?.();
      }
      setOnThisDayJump(null);
      setCalendarDayJump(null);
      setMode(next);
      if (next === 'overview') {
        setPickerOpen(false);
        onPersonChange?.(null);
      } else if (next === 'on-this-day') {
        setPickerOpen(false);
      } else {
        setPickerOpen(!selectedPerson);
      }
    },
    [activeTask, onPersonChange, onTaskDismiss, selectedPerson],
  );

  const handleSelectContact = useCallback(
    (option: CalendarContactOption) => {
      const next = toPersonOpening(option);
      setActiveTask(null);
      setMode('person');
      setSelectedPerson(next);
      setPickerOpen(false);
      setSearchQuery('');
      onPersonChange?.(next);
    },
    [onPersonChange],
  );

  const handleExitTask = useCallback(() => {
    setActiveTask(null);
    setOnThisDayJump(null);
    setCalendarDayJump(null);
    setMode('overview');
    setPickerOpen(false);
    onTaskDismiss?.();
  }, [onTaskDismiss]);

  const handleOpenOnThisDay = useCallback(
    (month: number, day: number) => {
      if (activeTask) {
        setActiveTask(null);
        onTaskDismiss?.();
      }
      setPickerOpen(false);
      setOnThisDayJump((previous) => ({
        month,
        day,
        revision: (previous?.revision ?? 0) + 1,
      }));
      setMode('on-this-day');
    },
    [activeTask, onTaskDismiss],
  );

  const handleOpenDateInCalendar = useCallback(
    (dateKey: string) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return;
      if (activeTask) {
        setActiveTask(null);
        onTaskDismiss?.();
      }
      setPickerOpen(false);
      setSelectedPerson(null);
      onPersonChange?.(null);
      setCalendarDayJump((previous) => ({
        day: dateKey,
        revision: (previous?.revision ?? 0) + 1,
      }));
      setMode('overview');
    },
    [activeTask, onPersonChange, onTaskDismiss],
  );

  const selectedContactKey = calendarPersonIdentityKey(selectedPerson);
  const pickerLoading =
    (peerDirectory.isLoading || profileDirectory.isLoading) && allContacts.length === 0;
  const pickerError =
    peerDirectory.isError && allContacts.length === 0 ? peerDirectory.error : null;

  const calendarKey = activeTask
    ? `task:${activeTask.taskId}`
    : mode === 'person' && selectedPerson
      ? `person:${calendarPersonIdentityKey(selectedPerson)}`
      : 'overview';

  const personGroupCount = personTargetsQuery.isSuccess
    ? personTargetsQuery.data.groups.length
    : null;

  return (
    <section
      className="weq-calendar-workspace"
      aria-labelledby={titleId}
      data-calendar-mode={activeTask ? 'task' : mode}
    >
      <PageShell
        titleId={titleId}
        title="会话日历"
        icon={<CalendarDays size={16} aria-hidden />}
        leading={
          onReturn ? (
            <button type="button" className="weq-calendar-workspace-return" onClick={onReturn}>
              <ArrowLeft size={15} aria-hidden />
              <span>{returnLabel}</span>
            </button>
          ) : undefined
        }
        actions={
          <SegmentedControl
            label="日历模式"
            options={CALENDAR_WORKSPACE_MODES}
            value={activeTask ? null : mode}
            onChange={handleModeChange}
          />
        }
      >
        {activeTask ? (
          <div className="weq-calendar-task-banner" role="status">
            <ListTodo size={15} aria-hidden />
            <span className="weq-calendar-task-banner-text">
              正在查看任务统计结果：{activeTask.scopeLabel ?? '任务范围'}（{activeTask.month}）
            </span>
            <button type="button" className="weq-calendar-inline-btn" onClick={handleExitTask}>
              返回全会话
            </button>
          </div>
        ) : mode === 'person' && selectedPerson ? (
          <div className="weq-calendar-person-bar">
            <span className="weq-calendar-person-avatar" aria-hidden>
              {selectedPerson.avatarUrl ? (
                <img src={selectedPerson.avatarUrl} alt="" />
              ) : (
                <QqAvatar uin={resolvedPerson?.uin || null} size={32} />
              )}
            </span>
            <div className="weq-calendar-person-meta">
              <strong>{selectedPerson.name}</strong>
              <small>
                {resolvedPerson?.uin || resolvedPerson?.uid || '已选联系人'}
                {personGroupCount !== null ? ` · 私聊与 ${personGroupCount} 个共同群` : ''}
              </small>
            </div>
            <button
              type="button"
              className="weq-calendar-inline-btn"
              onClick={() => setPickerOpen((open) => !open)}
            >
              {pickerOpen ? (
                <>
                  <X size={14} aria-hidden />
                  <span>取消更换</span>
                </>
              ) : (
                <>
                  <UserRoundSearch size={14} aria-hidden />
                  <span>更换联系人</span>
                </>
              )}
            </button>
          </div>
        ) : null}

        <div className="weq-calendar-workspace-body">
          {!activeTask && mode === 'on-this-day' ? (
            <div className="weq-calendar-on-this-day-stage">
              <OnThisDayErrorBoundary
                resetKey={bindingScopeKey}
                onFallbackOverview={() => handleModeChange('overview')}
              >
                <Suspense
                  fallback={
                    <div
                      className="weq-calendar-picker-placeholder"
                      role="status"
                      aria-live="polite"
                    >
                      <LoadingIndicator>正在载入那年今日…</LoadingIndicator>
                    </div>
                  }
                >
                  <LazyOnThisDayView
                    key={bindingScopeKey}
                    initialDate={
                      onThisDayJump
                        ? { month: onThisDayJump.month, day: onThisDayJump.day }
                        : undefined
                    }
                    dateRevision={onThisDayJump?.revision}
                    onOpenInCalendar={handleOpenDateInCalendar}
                    onLocateMessage={onLocateMessage}
                    onOpenGapPreview={onOpenGapPreview}
                    onOpenConversation={onOpenConversation}
                  />
                </Suspense>
              </OnThisDayErrorBoundary>
            </div>
          ) : showPicker ? (
            <div className="weq-calendar-picker" aria-label="选择联系人">
              <div className="weq-calendar-picker-head">
                <label className="weq-calendar-picker-search">
                  <Search size={15} aria-hidden />
                  <input
                    type="search"
                    aria-label="搜索好友或群成员"
                    placeholder="搜索好友、群成员昵称/备注或输入 QQ 号"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                  />
                </label>
                {selectedPerson ? (
                  <button
                    type="button"
                    className="weq-calendar-inline-btn"
                    onClick={() => setPickerOpen(false)}
                  >
                    返回当前日历
                  </button>
                ) : null}
              </div>
              <div className="weq-calendar-picker-viewport" ref={pickerViewport}>
                {pickerLoading ? (
                  <div className="weq-calendar-picker-skeleton" aria-hidden>
                    {Array.from({ length: 8 }, (_, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: 静态加载骨架
                      <div className="weq-calendar-picker-skeleton-row" key={index}>
                        <span className="weq-calendar-picker-skeleton-avatar" />
                        <span className="weq-calendar-picker-skeleton-lines">
                          <span className="weq-calendar-picker-skeleton-line" />
                          <span className="weq-calendar-picker-skeleton-line is-short" />
                        </span>
                      </div>
                    ))}
                  </div>
                ) : pickerError ? (
                  <div className="weq-calendar-picker-placeholder">
                    <InlineAlert
                      error={pickerError}
                      fallback="读取联系人目录失败"
                      onRetry={() => void peerDirectory.refetch()}
                      retrying={peerDirectory.isFetching}
                    />
                  </div>
                ) : filteredContacts.length ? (
                  <WindowedList
                    items={filteredContacts}
                    height={pickerHeight}
                    rowHeight={58}
                    itemKey={(item) => calendarPersonIdentityKey(item)}
                    resetKey={searchQuery}
                    label="联系人候选列表"
                    renderItem={(item) => {
                      const key = calendarPersonIdentityKey(item);
                      const isSelected = Boolean(selectedContactKey && key === selectedContactKey);
                      return (
                        <button
                          type="button"
                          className={`weq-calendar-contact-row${isSelected ? ' is-selected' : ''}`}
                          aria-pressed={isSelected}
                          data-calendar-contact={item.uid || item.uin || item.name}
                          onClick={() => handleSelectContact(item)}
                        >
                          <span className="weq-calendar-contact-avatar" aria-hidden>
                            {item.avatarUrl ? (
                              <img src={item.avatarUrl} alt="" />
                            ) : (
                              <QqAvatar uin={item.uin || null} size={34} />
                            )}
                          </span>
                          <span className="weq-calendar-contact-body">
                            <span className="weq-calendar-contact-name">
                              <strong>{item.name}</strong>
                              {item.badge ? <em>{item.badge}</em> : null}
                            </span>
                            <small>{item.detail || item.uin || item.uid}</small>
                          </span>
                          {item.lastMessageTime ? (
                            <span className="weq-calendar-contact-time">
                              <TimeLabel value={item.lastMessageTime * 1000}>
                                {relativeTime(item.lastMessageTime)}
                              </TimeLabel>
                            </span>
                          ) : null}
                        </button>
                      );
                    }}
                  />
                ) : (
                  <div className="weq-calendar-picker-placeholder">
                    <EmptyState
                      icon={<UserRound />}
                      title={searchQuery.trim() ? '未找到匹配联系人' : '选择一位联系人查看单人日历'}
                      body={
                        searchQuery.trim()
                          ? '可换个昵称、备注，或直接输入完整 QQ 号查找私聊与共同群。'
                          : '支持按好友、群成员或 QQ 号统计其私聊及共同群聊的每日记录。'
                      }
                    />
                  </div>
                )}
              </div>
            </div>
          ) : (
            <ConversationOverviewCalendar
              key={calendarKey}
              task={activeTask ?? undefined}
              person={!activeTask && mode === 'person' ? resolvedPerson : undefined}
              knownTargets={referenceTargets}
              ready={Boolean(activeTask) || (mode === 'person' ? Boolean(resolvedPerson) : ready)}
              directoryError={activeTask || mode === 'person' ? undefined : directoryError}
              sourceRevision={activeTask || mode === 'person' ? undefined : sourceRevision}
              binding={binding}
              preview={preview}
              initialDay={!activeTask && mode === 'overview' ? calendarDayJump?.day : undefined}
              daySelectionRevision={
                !activeTask && mode === 'overview' ? calendarDayJump?.revision : undefined
              }
              onOpenOnThisDay={handleOpenOnThisDay}
              onLocate={onLocate}
            />
          )}
        </div>
      </PageShell>
    </section>
  );
}
