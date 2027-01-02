import * as timeFormat from '@weq/time';
import { replaceEqualDeep } from '@tanstack/react-query';
import {
  beijingCalendarParts,
  formatBeijingDateKey,
  formatBeijingMonthDay,
} from '@weq/service/on-this-day';
import {
  CALENDAR_SOURCE_ORDER,
  calendarSenderFilterKey,
  calendarTargetKey,
  type CalendarAnchor,
  type CalendarControlAction,
  type CalendarKind,
  type CalendarTarget,
  type ConversationCalendarJob,
} from '@weq/service/conversation-calendar';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Dices,
  Eye,
  History,
  ListTodo,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  RotateCcw,
  Search,
  UserRound,
  UserRoundSearch,
  UsersRound,
  X,
} from 'lucide-react';
import { CalendarDayPreview } from '../../components/CalendarDayPreview';
import { CalendarStatistics } from '../../components/CalendarStatistics';
import { calendarReadLabel } from '../../components/CalendarStatistics.shared';
import { CalendarStatisticsProgress } from '../../components/CalendarStatisticsProgress';
import { EmptyState } from '../../components/EmptyState';
import { InlineAlert } from '../../components/InlineAlert';
import { LoadingIndicator } from '../../components/LoadingIndicator';
import { MessageCalendar, type MessageCalendarDayMark } from '../../components/MessageCalendar';
import { PageShell } from '../../components/PageShell';
import { QqAvatar } from '../../components/QqAvatar';
import { useTabActive } from '../../components/RetainedTabs.shared';
import { SegmentedControl } from '../../components/SegmentedControl';
import { TimeLabel } from '../../components/TimeLabel';
import { WindowedList } from '../../components/WindowedList';
import { useObservedTaskResult } from '../../hooks/useObservedTaskResult';
import type { TaskArchiveRef } from '../../hooks/useTaskArchive';
import { avatarFromGroupCode } from '../../lib/avatarResolver';
import { readCloneHiddenIds } from '../../lib/calendarHiddenMessages';
import type { CalendarTaskOpening, PersonCalendarOpening } from '../../lib/calendarNavigation';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import { beijingDay, type MessageDay } from '../../lib/messageCalendar';
import { filterByName } from '../../lib/nameSearch';
import { client, trpc } from '../../trpc/client';
import { DayMemorySlice } from '../on-this-day/DayMemorySlice';
import { availableModulesForSlice } from '../on-this-day/DayMemorySlice.shared';
import {
  consumePendingOnThisDayAnchor,
  preferencesForAnchor,
} from '../on-this-day/navigationAnchor';
import { OnThisDayDatePicker } from '../on-this-day/OnThisDayDatePicker';
import { SourceFilterPopover } from '../on-this-day/SourceFilterPopover';
import {
  ON_THIS_DAY_ANCHOR_EVENT,
  loadOnThisDayPreferences,
  saveOnThisDayPreferences,
  type OnThisDayAnchorPayload,
  type OnThisDayModuleKey,
  type OnThisDayObjectScope,
  type OnThisDayPreferences,
  type OnThisDayResponseExt,
  type OnThisDayYearSliceExt,
  type SharedDayPreviewRequest,
} from '../on-this-day/types';
import {
  useOnThisDayAvailableYearsQuery,
  useOnThisDayDayQuery,
  useOnThisDayMonthMarksQuery,
  useOnThisDayOnlineEnrichmentQuery,
  useOnThisDayRandomMutation,
} from '../on-this-day/useOnThisDayQueries';
import {
  CALENDAR_OBJECT_SCOPES,
  calendarPersonIdentityKey,
  isDirectQqSearchQuery,
  mergeCalendarContactOptions,
  mergeCalendarGroupOptions,
  previewGroupModeForSharedMessage,
  type CalendarContactOption,
  type CalendarGroupOption,
  type CalendarObjectScopeKind,
  type CalendarWorkspacePageProps,
  type GroupCalendarOpening,
} from './CalendarWorkspacePage.shared';
import '../../styles/conversation-overview-calendar.css';
import '../on-this-day/on-this-day.css';
import './calendar-workspace.css';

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

const MODULE_LABELS: Record<OnThisDayModuleKey, string> = {
  milestones: '节点',
  conversations: '会话',
  highlights: '对话',
  photos: '照片',
  qzone: '空间',
  collections: '收藏与群',
  filesAndEggs: '文件与彩蛋',
};

const MODULE_ORDER: readonly OnThisDayModuleKey[] = [
  'milestones',
  'conversations',
  'highlights',
  'photos',
  'qzone',
  'collections',
  'filesAndEggs',
];

const CALENDAR_MIN_YEAR = 1999;

interface PeerDirectoryRow {
  uid: string;
  uin: string;
  name: string;
  source: 'directory' | 'messages';
  lastMessageTime?: number;
}

