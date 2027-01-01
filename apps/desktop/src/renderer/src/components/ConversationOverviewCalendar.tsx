import { useObservedTaskResult } from '../hooks/useObservedTaskResult';
import type { TaskArchiveRef } from '../hooks/useTaskArchive';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { replaceEqualDeep } from '@tanstack/react-query';
import { CalendarHeart, ChevronLeft } from 'lucide-react';
import {
  CALENDAR_SOURCE_ORDER,
  calendarSenderFilterKey,
  calendarTargetKey,
  type CalendarAnchor,
  type CalendarKind,
  type CalendarTarget,
  type ConversationCalendarJob,
  type CalendarControlAction,
} from '@weq/service/conversation-calendar';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';
import { client, trpc } from '../trpc/client';
import { beijingDay } from '../lib/messageCalendar';
import { readCloneHiddenIds } from '../lib/calendarHiddenMessages';
import type { CalendarTaskOpening, PersonCalendarOpening } from '../lib/calendarNavigation';
import { MessageCalendar } from './MessageCalendar';
import { CalendarStatistics } from './CalendarStatistics';
import { calendarReadLabel } from './CalendarStatistics.shared';
import { CalendarStatisticsProgress } from './CalendarStatisticsProgress';
import { CalendarDayPreview } from './CalendarDayPreview';
import type { CalendarPreviewContext } from './CalendarDayPreview.shared';
import { SegmentedControl } from './SegmentedControl';
import { InlineAlert } from './InlineAlert';
import { useTabActive } from './RetainedTabs.shared';
import '../styles/conversation-overview-calendar.css';

type Snapshot = ReturnType<ConversationCalendarJob['snapshot']> & { archiveRef?: TaskArchiveRef };
type Located = Awaited<ReturnType<typeof client.account.calendarOverview.locate.mutate>>;

const overviewSourceOptions = [
  { value: 'all', label: '全部' },
  { value: 'c2c', label: '私聊' },
  { value: 'group', label: '群聊' },
  { value: 'official', label: '公众号' },
  { value: 'guild', label: '频道' },
  { value: 'generated', label: '克隆与助手' },
] as const;
const personSourceOptions = [
  { value: 'all', label: '全部' },
  { value: 'c2c', label: '私聊' },
  { value: 'group', label: '群聊' },
] as const;
type SourceFilter = (typeof overviewSourceOptions)[number]['value'];

const sourceFilterKinds: Record<SourceFilter, CalendarKind[]> = {
  all: [...CALENDAR_SOURCE_ORDER],
  c2c: ['c2c', 'dataline'],
  group: ['group'],
  official: ['official', 'service'],
  guild: ['guild'],
  generated: ['persona', 'cloneGroup', 'assistant'],
};

const CALENDAR_MIN_YEAR = 1999;

function previousMonthOf(month: string): string {
  const [year = 2026, mon = 1] = month.split('-').map(Number);
  return new Date(Date.UTC(year, mon - 2, 1)).toISOString().slice(0, 7);
}