interface GroupDirectoryRow {
  groupCode: string;
  groupName: string;
  memberCount: number;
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

interface ActivePreviewState {
  target: CalendarTarget;
  day: string;
  anchor?: CalendarAnchor;
  highlightMsgId?: string;
  highlightRevision: number;
  fromStats: boolean;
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

function toGroupOpening(option: CalendarGroupOption): GroupCalendarOpening {
  return {
    groupCode: option.groupCode,
    name: option.name,
    avatarUrl: option.avatarUrl,
    memberCount: option.memberCount,
  };
}

function shiftDateKey(dateKey: string, delta: number, minDay: string, maxDay: string): string {
  const [y = 2026, m = 1, d = 1] = dateKey.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
  if (next < minDay) return minDay;
  if (next > maxDay) return maxDay;
  return next;
}

function shiftMonthDay(month: number, day: number, delta: number): { month: number; day: number } {
  const d = new Date(Date.UTC(2024, month - 1, day + delta));
  return { month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function buildEmptySingleDaySlice(dateKey: string, todayYear: number): OnThisDayYearSliceExt {
  const year = Number(dateKey.slice(0, 4)) || todayYear;
  const yearsAgo = Math.max(0, todayYear - year);
  return {
    year,
    dateKey,
    yearsAgo,
    eraLabel: yearsAgo === 0 ? '今年' : `${yearsAgo} 年前`,
    totalMessages: 0,
    c2cMessages: 0,
    groupMessages: 0,
    activeConversations: 0,
    conversations: [],
    photos: [],
    expiredPhotoCount: 0,
    highlights: [],
    collections: [],
    groupEssences: [],
    groupBulletins: [],
    anniversaries: [],
    datalineItems: [],
    files: [],
    guildDms: [],
    recalledMessages: [],
    firstSeenMemes: [],
    contactChanges: [],
  };
}

function clampDateForYear(year: number, month: number, day: number, maxDay: string): string {
  const maxD = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const safeDay = Math.min(day, maxD);
  const candidate = formatBeijingDateKey(year, month, safeDay);
  return candidate > maxDay ? maxDay : candidate;
}

export function CalendarWorkspacePage({
  targets = [],
  knownTargets,
  ready = true,
  directoryError,
  sourceRevision,
  binding: providedBinding,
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
  onEnterTimeMachine,
}: CalendarWorkspacePageProps) {
  const titleId = useId();
  const tabActive = useTabActive();
  const utils = trpc.useUtils?.();
  const utilsRef = useRef(utils);
  utilsRef.current = utils;

  const today = beijingDay();
  const todayParts = beijingCalendarParts(Date.now());
  // 保活跨过北京时间午夜时，年份条的“今天”也要随之更新；不能只算一次。
  const [, setTodayTick] = useState(0);
  const todayKeyRef = useRef(`${todayParts.year}-${todayParts.month}-${todayParts.day}`);
  todayKeyRef.current = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const timer = window.setInterval(() => {
      const nextToday = beijingCalendarParts(Date.now());
      const nextKey = `${nextToday.year}-${nextToday.month}-${nextToday.day}`;
      if (nextKey !== todayKeyRef.current) {
        todayKeyRef.current = nextKey;
        setCrossDate((prev) =>
          prev.month === todayParts.month && prev.day === todayParts.day
            ? { month: nextToday.month, day: nextToday.day }
            : prev,
        );
        setTodayTick((value) => value + 1);
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [todayParts.month, todayParts.day]);
  const currentMonth = today.slice(0, 7);
  const currentYear = Number(today.slice(0, 4));
  const minDay = `${CALENDAR_MIN_YEAR}-01-01`;

  const bindingScopeKey = providedBinding
    ? `${providedBinding.expectedAccountUin}:${providedBinding.expectedAccountConfigId}`
    : '';
  const expectedAccountUin = providedBinding?.expectedAccountUin;
  const expectedAccountConfigId = providedBinding?.expectedAccountConfigId;
  const binding = useMemo(
    () =>
      expectedAccountUin && expectedAccountConfigId
        ? { expectedAccountUin, expectedAccountConfigId }
        : null,
    [expectedAccountUin, expectedAccountConfigId],
  );

  // 启动时同步消费来自主页胶囊的待处理锚点（唯一来源：navigationAnchor 契约）
  const [initialAnchor] = useState<OnThisDayAnchorPayload | null>(() => {
    const pending = consumePendingOnThisDayAnchor();
    return task ? null : pending;
  });

  const [activeTask, setActiveTask] = useState<CalendarTaskOpening | null>(() => task ?? null);
  const [scopeKind, setScopeKind] = useState<CalendarObjectScopeKind>(() =>
    initialAnchor ? 'all' : person ? 'person' : initialMode === 'group' ? 'group' : 'all',
  );
  const [selectedPerson, setSelectedPerson] = useState<PersonCalendarOpening | null>(() =>
    initialAnchor ? null : (person ?? null),
  );
  const [selectedGroup, setSelectedGroup] = useState<GroupCalendarOpening | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // 时间跨度：'single-day' (单日 YYYY-MM-DD) vs 'cross-year' (历年同日 MM-DD)
  const [viewSpan, setViewSpan] = useState<'single-day' | 'cross-year'>(() => {
    if (task) return 'single-day';
    if (initialAnchor || initialMode === 'on-this-day') return 'cross-year';
    return 'single-day';
  });
  const [leftCollapsed, setLeftCollapsed] = useState<boolean>(() => {
    if (task) return false;
    if (initialAnchor) return initialAnchor.collapseCalendar !== false;
    return initialMode === 'on-this-day';
  });

  const [month, setMonth] = useState<string>(() => {
    if (task?.month) return task.month;
    if (initialAnchor) {
      return `${String(initialAnchor.year).padStart(4, '0')}-${String(initialAnchor.month).padStart(2, '0')}`;
    }
    return currentMonth;
  });
  const [day, setDay] = useState<string>(() => {
    if (task?.day) return task.day;
    if (task) return `${task.month}-01`;
    if (initialAnchor) {
      return clampDateForYear(initialAnchor.year, initialAnchor.month, initialAnchor.day, today);
    }
    return today;
  });
  const [crossDate, setCrossDate] = useState<{ month: number; day: number }>(() =>
    initialAnchor
      ? { month: initialAnchor.month, day: initialAnchor.day }
      : { month: todayParts.month, day: todayParts.day },
  );

  // 来源偏好 & 模块过滤
  const [preferences, setPreferences] = useState<OnThisDayPreferences>(() => {
    const loaded = loadOnThisDayPreferences();
    return initialAnchor ? preferencesForAnchor(initialAnchor, loaded, todayParts.year) : loaded;
  });
  const [activeModule, setActiveModule] = useState<OnThisDayModuleKey | 'all'>('all');

  // 随机一日 & 锚点高亮状态
  const [blindBoxData, setBlindBoxData] = useState<OnThisDayResponseExt | null>(null);
  const [drawnKeys, setDrawnKeys] = useState<string[]>([]);
  const [travelState, setTravelState] = useState<'idle' | 'flipping' | 'revealing'>('idle');
  const [blindBoxError, setBlindBoxError] = useState<string | null>(null);
  const [activeAnchor, setActiveAnchor] = useState<OnThisDayAnchorPayload | null>(initialAnchor);
  const [highlightAnchorId, setHighlightAnchorId] = useState<string | null>(
    () => initialAnchor?.anchorId ?? null,
  );
  const activeAnchorRef = useRef(activeAnchor);
  activeAnchorRef.current = activeAnchor;
  const pendingAnchorIgnoreRef = useRef(false);
  const pendingAnchorIgnoreTimerRef = useRef<number | null>(null);

  // 单日会话扫描状态（与原 ConversationOverviewCalendar 完全等价，零回归）
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [includeHidden, setIncludeHidden] = useState(() => Boolean(task?.includeHidden));
  const [includeDeleted, setIncludeDeleted] = useState(() => Boolean(task?.includeDeleted));
  const [previewGroupMode, setPreviewGroupMode] = useState<'sender' | 'all'>('sender');
  const [rowLimit, setRowLimit] = useState(50);
  const [previewSelection, setPreviewSelection] = useState<ActivePreviewState | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [scanError, setScanError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [controlRevision, setControlRevision] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [autoRefreshPending, setAutoRefreshPending] = useState(false);
  const [visible, setVisible] = useState(
    typeof document !== 'undefined' ? document.visibilityState === 'visible' : true,
  );

  const stageScrollRef = useRef<HTMLDivElement>(null);
  const revealTimerRef = useRef<number | null>(null);
  const live = useRef(true);
  const backgroundIds = useRef(new Set<string>());
  const sentRefreshRevision = useRef(0);
  const previewScrollMemory = useRef(new Map<string, { scrollTop: number; atBottom: boolean }>());

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      if (revealTimerRef.current !== null) window.clearTimeout(revealTimerRef.current);
    };
  }, []);

  const updatePreferences = useCallback((next: OnThisDayPreferences) => {
    setPreferences(next);
    saveOnThisDayPreferences(next);
  }, []);

  // 监听主页胶囊实时派发的锚点事件（页面已保留挂载时也能直达）
  const applyAnchorPayload = useCallback(
    (payload: OnThisDayAnchorPayload) => {
      setActiveTask(null);
      setPickerOpen(false);
      setBlindBoxData(null);
      setBlindBoxError(null);
      setActiveModule('all');
      setScopeKind('all');
      setSelectedPerson(null);
      setSelectedGroup(null);
      setViewSpan('cross-year');
      setLeftCollapsed(payload.collapseCalendar !== false);
      setCrossDate({ month: payload.month, day: payload.day });
      const targetDay = clampDateForYear(payload.year, payload.month, payload.day, today);
      setDay(targetDay);
      setMonth(targetDay.slice(0, 7));
      setActiveAnchor(payload);
      setHighlightAnchorId(payload.anchorId);
      // 锚点到达时临时放行被关掉的来源，并把筛选切回全部；不改写用户保存的偏好。
      setActiveModule('all');
      setPreferences((prev) => preferencesForAnchor(payload, prev, todayParts.year));
    },
    [today, todayParts.year],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onAnchorEvent = (event: Event) => {
      const detail = (event as CustomEvent<OnThisDayAnchorPayload | undefined>).detail;
      if (!detail || typeof detail.month !== 'number' || typeof detail.day !== 'number') return;
      consumePendingOnThisDayAnchor();
      pendingAnchorIgnoreRef.current = true;
      // 只吸收同一次导航跟随而来的外部参数变更；稍后用户自己的操作照常生效。
      if (pendingAnchorIgnoreTimerRef.current !== null) {
        window.clearTimeout(pendingAnchorIgnoreTimerRef.current);
      }
      pendingAnchorIgnoreTimerRef.current = window.setTimeout(() => {
        pendingAnchorIgnoreRef.current = false;
        pendingAnchorIgnoreTimerRef.current = null;
      }, 200);
      applyAnchorPayload(detail);
    };
    window.addEventListener(ON_THIS_DAY_ANCHOR_EVENT, onAnchorEvent);
    return () => {
      window.removeEventListener(ON_THIS_DAY_ANCHOR_EVENT, onAnchorEvent);
      if (pendingAnchorIgnoreTimerRef.current !== null) {
        window.clearTimeout(pendingAnchorIgnoreTimerRef.current);
        pendingAnchorIgnoreTimerRef.current = null;
      }
    };
  }, [applyAnchorPayload]);

  // 切换账号时重置
  const previousScopeKey = useRef(bindingScopeKey);
  useEffect(() => {
    if (previousScopeKey.current === bindingScopeKey) return;
    previousScopeKey.current = bindingScopeKey;
    setActiveTask(task ?? null);
    setSelectedPerson(person ?? null);
    setSelectedGroup(null);
    setScopeKind(person ? 'person' : initialMode === 'group' ? 'group' : 'all');
    setViewSpan(task ? 'single-day' : initialMode === 'on-this-day' ? 'cross-year' : 'single-day');
    setLeftCollapsed(!task && initialMode === 'on-this-day');
    setPickerOpen(false);
    setSearchQuery('');
    setBlindBoxData(null);
    setBlindBoxError(null);
    setPreviewSelection(null);
    setPreviewGroupMode('sender');
    previewScrollMemory.current.clear();
  }, [bindingScopeKey, initialMode, person, task]);

  // 响应外部 requestRevision / task / person / initialMode 变化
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
    // 胶囊锚点刚落地时，同一次导航带来的外部 requestRevision / person / initialMode 变化
    // 不得覆盖它；这次签名被锚点吸收后，后续用户操作仍正常生效。
    const settledAnchor = activeAnchorRef.current;
    const anchorAbsorbsChange = pendingAnchorIgnoreRef.current && Boolean(settledAnchor);
    pendingAnchorIgnoreRef.current = false;
    if (pendingAnchorIgnoreTimerRef.current !== null) {
      window.clearTimeout(pendingAnchorIgnoreTimerRef.current);
      pendingAnchorIgnoreTimerRef.current = null;
    }
    setBlindBoxData(null);
    setBlindBoxError(null);

    if (anchorAbsorbsChange && !task) {
      applyAnchorPayload(settledAnchor!);
      return;
    }

    if (task) {
      setActiveTask(task);
      setPickerOpen(false);
      setViewSpan('single-day');
      setLeftCollapsed(false);
      setMonth(task.month);
      setDay(task.day ?? `${task.month}-01`);
      return;
    }
    setActiveTask(null);

    const pendingAnchor = consumePendingOnThisDayAnchor();
    if (pendingAnchor) {
      applyAnchorPayload(pendingAnchor);
      return;
    }

    if (person) {
      setSelectedPerson(person);
      setSelectedGroup(null);
      setScopeKind('person');
      setPickerOpen(false);
      setViewSpan('single-day');
      return;
    }
    if (initialMode === 'on-this-day') {
      setPickerOpen(false);
      setViewSpan('cross-year');
      setLeftCollapsed(true);
      setCrossDate({ month: todayParts.month, day: todayParts.day });
      return;
    }
    if (initialMode === 'person') {
      setScopeKind('person');
      setPickerOpen(!selectedPerson);
      return;
    }
    if (initialMode === 'group') {
      setScopeKind('group');
      setPickerOpen(!selectedGroup);
      return;
    }
    if (initialMode === 'overview') {
      setScopeKind('all');
      setPickerOpen(false);
      setViewSpan('single-day');
    }
  }, [
    externalSignature,
    initialMode,
    person,
    task,
    selectedPerson,
    selectedGroup,
    todayParts.month,
    todayParts.day,
    applyAnchorPayload,
  ]);

  const showPersonPicker = !activeTask && scopeKind === 'person' && (!selectedPerson || pickerOpen);
  const showGroupPicker = !activeTask && scopeKind === 'group' && (!selectedGroup || pickerOpen);
  const accountUin = binding?.expectedAccountUin ?? '';

  // 对象挑选器数据
  const peerDirectory = trpc.account.analysisPeerDirectory.useQuery(
    { expectedAccountUin: accountUin },
    {
      enabled: tabActive && showPersonPicker && Boolean(accountUin),
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  );
  const profileDirectory = trpc.account.listProfiles.useQuery(
    { limit: 1000 },
    {
      enabled: tabActive && showPersonPicker && Boolean(accountUin),
      staleTime: 60_000,
      refetchOnWindowFocus: false,
    },
  );
  const groupDirectoryQuery = (
    trpc.account as {
      analysisGroupDirectory?: {
        useQuery?: (
          input: { expectedAccountUin: string },
          options?: { enabled?: boolean; staleTime?: number; refetchOnWindowFocus?: boolean },
        ) => {
          data?: GroupDirectoryRow[];
          isLoading: boolean;
          isError: boolean;
          error: unknown;
          isFetching?: boolean;
          refetch: () => Promise<unknown>;
        };
      };
    }
  ).analysisGroupDirectory?.useQuery;
  const groupDirectory = groupDirectoryQuery
    ? groupDirectoryQuery(
        { expectedAccountUin: accountUin },
        {
          enabled: tabActive && showGroupPicker && Boolean(accountUin),
          staleTime: 30_000,
          refetchOnWindowFocus: false,
        },
      )
    : {
        data: undefined,
        isLoading: false,
        isError: false,
        error: null,
        isFetching: false,
        refetch: async () => undefined,
      };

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
      enabled:
        tabActive && !activeTask && scopeKind === 'person' && Boolean(selectedPerson && binding),
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  );

  const referenceTargets = knownTargets ?? targets;
  const knownByKey = useMemo(
    () => new Map(referenceTargets.map((target) => [calendarTargetKey(target), target])),
    [referenceTargets],
  );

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

  const allGroups = useMemo<CalendarGroupOption[]>(() => {
    const fromDirectory: CalendarGroupOption[] = (groupDirectory.data ?? []).map((row) => ({
      groupCode: row.groupCode,
      name: row.groupName || row.groupCode,
      memberCount: row.memberCount,
      badge: row.source === 'messages' ? '仅本地记录' : '群聊',
      lastMessageTime: row.lastMessageTime ?? 0,
    }));
    const fromTargets: CalendarGroupOption[] = referenceTargets
      .filter((t) => t.kind === 'group')
      .map((t) => ({
        groupCode: t.conv,
        name: t.name,
        avatarUrl: t.avatar,
      }));
    return mergeCalendarGroupOptions([fromDirectory, fromTargets]);
  }, [groupDirectory.data, referenceTargets]);

  const filteredGroups = useMemo(() => {
    const base = filterByName(
      allGroups,
      searchQuery,
      (item) => [item.name],
      (item, needle) =>
        [item.name, item.groupCode, item.badge]
          .filter(Boolean)
          .join('\n')
          .toLocaleLowerCase()
          .includes(needle),
    );
    const trimmed = searchQuery.trim();
    if (isDirectQqSearchQuery(trimmed) && !base.some((item) => item.groupCode === trimmed)) {
      return [
        {
          groupCode: trimmed,
          name: `群 ${trimmed}`,
          avatarUrl: avatarFromGroupCode(trimmed) ?? null,
          badge: '直接查找',
        },
        ...base,
      ];
    }
    return base;
  }, [allGroups, searchQuery]);

  const resolvedPerson = useMemo<PersonCalendarOpening | undefined>(() => {
    if (!selectedPerson) return undefined;
    return {
      ...selectedPerson,
      uid: personTargetsQuery.data?.uid || selectedPerson.uid,
      uin: personTargetsQuery.data?.uin || selectedPerson.uin,
    };
  }, [selectedPerson, personTargetsQuery.data?.uid, personTargetsQuery.data?.uin]);

  const personGroupCodes = useMemo(
    () =>
      personTargetsQuery.data?.groups.map((g) => g.groupCode) ??
      selectedPerson?.knownGroupCodes ??
      undefined,
    [personTargetsQuery.data?.groups, selectedPerson?.knownGroupCodes],
  );