export function ConversationOverviewCalendar({
  task,
  person,
  knownTargets = [],
  ready = true,
  directoryError,
  sourceRevision,
  binding: providedBinding,
  preview,
  headerSlot,
  initialDay,
  daySelectionRevision,
  onOpenOnThisDay,
  onLocate,
}: {
  task?: CalendarTaskOpening;
  person?: PersonCalendarOpening;
  /** 仅用于前端补全头像与会话展示名，绝不经 IPC 发往后端。 */
  knownTargets?: CalendarTarget[];
  ready?: boolean;
  directoryError?: unknown;
  sourceRevision?: string;
  binding: QQWriteBinding | null;
  preview?: CalendarPreviewContext;
  headerSlot?: ReactNode;
  initialDay?: string;
  daySelectionRevision?: number;
  onOpenOnThisDay?: (month: number, day: number) => void;
  onLocate: (target: CalendarTarget, anchor: CalendarAnchor, record?: Located['record']) => void;
}) {
  const utils = trpc.useUtils?.();
  const utilsRef = useRef(utils);
  utilsRef.current = utils;
  const today = beijingDay();
  const currentMonth = today.slice(0, 7);
  const currentYear = Number(today.slice(0, 4));
  const [month, setMonth] = useState(
    () => task?.month ?? (initialDay ? initialDay.slice(0, 7) : currentMonth),
  );
  const [day, setDay] = useState(
    () => task?.day ?? initialDay ?? (task ? `${task.month}-01` : today),
  );
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [includeHidden, setIncludeHidden] = useState(() => Boolean(task?.includeHidden));
  const [includeDeleted, setIncludeDeleted] = useState(() => Boolean(task?.includeDeleted));
  const [previewGroupMode, setPreviewGroupMode] = useState<'sender' | 'all'>('sender');
  const [rowLimit, setRowLimit] = useState(50);
  const [previewSelection, setPreviewSelection] = useState<{
    target: CalendarTarget;
    anchor: CalendarAnchor;
  } | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [controlRevision, setControlRevision] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [autoRefreshPending, setAutoRefreshPending] = useState(false);
  const [visible, setVisible] = useState(document.visibilityState === 'visible');
  const active = useTabActive();
  const yearOptions = useMemo(() => {
    const startYear = Math.min(CALENDAR_MIN_YEAR, currentYear);
    return Array.from({ length: currentYear - startYear + 1 }, (_, index) =>
      String(startYear + index),
    );
  }, [currentYear]);

  const live = useRef(true);
  const backgroundIds = useRef(new Set<string>());
  const sentRefreshRevision = useRef(0);
  const previewScrollMemory = useRef(new Map<string, { scrollTop: number; atBottom: boolean }>());
  const canFilterSources = !task;
  const effectiveFilter: SourceFilter =
    person && sourceFilter !== 'c2c' && sourceFilter !== 'group' ? 'all' : sourceFilter;
  const kinds = task?.kinds ?? sourceFilterKinds[canFilterSources ? effectiveFilter : 'all'];
  const latestKinds = useRef(kinds);
  latestKinds.current = kinds;

  const senderFilter = useMemo(() => {
    if (task?.senderFilter) return task.senderFilter;
    if (!person) return undefined;
    const uid = person.uid?.trim() || undefined;
    const uin = person.uin?.trim() || undefined;
    return uid || uin ? { ...(uid ? { uid } : {}), ...(uin ? { uin } : {}) } : undefined;
  }, [task?.senderFilter, person]);
  const senderKey = calendarSenderFilterKey(senderFilter);
  const latestSenderFilter = useRef(senderFilter);
  latestSenderFilter.current = senderFilter;
  const latestPerson = useRef(person);
  latestPerson.current = person;

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const expectedAccountUin = providedBinding?.expectedAccountUin;
  const expectedAccountConfigId = providedBinding?.expectedAccountConfigId;
  const binding = useMemo(
    () =>
      expectedAccountUin && expectedAccountConfigId
        ? { expectedAccountUin, expectedAccountConfigId }
        : null,
    [expectedAccountUin, expectedAccountConfigId],
  );
  useEffect(() => {
    setPreviewSelection(null);
    setPreviewGroupMode('sender');
    previewScrollMemory.current.clear();
  }, [binding]);

  const knownByKey = useMemo(
    () => new Map(knownTargets.map((target) => [calendarTargetKey(target), target])),
    [knownTargets],
  );
  const latestDay = useRef(day);
  latestDay.current = day;

  const appliedDayJump = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!initialDay || !/^\d{4}-\d{2}-\d{2}$/.test(initialDay)) return;
    const signature = `${daySelectionRevision ?? 0}:${initialDay}`;
    if (appliedDayJump.current === signature) return;
    appliedDayJump.current = signature;
    setMonth(initialDay.slice(0, 7));
    setDay(initialDay);
    setRowLimit(50);
    setPreviewSelection(null);
  }, [initialDay, daySelectionRevision]);

  const request = useMemo(
    () => ({
      month,
      includeHidden: !person ? includeHidden : false,
      includeDeleted: !person ? includeDeleted : false,
      binding,
      ready,
      active,
      visible,
      revision,
      task,
      senderKey,
    }),
    [
      month,
      includeHidden,
      includeDeleted,
      binding,
      ready,
      active,
      visible,
      revision,
      task,
      senderKey,
      person,
    ],
  );
  const [job, setJob] = useState<{ id: string; request: typeof request }>();
  const id = job?.request === request ? job.id : undefined;
  const currentRequest = useRef(request);
  currentRequest.current = request;
  const latestId = useRef(id);
  latestId.current = id;
  const completed = useRef(false);
  completed.current = Boolean(
    snapshot &&
      !snapshot.cancelled &&
      !snapshot.hasPending &&
      snapshot.controls?.month.state !== 'paused' &&
      snapshot.days.every((value) => value.complete && !value.errors.length) &&
      snapshot.complete,
  );
  const activeRef = useRef(active);
  activeRef.current = active;
  const liveJobRef = useRef<{
    id: string;
    binding: NonNullable<typeof binding>;
    running: boolean;
  } | null>(null);
  if (id && binding) {
    liveJobRef.current = {
      id,
      binding,
      running: Boolean(
        snapshot &&
          !error &&
          !completed.current &&
          !snapshot.cancelled &&
          (snapshot.hasPending || snapshot.controls?.month.state === 'running'),
      ),
    };
  }

  const observedSourceRevision = useRef(sourceRevision);
  useEffect(() => {
    const previous = observedSourceRevision.current;
    observedSourceRevision.current = sourceRevision;
    if (previous !== undefined && sourceRevision !== undefined && previous !== sourceRevision) {
      setDirty(true);
      if (completed.current) setAutoRefreshPending(true);
    }
  }, [sourceRevision]);
  useEffect(() => {
    if (!autoRefreshPending || !active || !visible) return;
    const timer = setTimeout(() => {
      setAutoRefreshPending(false);
      setDirty(false);
      setRevision((value) => value + 1);
    }, 5000);
    return () => clearTimeout(timer);
  }, [autoRefreshPending, active, visible]);
  useEffect(() => {
    const changed = () => setVisible(document.visibilityState === 'visible');
    const storageChanged = (event: StorageEvent) => {
      if (!task && event.key?.startsWith('chat-template.hiddenMessages.virtual:clone:'))
        setRevision((value) => value + 1);
    };
    document.addEventListener('visibilitychange', changed);
    window.addEventListener('storage', storageChanged);
    return () => {
      document.removeEventListener('visibilitychange', changed);
      window.removeEventListener('storage', storageChanged);
    };
  }, [task]);

  const promoteJobToBackground = useCallback(
    (targetId: string, targetBinding: NonNullable<typeof binding>) => {
      if (backgroundIds.current.has(targetId)) return;
      backgroundIds.current.add(targetId);
      void client.account.calendarOverview.background
        .mutate({ ...targetBinding, id: targetId })
        .then(() => {
          void utilsRef.current?.backgroundTasks?.list?.invalidate?.();
        })
        .catch(() => {
          backgroundIds.current.delete(targetId);
        });
    },
    [],
  );

  useEffect(() => {
    const { month, binding, ready, active, visible, includeHidden, includeDeleted } = request;
    setSnapshot(undefined);
    setRowLimit(50);
    setJob(undefined);
    setError(null);
    setDirty(false);
    setAutoRefreshPending(false);
    if (!active || !visible || !ready || !binding) return;
    let cancelled = false;
    let startedId: string | undefined;
    const start = async () => {
      if (request.task?.month === month) {
        return client.account.calendarOverview.start.mutate({
          ...binding,
          mode: 'task',
          taskId: request.task.taskId,
        });
      }
      const refresh = request.revision > sentRefreshRevision.current;
      sentRefreshRevision.current = request.revision;
      const selectedDay = latestDay.current.startsWith(`${month}-`) ? latestDay.current : undefined;
      if (latestSenderFilter.current) {
        return client.account.calendarOverview.start.mutate({
          ...binding,
          mode: 'person',
          month,
          day: selectedDay,
          kinds: latestKinds.current,
          senderFilter: latestSenderFilter.current,
          personName: latestPerson.current?.name ?? request.task?.personName,
          knownGroupCodes: latestPerson.current?.knownGroupCodes,
          allowOnlineCommon: Boolean(latestPerson.current?.allowOnlineCommon),
          refresh,
        });
      }
      const cloneHiddenIds = readCloneHiddenIds(localStorage);
      return client.account.calendarOverview.start.mutate({
        ...binding,
        mode: 'overview',
        month,
        day: selectedDay,
        kinds: latestKinds.current,
        includeHidden,
        includeDeleted,
        ...(cloneHiddenIds ? { cloneHiddenIds } : {}),
        refresh,
      });
    };
    void start()
      .then((result) => {
        if (!result) return;
        startedId = result.id;
        if (result.background) backgroundIds.current.add(result.id);
        if (cancelled || currentRequest.current !== request) {
          if (!result.background)
            void client.account.calendarOverview.stop
              .mutate({ ...binding, id: startedId })
              .catch(() => {});
        } else {
          if (result.day) setDay(result.day);
          setJob({ id: startedId, request });
        }
      })
      .catch((failure: unknown) => {
        if (!cancelled && currentRequest.current === request) setError(failure);
      });
    return () => {
      cancelled = true;
      if (startedId && !backgroundIds.current.has(startedId)) {
        const leavingPage = !live.current || !activeRef.current;
        const tracked = liveJobRef.current;
        if (leavingPage && tracked?.id === startedId && tracked.running) {
          promoteJobToBackground(startedId, tracked.binding);
          return;
        }
        void client.account.calendarOverview.stop
          .mutate({ ...binding, id: startedId })
          .catch(() => {});
      }
    };
  }, [request, promoteJobToBackground]);

  useObservedTaskResult(binding, snapshot?.archiveRef, visible && active);
  useEffect(() => {
    if (!id || !binding || !visible || !active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await client.account.calendarOverview.poll.query({
          ...binding,
          id,
          day: day.startsWith(month) ? day : undefined,
          limit: rowLimit,
          includeLogs: false,
          kinds,
        });
        if (cancelled || currentRequest.current !== request || latestKinds.current !== kinds)
          return;
        setError(null);
        setSnapshot((previous) => replaceEqualDeep(previous, result));
        if (
          !result.cancelled &&
          result.controls?.month.state !== 'empty' &&
          (result.hasPending ||
            !result.days.every((value) => value.complete || value.errors.length) ||
            (day.startsWith(month) &&
              !result.complete &&
              !result.days.find((value) => value.day === day)?.errors.length))
        )
          timer = setTimeout(() => void poll(), 500);
      } catch (failure) {
        if (!cancelled && currentRequest.current === request && latestKinds.current === kinds)
          setError(failure);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [id, binding, day, rowLimit, month, visible, active, request, controlRevision, kinds]);

  const retryStart = useCallback(() => {
    setError(null);
    setRevision((value) => value + 1);
  }, []);

  async function control(
    scope: 'month' | 'day',
    action: CalendarControlAction,
    selectedDay?: string,
  ) {
    if (!id || !binding || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await client.account.calendarOverview.control.mutate({
        ...binding,
        id,
        scope,
        action,
        day: selectedDay,
      });
      if (live.current && latestId.current === id) {
        setSnapshot((previous) => replaceEqualDeep(previous, result));
        setControlRevision((value) => value + 1);
      }
    } catch (failure) {
      if (live.current) setError(failure);
    } finally {
      if (live.current) setBusy(false);
    }
  }

  const activeError = error ?? directoryError ?? null;
  const status = useMemo(
    () =>
      Object.fromEntries(
        (snapshot?.days ?? []).map((value) => [
          value.day,
          {
            complete: value.complete && !activeError,
            reason: value.emptyReason,
            paused: value.paused,
          },
        ]),
      ),
    [snapshot?.days, activeError],
  );

  const pickDay = useCallback(
    (value: string) => {
      if (value === day) return;
      setError(null);
      setAutoRefreshPending(false);
      setPreviewSelection(null);
      setPreviewGroupMode('sender');
      setSnapshot((current) =>
        current ? { ...current, rows: [], totalRows: 0, complete: false } : current,
      );
      setDay(value);
      setRowLimit(50);
    },
    [day],
  );

  const changeMonth = useCallback((value: string) => {
    setPreviewSelection(null);
    setPreviewGroupMode('sender');
    setSnapshot(undefined);
    setMonth(value);
    setDay(`${value}-01`);
    setRowLimit(50);
  }, []);

  function changeSourceFilter(value: SourceFilter) {
    if (value === sourceFilter) return;
    latestKinds.current = sourceFilterKinds[value];
    setPreviewSelection(null);
    setPreviewGroupMode('sender');
    setSourceFilter(value);
    setSnapshot(undefined);
    setRowLimit(50);
    setError(null);
  }

  const loadedRows = snapshot?.rows.length ?? 0;
  const totalRows = snapshot?.totalRows ?? 0;
  const loadMore = useCallback(() => {
    setRowLimit((limit) => (loadedRows >= limit ? Math.min(limit + 50, totalRows) : limit));
  }, [loadedRows, totalRows]);

  const locate = useCallback(
    async (target: CalendarTarget, anchor: CalendarAnchor) => {
      if (!id || !binding || busy) return;
      setBusy(true);
      try {
        const result = await client.account.calendarOverview.locate.mutate({
          ...binding,
          id,
          target: {
            kind: target.kind,
            conv: target.conv,
            name: target.name,
            ...(target.hiddenIds ? { hiddenIds: target.hiddenIds } : {}),
          },
          anchor,
        });
        if (!live.current || latestId.current !== id) return;
        onLocate(
          knownByKey.get(calendarTargetKey(result.target)) ?? result.target,
          result.anchor,
          result.record,
        );
      } catch (failure) {
        if (live.current) setError(failure);
      } finally {
        if (live.current) setBusy(false);
      }
    },
    [id, binding, busy, onLocate, knownByKey],
  );

  const latestPreviewSelection = useRef(previewSelection);
  latestPreviewSelection.current = previewSelection;
  const selectConversation = useCallback(
    (target: CalendarTarget, anchor: CalendarAnchor) => {
      if (preview && binding) {
        setError(null);
        const current = latestPreviewSelection.current;
        if (!current || calendarTargetKey(current.target) !== calendarTargetKey(target)) {
          setPreviewGroupMode('sender');
        }
        setPreviewSelection({ target, anchor });
        return;
      }
      void locate(target, anchor);
    },
    [preview, binding, locate],
  );
  const locateFromPreview = useCallback(
    (target: CalendarTarget, anchor: CalendarAnchor, record?: Located['record']) => {
      onLocate(knownByKey.get(calendarTargetKey(target)) ?? target, anchor, record);
    },
    [onLocate, knownByKey],
  );

  const activePreviewKey = previewSelection
    ? calendarTargetKey(previewSelection.target)
    : undefined;
  const activePreviewTarget = previewSelection
    ? (knownByKey.get(activePreviewKey!) ?? previewSelection.target)
    : undefined;
  const previewSenderFilter =
    activePreviewTarget?.kind === 'group' && previewGroupMode === 'sender'
      ? senderFilter
      : undefined;
  const previewSenderKey = calendarSenderFilterKey(previewSenderFilter);
  const activePreviewMemoryKey =
    activePreviewTarget && activePreviewKey
      ? `${day}:${activePreviewKey}:${activePreviewTarget.kind === 'group' ? (previewSenderKey ?? '') : ''}`
      : undefined;
  const savedPreviewScroll = activePreviewMemoryKey
    ? previewScrollMemory.current.get(activePreviewMemoryKey)
    : undefined;
  const rememberPreviewScroll = useCallback(
    (position: { scrollTop: number; atBottom: boolean }) => {
      if (!activePreviewMemoryKey) return;
      previewScrollMemory.current.set(activePreviewMemoryKey, position);
    },
    [activePreviewMemoryKey],
  );
  const activePreviewAnchor = useMemo(() => {
    if (!previewSelection || !activePreviewKey) return undefined;
    const matched = snapshot?.rows.find(
      (row) => calendarTargetKey(row.target) === activePreviewKey,
    );
    return matched?.anchor ?? previewSelection.anchor;
  }, [previewSelection, activePreviewKey, snapshot?.rows]);

  const previewOpen = Boolean(activePreviewTarget && preview && binding);
  const dayNotice = day > today ? '未来日期不统计' : !ready ? '正在读取会话目录…' : undefined;
  const parsedMonth = Number(day.slice(5, 7));
  const parsedDay = Number(day.slice(8, 10));
  const canJumpOnThisDay =
    Boolean(onOpenOnThisDay) &&
    Number.isInteger(parsedMonth) &&
    parsedMonth >= 1 &&
    parsedMonth <= 12 &&
    Number.isInteger(parsedDay) &&
    parsedDay >= 1 &&
    parsedDay <= 31;
  const isEarlyCurrentMonth = month === currentMonth && Number(today.slice(8, 10)) <= 3;

  const progressStatusText = activeError
    ? snapshot
      ? '统计异常中断'
      : '统计未启动'
    : month > currentMonth
      ? '未来日期不统计'
      : !snapshot
        ? '正在准备当月统计…'
        : snapshot.days.some((item) => item.errors.length > 0)
          ? '部分日期统计未完成'
          : (calendarReadLabel(snapshot) ?? (dirty ? '数据有变更' : undefined));

  return (
    <div
      className={`weq-overview-calendar is-page${previewOpen ? ' is-preview-open' : ''}`}
      data-presentation="page"
    >
      <div className="weq-overview-calendar-subhead">
        {!task && !person ? (
          <div className="weq-overview-calendar-scope-toggles" role="group" aria-label="统计包含项">
            <label className="weq-overview-calendar-toggle">
              <input
                type="checkbox"
                checked={includeHidden}
                disabled={busy}
                onChange={(event) => {
                  setPreviewSelection(null);
                  setIncludeHidden(event.target.checked);
                }}
              />
              <span>包含隐藏会话</span>
            </label>
            <label className="weq-overview-calendar-toggle">
              <input
                type="checkbox"
                checked={includeDeleted}
                disabled={busy}
                onChange={(event) => {
                  setPreviewSelection(null);
                  setIncludeDeleted(event.target.checked);
                }}
              />
              <span>包含已删除会话</span>
            </label>
          </div>
        ) : (
          <span className="weq-overview-calendar-scope">
            {task
              ? `任务范围：${task.scopeLabel ?? '会话日历'}`
              : `${person?.name ?? '指定联系人'}，私聊与共同群`}
          </span>
        )}
        <div className="weq-overview-calendar-subhead-actions">
          {headerSlot}
          {isEarlyCurrentMonth ? (
            <button
              type="button"
              className="weq-set-btn weq-set-btn-soft"
              onClick={() => changeMonth(previousMonthOf(month))}
            >
              <ChevronLeft size={15} aria-hidden />
              查看上个月
            </button>
          ) : null}
          {canJumpOnThisDay ? (
            <button
              type="button"
              className="weq-set-btn weq-set-btn-soft"
              title={`查看历年 ${parsedMonth} 月 ${parsedDay} 日的聊天记录`}
              onClick={() => onOpenOnThisDay?.(parsedMonth, parsedDay)}
            >
              <CalendarHeart size={15} aria-hidden />
              历年这一天
            </button>
          ) : null}
        </div>
      </div>

      <div className={`weq-overview-calendar-body${previewOpen ? ' is-preview-open' : ''}`}>
        <div className="weq-overview-calendar-left">
          <MessageCalendar
            minDay={`${CALENDAR_MIN_YEAR}-01-01`}
            maxDay={today}
            fixedWeekCount={false}
            month={month}
            onMonthChange={changeMonth}
            yearOptions={yearOptions}
            days={snapshot?.days}
            dayStatus={status}
            start={day}
            allowEmpty
            onPick={pickDay}
            loading={!activeError && (!ready || !snapshot)}
            hasError={Boolean(activeError)}
            statusText=""
          />
          <CalendarStatisticsProgress
            snapshot={snapshot}
            busy={busy}
            error={activeError}
            onRetry={activeError ? retryStart : undefined}
            statusText={progressStatusText}
            showLogs={false}
            onControl={(scope, action, selectedDay) => void control(scope, action, selectedDay)}
          />
          {activeError && snapshot ? (
            <InlineAlert error={activeError} compact onRetry={retryStart} retrying={busy} />
          ) : null}
        </div>

        <CalendarStatistics
          snapshot={snapshot}
          day={day}
          id={id}
          busy={busy}
          notice={dayNotice}
          error={dayNotice ? undefined : activeError}
          onRetry={activeError ? retryStart : undefined}
          targets={knownByKey}
          activeKey={previewOpen ? activePreviewKey : undefined}
          onLocate={selectConversation}
          onLoadMore={loadMore}
        >
          {canFilterSources ? (
            <SegmentedControl
              label="会话来源"
              options={person ? personSourceOptions : overviewSourceOptions}
              value={effectiveFilter}
              onChange={changeSourceFilter}
              disabled={busy}
            />
          ) : null}
        </CalendarStatistics>

        {previewOpen && activePreviewTarget && activePreviewAnchor && preview && binding ? (
          <CalendarDayPreview
            key={activePreviewMemoryKey}
            target={activePreviewTarget}
            day={day}
            senderFilter={senderFilter}
            groupMode={previewGroupMode}
            onGroupModeChange={setPreviewGroupMode}
            binding={binding}
            context={preview}
            locating={busy || !id}
            initialScrollTop={
              savedPreviewScroll?.atBottom === false ? savedPreviewScroll.scrollTop : undefined
            }
            onScrollPositionChange={rememberPreviewScroll}
            onClose={() => setPreviewSelection(null)}
            onJumpToConversation={() => void locate(activePreviewTarget, activePreviewAnchor)}
            onLocateMessage={locateFromPreview}
          />
        ) : null}
      </div>
    </div>
  );
}