  // 传给 onThisDay 引擎的对象范围
  const objectScope = useMemo<OnThisDayObjectScope>(() => {
    if (!activeTask && scopeKind === 'person' && resolvedPerson) {
      return {
        kind: 'person',
        ...(resolvedPerson.uid ? { uid: resolvedPerson.uid } : {}),
        ...(resolvedPerson.uin ? { uin: resolvedPerson.uin } : {}),
        ...(personGroupCodes?.length ? { groupCodes: personGroupCodes } : {}),
      };
    }
    if (!activeTask && scopeKind === 'group' && selectedGroup) {
      return { kind: 'group', groupCode: selectedGroup.groupCode };
    }
    return { kind: 'all' };
  }, [activeTask, scopeKind, resolvedPerson, personGroupCodes, selectedGroup]);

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
  }, [showPersonPicker, showGroupPicker]);

  // =================== 单日会话后台扫描管线（保留全部既有能力） ===================
  const effectivePerson = !activeTask && scopeKind === 'person' ? resolvedPerson : undefined;
  const useOverviewScan =
    !showPersonPicker &&
    !showGroupPicker &&
    (Boolean(activeTask) ||
      scopeKind === 'all' ||
      (scopeKind === 'person' && Boolean(effectivePerson)));

  const canFilterSources = !activeTask;
  const effectiveFilter: SourceFilter =
    effectivePerson && sourceFilter !== 'c2c' && sourceFilter !== 'group' ? 'all' : sourceFilter;
  const kinds = activeTask?.kinds ?? sourceFilterKinds[canFilterSources ? effectiveFilter : 'all'];
  const latestKinds = useRef(kinds);
  latestKinds.current = kinds;

  const senderFilter = useMemo(() => {
    if (activeTask?.senderFilter) return activeTask.senderFilter;
    if (!effectivePerson) return undefined;
    const uid = effectivePerson.uid?.trim() || undefined;
    const uin = effectivePerson.uin?.trim() || undefined;
    return uid || uin ? { ...(uid ? { uid } : {}), ...(uin ? { uin } : {}) } : undefined;
  }, [activeTask?.senderFilter, effectivePerson]);
  const senderKey = calendarSenderFilterKey(senderFilter);
  const latestSenderFilter = useRef(senderFilter);
  latestSenderFilter.current = senderFilter;
  const latestPerson = useRef(effectivePerson);
  latestPerson.current = effectivePerson;
  const latestDay = useRef(day);
  latestDay.current = day;

  const scanRequest = useMemo(
    () => ({
      month,
      includeHidden: !effectivePerson ? includeHidden : false,
      includeDeleted: !effectivePerson ? includeDeleted : false,
      binding,
      ready: Boolean(activeTask) || (scopeKind === 'person' ? Boolean(effectivePerson) : ready),
      active: tabActive && useOverviewScan,
      visible,
      revision,
      task: activeTask ?? undefined,
      senderKey,
    }),
    [
      month,
      includeHidden,
      includeDeleted,
      binding,
      activeTask,
      scopeKind,
      effectivePerson,
      ready,
      tabActive,
      useOverviewScan,
      visible,
      revision,
      senderKey,
    ],
  );
  const [job, setJob] = useState<{ id: string; request: typeof scanRequest }>();
  const id = job?.request === scanRequest ? job.id : undefined;
  const currentRequest = useRef(scanRequest);
  currentRequest.current = scanRequest;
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
  const activeRef = useRef(tabActive);
  activeRef.current = tabActive;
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
          !scanError &&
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
    if (!autoRefreshPending || !tabActive || !visible) return;
    const timer = setTimeout(() => {
      setAutoRefreshPending(false);
      setDirty(false);
      setRevision((value) => value + 1);
    }, 5000);
    return () => clearTimeout(timer);
  }, [autoRefreshPending, tabActive, visible]);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const changed = () => setVisible(document.visibilityState === 'visible');
    const storageChanged = (event: StorageEvent) => {
      if (!activeTask && event.key?.startsWith('chat-template.hiddenMessages.virtual:clone:')) {
        setRevision((value) => value + 1);
      }
    };
    document.addEventListener('visibilitychange', changed);
    window.addEventListener('storage', storageChanged);
    return () => {
      document.removeEventListener('visibilitychange', changed);
      window.removeEventListener('storage', storageChanged);
    };
  }, [activeTask]);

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
    const {
      month: reqMonth,
      binding: reqBinding,
      ready: reqReady,
      active,
      visible: isVis,
      includeHidden: incH,
      includeDeleted: incD,
    } = scanRequest;
    setSnapshot(undefined);
    setRowLimit(50);
    setJob(undefined);
    setScanError(null);
    setDirty(false);
    setAutoRefreshPending(false);
    if (!active || !isVis || !reqReady || !reqBinding) return;
    let cancelled = false;
    let startedId: string | undefined;
    const start = async () => {
      if (scanRequest.task?.month === reqMonth) {
        return client.account.calendarOverview.start.mutate({
          ...reqBinding,
          mode: 'task',
          taskId: scanRequest.task.taskId,
        });
      }
      const refresh = scanRequest.revision > sentRefreshRevision.current;
      sentRefreshRevision.current = scanRequest.revision;
      const selectedDay = latestDay.current.startsWith(`${reqMonth}-`)
        ? latestDay.current
        : undefined;
      if (latestSenderFilter.current) {
        return client.account.calendarOverview.start.mutate({
          ...reqBinding,
          mode: 'person',
          month: reqMonth,
          day: selectedDay,
          kinds: latestKinds.current,
          senderFilter: latestSenderFilter.current,
          personName: latestPerson.current?.name ?? scanRequest.task?.personName,
          knownGroupCodes: latestPerson.current?.knownGroupCodes,
          allowOnlineCommon: Boolean(latestPerson.current?.allowOnlineCommon),
          refresh,
        });
      }
      const cloneHiddenIds = readCloneHiddenIds(localStorage);
      return client.account.calendarOverview.start.mutate({
        ...reqBinding,
        mode: 'overview',
        month: reqMonth,
        day: selectedDay,
        kinds: latestKinds.current,
        includeHidden: incH,
        includeDeleted: incD,
        ...(cloneHiddenIds ? { cloneHiddenIds } : {}),
        refresh,
      });
    };
    void start()
      .then((result) => {
        if (!result) return;
        startedId = result.id;
        if (result.background) backgroundIds.current.add(result.id);
        if (cancelled || currentRequest.current !== scanRequest) {
          if (!result.background) {
            void client.account.calendarOverview.stop
              .mutate({ ...reqBinding, id: startedId })
              .catch(() => {});
          }
        } else {
          if (result.day) setDay(result.day);
          setJob({ id: startedId, request: scanRequest });
        }
      })
      .catch((failure: unknown) => {
        if (!cancelled && currentRequest.current === scanRequest) setScanError(failure);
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
          .mutate({ ...reqBinding, id: startedId })
          .catch(() => {});
      }
    };
  }, [scanRequest, promoteJobToBackground]);

  useObservedTaskResult(binding, snapshot?.archiveRef, visible && tabActive);

  useEffect(() => {
    if (!id || !binding || !visible || !tabActive || !useOverviewScan) return;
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
        if (cancelled || currentRequest.current !== scanRequest || latestKinds.current !== kinds)
          return;
        setScanError(null);
        setSnapshot((previous) => replaceEqualDeep(previous, result));
        if (
          !result.cancelled &&
          result.controls?.month.state !== 'empty' &&
          (result.hasPending ||
            !result.days.every((value) => value.complete || value.errors.length) ||
            (day.startsWith(month) &&
              !result.complete &&
              !result.days.find((value) => value.day === day)?.errors.length))
        ) {
          timer = setTimeout(() => void poll(), 500);
        }
      } catch (failure) {
        if (!cancelled && currentRequest.current === scanRequest && latestKinds.current === kinds) {
          setScanError(failure);
        }
      }
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    id,
    binding,
    day,
    rowLimit,
    month,
    visible,
    tabActive,
    useOverviewScan,
    scanRequest,
    controlRevision,
    kinds,
  ]);

  // =================== 多源记忆引擎查询（单日 + 历年同日 + 月历标记 + 懒在线补充） ===================
  const parsedDayYear = Number(day.slice(0, 4)) || currentYear;
  const parsedDayMonth = Number(day.slice(5, 7)) || todayParts.month;
  const parsedDayNum = Number(day.slice(8, 10)) || todayParts.day;
  const [calendarYear = currentYear, calendarMonthNum = todayParts.month] = month
    .split('-')
    .map(Number);

  const activeMonthNum = viewSpan === 'cross-year' ? crossDate.month : parsedDayMonth;
  const activeDayNum = viewSpan === 'cross-year' ? crossDate.day : parsedDayNum;
  const activeDateKey =
    viewSpan === 'single-day'
      ? day
      : blindBoxData?.blindBoxYear
        ? formatBeijingDateKey(blindBoxData.blindBoxYear, blindBoxData.month, blindBoxData.day)
        : clampDateForYear(parsedDayYear, crossDate.month, crossDate.day, today);

  const memoryQueryEnabled = tabActive && !showPersonPicker && !showGroupPicker;

  const monthMarksQuery = useOnThisDayMonthMarksQuery(
    {
      year: calendarYear,
      month: calendarMonthNum,
      scope: objectScope,
      chatScope: preferences.chatScope,
      excludeHidden: !includeHidden,
      excludeDeleted: !includeDeleted,
      ...(binding ?? {}),
    },
    {
      enabled: memoryQueryEnabled && !leftCollapsed && Boolean(binding),
      staleTime: 2 * 60_000,
      refetchOnWindowFocus: false,
    },
  );

  const availableYearsQuery = useOnThisDayAvailableYearsQuery(
    { ...(binding ?? {}), scope: objectScope },
    {
      enabled: memoryQueryEnabled,
      staleTime: 10 * 60_000,
      refetchOnWindowFocus: false,
    },
  );

  const memoryDayQuery = useOnThisDayDayQuery(
    {
      month: activeMonthNum,
      day: activeDayNum,
      ...(viewSpan === 'single-day' ? { year: parsedDayYear } : {}),
      includeCurrentYear: viewSpan === 'single-day' ? true : preferences.includeCurrentYear,
      chatScope: preferences.chatScope,
      scope: objectScope,
      includeMail: preferences.includeMail,
      excludeHidden: !includeHidden,
      excludeDeleted: !includeDeleted,
      ...(binding ?? {}),
    },
    {
      enabled: memoryQueryEnabled && !(viewSpan === 'cross-year' && blindBoxData),
      staleTime: 2 * 60_000,
      refetchOnWindowFocus: false,
    },
  );

  const randomMutation = useOnThisDayRandomMutation();

  const memoryData: OnThisDayResponseExt | undefined =
    viewSpan === 'cross-year' && blindBoxData ? blindBoxData : memoryDayQuery.data;

  const isViewingTodayMmDd =
    activeMonthNum === (memoryData?.todayMonth ?? todayParts.month) &&
    activeDayNum === (memoryData?.todayDay ?? todayParts.day);
  const isViewingTodaySingle = day === today;
  // 单日看某个历史年份的同月同日并不是「今天」；在线来源只在今天才值得拉。
  const viewingToday = viewSpan === 'single-day' ? isViewingTodaySingle : isViewingTodayMmDd;

  const matchedYears = useMemo(
    () => (memoryData?.years ?? []).map((slice) => slice.year),
    [memoryData?.years],
  );

  const onlineQuery = useOnThisDayOnlineEnrichmentQuery(
    {
      month: activeMonthNum,
      day: activeDayNum,
      ...(viewSpan === 'single-day' ? { year: parsedDayYear } : { years: matchedYears }),
      scope: objectScope,
      includeQzone: preferences.showQzone && isViewingTodayMmDd,
      includeSignatures: true,
      includeAvatars: true,
      includeSports: true,
      includeMail: preferences.includeMail,
      ...(binding ?? {}),
    },
    {
      enabled:
        memoryQueryEnabled &&
        scopeKind !== 'group' &&
        // 在线来源只有「今日」才有意义；翻看历史单日不做无效补全。
        viewingToday &&
        (viewSpan === 'cross-year'
          ? Boolean(memoryData && memoryData.years.length > 0)
          : Boolean(memoryData)) &&
        (preferences.showQzone || preferences.includeMail),
      staleTime: 10 * 60_000,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );
  const enrichment = onlineQuery.data ?? null;

  // 合并年份条（Year-Strip Bridge）：历年同日 + 当前对象真实有记录的年份（降序）
  const scopedToObject = scopeKind !== 'all';
  const yearStripYears = useMemo(() => {
    const set = new Set<number>();
    if (!scopedToObject) set.add(parsedDayYear);
    for (const y of availableYearsQuery.data ?? []) set.add(y);
    for (const y of memoryData?.availableYears ?? []) set.add(y);
    for (const slice of memoryData?.years ?? []) set.add(slice.year);
    if (blindBoxData?.blindBoxYear) set.add(blindBoxData.blindBoxYear);
    return [...set].filter((y) => y >= CALENDAR_MIN_YEAR && y <= currentYear).sort((a, b) => b - a);
  }, [
    scopedToObject,
    availableYearsQuery.data,
    memoryData,
    blindBoxData?.blindBoxYear,
    parsedDayYear,
    currentYear,
  ]);

  // 将 getMonthMarks 转为 MessageCalendar 的 dayMarks（以及群聊模式下的 days 密度）
  const { monthDayMarks, groupScopeDays } = useMemo(() => {
    const marks: Record<string, MessageCalendarDayMark> = {};
    const groupDays: MessageDay[] = [];
    const list = monthMarksQuery.data?.dayList ?? Object.values(monthMarksQuery.data?.days ?? {});
    for (const item of list) {
      if (!item?.dateKey) continue;
      if (scopeKind === 'group') {
        groupDays.push({ day: item.dateKey, count: item.messageCount ?? 0 });
      }
      const hasMilestone = Boolean(item.hasBirthday || item.hasAnniversary);
      const hasPhoto = Boolean(
        item.sources?.includes('chat_photo') || item.sources?.includes('qzone_memory'),
      );
      const hasMemory = Boolean(
        item.hasOnThisDayMemories ||
          item.hasCollection ||
          item.hasEssence ||
          (item.specialCount ?? 0) > 0,
      );
      if (hasMilestone || hasPhoto || hasMemory) {
        const parts: string[] = [];
        if (item.hasBirthday) parts.push('好友生日');
        if (item.hasAnniversary) parts.push('纪念周年');
        if (item.hasCollection) parts.push('收藏');
        if (item.hasEssence) parts.push('群精华');
        if (!parts.length && hasMemory) parts.push('含历年记忆');
        marks[item.dateKey] = {
          hasMilestone,
          hasPhoto,
          hasMemory,
          label: parts.join('、'),
        };
      }
    }
    return { monthDayMarks: marks, groupScopeDays: groupDays };
  }, [monthMarksQuery.data, scopeKind]);

  // 单日模式切片（确保当日会话槽位始终可见，不因记忆为空而消失）
  const singleDaySlice = useMemo<OnThisDayYearSliceExt>(() => {
    const matched = memoryData?.years.find((s) => s.dateKey === day || s.year === parsedDayYear);
    return matched ?? buildEmptySingleDaySlice(day, currentYear);
  }, [memoryData?.years, day, parsedDayYear, currentYear]);

  // 计算当前存在的模块列表用于动态模块筛选筹码
  const availableModules = useMemo(() => {
    const merged = new Set<OnThisDayModuleKey>();
    if (viewSpan === 'single-day') {
      const set = availableModulesForSlice(singleDaySlice, {
        enrichment,
        responseBirthdays: memoryData?.birthdays,
        includeResponseBirthdays: true,
        hasExternalConversations: true,
        preferences,
      });
      for (const m of set) merged.add(m);
    } else {
      const years = memoryData?.years ?? [];
      years.forEach((slice, index) => {
        const set = availableModulesForSlice(slice, {
          enrichment,
          responseBirthdays: memoryData?.birthdays,
          includeResponseBirthdays: index === 0,
          preferences,
        });
        for (const m of set) merged.add(m);
      });
    }
    return MODULE_ORDER.filter((m) => merged.has(m));
  }, [viewSpan, singleDaySlice, memoryData?.years, memoryData?.birthdays, enrichment, preferences]);

  useEffect(() => {
    if (activeModule !== 'all' && !availableModules.includes(activeModule)) {
      setActiveModule('all');
    }
  }, [activeModule, availableModules]);

  // 胶囊锚点滚动 + 轻高亮脉冲
  useEffect(() => {
    if (viewSpan !== 'cross-year' || !highlightAnchorId || !memoryData?.years.length) return;
    if (activeAnchor && activeAnchor.anchorId !== highlightAnchorId) return;
    const container = stageScrollRef.current;
    if (!container) return;
    const escaped = highlightAnchorId.replace(/["\\]/g, '\\$&');
    const targetEl =
      container.querySelector<HTMLElement>(`[data-anchor-id="${escaped}"]`) ??
      (activeAnchor?.year
        ? container.querySelector<HTMLElement>(`[data-year-slice="${activeAnchor.year}"]`)
        : null);
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    const timer = window.setTimeout(() => setHighlightAnchorId(null), 2400);
    return () => window.clearTimeout(timer);
  }, [viewSpan, highlightAnchorId, memoryData?.years.length, activeAnchor]);

  // =================== 交互事件处理 ===================
  const retryStart = useCallback(() => {
    setScanError(null);
    setRevision((value) => value + 1);
  }, []);

  async function control(
    scope: 'month' | 'day',
    action: CalendarControlAction,
    selectedDay?: string,
  ) {
    if (!id || !binding || busy) return;
    setBusy(true);
    setScanError(null);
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
      if (live.current) setScanError(failure);
    } finally {
      if (live.current) setBusy(false);
    }
  }

  const pickSingleDay = useCallback(
    (nextDay: string) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDay)) return;
      setScanError(null);
      setAutoRefreshPending(false);
      setBlindBoxData(null);
      setBlindBoxError(null);
      setPreviewSelection(null);
      setPreviewGroupMode('sender');
      setViewSpan('single-day');
      if (nextDay !== day) {
        setSnapshot((current) =>
          current && nextDay.startsWith(`${month}-`)
            ? { ...current, rows: [], totalRows: 0, complete: false }
            : current,
        );
      }
      setDay(nextDay);
      setMonth(nextDay.slice(0, 7));
      setCrossDate({
        month: Number(nextDay.slice(5, 7)) || todayParts.month,
        day: Number(nextDay.slice(8, 10)) || todayParts.day,
      });
      setRowLimit(50);
    },
    [day, month, todayParts.month, todayParts.day],
  );

  const changeMonth = useCallback(
    (value: string) => {
      setPreviewSelection(null);
      setPreviewGroupMode('sender');
      setSnapshot(undefined);
      setRowLimit(50);
      if (viewSpan === 'cross-year') {
        // 历年同日模式切月：保留原来的日号（超出当月天数时收到月末），主舞台与左栏同步。
        const nextMonth = Number(value.slice(5, 7)) || todayParts.month;
        const nextYear = Number(value.slice(0, 4)) || calendarYear;
        const daysInMonth = new Date(Date.UTC(nextYear, nextMonth, 0)).getUTCDate();
        const nextDay = Math.min(crossDate.day, daysInMonth);
        setCrossDate({ month: nextMonth, day: nextDay });
        setBlindBoxData(null);
        setBlindBoxError(null);
        setActiveModule('all');
        setDay(`${value}-${String(nextDay).padStart(2, '0')}`);
        setMonth(value);
        return;
      }
      setMonth(value);
      setDay(`${value}-01`);
    },
    [viewSpan, crossDate.day, calendarYear, todayParts.month],
  );

  const handleScopeKindChange = useCallback(
    (next: CalendarObjectScopeKind) => {
      if (activeTask) {
        setActiveTask(null);
        onTaskDismiss?.();
      }
      setBlindBoxData(null);
      setBlindBoxError(null);
      setPreviewSelection(null);
      setSearchQuery('');
      setScopeKind(next);
      if (next === 'all') {
        setPickerOpen(false);
        setSelectedGroup(null);
        onPersonChange?.(null);
      } else if (next === 'person') {
        setSelectedGroup(null);
        setPickerOpen(!selectedPerson);
      } else {
        setSelectedPerson(null);
        onPersonChange?.(null);
        setPickerOpen(!selectedGroup);
      }
    },
    [activeTask, onPersonChange, onTaskDismiss, selectedPerson, selectedGroup],
  );

  const handleSelectContact = useCallback(
    (option: CalendarContactOption) => {
      const next = toPersonOpening(option);
      setActiveTask(null);
      setScopeKind('person');
      setSelectedPerson(next);
      setSelectedGroup(null);
      setPickerOpen(false);
      setSearchQuery('');
      setPreviewSelection(null);
      onPersonChange?.(next);
    },
    [onPersonChange],
  );

  const handleSelectGroup = useCallback(
    (option: CalendarGroupOption) => {
      const next = toGroupOpening(option);
      setActiveTask(null);
      setScopeKind('group');
      setSelectedGroup(next);
      setSelectedPerson(null);
      setPickerOpen(false);
      setSearchQuery('');
      setPreviewSelection(null);
      onPersonChange?.(null);
    },
    [onPersonChange],
  );

  const handleExitTask = useCallback(() => {
    setActiveTask(null);
    setScopeKind('all');
    setPickerOpen(false);
    setViewSpan('single-day');
    onTaskDismiss?.();
  }, [onTaskDismiss]);

  const handleSwitchCrossYear = useCallback(() => {
    setBlindBoxData(null);
    setBlindBoxError(null);
    setViewSpan('cross-year');
    setCrossDate({ month: parsedDayMonth, day: parsedDayNum });
    stageScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [parsedDayMonth, parsedDayNum]);

  const handleSwitchYearPill = useCallback(
    (targetYear: number) => {
      const targetDay = clampDateForYear(targetYear, activeMonthNum, activeDayNum, today);
      pickSingleDay(targetDay);
    },
    [activeMonthNum, activeDayNum, today, pickSingleDay],
  );

  const handleSelectCrossMonthDay = useCallback(
    (m: number, d: number) => {
      setBlindBoxData(null);
      setBlindBoxError(null);
      setActiveModule('all');
      if (viewSpan === 'cross-year') {
        setCrossDate({ month: m, day: d });
        const synced = clampDateForYear(parsedDayYear, m, d, today);
        setDay(synced);
        setMonth(synced.slice(0, 7));
      } else {
        pickSingleDay(clampDateForYear(parsedDayYear, m, d, today));
      }
    },
    [viewSpan, parsedDayYear, today, pickSingleDay],
  );

  const handlePrevDay = useCallback(() => {
    if (viewSpan === 'cross-year') {
      const prev = shiftMonthDay(activeMonthNum, activeDayNum, -1);
      handleSelectCrossMonthDay(prev.month, prev.day);
    } else {
      pickSingleDay(shiftDateKey(day, -1, minDay, today));
    }
  }, [
    viewSpan,
    activeMonthNum,
    activeDayNum,
    handleSelectCrossMonthDay,
    pickSingleDay,
    day,
    minDay,
    today,
  ]);

  const handleNextDay = useCallback(() => {
    if (viewSpan === 'cross-year') {
      const next = shiftMonthDay(activeMonthNum, activeDayNum, 1);
      handleSelectCrossMonthDay(next.month, next.day);
    } else {
      pickSingleDay(shiftDateKey(day, 1, minDay, today));
    }
  }, [
    viewSpan,
    activeMonthNum,
    activeDayNum,
    handleSelectCrossMonthDay,
    pickSingleDay,
    day,
    minDay,
    today,
  ]);

  const handleBackToday = useCallback(() => {
    setBlindBoxData(null);
    setBlindBoxError(null);
    if (viewSpan === 'cross-year') {
      setCrossDate({ month: todayParts.month, day: todayParts.day });
      setDay(today);
      setMonth(currentMonth);
    } else {
      pickSingleDay(today);
    }
  }, [viewSpan, todayParts.month, todayParts.day, today, currentMonth, pickSingleDay]);

  const handleRandomDay = useCallback(async () => {
    if (randomMutation.isLoading) return;
    setBlindBoxError(null);
    setTravelState('flipping');
    if (revealTimerRef.current !== null) {
      window.clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }

    const startedAt = performance.now();
    try {
      const result = await randomMutation.mutateAsync({
        excludeDateKeys: drawnKeys.slice(-60),
        excludeCurrentDay: true,
        includeCurrentYear: preferences.includeCurrentYear,
        chatScope: preferences.chatScope,
        scope: objectScope,
        excludeHidden: !includeHidden,
        excludeDeleted: !includeDeleted,
        ...(binding ?? {}),
      });
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      const elapsed = performance.now() - startedAt;
      if (!reduced && elapsed < 220) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 220 - elapsed));
      }
      setBlindBoxData(result);
      setViewSpan('cross-year');
      setCrossDate({ month: result.month, day: result.day });
      if (result.blindBoxYear) {
        const key = formatBeijingDateKey(result.blindBoxYear, result.month, result.day);
        setDay(key);
        setMonth(key.slice(0, 7));
        setDrawnKeys((prev) => (prev.includes(key) ? prev : [...prev.slice(-79), key]));
      }
      setTravelState('revealing');
      stageScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
      revealTimerRef.current = window.setTimeout(() => {
        setTravelState('idle');
        revealTimerRef.current = null;
      }, 480);
    } catch (error) {
      setTravelState('idle');
      setBlindBoxError(error instanceof Error ? error.message : '随机切换日期失败，请稍后再试');
    }
  }, [
    randomMutation,
    drawnKeys,
    preferences.includeCurrentYear,
    preferences.chatScope,
    objectScope,
    includeHidden,
    includeDeleted,
    binding,
  ]);

  function changeSourceFilter(value: SourceFilter) {
    if (value === sourceFilter) return;
    latestKinds.current = sourceFilterKinds[value];
    setPreviewSelection(null);
    setPreviewGroupMode('sender');
    setSourceFilter(value);
    setSnapshot(undefined);
    setRowLimit(50);
    setScanError(null);
  }

  const loadedRows = snapshot?.rows.length ?? 0;
  const totalRows = snapshot?.totalRows ?? 0;
  const loadMore = useCallback(() => {
    setRowLimit((limit) => (loadedRows >= limit ? Math.min(limit + 50, totalRows) : limit));
  }, [loadedRows, totalRows]);

  const locateViaJob = useCallback(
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
        if (live.current) setScanError(failure);
      } finally {
        if (live.current) setBusy(false);
      }
    },
    [id, binding, busy, onLocate, knownByKey],
  );

  // 统一打开右侧共享 CalendarDayPreview 抽屉（单日会话 / 历年会话 / 对话片段 / 照片 / 群精华通用！）
  const openSharedPreview = useCallback(
    (req: SharedDayPreviewRequest) => {
      if (preview && binding) {
        if (req.kind === 'group') {
          setPreviewGroupMode(previewGroupModeForSharedMessage(req, senderFilter));
        }
        const targetKey = `${req.kind}:${req.conv}`;
        const existing = knownByKey.get(targetKey);
        const target: CalendarTarget = existing ?? {
          kind: req.kind,
          conv: req.conv,
          name: req.name || req.conv,
          avatar: req.avatar ?? null,
          ancestors: [],
        };
        setPreviewSelection((prev) => ({
          target,
          day: req.day,
          anchor: {
            id: req.msgId ?? '',
            seq: req.msgSeq ?? '',
            time: req.sendTime ?? 0,
          },
          highlightMsgId: req.msgId,
          highlightRevision: (prev?.highlightRevision ?? 0) + 1,
          fromStats: false,
        }));
        return;
      }
      if (onOpenGapPreview && (req.kind === 'c2c' || req.kind === 'group')) {
        onOpenGapPreview({
          kind: req.kind,
          conv: req.conv,
          title: req.name,
          msgId: req.msgId,
          msgSeq: req.msgSeq,
          senderUid: req.senderUid,
          senderUin: req.senderUin,
        });
        return;
      }
      if (
        onLocateMessage &&
        (req.kind === 'c2c' || req.kind === 'group') &&
        (req.msgId || req.msgSeq)
      ) {
        onLocateMessage({
          kind: req.kind,
          conv: req.conv,
          msgId: req.msgId,
          msgSeq: req.msgSeq,
          sendTime: req.sendTime,
        });
        return;
      }
      if (req.kind === 'c2c' || req.kind === 'group') {
        onOpenConversation?.({ kind: req.kind, conv: req.conv });
      }
    },
    [
      preview,
      binding,
      knownByKey,
      senderFilter,
      onOpenGapPreview,
      onLocateMessage,
      onOpenConversation,
    ],
  );

  const selectConversationFromStats = useCallback(
    (target: CalendarTarget, anchor: CalendarAnchor) => {
      if (preview && binding) {
        setScanError(null);
        setPreviewSelection((prev) => {
          if (!prev || calendarTargetKey(prev.target) !== calendarTargetKey(target)) {
            setPreviewGroupMode('sender');
          }
          return {
            target,
            day,
            anchor,
            highlightMsgId: undefined,
            highlightRevision: (prev?.highlightRevision ?? 0) + 1,
            fromStats: true,
          };
        });
        return;
      }
      void locateViaJob(target, anchor);
    },
    [preview, binding, day, locateViaJob],
  );

  const locateFromPreview = useCallback(
    (target: CalendarTarget, anchor: CalendarAnchor, record?: Located['record']) => {
      onLocate(knownByKey.get(calendarTargetKey(target)) ?? target, anchor, record);
    },
    [onLocate, knownByKey],
  );

  // 右侧预览抽屉解析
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
    activePreviewTarget && activePreviewKey && previewSelection
      ? `${previewSelection.day}:${activePreviewKey}:${activePreviewTarget.kind === 'group' ? (previewSenderKey ?? '') : ''}`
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
    if (previewSelection.fromStats) {
      const matched = snapshot?.rows.find(
        (row) => calendarTargetKey(row.target) === activePreviewKey,
      );
      if (matched?.anchor) return matched.anchor;
    }
    return previewSelection.anchor;
  }, [previewSelection, activePreviewKey, snapshot?.rows]);

  const previewOpen = Boolean(activePreviewTarget && previewSelection && preview && binding);
  // 从单日会话列表打开预览时，目标消息同样要透传；否则大群锚点只能停在第一页。
  const previewTargetMsgId =
    previewSelection?.highlightMsgId ??
    (previewSelection?.fromStats ? activePreviewAnchor?.id : undefined);

  const activeError = scanError ?? directoryError ?? null;
  const dayStatus = useMemo(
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

  const yearOptions = useMemo(() => {
    const startYear = Math.min(CALENDAR_MIN_YEAR, currentYear);
    return Array.from({ length: currentYear - startYear + 1 }, (_, index) =>
      String(startYear + index),
    );
  }, [currentYear]);

  const dayNotice =
    day > today
      ? '未来日期不统计'
      : !(Boolean(activeTask) || (scopeKind === 'person' ? Boolean(effectivePerson) : ready))
        ? '正在读取会话目录…'
        : undefined;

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

  const selectedContactKey = calendarPersonIdentityKey(selectedPerson);
  const pickerLoading = showPersonPicker
    ? (peerDirectory.isLoading || profileDirectory.isLoading) && allContacts.length === 0
    : groupDirectory.isLoading && allGroups.length === 0;
  const pickerError = showPersonPicker
    ? peerDirectory.isError && allContacts.length === 0
      ? peerDirectory.error
      : null
    : groupDirectory.isError && allGroups.length === 0
      ? groupDirectory.error
      : null;

  const personGroupCount = personTargetsQuery.isSuccess
    ? personTargetsQuery.data.groups.length
    : null;

  const crossYearLoading =
    viewSpan === 'cross-year' &&
    ((!blindBoxData && memoryDayQuery.isLoading) || travelState === 'flipping');
  const crossYearError =
    blindBoxError ||
    (viewSpan === 'cross-year' && !blindBoxData && memoryDayQuery.error instanceof Error
      ? memoryDayQuery.error.message
      : null);

  const emptyCrossTitle =
    memoryData && !memoryData.hasAnyHistory
      ? '暂无本地聊天记录'
      : preferences.includeCurrentYear
        ? `${formatBeijingMonthDay(activeMonthNum, activeDayNum)} 没有聊天记录`
        : `往年 ${formatBeijingMonthDay(activeMonthNum, activeDayNum)} 没有聊天记录`;

  const crossYearCount =
    viewSpan === 'cross-year'
      ? (memoryData?.totalYears ?? memoryData?.years.length ?? 0)
      : yearStripYears.length;

  const singleDayConversationsSlot =
    scopeKind === 'group' && selectedGroup ? (
      <div className="weq-timecal-group-day-card">
        <span className="weq-calendar-person-avatar" aria-hidden>
          <QqAvatar
            url={selectedGroup.avatarUrl || avatarFromGroupCode(selectedGroup.groupCode, 100)}
            size={34}
          />
        </span>
        <div className="weq-calendar-person-meta">
          <strong>{selectedGroup.name}</strong>
          <small>
            {day} · {singleDaySlice.totalMessages} 条消息
          </small>
        </div>
        <button
          type="button"
          className="weq-calendar-inline-btn"
          onClick={() =>
            openSharedPreview({
              kind: 'group',
              conv: selectedGroup.groupCode,
              name: selectedGroup.name,
              avatar: selectedGroup.avatarUrl,
              day,
            })
          }
        >
          <Eye size={14} aria-hidden />
          <span>预览当日群聊</span>
        </button>
      </div>
    ) : (
      <CalendarStatistics
        snapshot={snapshot}
        day={day}
        id={id}
        busy={busy}
        notice={dayNotice}
        error={dayNotice ? undefined : activeError}
        onRetry={activeError ? retryStart : undefined}
        targets={knownByKey}
        activeKey={previewOpen && previewSelection?.day === day ? activePreviewKey : undefined}
        onLocate={selectConversationFromStats}
        onLoadMore={loadMore}
      >
        {canFilterSources ? (
          <SegmentedControl
            label="会话来源"
            options={effectivePerson ? personSourceOptions : overviewSourceOptions}
            value={effectiveFilter}
            onChange={changeSourceFilter}
            disabled={busy}
          />
        ) : null}
      </CalendarStatistics>
    );

  return (
    <section
      className="weq-calendar-workspace"
      aria-labelledby={titleId}
      data-calendar-mode={
        activeTask ? 'task' : viewSpan === 'cross-year' ? 'on-this-day' : scopeKind
      }
      data-calendar-span={viewSpan}
    >
      <PageShell
        titleId={titleId}
        title="时光日历"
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
          <div className="weq-timecal-top-actions">
            <SegmentedControl
              label="对象范围"
              options={CALENDAR_OBJECT_SCOPES}
              value={activeTask ? null : scopeKind}
              onChange={handleScopeKindChange}
            />
            {!activeTask ? (
              <>
                <button
                  type="button"
                  className={`weq-calendar-inline-btn weq-timecal-random-btn${randomMutation.isLoading ? ' is-busy' : ''}`}
                  disabled={randomMutation.isLoading}
                  onClick={() => void handleRandomDay()}
                >
                  <Dices size={14} className="weq-otd-dice-icon" aria-hidden />
                  <span>{randomMutation.isLoading ? '抽取中…' : '随机一日'}</span>
                </button>
                <button
                  type="button"
                  className="weq-calendar-inline-btn is-accent"
                  disabled={activeDateKey > today}
                  title={
                    activeDateKey > today
                      ? '未来日期不可进入时光机'
                      : `进入时光机，回到 ${activeDateKey}`
                  }
                  onClick={() => onEnterTimeMachine?.(activeDateKey)}
                >
                  <History size={14} aria-hidden />
                  <span>回到这一天</span>
                </button>
              </>
            ) : null}
          </div>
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
        ) : scopeKind === 'person' && selectedPerson ? (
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
        ) : scopeKind === 'group' && selectedGroup ? (
          <div className="weq-calendar-person-bar">
            <span className="weq-calendar-person-avatar" aria-hidden>
              <QqAvatar
                url={selectedGroup.avatarUrl || avatarFromGroupCode(selectedGroup.groupCode, 100)}
                size={32}
              />
            </span>
            <div className="weq-calendar-person-meta">
              <strong>{selectedGroup.name}</strong>
              <small>
                群号 {selectedGroup.groupCode}
                {selectedGroup.memberCount ? ` · ${selectedGroup.memberCount} 人` : ''}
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
                  <UsersRound size={14} aria-hidden />
                  <span>更换群聊</span>
                </>
              )}
            </button>
          </div>
        ) : null}

        <div className="weq-calendar-workspace-body">
          {showPersonPicker ? (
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
                      title={
                        searchQuery.trim() ? '未找到匹配联系人' : '选择一位联系人查看单人时光日历'
                      }
                      body={
                        searchQuery.trim()
                          ? '可换个昵称、备注，或直接输入完整 QQ 号查找私聊与共同群。'
                          : '支持按好友、群成员或 QQ 号查看其私聊及共同群聊的每日记录与历年同日。'
                      }
                    />
                  </div>
                )}
              </div>
            </div>
          ) : showGroupPicker ? (
            <div className="weq-calendar-picker" aria-label="选择群聊">
              <div className="weq-calendar-picker-head">
                <label className="weq-calendar-picker-search">
                  <Search size={15} aria-hidden />
                  <input
                    type="search"
                    aria-label="搜索群聊"
                    placeholder="搜索群名称或直接输入群号"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                  />
                </label>
                {selectedGroup ? (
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
                  <div className="weq-calendar-picker-placeholder">
                    <LoadingIndicator>正在读取群聊目录…</LoadingIndicator>
                  </div>
                ) : pickerError ? (
                  <div className="weq-calendar-picker-placeholder">
                    <InlineAlert
                      error={pickerError}
                      fallback="读取群聊目录失败"
                      onRetry={() => void groupDirectory.refetch()}
                      retrying={Boolean(groupDirectory.isFetching)}
                    />
                  </div>
                ) : filteredGroups.length ? (
                  <WindowedList
                    items={filteredGroups}
                    height={pickerHeight}
                    rowHeight={58}
                    itemKey={(item) => item.groupCode}
                    resetKey={searchQuery}
                    label="群聊候选列表"
                    renderItem={(item) => {
                      const isSelected = selectedGroup?.groupCode === item.groupCode;
                      return (
                        <button
                          type="button"
                          className={`weq-calendar-contact-row${isSelected ? ' is-selected' : ''}`}
                          aria-pressed={isSelected}
                          data-calendar-group={item.groupCode}
                          onClick={() => handleSelectGroup(item)}
                        >
                          <span className="weq-calendar-contact-avatar" aria-hidden>
                            <QqAvatar
                              url={item.avatarUrl || avatarFromGroupCode(item.groupCode, 100)}
                              size={34}
                            />
                          </span>
                          <span className="weq-calendar-contact-body">
                            <span className="weq-calendar-contact-name">
                              <strong>{item.name}</strong>
                              {item.badge ? <em>{item.badge}</em> : null}
                            </span>
                            <small>
                              群号 {item.groupCode}
                              {item.memberCount ? ` · ${item.memberCount} 人` : ''}
                            </small>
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
                      icon={<UsersRound />}
                      title={searchQuery.trim() ? '未找到匹配群聊' : '选择一个群聊查看群时光日历'}
                      body="可搜索群名或直接输入完整群号，查看该群的每日记录、群精华、公告与历年同日。"
                    />
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div
              className={`weq-timecal-layout${leftCollapsed ? ' is-left-collapsed' : ''}${previewOpen ? ' is-preview-open' : ''}`}
            >
              {/* 可折叠左侧月历栏 */}
              {!leftCollapsed ? (
                <aside className="weq-timecal-left" aria-label="月历与统计进度">
                  <MessageCalendar
                    minDay={minDay}
                    maxDay={today}
                    fixedWeekCount={false}
                    month={month}
                    onMonthChange={changeMonth}
                    yearOptions={yearOptions}
                    days={scopeKind === 'group' ? groupScopeDays : snapshot?.days}
                    dayStatus={scopeKind === 'group' ? undefined : dayStatus}
                    dayMarks={monthDayMarks}
                    start={day}
                    allowEmpty
                    onPick={pickSingleDay}
                    loading={
                      scopeKind === 'group'
                        ? monthMarksQuery.isLoading
                        : !activeError && (!ready || !snapshot)
                    }
                    hasError={scopeKind === 'group' ? false : Boolean(activeError)}
                    statusText=""
                  />
                  {scopeKind !== 'group' ? (
                    <>
                      <CalendarStatisticsProgress
                        snapshot={snapshot}
                        busy={busy}
                        error={activeError}
                        onRetry={activeError ? retryStart : undefined}
                        statusText={progressStatusText}
                        showLogs={false}
                        onControl={(sc, action, selectedDay) =>
                          void control(sc, action, selectedDay)
                        }
                      />
                      {activeError && snapshot ? (
                        <InlineAlert
                          error={activeError}
                          compact
                          onRetry={retryStart}
                          retrying={busy}
                        />
                      ) : null}
                    </>
                  ) : null}
                  {!activeTask && scopeKind === 'all' ? (
                    <div className="weq-timecal-left-toggles" role="group" aria-label="统计包含项">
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
                  ) : null}
                </aside>
              ) : null}

              {/* 主舞台：紧凑 Year-Strip Bridge + 动态模块切片流 */}
              <div className="weq-timecal-main">
                <header className="weq-timecal-stage-head">
                  <div className="weq-timecal-head-row">
                    <button
                      type="button"
                      className="weq-timecal-collapse-btn"
                      aria-label={leftCollapsed ? '展开月历' : '收起月历'}
                      aria-expanded={!leftCollapsed}
                      title={leftCollapsed ? '展开左侧月历' : '收起左侧月历'}
                      onClick={() => setLeftCollapsed((prev) => !prev)}
                    >
                      {leftCollapsed ? (
                        <PanelLeftOpen size={15} aria-hidden />
                      ) : (
                        <PanelLeftClose size={15} aria-hidden />
                      )}
                    </button>

                    {/* Year-Strip Bridge */}
                    <nav className="weq-timecal-year-strip" aria-label="年份与历年切换">
                      <button
                        type="button"
                        className={`weq-timecal-year-pill is-bridge${viewSpan === 'cross-year' ? ' is-active' : ''}`}
                        aria-pressed={viewSpan === 'cross-year'}
                        onClick={handleSwitchCrossYear}
                      >
                        <span>历年同日</span>
                        {crossYearCount > 0 ? (
                          <span className="weq-timecal-year-count">({crossYearCount}年)</span>
                        ) : null}
                      </button>
                      <span className="weq-timecal-year-sep" aria-hidden />
                      {yearStripYears.map((y) => {
                        const isActiveYear = viewSpan === 'single-day' && parsedDayYear === y;
                        return (
                          <button
                            key={y}
                            type="button"
                            className={`weq-timecal-year-pill${isActiveYear ? ' is-active' : ''}`}
                            aria-pressed={isActiveYear}
                            onClick={() => handleSwitchYearPill(y)}
                          >
                            {y}
                          </button>
                        );
                      })}
                    </nav>

                    <div className="weq-timecal-date-cluster">
                      <div className="weq-otd-date-nav" role="group" aria-label="切换日期">
                        <button
                          type="button"
                          className="weq-otd-icon-btn"
                          aria-label="前一天"
                          title="前一天"
                          disabled={viewSpan === 'single-day' && day <= minDay}
                          onClick={handlePrevDay}
                        >
                          <ChevronLeft size={15} />
                        </button>
                        <OnThisDayDatePicker
                          month={activeMonthNum}
                          day={activeDayNum}
                          todayMonth={todayParts.month}
                          todayDay={todayParts.day}
                          onSelect={handleSelectCrossMonthDay}
                        />
                        <button
                          type="button"
                          className="weq-otd-icon-btn"
                          aria-label="后一天"
                          title="后一天"
                          disabled={viewSpan === 'single-day' && day >= today}
                          onClick={handleNextDay}
                        >
                          <ChevronRight size={15} />
                        </button>
                      </div>

                      {(
                        viewSpan === 'single-day'
                          ? !isViewingTodaySingle
                          : !isViewingTodayMmDd || Boolean(blindBoxData)
                      ) ? (
                        <button
                          type="button"
                          className="weq-calendar-inline-btn"
                          onClick={handleBackToday}
                        >
                          <RotateCcw size={13} aria-hidden />
                          <span>今天</span>
                        </button>
                      ) : null}

                      <SourceFilterPopover
                        preferences={preferences}
                        onChange={updatePreferences}
                        showYearRange={viewSpan === 'cross-year'}
                        showChatScope={scopeKind !== 'group'}
                        includeHidden={
                          !activeTask && scopeKind === 'all' ? includeHidden : undefined
                        }
                        includeDeleted={
                          !activeTask && scopeKind === 'all' ? includeDeleted : undefined
                        }
                        onIncludeHiddenChange={
                          !activeTask && scopeKind === 'all'
                            ? (checked) => {
                                setPreviewSelection(null);
                                setIncludeHidden(checked);
                              }
                            : undefined
                        }
                        onIncludeDeletedChange={
                          !activeTask && scopeKind === 'all'
                            ? (checked) => {
                                setPreviewSelection(null);
                                setIncludeDeleted(checked);
                              }
                            : undefined
                        }
                      />
                    </div>
                  </div>

                  {availableModules.length > 1 ? (
                    <div className="weq-otd-module-chips" role="group" aria-label="按模块筛选">
                      <button
                        type="button"
                        className={`weq-otd-chip-toggle${activeModule === 'all' ? ' is-on' : ''}`}
                        aria-pressed={activeModule === 'all'}
                        onClick={() => setActiveModule('all')}
                      >
                        全部
                      </button>
                      {availableModules.map((mod) => (
                        <button
                          key={mod}
                          type="button"
                          className={`weq-otd-chip-toggle${activeModule === mod ? ' is-on' : ''}`}
                          aria-pressed={activeModule === mod}
                          onClick={() => setActiveModule(mod)}
                        >
                          {MODULE_LABELS[mod]}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </header>

                <div ref={stageScrollRef} className={`weq-timecal-body is-${travelState}`}>
                  {viewSpan === 'single-day' ? (
                    <DayMemorySlice
                      slice={singleDaySlice}
                      mode="single-day"
                      enrichment={enrichment}
                      responseBirthdays={memoryData?.birthdays}
                      includeResponseBirthdays
                      preferences={preferences}
                      activeModule={activeModule}
                      conversationsSlot={singleDayConversationsSlot}
                      onOpenDayPreview={openSharedPreview}
                      onOpenGapPreview={onOpenGapPreview}
                      onLocateMessage={onLocateMessage}
                      onOpenConversation={onOpenConversation}
                      onEnterTimeMachine={onEnterTimeMachine}
                    />
                  ) : crossYearError ? (
                    <div className="weq-otd-state-card" role="alert">
                      <EmptyState
                        variant="compact"
                        icon={<AlertCircle />}
                        title="读取历年记录失败"
                        body={crossYearError}
                        action={
                          <button
                            type="button"
                            className="weq-set-btn"
                            onClick={() => {
                              setBlindBoxError(null);
                              void memoryDayQuery.refetch();
                            }}
                          >
                            <RefreshCw size={14} aria-hidden />
                            <span>重新读取</span>
                          </button>
                        }
                      />
                    </div>
                  ) : crossYearLoading ? (
                    <div className="weq-otd-loading" role="status" aria-live="polite">
                      <div className="weq-otd-skeleton-spread">
                        <div className="weq-otd-skeleton-line is-lg" />
                        <div className="weq-otd-skeleton-pills">
                          <span className="weq-otd-skeleton-pill" />
                          <span className="weq-otd-skeleton-pill" />
                          <span className="weq-otd-skeleton-pill" />
                        </div>
                        <div className="weq-otd-skeleton-grid">
                          <span className="weq-otd-skeleton-card" />
                          <span className="weq-otd-skeleton-card" />
                        </div>
                      </div>
                      <LoadingIndicator>
                        {travelState === 'flipping'
                          ? '正在随机查找有记录的一天…'
                          : '正在读取历年同日记忆…'}
                      </LoadingIndicator>
                    </div>
                  ) : !memoryData || memoryData.years.length === 0 ? (
                    <div className="weq-otd-empty-card">
                      <EmptyState
                        icon={<FEATURE_ICONS.onThisDay />}
                        title={emptyCrossTitle}
                        body={
                          memoryData && !memoryData.hasAnyHistory
                            ? '当前账号还没有可读取的历史消息，切换有记录的账号或导入备份后即可查看。'
                            : '这一天没有记录，可以点击「随机一日」发现其他有记忆的日子。'
                        }
                        action={
                          !memoryData || memoryData.hasAnyHistory ? (
                            <div className="weq-otd-empty-actions">
                              <button
                                type="button"
                                className="weq-set-btn weq-set-btn-primary"
                                disabled={randomMutation.isLoading}
                                onClick={() => void handleRandomDay()}
                              >
                                <Dices size={15} aria-hidden />
                                <span>随机一日</span>
                              </button>
                              {!isViewingTodayMmDd ? (
                                <button
                                  type="button"
                                  className="weq-set-btn"
                                  onClick={handleBackToday}
                                >
                                  <RotateCcw size={14} aria-hidden />
                                  <span>回到今天</span>
                                </button>
                              ) : null}
                            </div>
                          ) : undefined
                        }
                      />
                    </div>
                  ) : (
                    <div className="weq-otd-timeline">
                      {memoryData.years.map((slice, index) => (
                        <DayMemorySlice
                          key={slice.year}
                          slice={slice}
                          mode="cross-year"
                          enrichment={enrichment}
                          responseBirthdays={memoryData.birthdays}
                          includeResponseBirthdays={index === 0}
                          preferences={preferences}
                          activeModule={activeModule}
                          isBlindBoxFocus={Boolean(
                            memoryData.isBlindBox && memoryData.blindBoxYear === slice.year,
                          )}
                          highlightAnchorId={highlightAnchorId}
                          onOpenDayPreview={openSharedPreview}
                          onOpenGapPreview={onOpenGapPreview}
                          onLocateMessage={onLocateMessage}
                          onOpenConversation={onOpenConversation}
                          onOpenInCalendar={pickSingleDay}
                          onEnterTimeMachine={onEnterTimeMachine}
                        />
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* 共享右侧 CalendarDayPreview 抽屉（单日 & 历年同日共用，支持 msgId 滚动高亮） */}
              {previewOpen && activePreviewTarget && previewSelection && preview && binding ? (
                <div className="weq-timecal-preview">
                  <CalendarDayPreview
                    key={activePreviewMemoryKey}
                    target={activePreviewTarget}
                    day={previewSelection.day}
                    senderFilter={previewSenderFilter}
                    groupMode={previewGroupMode}
                    onGroupModeChange={setPreviewGroupMode}
                    binding={binding}
                    context={preview}
                    locating={busy || (previewSelection.fromStats && !id)}
                    highlightMsgId={previewTargetMsgId}
                    highlightRevision={previewSelection.highlightRevision}
                    initialScrollTop={
                      !previewTargetMsgId && savedPreviewScroll?.atBottom === false
                        ? savedPreviewScroll.scrollTop
                        : undefined
                    }
                    onScrollPositionChange={rememberPreviewScroll}
                    onClose={() => setPreviewSelection(null)}
                    onJumpToConversation={() => {
                      if (previewSelection.fromStats && activePreviewAnchor) {
                        void locateViaJob(activePreviewTarget, activePreviewAnchor);
                      } else if (
                        onLocateMessage &&
                        (activePreviewTarget.kind === 'c2c' ||
                          activePreviewTarget.kind === 'group') &&
                        (activePreviewAnchor?.id || activePreviewAnchor?.seq)
                      ) {
                        onLocateMessage({
                          kind: activePreviewTarget.kind,
                          conv: activePreviewTarget.conv,
                          msgId: activePreviewAnchor.id || undefined,
                          msgSeq: activePreviewAnchor.seq || undefined,
                          sendTime: activePreviewAnchor.time || undefined,
                        });
                      } else if (
                        activePreviewTarget.kind === 'c2c' ||
                        activePreviewTarget.kind === 'group'
                      ) {
                        onOpenConversation?.({
                          kind: activePreviewTarget.kind,
                          conv: activePreviewTarget.conv,
                        });
                      }
                    }}
                    onLocateMessage={locateFromPreview}
                  />
                </div>
              ) : null}
            </div>
          )}
        </div>
      </PageShell>
    </section>
  );
}
