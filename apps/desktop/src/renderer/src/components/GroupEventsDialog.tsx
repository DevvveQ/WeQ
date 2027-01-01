/**
 * 群聊事件窗口：顶栏平级切换「时间线 / 发言合集 / 漫画」，整理聊天记录进入独立确认弹层。
 *
 * 时间线页默认展示全部已保存事件，按北京时间天分组；右上角「整理聊天记录」打开紧凑弹层确认范围并开始整理。
 * 漫画页独立选择事件与生成，仅本地保存，不会自动发送。
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  BookImage,
  Brush,
  Check,
  ChevronDown,
  Clapperboard,
  Clock,
  Cog,
  Copy,
  Cpu,
  Eye,
  EyeOff,
  FileWarning,
  Fish,
  FlaskConical,
  Gamepad2,
  Image as ImageIcon,
  Images,
  Library,
  ListChecks,
  ListTree,
  Loader2,
  MapPin,
  MessageSquare,
  MessageSquareQuote,
  Moon,
  Newspaper,
  NotebookPen,
  Palette,
  PenLine,
  Radio,
  RotateCcw,
  ScrollText,
  Search,
  Sparkles,
  Trash2,
  UserRound,
  Users,
  WandSparkles,
  Waves,
  X,
  Zap,
} from 'lucide-react';
import {
  COMIC_IMAGE_SIZE_LABELS,
  DEFAULT_COMIC_IMAGE_SIZE,
  DEFAULT_GROUP_EVENTS_TUNING,
  effectiveMaxComicEvents,
} from '@weq/service/group-events-tuning';
import {
  COMIC_STYLES,
  COMIC_STYLE_IDS,
  GROUP_EVENTS_MAX_COMIC_EVENTS,
  type ComicStyleId,
} from '@weq/service/group-event-styles';
import type {
  GroupComic,
  GroupEvent,
  GroupEventsJobSnapshot,
  GroupEventsPendingGap,
  GroupQuote,
  PreparedComic,
} from '@weq/service';
import { trpc } from '../trpc/client';
import { useDialog } from './Dialog.shared';
import { Avatar } from '../im-template/template/primitives';
import { resolveAvatar } from '../lib/avatarResolver';
import { isMemberUin, type GroupMemberLookup } from '../lib/groupMemberRefresh';
import { useGroupMemberResolver } from '../hooks/useGroupMemberResolver';
import type { GroupMemberWire, UserProfileWire } from '../views/workspace/types';
import { Modal } from './Dialog';
import { EmptyState } from './EmptyState';
import { OverlayLayer } from './OverlayLayer';
import { GROUP_EVENTS_FRAME } from './groupDialogFrames.shared';
import { cn } from '../im-template/template/classNames';
import { requestOpenSettings } from '../lib/callSettingsBridge';
import { useComicPreviewWindow } from '../state/comicPreviewWindow';
import {
  DAY_SEC,
  enclosingMinuteInputs,
  eventOverlapsRange,
  FILTER_OPTIONS,
  formatAutoStatusLine,
  formatCompletedJobSummary,
  formatEventTimePill,
  formatFailureLabel,
  formatMsFull,
  formatSecFull,
  formatSecRange,
  formatSourceChipTime,
  formatSpanLabel,
  groupTimelineEntriesByDay,
  jobPhaseLabel,
  nowSec,
  ORGANIZE_OPTIONS,
  resolveComicRequestRange,
  resolveFilterRange,
  resolveOrganizeRange,
  secToInput,
  sortEventsNewestFirst,
  type CustomInputs,
  type FilterPreset,
  type OrganizePreset,
  type ResolvedRange,
} from './GroupEventsDialog.shared';
import { GroupNewspaperTab } from './groupEvents/GroupNewspaperTab';
import { GroupRadioTab } from './groupEvents/GroupRadioTab';
import '../styles/group-events-frame.css';
import '../styles/group-events.css';
import '../styles/group-events-ext.css';

type EventsTab = 'events' | 'quotes' | 'comics' | 'newspaper' | 'radio';

function eventWeight(event: GroupEvent): number {
  return event.evidence.length * 10 + event.participants.length;
}

function comicStyleIcon(id: ComicStyleId) {
  switch (id) {
    case 'classic':
      return <BookImage size={15} aria-hidden />;
    case 'scp_dossier':
      return <FileWarning size={15} aria-hidden />;
    case 'noir_detective':
      return <Moon size={15} aria-hidden />;
    case 'pixel_rpg':
      return <Gamepad2 size={15} aria-hidden />;
    case 'cyberpunk_hud':
      return <Cpu size={15} aria-hidden />;
    case 'showa_kidan':
      return <ScrollText size={15} aria-hidden />;
    case 'steampunk_blueprint':
      return <Cog size={15} aria-hidden />;
    case 'alchemist_botanical':
      return <FlaskConical size={15} aria-hidden />;
    case 'wasteland_radio':
      return <Radio size={15} aria-hidden />;
    case 'ukiyo_e':
      return <Waves size={15} aria-hidden />;
    case 'golden_age_comic':
      return <Zap size={15} aria-hidden />;
    case 'deep_sea_log':
      return <Fish size={15} aria-hidden />;
    case 'phantom_thief':
      return <Eye size={15} aria-hidden />;
    case 'scrapbook_diary':
      return <NotebookPen size={15} aria-hidden />;
    case 'custom':
      return <Brush size={15} aria-hidden />;
  }
}

type TimelineEntry =
  | { kind: 'event'; key: string; time: number; event: GroupEvent }
  | { kind: 'quote'; key: string; time: number; quote: GroupQuote };

function defaultCustomInputs(nowMs = Date.now()): CustomInputs {
  const end = nowSec(nowMs);
  return { fromText: secToInput(end - DAY_SEC), toText: secToInput(end) };
}

function ComicSkeleton({ label }: { label: string }) {
  return (
    <div className="weq-ge-skeleton" role="status" aria-live="polite">
      <div className="weq-ge-skeleton-label">
        <Sparkles size={14} aria-hidden />
        <span>{label}</span>
      </div>
      <div className="weq-ge-skeleton-page" aria-hidden>
        <div className="weq-ge-skeleton-panel is-tall" />
        <div className="weq-ge-skeleton-row">
          <div className="weq-ge-skeleton-panel" />
          <div className="weq-ge-skeleton-panel" />
        </div>
        <div className="weq-ge-skeleton-panel is-short" />
      </div>
    </div>
  );
}

/** 安静的浅底分段切换（复用弹窗页签语言），避免与主提交按钮抢视觉重心。 */
function QuietFilterSwitch<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (next: T) => void;
}) {
  return (
    <div className="weq-ge-tabs weq-ge-quiet-switch" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          className={cn('weq-ge-tab', value === option.value && 'is-active')}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function CustomTimeInputs({
  mode,
  value,
  resolved,
  onChange,
}: {
  mode: 'filter' | 'organize';
  value: CustomInputs;
  resolved: ResolvedRange;
  onChange: (next: CustomInputs) => void;
}) {
  const maxInput = secToInput(nowSec());
  const organizeWarn =
    mode === 'organize' &&
    resolved.kind === 'bounded' &&
    (resolved.clampedToNow || resolved.longSpan);
  return (
    <div className="weq-ge-custom-wrap">
      <div className="weq-group-events-custom-range">
        <label>
          <span>开始</span>
          <input
            type="datetime-local"
            className="weq-set-input"
            max={maxInput}
            step={60}
            value={value.fromText}
            onChange={(e) => onChange({ ...value, fromText: e.target.value })}
          />
        </label>
        <label>
          <span>结束</span>
          <input
            type="datetime-local"
            className="weq-set-input"
            max={maxInput}
            step={60}
            value={value.toText}
            onChange={(e) => onChange({ ...value, toText: e.target.value })}
          />
        </label>
        <button
          type="button"
          className="weq-set-btn"
          onClick={() => onChange({ ...value, toText: secToInput(nowSec()) })}
        >
          设为现在
        </button>
        <span className="weq-ge-tz-tag">北京时间</span>
      </div>
      {resolved.kind === 'invalid' ? (
        <p className="weq-ge-inline-note is-error" role="alert">
          <AlertTriangle size={13} aria-hidden />
          <span>{resolved.error}</span>
        </p>
      ) : organizeWarn ? (
        <p className="weq-ge-inline-note is-warn" role="status">
          <AlertTriangle size={13} aria-hidden />
          <span>
            {[
              resolved.clampedToNow ? `结束时间将截止至 ${formatSecFull(resolved.to)}` : null,
              resolved.longSpan ? '跨度超过 7 天，消息较多时建议分段整理' : null,
            ]
              .filter(Boolean)
              .join('；')}
          </span>
        </p>
      ) : null}
    </div>
  );
}

export function GroupEventsDialog({
  groupId,
  groupName,
  profiles,
  lookupMembers,
  onClose,
  onLocateSource,
}: {
  groupId: string;
  groupName: string;
  profiles: ReadonlyMap<string, UserProfileWire>;
  lookupMembers: GroupMemberLookup<GroupMemberWire>;
  onClose: () => void;
  onLocateSource?: (seq: string, msgId: string) => void;
}) {
  const showError = useDialog((s) => s.showError);
  const confirmDialog = useDialog((s) => s.confirm);
  const organizeTitleId = useId();
  const utils = trpc.useUtils();
  const [tab, setTab] = useState<EventsTab>('events');
  const [collectionQuery, setCollectionQuery] = useState('');
  const [showQuotes, setShowQuotes] = useState(false);
  const [filter, setFilter] = useState<FilterPreset>('all');
  const [filterCustom, setFilterCustom] = useState<CustomInputs>(() => defaultCustomInputs());
  const [organizeOpen, setOrganizeOpen] = useState(false);
  const [organizePreset, setOrganizePreset] = useState<OrganizePreset>('24h');
  const [organizeCustom, setOrganizeCustom] = useState<CustomInputs>(() => defaultCustomInputs());
  const [clockMs, setClockMs] = useState(() => Date.now());

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectionTouched, setSelectionTouched] = useState(false);
  const [style, setStyle] = useState<ComicStyleId>('classic');
  const [customStyle, setCustomStyle] = useState('');
  const [anonymous, setAnonymous] = useState(false);
  const [extraPrompt, setExtraPrompt] = useState('');
  const [prepared, setPrepared] = useState<PreparedComic | null>(null);
  const [characterDescriptions, setCharacterDescriptions] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [localJob, setLocalJob] = useState<GroupEventsJobSnapshot | null>(null);
  const [dismissedJobKey, setDismissedJobKey] = useState<string | null>(null);
  const [sourceFeedback, setSourceFeedback] = useState<string | null>(null);
  const previewComicId = useComicPreviewWindow((state) =>
    state.request?.groupId === groupId ? state.request.comic.id : null,
  );
  const [hoveredEventId, setHoveredEventId] = useState<string | null>(null);
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);
  const [styleInitialized, setStyleInitialized] = useState(false);
  const [enablingAuto, setEnablingAuto] = useState(false);

  const statusQuery = trpc.settings.groupEvents.getStatus.useQuery(undefined, {
    refetchOnWindowFocus: false,
  });
  const stateQuery = trpc.account.groupEvents.getGroupState.useQuery(
    { groupId },
    {
      refetchOnWindowFocus: false,
      refetchInterval: (data) =>
        localJob?.status === 'running' || data?.job?.status === 'running' ? 1500 : false,
    },
  );
  const status = statusQuery.data;
  const maxComicEvents = effectiveMaxComicEvents(
    status?.maxComicEvents ?? GROUP_EVENTS_MAX_COMIC_EVENTS,
    status?.maxComicPanels ?? DEFAULT_GROUP_EVENTS_TUNING.maxComicPanels,
  );
  const comicImageSize = status?.comicImageSize ?? DEFAULT_COMIC_IMAGE_SIZE;
  const comicOrientationLabel = COMIC_IMAGE_SIZE_LABELS[comicImageSize].short;
  const firstWindowHours = status?.firstWindowHours ?? DEFAULT_GROUP_EVENTS_TUNING.firstWindowHours;
  const analysisMode = status?.analysisMode;
  const state = stateQuery.data;
  const job = localJob ?? state?.job ?? null;
  const running = job?.status === 'running';

  useEffect(() => {
    if (statusQuery.data && !styleInitialized) {
      setStyle(statusQuery.data.comicStyle);
      setCustomStyle(statusQuery.data.customStylePrompt);
      setAnonymous(statusQuery.data.comicDefaultAnonymous === true);
      setStyleInitialized(true);
    }
  }, [statusQuery.data, styleInitialized]);

  const invalidateState = useCallback(async (): Promise<void> => {
    await Promise.all([
      utils.account.groupEvents.getGroupState.invalidate({ groupId }),
      utils.account.groupEvents.getGroupSettings?.invalidate?.({ groupId }),
    ]);
  }, [utils, groupId]);

  trpc.account.groupEvents.onJob.useSubscription(
    { groupId },
    {
      onData: (next) => {
        setLocalJob(next);
        setDismissedJobKey(null);
        setClockMs(Date.now());
        if (next.status !== 'running' || next.partial) invalidateState();
      },
    },
  );

  const reanalyze = trpc.account.groupEvents.reanalyze.useMutation();
  const cancelJob = trpc.account.groupEvents.cancel.useMutation();
  const retryJob = trpc.account.groupEvents.retry.useMutation();
  const dismissFailed = trpc.account.groupEvents.dismissLastFailed?.useMutation?.();
  const deleteEvent = trpc.account.groupEvents.deleteEvent.useMutation();
  const deleteQuote = trpc.account.groupEvents.deleteQuote.useMutation();
  const prepareComic = trpc.account.groupEvents.prepareComic.useMutation();
  const generateComic = trpc.account.groupEvents.generateComic.useMutation();
  const retryComic = trpc.account.groupEvents.retryComic.useMutation();
  const deleteComic = trpc.account.groupEvents.deleteComic.useMutation();
  const setGroupSettings = trpc.account.groupEvents.setGroupSettings?.useMutation?.();

  const filterRange = useMemo(
    () => resolveFilterRange(filter, filterCustom, clockMs),
    [filter, filterCustom, clockMs],
  );
  const pendingGap = state?.pendingGap ?? null;
  const organizeRange = useMemo(
    () => resolveOrganizeRange(organizePreset, organizeCustom, clockMs, pendingGap),
    [organizePreset, organizeCustom, clockMs, pendingGap],
  );

  const events = useMemo(() => sortEventsNewestFirst(state?.events ?? []), [state?.events]);
  const quotes = useMemo(() => state?.quotes ?? [], [state?.quotes]);
  const comics = state?.comics ?? [];
  const readyComicCount = useMemo(
    () => comics.filter((comic) => comic.status === 'ready').length,
    [comics],
  );
  const failedComicCount = useMemo(
    () => comics.filter((comic) => comic.status === 'failed').length,
    [comics],
  );
  const pendingComicCount = useMemo(
    () => comics.filter((comic) => comic.status === 'pending').length,
    [comics],
  );

  const rangeEvents = useMemo(() => {
    if (filterRange.kind === 'all') return events;
    if (filterRange.kind === 'invalid') return [];
    return events.filter((event) => eventOverlapsRange(event, filterRange.from, filterRange.to));
  }, [events, filterRange]);

  const rangeQuotes = useMemo(() => {
    if (filterRange.kind === 'all') return quotes;
    if (filterRange.kind === 'invalid') return [];
    return quotes.filter((quote) => quote.time >= filterRange.from && quote.time < filterRange.to);
  }, [quotes, filterRange]);
  const timelineEntries = useMemo<TimelineEntry[]>(() => {
    const list: TimelineEntry[] = rangeEvents.map((event) => ({
      kind: 'event',
      key: `event:${event.id}`,
      time: event.startTime,
      event,
    }));
    if (showQuotes) {
      for (const quote of rangeQuotes) {
        list.push({ kind: 'quote', key: `quote:${quote.id}`, time: quote.time, quote });
      }
    }
    return list.sort((a, b) => {
      if (b.time !== a.time) return b.time - a.time;
      if (a.kind !== b.kind) return a.kind === 'event' ? -1 : 1;
      return a.key.localeCompare(b.key);
    });
  }, [rangeEvents, rangeQuotes, showQuotes]);
  const timelineEntryGroups = useMemo(
    () => groupTimelineEntriesByDay(timelineEntries, clockMs),
    [timelineEntries, clockMs],
  );
  const filteredQuotes = useMemo(() => {
    const keyword = collectionQuery.trim().toLowerCase();
    if (!keyword) return quotes;
    return quotes.filter(
      (quote) =>
        quote.content.toLowerCase().includes(keyword) ||
        quote.reason.toLowerCase().includes(keyword) ||
        quote.senderName.toLowerCase().includes(keyword),
    );
  }, [quotes, collectionQuery]);

  const { missingMembers, resolveMembers } = useGroupMemberResolver(0, lookupMembers);
  useEffect(() => {
    const missing = new Set<string>();
    for (const event of rangeEvents) {
      for (const { uid } of event.participants) {
        if (!isMemberUin(uid) && !isMemberUin(profiles.get(uid)?.uin ?? '')) missing.add(uid);
      }
    }
    for (const quote of quotes) {
      const uid = quote.senderUid;
      if (!isMemberUin(uid) && !isMemberUin(profiles.get(uid)?.uin ?? '')) missing.add(uid);
    }
    resolveMembers(groupId, missing, new Set(), () => true);
  }, [groupId, rangeEvents, quotes, profiles, resolveMembers]);

  function participantAvatar(uid: string) {
    const profile = profiles.get(uid);
    const uin = [uid, profile?.uin, missingMembers[groupId]?.[uid]?.uin].find(
      (value) => value && isMemberUin(value),
    );
    return resolveAvatar({ uin, profileAvatarUrl: profile?.avatarUrl, size: 100 });
  }

  useEffect(() => {
    const valid = new Set(rangeEvents.map((event) => event.id));
    setSelectedIds((prev) => {
      const next = new Set(selectionTouched ? [...prev].filter((id) => valid.has(id)) : []);
      if (!selectionTouched) {
        const main = [...rangeEvents]
          .sort((a, b) => eventWeight(b) - eventWeight(a))
          .slice(0, maxComicEvents)
          .map((event) => event.id);
        for (const id of main) next.add(id);
      }
      return prev.size === next.size && [...prev].every((id) => next.has(id)) ? prev : next;
    });
  }, [rangeEvents, selectionTouched, maxComicEvents]);

  const selectedEvents = useMemo(
    () => rangeEvents.filter((event) => selectedIds.has(event.id)),
    [rangeEvents, selectedIds],
  );
  const comicRange = useMemo(
    () => resolveComicRequestRange(filterRange, selectedEvents),
    [filterRange, selectedEvents],
  );
  const selectionKey = JSON.stringify(selectedEvents.map((e) => [e.id, e.updatedAt]));
  useEffect(() => {
    setPrepared(null);
    setCharacterDescriptions({});
  }, [comicRange?.from, comicRange?.to, anonymous, selectionKey]);

  const tooManySelected = selectedEvents.length > maxComicEvents;

  const pickFilter = (next: FilterPreset) => {
    const now = Date.now();
    setClockMs(now);
    if (next === 'custom' && filter !== 'custom') {
      setFilterCustom(
        filterRange.kind === 'bounded'
          ? enclosingMinuteInputs(filterRange.from, filterRange.to)
          : defaultCustomInputs(now),
      );
    }
    setFilter(next);
  };

  async function updateGroupAutoSetting(
    patch: { enabled?: boolean; autoAnalyze?: boolean | null },
    errorTitle: string,
  ): Promise<void> {
    if (!setGroupSettings || enablingAuto) return;
    setEnablingAuto(true);
    try {
      await setGroupSettings.mutateAsync({ groupId, patch });
      await invalidateState();
    } catch (error) {
      showError(errorTitle, error instanceof Error ? error.message : String(error));
      void invalidateState();
    } finally {
      setEnablingAuto(false);
    }
  }

  async function runReanalyze(override?: { from: number; to: number }): Promise<void> {
    if (busy || running) return;
    const now = Date.now();
    setClockMs(now);
    let targetFrom: number;
    let targetTo: number;
    if (override) {
      targetFrom = override.from;
      targetTo = override.to;
    } else {
      const target = resolveOrganizeRange(organizePreset, organizeCustom, now, pendingGap);
      if (target.kind !== 'bounded') {
        showError('时间范围无效', target.kind === 'invalid' ? target.error : '请先选择时间范围');
        return;
      }
      targetFrom = target.from;
      targetTo = target.to;
    }
    setBusy('reanalyze');
    setOrganizeOpen(false);
    setSourceFeedback(null);
    setDismissedJobKey(null);
    try {
      const snapshot = await reanalyze.mutateAsync({ groupId, from: targetFrom, to: targetTo });
      setLocalJob(snapshot);
      invalidateState();
    } catch (error) {
      showError('整理失败', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  function openOrganizeDialog(initialPreset?: OrganizePreset): void {
    const now = Date.now();
    setClockMs(now);
    const chosen: OrganizePreset =
      initialPreset ??
      (pendingGap ? 'gap' : filter === 'today' ? 'today' : filter === '7d' ? '7d' : '24h');
    setOrganizePreset(chosen);
    if (filter === 'custom' && !initialPreset) {
      setOrganizePreset('custom');
      setOrganizeCustom(filterCustom);
    }
    setOrganizeOpen(true);
  }

  async function runFillGap(gap: GroupEventsPendingGap): Promise<void> {
    setOrganizePreset('custom');
    setOrganizeCustom(enclosingMinuteInputs(gap.from, gap.to));
    await runReanalyze({ from: gap.from, to: gap.to });
  }

  async function runCancel(): Promise<void> {
    try {
      await cancelJob.mutateAsync({ groupId });
      invalidateState();
    } catch (error) {
      showError('取消整理失败', error instanceof Error ? error.message : String(error));
    }
  }

  async function runRetry(): Promise<void> {
    if (busy || running) return;
    setBusy('retry-job');
    setDismissedJobKey(null);
    try {
      const snapshot = await retryJob.mutateAsync({ groupId });
      setLocalJob(snapshot);
      invalidateState();
    } catch (error) {
      showError('重试整理失败', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  async function runDismissFailed(): Promise<void> {
    if (busy || !dismissFailed) return;
    setBusy('dismiss-failed');
    try {
      await dismissFailed.mutateAsync({ groupId });
      setLocalJob((prev) => (prev?.status === 'failed' ? null : prev));
      setDismissedJobKey(null);
      invalidateState();
    } catch (error) {
      showError('忽略失败提示失败', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  async function runDeleteEvent(eventId: string): Promise<void> {
    if (busy || running) return;
    try {
      await deleteEvent.mutateAsync({ groupId, eventId });
      setSelectedIds((prev) => {
        if (!prev.has(eventId)) return prev;
        const next = new Set(prev);
        next.delete(eventId);
        return next;
      });
      invalidateState();
    } catch (error) {
      showError('删除事件失败', error instanceof Error ? error.message : String(error));
    }
  }

  async function runDeleteQuote(quote: GroupQuote): Promise<void> {
    if (busy) return;
    const ok = await confirmDialog(
      '删除经典发言',
      `确定删除「${quote.senderName}」的这条发言吗？删除后重新整理对应时间范围可再次提炼。`,
      {
        okLabel: '删除',
        cancelLabel: '保留',
        tone: 'error',
        danger: 'solid',
      },
    );
    if (!ok) return;
    try {
      await deleteQuote.mutateAsync({ groupId, quoteId: quote.id });
      invalidateState();
    } catch (error) {
      showError('删除经典发言失败', error instanceof Error ? error.message : String(error));
    }
  }

  async function copyQuoteText(quote: GroupQuote): Promise<void> {
    try {
      await navigator.clipboard.writeText(
        `「${quote.content}」——${quote.senderName}\n${quote.reason}`,
      );
      setSourceFeedback('经典发言已复制到剪贴板。');
    } catch (error) {
      showError('复制失败', error instanceof Error ? error.message : String(error));
    }
  }

  async function runPrepareComic(): Promise<void> {
    if (busy || running || selectedEvents.length === 0 || tooManySelected || !comicRange) return;
    setBusy('prepare');
    try {
      const result = await prepareComic.mutateAsync({
        groupId,
        from: comicRange.from,
        to: comicRange.to,
        eventIds: selectedEvents.map((e) => e.id),
        anonymous,
      });
      setPrepared(result);
      setCharacterDescriptions(
        Object.fromEntries(result.characters.map((c) => [c.code, c.description])),
      );
    } catch (error) {
      showError('准备漫画失败', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  async function runGenerateComic(): Promise<void> {
    if (busy || running || selectedEvents.length === 0 || tooManySelected || !comicRange) return;
    setBusy('generate');
    try {
      const comic = await generateComic.mutateAsync({
        groupId,
        request: {
          from: comicRange.from,
          to: comicRange.to,
          eventIds: selectedEvents.map((e) => e.id),
          style,
          customStyle: style === 'custom' ? customStyle.trim() : undefined,
          anonymous,
          extraPrompt: extraPrompt.trim() || undefined,
          characterDescriptions: prepared ? characterDescriptions : undefined,
        },
      });
      setPrepared(null);
      openComicPreview(comic);
      invalidateState();
    } catch (error) {
      invalidateState();
      showError('生成漫画失败', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  async function runRetryComic(comicId: string): Promise<void> {
    if (busy) return;
    setBusy(`retry:${comicId}`);
    try {
      const comic = await retryComic.mutateAsync({ groupId, comicId });
      openComicPreview(comic);
      void utils.account.groupEvents.getComicImage.invalidate({ groupId, comicId: comic.id });
      invalidateState();
    } catch (error) {
      invalidateState();
      showError('重新生成漫画失败', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  async function runDeleteComic(comicId: string): Promise<void> {
    try {
      await deleteComic.mutateAsync({ groupId, comicId });
      useComicPreviewWindow.getState().closeForComic(groupId, comicId);
      invalidateState();
    } catch (error) {
      showError('删除漫画失败', error instanceof Error ? error.message : String(error));
    }
  }

  async function locateSource(messageId: string): Promise<void> {
    setSourceFeedback(null);
    try {
      const result = await utils.account.groupEvents.locateSource.fetch({ groupId, messageId });
      if (result.found && result.seq && onLocateSource) {
        onLocateSource(result.seq, result.msgId ?? messageId);
        onClose();
        return;
      }
      setSourceFeedback(
        result.found
          ? `来源消息仍在本地（序号 ${result.seq ?? '未知'}），但当前窗口无法跳转。`
          : '来源消息已失效或不在本地记录中，无法定位。',
      );
    } catch (error) {
      setSourceFeedback(error instanceof Error ? error.message : '来源消息校验失败。');
    }
  }

  function openComicPreview(comic: GroupComic): void {
    useComicPreviewWindow.getState().open({ groupId, groupName, comic });
  }

  const textConfigured = state?.textConfigured ?? statusQuery.data?.textConfigured ?? false;
  const imageConfigured = state?.imageConfigured ?? statusQuery.data?.imageConfigured ?? false;
  const lastFailed = state?.lastFailed ?? null;
  const retryingComicId = busy?.startsWith('retry:') ? busy.slice('retry:'.length) : null;
  const jobKey = job ? `${job.status}:${job.startedAt}:${job.updatedAt}` : null;

  // 单一主状态条，按优先级只显示当前最需要用户知道的一件事。
  let statusBanner: React.ReactNode = null;
  if (running && job) {
    statusBanner = (
      <div className="weq-group-events-job" role="status">
        <Loader2 size={14} className="is-spin" aria-hidden />
        <span>
          {jobPhaseLabel(job)}
          {job.to > job.from ? `，${formatSecRange(job.from, job.to, clockMs)}` : ''}
          {!job.queued && job.totalBatches > 0
            ? `，批次 ${job.completedBatches}/${job.totalBatches}`
            : ''}
          {job.partial ? '（部分预览）' : ''}
        </span>
        <button type="button" className="weq-set-btn" onClick={() => void runCancel()}>
          <X size={14} />
          取消
        </button>
      </div>
    );
  } else if (!textConfigured) {
    statusBanner = (
      <div className="weq-group-events-banner is-warn" role="status">
        <AlertTriangle size={15} aria-hidden />
        <span>未配置文本模型，暂不能整理新事件；已保存的历史仍可浏览。</span>
        <button
          type="button"
          className="weq-set-btn weq-set-btn-soft"
          onClick={() => {
            onClose();
            requestOpenSettings('groupEvents');
          }}
        >
          去配置
        </button>
      </div>
    );
  } else if (lastFailed) {
    statusBanner = (
      <div className="weq-group-events-banner is-error" role="alert">
        <AlertTriangle size={15} aria-hidden />
        <span>{formatFailureLabel(lastFailed, clockMs)}</span>
        <button
          type="button"
          className="weq-set-btn"
          disabled={Boolean(busy)}
          onClick={() => void runRetry()}
        >
          <RotateCcw size={14} />
          重试
        </button>
        {dismissFailed ? (
          <button
            type="button"
            className="weq-set-btn"
            disabled={Boolean(busy)}
            onClick={() => void runDismissFailed()}
          >
            忽略
          </button>
        ) : null}
      </div>
    );
  } else if (pendingGap) {
    statusBanner = (
      <div className="weq-group-events-banner is-warn" role="status">
        <AlertTriangle size={15} aria-hidden />
        <span>
          待补整理：{formatSecFull(pendingGap.from)} — {formatSecFull(pendingGap.to)}
        </span>
        <button
          type="button"
          className="weq-set-btn weq-set-btn-soft"
          disabled={Boolean(busy)}
          onClick={() => void runFillGap(pendingGap)}
        >
          补齐
        </button>
      </div>
    );
  } else if (
    job &&
    (job.status === 'completed' || job.status === 'cancelled') &&
    jobKey !== dismissedJobKey
  ) {
    statusBanner = (
      <div
        className={cn('weq-group-events-job', job.status === 'cancelled' && 'is-warn')}
        role="status"
      >
        {job.status === 'completed' ? (
          <Check size={14} aria-hidden />
        ) : (
          <AlertTriangle size={14} aria-hidden />
        )}
        <span>
          {job.status === 'completed'
            ? formatCompletedJobSummary(job, clockMs, maxComicEvents)
            : `已取消整理${job.to > job.from ? `（${formatSecRange(job.from, job.to, clockMs)}）` : ''}，未完成范围未记为完成，已有记录已保留。`}
        </span>
        <button
          type="button"
          className="icon-button weq-ge-banner-close"
          title="收起提示"
          aria-label="收起提示"
          onClick={() => setDismissedJobKey(jobKey)}
        >
          <X size={14} />
        </button>
      </div>
    );
  }

  const autoStatus = state
    ? formatAutoStatusLine(
        {
          enabled: state.settings.enabled,
          autoAnalyze: state.settings.autoAnalyze,
          textConfigured,
          analysisMode,
          nextAutoCheckAt: state.nextAutoCheckAt,
          lastSuccessfulCheckAt: state.lastSuccessfulCheckAt,
        },
        clockMs,
      )
    : null;

  const comicActionDisabledReason = !textConfigured
    ? '请先配置文本模型'
    : !imageConfigured
      ? '请先配置生图模型'
      : running
        ? '正在整理事件，完成后可生成漫画'
        : filterRange.kind === 'invalid'
          ? filterRange.error
          : selectedEvents.length === 0
            ? '请至少选择一个事件'
            : tooManySelected
              ? `一次最多选择 ${maxComicEvents} 个事件`
              : null;

  const comicHeaderMeta = [
    `${readyComicCount} 张`,
    failedComicCount > 0 ? `${failedComicCount} 张失败` : null,
    pendingComicCount > 0 ? `${pendingComicCount} 张未完成` : null,
  ]
    .filter(Boolean)
    .join('，');

  const organizeOptions = useMemo(
    () =>
      pendingGap
        ? ([{ value: 'gap' as const, label: '补缺口' }, ...ORGANIZE_OPTIONS] as ReadonlyArray<{
            value: OrganizePreset;
            label: string;
          }>)
        : ORGANIZE_OPTIONS,
    [pendingGap],
  );

  const autoToggleTitle = !state
    ? undefined
    : !textConfigured
      ? '请先配置文本模型'
      : !status
        ? '正在读取全局设置…'
        : enablingAuto
          ? '正在保存…'
          : state.settings.autoAnalyze
            ? analysisMode === 'manual'
              ? '仅本群已开启自动整理（全局默认手动）；关闭后恢复手动'
              : '跟随全局自动整理；关闭后仅本群改为手动'
            : analysisMode === 'manual'
              ? state.lastSuccessfulCheckAt == null
                ? `仅开启本群自动整理并立即整理最近 ${firstWindowHours} 小时（全局默认手动，不影响其他群，会调用已配置的文本模型）`
                : '仅开启本群自动整理（全局默认手动，不影响其他群，会调用已配置的文本模型）'
              : state.lastSuccessfulCheckAt == null
                ? `已在本群关闭自动整理；开启后恢复跟随全局并整理最近 ${firstWindowHours} 小时（会调用已配置的文本模型）`
                : '已在本群关闭自动整理；开启后恢复跟随全局自动整理';

  const autoScheduleHint =
    !state || !autoStatus || !state.settings.enabled
      ? null
      : !textConfigured
        ? '已暂停'
        : state.settings.autoAnalyze && state.nextAutoCheckAt != null
          ? state.nextAutoCheckAt <= clockMs
            ? '已到期'
            : autoStatus.text.replace(/^下次自动整理 /, '下次 ')
          : null;

  const autoEnableTitle =
    status && state && !state.settings.enabled
      ? state.settings.autoAnalyze
        ? state.lastSuccessfulCheckAt == null
          ? analysisMode === 'manual'
            ? `开启本群事件分析并立即整理最近 ${firstWindowHours} 小时（仅本群自动整理，会调用已配置的文本模型）`
            : `开启本群事件分析并自动整理最近 ${firstWindowHours} 小时（会调用已配置的文本模型）`
          : analysisMode === 'manual'
            ? '开启本群事件分析（仅本群保持自动整理，到期后调用已配置的文本模型）'
            : '开启本群事件分析（跟随全局自动整理，到期后调用已配置的文本模型）'
        : '开启本群事件分析（当前为手动整理；开启后可按需开启本群自动整理）'
      : undefined;

  const autoStatusControl =
    !running && autoStatus && state ? (
      <span className="weq-ge-auto-status" title={autoStatus.title}>
        {!state.settings.enabled ? (
          <>
            <span>{autoStatus.text}</span>
            {status && textConfigured && setGroupSettings ? (
              <button
                type="button"
                className="weq-ge-inline-link"
                title={autoEnableTitle}
                disabled={enablingAuto}
                onClick={() => void updateGroupAutoSetting({ enabled: true }, '开启群聊事件失败')}
              >
                {enablingAuto ? '开启中…' : '开启'}
              </button>
            ) : null}
          </>
        ) : (
          <>
            <button
              type="button"
              role="switch"
              aria-checked={state.settings.autoAnalyze}
              aria-label="本群自动整理"
              title={autoToggleTitle}
              disabled={enablingAuto || !textConfigured || !status || !setGroupSettings}
              className={cn('weq-ge-quote-toggle', state.settings.autoAnalyze && 'is-on')}
              onClick={() => {
                const patch = state.settings.autoAnalyze
                  ? { autoAnalyze: analysisMode === 'manual' ? null : false }
                  : { autoAnalyze: analysisMode === 'manual' ? true : null };
                void updateGroupAutoSetting(
                  patch,
                  state.settings.autoAnalyze ? '关闭自动整理失败' : '开启自动整理失败',
                );
              }}
            >
              <Clock size={13} aria-hidden />
              <span>本群自动整理</span>
              <span className="weq-ge-switch" aria-hidden>
                <span />
              </span>
            </button>
            {autoScheduleHint ? <span>{autoScheduleHint}</span> : null}
          </>
        )}
      </span>
    ) : null;

  const hasTimelineContent = events.length > 0 || quotes.length > 0 || filter !== 'all';

  const filterControls = (
    <div className="weq-ge-filter-block">
      <div className="weq-group-events-toolbar">
        <QuietFilterSwitch<FilterPreset>
          label="筛选范围"
          value={filter}
          options={FILTER_OPTIONS}
          onChange={pickFilter}
        />
        {tab === 'events' && !running ? (
          <div className="weq-group-events-actions">
            <button
              type="button"
              className="weq-set-btn"
              disabled={Boolean(busy) || !textConfigured}
              title={!textConfigured ? '请先配置文本模型' : '选择时间范围并整理群聊消息'}
              onClick={() => openOrganizeDialog()}
            >
              {busy === 'reanalyze' ? <Loader2 size={14} className="is-spin" /> : null}
              整理聊天记录
            </button>
          </div>
        ) : null}
      </div>

      {filter === 'custom' ? (
        <CustomTimeInputs
          mode="filter"
          value={filterCustom}
          resolved={filterRange}
          onChange={(next) => {
            setClockMs(Date.now());
            setFilterCustom(next);
          }}
        />
      ) : null}
    </div>
  );

  return (
    <OverlayLayer
      presentation={GROUP_EVENTS_FRAME.presentation}
      title={GROUP_EVENTS_FRAME.title}
      className={GROUP_EVENTS_FRAME.layerClass}
      onClose={onClose}
    >
      <section
        className={GROUP_EVENTS_FRAME.frameClass}
        role="dialog"
        aria-label={GROUP_EVENTS_FRAME.ariaLabel(groupName)}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="weq-group-events-head">
          <div className="weq-group-events-title">
            <Clapperboard size={18} aria-hidden />
            <div>
              <strong>{GROUP_EVENTS_FRAME.title}</strong>
              <span title={groupName}>{groupName}</span>
            </div>
          </div>
          <div className="weq-ge-tabs" role="tablist" aria-label="群聊事件页面">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'events'}
              className={cn('weq-ge-tab', tab === 'events' && 'is-active')}
              onClick={() => {
                setTab('events');
                setSourceFeedback(null);
              }}
            >
              <ListTree size={15} aria-hidden />
              时间线
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'quotes'}
              className={cn('weq-ge-tab', tab === 'quotes' && 'is-active')}
              onClick={() => {
                setTab('quotes');
                setSourceFeedback(null);
              }}
            >
              <Library size={15} aria-hidden />
              发言合集
              {quotes.length > 0 ? <span className="weq-ge-tab-badge">{quotes.length}</span> : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'comics'}
              className={cn('weq-ge-tab', tab === 'comics' && 'is-active')}
              onClick={() => {
                setTab('comics');
                setSourceFeedback(null);
              }}
            >
              <BookImage size={15} aria-hidden />
              漫画
              {readyComicCount > 0 ? (
                <span className="weq-ge-tab-badge">{readyComicCount}</span>
              ) : null}
              {failedComicCount > 0 || pendingComicCount > 0 ? (
                <span
                  className="weq-ge-tab-dot"
                  title={`${failedComicCount} 张失败${pendingComicCount > 0 ? `，${pendingComicCount} 张未完成` : ''}`}
                  aria-label="有未完成或失败的漫画"
                />
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'newspaper'}
              className={cn('weq-ge-tab', tab === 'newspaper' && 'is-active')}
              onClick={() => {
                setTab('newspaper');
                setSourceFeedback(null);
              }}
            >
              <Newspaper size={15} aria-hidden />
              报纸
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'radio'}
              className={cn('weq-ge-tab', tab === 'radio' && 'is-active')}
              onClick={() => {
                setTab('radio');
                setSourceFeedback(null);
              }}
            >
              <Radio size={15} aria-hidden />
              电台
            </button>
          </div>
          <button
            className="icon-button"
            type="button"
            title={GROUP_EVENTS_FRAME.closeTitle}
            aria-label={GROUP_EVENTS_FRAME.closeLabel}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>

        <div className="weq-group-events-body">
          {statusBanner}
          {tab === 'newspaper' ? (
            <>
              {events.length > 0 ? filterControls : null}
              {sourceFeedback ? (
                <div className="weq-group-events-banner" role="status">
                  <MapPin size={15} aria-hidden />
                  <span>{sourceFeedback}</span>
                  <button
                    type="button"
                    className="icon-button weq-ge-banner-close"
                    aria-label="收起提示"
                    onClick={() => setSourceFeedback(null)}
                  >
                    <X size={14} />
                  </button>
                </div>
              ) : null}
              <GroupNewspaperTab
                groupId={groupId}
                groupName={groupName}
                events={rangeEvents}
                filterRange={filterRange}
                textConfigured={textConfigured}
                onLocateSource={(messageKey) => void locateSource(messageKey)}
                onGoTimeline={() => {
                  setTab('events');
                  setSourceFeedback(null);
                }}
                onCloseDialog={onClose}
              />
            </>
          ) : tab === 'radio' ? (
            <>
              {events.length > 0 ? filterControls : null}
              {sourceFeedback ? (
                <div className="weq-group-events-banner" role="status">
                  <MapPin size={15} aria-hidden />
                  <span>{sourceFeedback}</span>
                  <button
                    type="button"
                    className="icon-button weq-ge-banner-close"
                    aria-label="收起提示"
                    onClick={() => setSourceFeedback(null)}
                  >
                    <X size={14} />
                  </button>
                </div>
              ) : null}
              <GroupRadioTab
                groupId={groupId}
                groupName={groupName}
                events={rangeEvents}
                filterRange={filterRange}
                textConfigured={textConfigured}
                onLocateSource={(messageKey) => void locateSource(messageKey)}
                onGoTimeline={() => {
                  setTab('events');
                  setSourceFeedback(null);
                }}
                onCloseDialog={onClose}
              />
            </>
          ) : tab === 'quotes' ? (
            <div
              className="weq-ge-page weq-ge-collection"
              role="tabpanel"
              aria-label="经典发言合集"
            >
              <div className="weq-ge-collection-head">
                <div className="weq-ge-collection-title">
                  <span className="weq-ge-collection-icon">
                    <Library size={16} aria-hidden />
                  </span>
                  <div>
                    <h3>经典 / 逆天发言合集</h3>
                    <span className="weq-group-events-muted">
                      历史以来共 {quotes.length} 条
                      {collectionQuery.trim() ? `，当前匹配 ${filteredQuotes.length} 条` : ''}
                    </span>
                  </div>
                </div>
              </div>
              {sourceFeedback ? (
                <div className="weq-group-events-banner" role="status">
                  <MessageSquareQuote size={15} aria-hidden />
                  <span>{sourceFeedback}</span>
                  <button
                    type="button"
                    className="icon-button weq-ge-banner-close"
                    aria-label="收起提示"
                    onClick={() => setSourceFeedback(null)}
                  >
                    <X size={14} />
                  </button>
                </div>
              ) : null}
              <div className="weq-ge-collection-search">
                <Search size={14} aria-hidden />
                <input
                  type="search"
                  className="weq-set-input"
                  placeholder="搜索发言原话、群友昵称或点评"
                  aria-label="搜索经典发言"
                  value={collectionQuery}
                  onChange={(event) => setCollectionQuery(event.target.value)}
                />
                {collectionQuery ? (
                  <button
                    type="button"
                    className="icon-button"
                    title="清空搜索"
                    aria-label="清空搜索"
                    onClick={() => setCollectionQuery('')}
                  >
                    <X size={14} />
                  </button>
                ) : null}
              </div>
              {stateQuery.isLoading ? (
                <div className="weq-group-events-loading">
                  <Loader2 size={16} className="is-spin" aria-hidden /> 正在读取发言合集…
                </div>
              ) : stateQuery.error ? (
                <div className="weq-group-events-banner is-error" role="alert">
                  <AlertTriangle size={15} aria-hidden />
                  <span>读取失败：{stateQuery.error.message}</span>
                  <button
                    type="button"
                    className="weq-set-btn"
                    onClick={() => void stateQuery.refetch()}
                  >
                    重试读取
                  </button>
                </div>
              ) : quotes.length === 0 ? (
                <EmptyState
                  compact
                  icon={<MessageSquareQuote />}
                  title="还没有保存经典发言"
                  body="在会话设置 → 群聊事件中开启「提炼经典/逆天发言」后，整理事件时会顺带保存群友的经典、逆天原话和点评。"
                />
              ) : filteredQuotes.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Search />}
                  title="没有匹配的发言"
                  body="换一个关键词试试，或清空搜索条件查看全部历史发言。"
                  action={
                    <button
                      type="button"
                      className="weq-set-btn"
                      onClick={() => setCollectionQuery('')}
                    >
                      <X size={14} />
                      清空搜索
                    </button>
                  }
                />
              ) : (
                <ul className="weq-ge-quote-collection">
                  {filteredQuotes.map((quote) => (
                    <li key={quote.id} className="weq-ge-quote-item">
                      <div className="weq-ge-quote-head">
                        <span className="weq-ge-quote-avatar">
                          <Avatar
                            name={quote.senderName}
                            avatarUrl={participantAvatar(quote.senderUid)}
                            resolution="small"
                            seed={quote.senderUid}
                          />
                        </span>
                        <strong className="weq-ge-quote-sender" title={quote.senderName}>
                          {quote.senderName}
                        </strong>
                        <time className="weq-ge-quote-time">
                          <Clock size={11} aria-hidden />
                          {formatSecFull(quote.time)}
                        </time>
                        <div className="weq-ge-quote-actions">
                          <button
                            type="button"
                            className="icon-button"
                            title="复制发言"
                            aria-label={`复制 ${quote.senderName} 的经典发言`}
                            onClick={() => void copyQuoteText(quote)}
                          >
                            <Copy size={14} />
                          </button>
                          <button
                            type="button"
                            className="icon-button"
                            title="定位到原消息"
                            aria-label={`定位 ${quote.senderName} 的经典发言原消息`}
                            onClick={() => void locateSource(quote.evidence.id)}
                          >
                            <MapPin size={14} />
                          </button>
                          <button
                            type="button"
                            className="icon-button weq-ge-quote-delete"
                            title="删除发言"
                            aria-label={`删除 ${quote.senderName} 的经典发言`}
                            disabled={Boolean(busy)}
                            onClick={() => void runDeleteQuote(quote)}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </div>
                      <blockquote className="weq-ge-quote-text">
                        <MessageSquareQuote size={15} aria-hidden />
                        <p>{quote.content}</p>
                      </blockquote>
                      {quote.reason ? (
                        <p className="weq-ge-quote-reason">
                          <Sparkles size={12} aria-hidden />
                          <span>{quote.reason}</span>
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : tab === 'events' ? (
            <div className="weq-ge-page" role="tabpanel" aria-label="事件时间线">
              {hasTimelineContent ? filterControls : null}
              {sourceFeedback ? (
                <div className="weq-group-events-banner" role="status">
                  <MapPin size={15} aria-hidden />
                  <span>{sourceFeedback}</span>
                  <button
                    type="button"
                    className="icon-button weq-ge-banner-close"
                    aria-label="收起提示"
                    onClick={() => setSourceFeedback(null)}
                  >
                    <X size={14} />
                  </button>
                </div>
              ) : null}

              <section className="weq-group-events-section" aria-label="事件时间线">
                {hasTimelineContent ? (
                  <div className="weq-ge-list-head">
                    <div className="weq-ge-list-head-left">
                      <h3>事件</h3>
                      {filterRange.kind !== 'invalid' ? (
                        <span className="weq-group-events-muted">
                          {filter === 'all' ? (
                            `${events.length} 个`
                          ) : (
                            <>
                              {rangeEvents.length} 个
                              {events.length > rangeEvents.length ? (
                                <>
                                  ，共{' '}
                                  <button
                                    type="button"
                                    className="weq-ge-inline-link"
                                    onClick={() => pickFilter('all')}
                                  >
                                    {events.length} 个
                                  </button>
                                </>
                              ) : null}
                            </>
                          )}
                          {showQuotes ? `，${rangeQuotes.length} 条经典发言` : ''}
                        </span>
                      ) : null}
                    </div>
                    <div className="weq-ge-list-head-right">
                      {filterRange.kind !== 'invalid' && (quotes.length > 0 || showQuotes) ? (
                        <button
                          type="button"
                          role="switch"
                          aria-checked={showQuotes}
                          aria-label="在时间线中显示经典发言"
                          title="在时间线中穿插显示已提炼的经典发言"
                          className={cn('weq-ge-quote-toggle', showQuotes && 'is-on')}
                          onClick={() => setShowQuotes((value) => !value)}
                        >
                          <MessageSquareQuote size={13} aria-hidden />
                          <span>经典发言</span>
                          <span className="weq-ge-switch" aria-hidden>
                            <span />
                          </span>
                        </button>
                      ) : null}
                      {autoStatusControl}
                    </div>
                  </div>
                ) : null}
                {stateQuery.isLoading ? (
                  <div className="weq-group-events-loading">
                    <Loader2 size={16} className="is-spin" aria-hidden /> 正在读取事件…
                  </div>
                ) : stateQuery.error ? (
                  <div className="weq-group-events-banner is-error" role="alert">
                    <AlertTriangle size={15} aria-hidden />
                    <span>读取失败：{stateQuery.error.message}</span>
                    <button
                      type="button"
                      className="weq-set-btn"
                      onClick={() => void stateQuery.refetch()}
                    >
                      重试
                    </button>
                  </div>
                ) : filterRange.kind === 'invalid' ? (
                  <EmptyState
                    compact
                    icon={<Clock />}
                    title="时间范围无效"
                    body={filterRange.error}
                  />
                ) : timelineEntries.length === 0 ? (
                  filter !== 'all' && events.length > 0 ? (
                    <EmptyState
                      compact
                      icon={<Clapperboard />}
                      title={showQuotes ? '所选时段暂无事件或经典发言' : '所选时段暂无事件'}
                      body={`本地另有 ${events.length} 个其他时段的事件。`}
                      action={
                        <div className="weq-ge-empty-actions">
                          <button
                            type="button"
                            className="weq-set-btn"
                            onClick={() => pickFilter('all')}
                          >
                            查看全部
                          </button>
                          <button
                            type="button"
                            className="weq-set-btn"
                            disabled={Boolean(busy) || running || !textConfigured}
                            onClick={() => openOrganizeDialog()}
                          >
                            整理聊天记录
                          </button>
                        </div>
                      }
                    />
                  ) : (
                    <>
                      <EmptyState
                        compact
                        icon={<Clapperboard />}
                        title={
                          showQuotes
                            ? '还没有事件或经典发言'
                            : filter === 'all'
                              ? '还没有事件记录'
                              : '所选时段暂无事件'
                        }
                        body={
                          !textConfigured
                            ? '配置文本模型后即可整理群聊事件。'
                            : '选择一段时间范围，把群聊消息整理成事件时间线。'
                        }
                        action={
                          !textConfigured || running ? undefined : (
                            <button
                              type="button"
                              className="weq-set-btn weq-set-btn-primary"
                              disabled={Boolean(busy)}
                              onClick={() => openOrganizeDialog()}
                            >
                              整理聊天记录
                            </button>
                          )
                        }
                      />
                      {!hasTimelineContent && autoStatusControl ? (
                        <div className="weq-ge-empty-auto">{autoStatusControl}</div>
                      ) : null}
                    </>
                  )
                ) : (
                  <div className="weq-ge-timeline-groups">
                    {timelineEntryGroups.map((group) => (
                      <div key={group.dayKey} className="weq-ge-day-group">
                        <div className="weq-ge-day-heading">
                          <span>{group.label}</span>
                          <small>{group.entries.length} 条</small>
                        </div>
                        <ol className="weq-ge-timeline">
                          {group.entries.map((entry) => {
                            if (entry.kind === 'quote') {
                              const quote = entry.quote;
                              return (
                                <li key={entry.key} className="weq-ge-tl-item is-quote">
                                  <div className="weq-ge-tl-rail" aria-hidden>
                                    <span className="weq-ge-tl-dot is-quote" />
                                  </div>
                                  <article className="weq-ge-quote-card">
                                    <div className="weq-ge-quote-head">
                                      <span className="weq-ge-quote-avatar">
                                        <Avatar
                                          name={quote.senderName}
                                          avatarUrl={participantAvatar(quote.senderUid)}
                                          resolution="small"
                                          seed={quote.senderUid}
                                        />
                                      </span>
                                      <strong
                                        className="weq-ge-quote-sender"
                                        title={quote.senderName}
                                      >
                                        {quote.senderName}
                                      </strong>
                                      <time
                                        className="weq-ge-tl-time"
                                        title={formatSecFull(quote.time)}
                                      >
                                        <Clock size={12} aria-hidden />
                                        {formatSourceChipTime(quote.time, quote.time, clockMs)}
                                      </time>
                                      <span className="weq-ge-quote-tag">
                                        <MessageSquareQuote size={11} aria-hidden />
                                        经典发言
                                      </span>
                                      <button
                                        type="button"
                                        className="weq-group-events-source weq-ge-quote-source"
                                        title="定位到原消息"
                                        aria-label={`定位 ${quote.senderName} 的经典发言原消息`}
                                        onClick={() => void locateSource(quote.evidence.id)}
                                      >
                                        <MapPin size={12} aria-hidden />
                                        <span>#{quote.evidence.seq || quote.evidence.msgId}</span>
                                      </button>
                                    </div>
                                    <blockquote className="weq-ge-quote-text">
                                      <MessageSquareQuote size={15} aria-hidden />
                                      <p>{quote.content}</p>
                                    </blockquote>
                                    {quote.reason ? (
                                      <p className="weq-ge-quote-reason">
                                        <Sparkles size={12} aria-hidden />
                                        <span>{quote.reason}</span>
                                      </p>
                                    ) : null}
                                  </article>
                                </li>
                              );
                            }
                            const event = entry.event;
                            const expanded =
                              hoveredEventId === event.id || expandedEventId === event.id;
                            const extraParticipants = Math.max(event.participants.length - 4, 0);
                            return (
                              <li
                                key={entry.key}
                                className={cn('weq-ge-tl-item', expanded && 'is-open')}
                                onMouseEnter={() => setHoveredEventId(event.id)}
                                onMouseLeave={() =>
                                  setHoveredEventId((prev) => (prev === event.id ? null : prev))
                                }
                              >
                                <div className="weq-ge-tl-rail" aria-hidden>
                                  <span className="weq-ge-tl-dot" />
                                </div>
                                <article
                                  className="weq-ge-tl-card"
                                  tabIndex={0}
                                  aria-expanded={expanded}
                                  onClick={() =>
                                    setExpandedEventId((prev) =>
                                      prev === event.id ? null : event.id,
                                    )
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault();
                                      setExpandedEventId((prev) =>
                                        prev === event.id ? null : event.id,
                                      );
                                    }
                                  }}
                                  onFocus={() => setHoveredEventId(event.id)}
                                  onBlur={() =>
                                    setHoveredEventId((prev) => (prev === event.id ? null : prev))
                                  }
                                >
                                  <div className="weq-ge-tl-top">
                                    <time
                                      className="weq-ge-tl-time"
                                      title={formatSecRange(
                                        event.startTime,
                                        event.endTime,
                                        clockMs,
                                      )}
                                    >
                                      <Clock size={12} aria-hidden />
                                      {formatEventTimePill(event, clockMs)}
                                    </time>
                                    <h4 className="weq-ge-tl-title" title={event.title}>
                                      {event.title}
                                    </h4>
                                    <ChevronDown
                                      className="weq-ge-tl-chevron"
                                      size={16}
                                      aria-hidden
                                    />
                                    <button
                                      type="button"
                                      className="icon-button weq-ge-tl-delete"
                                      disabled={Boolean(busy) || running}
                                      title={running ? '整理完成后可删除' : '删除事件'}
                                      aria-label={`删除事件：${event.title}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void runDeleteEvent(event.id);
                                      }}
                                    >
                                      <Trash2 size={15} />
                                    </button>
                                  </div>
                                  <div className="weq-ge-tl-row">
                                    <div className="weq-ge-avatars" aria-hidden>
                                      {event.participants.slice(0, 4).map((p) => (
                                        <span key={p.uid} className="weq-ge-avatar">
                                          <Avatar
                                            name={p.name}
                                            avatarUrl={participantAvatar(p.uid)}
                                            resolution="small"
                                            seed={p.uid}
                                          />
                                        </span>
                                      ))}
                                      {extraParticipants > 0 ? (
                                        <span className="weq-ge-avatar-more">
                                          +{extraParticipants}
                                        </span>
                                      ) : null}
                                    </div>
                                    <p className="weq-ge-tl-summary">{event.progress}</p>
                                  </div>
                                  <div className="weq-ge-tl-collapse">
                                    <div className="weq-ge-tl-collapse-inner">
                                      <div className="weq-ge-tl-detail">
                                        <div className="weq-ge-tl-detail-block">
                                          <span className="weq-ge-detail-label">
                                            <MessageSquare size={13} aria-hidden />
                                            完整进展
                                          </span>
                                          <p>{event.progress}</p>
                                        </div>
                                        {event.conclusion ? (
                                          <div className="weq-ge-tl-detail-block">
                                            <span className="weq-ge-detail-label">
                                              <Check size={13} aria-hidden />
                                              结论
                                            </span>
                                            <p>{event.conclusion}</p>
                                          </div>
                                        ) : null}
                                        <div className="weq-ge-tl-detail-block">
                                          <span className="weq-ge-detail-label">
                                            <Users size={13} aria-hidden />
                                            参与者（{event.participants.length}）
                                          </span>
                                          <div className="weq-group-events-participants">
                                            {event.participants.map((p) => (
                                              <span
                                                key={p.uid}
                                                className="weq-group-events-participant"
                                              >
                                                <Avatar
                                                  name={p.name}
                                                  avatarUrl={participantAvatar(p.uid)}
                                                  resolution="small"
                                                  seed={p.uid}
                                                />
                                                <span title={p.name}>{p.name}</span>
                                              </span>
                                            ))}
                                          </div>
                                        </div>
                                        <div className="weq-ge-tl-detail-block">
                                          <span className="weq-ge-detail-label">
                                            <Clock size={13} aria-hidden />
                                            时间与来源
                                          </span>
                                          <div className="weq-group-events-meta">
                                            <span>
                                              {formatSecRange(
                                                event.startTime,
                                                event.endTime,
                                                clockMs,
                                              )}
                                            </span>
                                            <span>更新于 {formatMsFull(event.updatedAt)}</span>
                                            <span>来源 {event.evidence.length} 条</span>
                                          </div>
                                          <div className="weq-group-events-evidence-list">
                                            {event.evidence.map((item) => (
                                              <button
                                                key={item.id}
                                                type="button"
                                                className="weq-group-events-source"
                                                title={`定位到原消息（${formatSecFull(item.time)}）`}
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  void locateSource(item.id);
                                                }}
                                              >
                                                <MapPin size={12} aria-hidden />
                                                <span>
                                                  {formatSourceChipTime(
                                                    item.time,
                                                    event.endTime,
                                                    clockMs,
                                                  )}
                                                </span>
                                                <span>#{item.seq || item.msgId}</span>
                                              </button>
                                            ))}
                                          </div>
                                        </div>
                                      </div>
                                    </div>
                                  </div>
                                </article>
                              </li>
                            );
                          })}
                        </ol>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          ) : (
            <div className="weq-ge-page" role="tabpanel" aria-label="漫画">
              {!imageConfigured ? (
                <div className="weq-group-events-banner is-warn" role="status">
                  <ImageIcon size={15} aria-hidden />
                  <span>未配置生图模型，请先在设置中添加并选择后再生成漫画。</span>
                  <button
                    type="button"
                    className="weq-set-btn weq-set-btn-soft"
                    onClick={() => {
                      onClose();
                      requestOpenSettings('apiProviders');
                    }}
                  >
                    去配置
                  </button>
                </div>
              ) : null}

              {events.length === 0 && comics.length === 0 && !retryingComicId ? (
                <EmptyState
                  compact
                  icon={<BookImage />}
                  title="还没有可用于画漫画的事件"
                  body="先在「时间线」整理聊天记录，再回来生成漫画。"
                  action={
                    <button
                      type="button"
                      className="weq-set-btn weq-set-btn-primary"
                      onClick={() => {
                        setTab('events');
                        setSourceFeedback(null);
                      }}
                    >
                      <ListTree size={14} />
                      去时间线
                    </button>
                  }
                />
              ) : (
                <>
                  {events.length > 0 ? filterControls : null}

                  {events.length > 0 ? (
                    <section className="weq-group-events-section" aria-label="选择事件">
                      <div className="weq-group-events-section-head">
                        <h3 className="weq-ge-section-title">
                          <ListChecks size={15} aria-hidden />
                          选择事件
                        </h3>
                        <span className="weq-group-events-muted">
                          已选 {selectedEvents.length} / {maxComicEvents}
                        </span>
                      </div>
                      {filterRange.kind === 'invalid' ? (
                        <EmptyState
                          compact
                          icon={<Clock />}
                          title="时间范围无效"
                          body={filterRange.error}
                        />
                      ) : rangeEvents.length === 0 ? (
                        <EmptyState
                          compact
                          icon={<ListChecks />}
                          title="暂无可选事件"
                          body={
                            filter !== 'all' && events.length > 0
                              ? `本地另有 ${events.length} 个其他时段的事件。`
                              : '可回到「时间线」页先整理群聊消息。'
                          }
                          action={
                            filter !== 'all' && events.length > 0 ? (
                              <button
                                type="button"
                                className="weq-set-btn"
                                onClick={() => pickFilter('all')}
                              >
                                查看全部
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="weq-set-btn"
                                onClick={() => setTab('events')}
                              >
                                <ListTree size={14} />
                                去时间线
                              </button>
                            )
                          }
                        />
                      ) : (
                        <ul className="weq-ge-pick-list">
                          {rangeEvents.map((event) => {
                            const checked = selectedIds.has(event.id);
                            const matched =
                              filterRange.kind === 'bounded'
                                ? event.evidence.filter(
                                    (e) => e.time >= filterRange.from && e.time < filterRange.to,
                                  ).length
                                : event.evidence.length;
                            const clipped =
                              filterRange.kind === 'bounded' && matched < event.evidence.length;
                            return (
                              <li key={event.id}>
                                <label
                                  className={cn('weq-ge-pick', checked && 'is-selected')}
                                  title={event.title}
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    disabled={busy === 'prepare' || running}
                                    aria-label={`选择事件：${event.title}`}
                                    onChange={(e) => {
                                      setSelectionTouched(true);
                                      setSelectedIds((prev) => {
                                        const next = new Set(prev);
                                        if (e.target.checked) next.add(event.id);
                                        else next.delete(event.id);
                                        return next;
                                      });
                                    }}
                                  />
                                  <span className="weq-ge-pick-main">
                                    <strong>{event.title}</strong>
                                    <span className="weq-ge-pick-meta">
                                      <span className="weq-ge-pick-meta-item">
                                        <Clock size={11} aria-hidden />
                                        {formatEventTimePill(event, clockMs)}
                                      </span>
                                      <span className="weq-ge-pick-meta-item">
                                        <Users size={11} aria-hidden />
                                        {event.participants.length} 人
                                      </span>
                                      {clipped ? (
                                        <span className="weq-ge-clip-tag">
                                          仅取 {matched}/{event.evidence.length} 条
                                        </span>
                                      ) : null}
                                    </span>
                                  </span>
                                  <span className="weq-ge-avatars" aria-hidden>
                                    {event.participants.slice(0, 3).map((p) => (
                                      <span key={p.uid} className="weq-ge-avatar">
                                        <Avatar
                                          name={p.name}
                                          avatarUrl={participantAvatar(p.uid)}
                                          resolution="small"
                                          seed={p.uid}
                                        />
                                      </span>
                                    ))}
                                  </span>
                                </label>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                      {tooManySelected ? (
                        <div className="weq-group-events-banner is-warn" role="status">
                          <AlertTriangle size={15} aria-hidden />
                          <span>
                            一次最多选择 {maxComicEvents} 个事件，当前已选 {selectedEvents.length}{' '}
                            个，请减少后生成。
                          </span>
                        </div>
                      ) : null}
                    </section>
                  ) : null}

                  {events.length > 0 ? (
                    <section className="weq-group-events-section" aria-label="生成漫画">
                      <div className="weq-group-events-section-head">
                        <h3 className="weq-ge-section-title">
                          <WandSparkles size={15} aria-hidden />
                          生成群友漫画
                        </h3>
                        <span className="weq-group-events-muted">
                          将生成 1 张{comicOrientationLabel}漫画
                        </span>
                      </div>
                      <div className="weq-group-events-comic-form">
                        <div className="weq-group-events-field is-wide">
                          <span className="weq-ge-field-label">
                            <Palette size={13} aria-hidden />
                            漫画风格
                          </span>
                          <div className="weq-ge-style-grid" role="group" aria-label="漫画风格">
                            {COMIC_STYLE_IDS.map((id) => {
                              const preset = COMIC_STYLES[id];
                              const active = style === id;
                              return (
                                <button
                                  key={id}
                                  type="button"
                                  aria-pressed={active}
                                  className={cn('weq-ge-style-card', active && 'is-active')}
                                  title={preset.description}
                                  onClick={() => setStyle(id)}
                                >
                                  <span className="weq-ge-style-icon">{comicStyleIcon(id)}</span>
                                  <span className="weq-ge-style-text">
                                    <strong>{preset.label}</strong>
                                    <span>{preset.description}</span>
                                  </span>
                                  {active ? (
                                    <Check className="weq-ge-style-check" size={14} aria-hidden />
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                        {style === 'custom' ? (
                          <label className="weq-group-events-field is-wide">
                            <span className="weq-ge-field-label">
                              <Brush size={13} aria-hidden />
                              自定义风格
                            </span>
                            <input
                              type="text"
                              className="weq-set-input"
                              maxLength={300}
                              placeholder="描述画风、线条与配色，例如：暖色水彩绘本，柔和笔触"
                              value={customStyle}
                              onChange={(e) => setCustomStyle(e.target.value)}
                            />
                          </label>
                        ) : null}
                        <label className="weq-group-events-field is-wide">
                          <span className="weq-ge-field-label">
                            <PenLine size={13} aria-hidden />
                            补充描述（可选）
                          </span>
                          <textarea
                            className="weq-set-input"
                            rows={2}
                            maxLength={600}
                            placeholder="例如：把事件画成搞笑日常，突出反转"
                            value={extraPrompt}
                            onChange={(e) => setExtraPrompt(e.target.value)}
                          />
                        </label>
                        <label className="weq-group-events-anon">
                          <input
                            type="checkbox"
                            checked={anonymous}
                            onChange={(e) => setAnonymous(e.target.checked)}
                          />
                          <span className="weq-ge-field-label">
                            {anonymous ? (
                              <EyeOff size={13} aria-hidden />
                            ) : (
                              <Eye size={13} aria-hidden />
                            )}
                            匿名模式（替换已知昵称，使用中性造型）
                          </span>
                        </label>
                      </div>

                      {prepared ? (
                        <div className="weq-group-events-characters">
                          <div className="weq-group-events-section-head">
                            <h4 className="weq-ge-section-title">
                              <UserRound size={14} aria-hidden />
                              本次人物描述（可修改）
                            </h4>
                            <span className="weq-group-events-muted">
                              {prepared.anonymous
                                ? '匿名模式：仅使用角色代号'
                                : '按群昵称与事件动作设计的虚构造型'}
                            </span>
                          </div>
                          <ul>
                            {prepared.characters.map((c) => (
                              <li key={c.code}>
                                <label>
                                  <span>
                                    {c.code}：{c.name}
                                  </span>
                                  <textarea
                                    className="weq-set-input"
                                    rows={2}
                                    maxLength={400}
                                    value={characterDescriptions[c.code] ?? c.description}
                                    onChange={(e) =>
                                      setCharacterDescriptions((prev) => ({
                                        ...prev,
                                        [c.code]: e.target.value,
                                      }))
                                    }
                                  />
                                </label>
                              </li>
                            ))}
                          </ul>
                          <div className="weq-group-events-characters-actions">
                            <button
                              type="button"
                              className="weq-set-btn"
                              onClick={() => {
                                setPrepared(null);
                                setCharacterDescriptions({});
                              }}
                            >
                              <ArrowLeft size={14} />
                              返回修改选择
                            </button>
                          </div>
                        </div>
                      ) : null}

                      <div className="weq-group-events-comic-actions">
                        <span className="weq-group-events-muted weq-ge-summary">
                          <Palette size={13} aria-hidden />
                          {COMIC_STYLES[style].label}，{anonymous ? '匿名' : '显示群昵称'}
                          {selectedEvents.length > 0 ? `，${selectedEvents.length} 个事件` : ''}
                        </span>
                        <div>
                          {!prepared ? (
                            <button
                              type="button"
                              className="weq-set-btn"
                              disabled={Boolean(busy) || Boolean(comicActionDisabledReason)}
                              title={comicActionDisabledReason ?? undefined}
                              onClick={() => void runPrepareComic()}
                            >
                              {busy === 'prepare' ? (
                                <Loader2 size={14} className="is-spin" />
                              ) : (
                                <Sparkles size={14} />
                              )}
                              预览人物描述
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="weq-set-btn weq-set-btn-primary"
                            disabled={Boolean(busy) || Boolean(comicActionDisabledReason)}
                            title={comicActionDisabledReason ?? undefined}
                            onClick={() => void runGenerateComic()}
                          >
                            <Clapperboard size={14} />
                            {busy === 'generate' ? '生成中…' : '生成漫画'}
                          </button>
                        </div>
                      </div>
                      {comicActionDisabledReason && rangeEvents.length > 0 && !tooManySelected ? (
                        <p className="weq-group-events-muted">{comicActionDisabledReason}。</p>
                      ) : null}
                      {busy === 'generate' ? (
                        <ComicSkeleton label="正在生成漫画：模型正在分镜与绘制，通常需要数十秒，请稍候…" />
                      ) : null}
                    </section>
                  ) : null}

                  <section className="weq-group-events-section" aria-label="已保存漫画">
                    <div className="weq-group-events-section-head">
                      <h3 className="weq-ge-section-title">
                        <Images size={15} aria-hidden />
                        已保存漫画
                      </h3>
                      <span className="weq-group-events-muted">{comicHeaderMeta}</span>
                    </div>
                    {comics.length === 0 && retryingComicId ? (
                      <ComicSkeleton label="正在重新生成漫画，请稍候…" />
                    ) : comics.length === 0 ? (
                      <EmptyState
                        compact
                        icon={<ImageIcon />}
                        title="还没有漫画"
                        body="生成后的漫画会保存在本机，可随时预览。"
                      />
                    ) : (
                      <ul className="weq-group-events-comics">
                        {[...comics]
                          .sort((a, b) => b.createdAt - a.createdAt)
                          .map((comic) => (
                            <li
                              key={comic.id}
                              className={cn(
                                'weq-group-events-comic',
                                previewComicId === comic.id && 'is-active',
                              )}
                            >
                              <div className="weq-group-events-comic-info">
                                <strong className="weq-ge-comic-title">
                                  <BookImage size={14} aria-hidden />
                                  {comic.styleLabel}（{comic.anonymous ? '匿名' : '群昵称'}
                                  {comic.auto ? '，自动' : ''}）
                                </strong>
                                <span className="weq-group-events-muted">
                                  {formatMsFull(comic.createdAt)}，{comic.sourceEventIds.length}{' '}
                                  个事件，{comic.panels.length} 格
                                </span>
                                {comic.to > comic.from ? (
                                  <span className="weq-group-events-muted">
                                    覆盖时段：{formatSecRange(comic.from, comic.to, clockMs)}
                                  </span>
                                ) : null}
                                {comic.status === 'failed' ? (
                                  <span className="weq-group-events-error">
                                    生成失败：{comic.error ?? '未知错误'}
                                  </span>
                                ) : comic.status === 'pending' && retryingComicId !== comic.id ? (
                                  <span className="weq-ge-pending-note">
                                    上次生成中断，可点击「重新生成」重绘
                                  </span>
                                ) : null}
                              </div>
                              <div className="weq-group-events-comic-buttons">
                                {comic.status === 'ready' ? (
                                  <button
                                    type="button"
                                    className="weq-set-btn"
                                    onClick={() => openComicPreview(comic)}
                                  >
                                    <Eye size={14} />
                                    预览
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="weq-set-btn"
                                  disabled={Boolean(busy)}
                                  onClick={() => void runRetryComic(comic.id)}
                                >
                                  <RotateCcw size={14} />
                                  {retryingComicId === comic.id ? '生成中…' : '重新生成'}
                                </button>
                                <button
                                  type="button"
                                  className="weq-set-btn weq-set-btn-danger"
                                  disabled={retryingComicId === comic.id}
                                  onClick={() => void runDeleteComic(comic.id)}
                                >
                                  <Trash2 size={14} />
                                  删除
                                </button>
                              </div>
                            </li>
                          ))}
                      </ul>
                    )}
                    {comics.length > 0 && retryingComicId ? (
                      <ComicSkeleton label="正在重新生成漫画，请稍候…" />
                    ) : null}
                  </section>
                </>
              )}
            </div>
          )}
        </div>
      </section>
      {organizeOpen ? (
        <Modal
          presentation="modal"
          labelledBy={organizeTitleId}
          width={520}
          className="weq-ge-organize-modal"
          onClose={() => setOrganizeOpen(false)}
        >
          <div className="weq-ge-organize-dialog">
            <header className="weq-ge-organize-head">
              <h3 id={organizeTitleId}>整理聊天记录</h3>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭"
                onClick={() => setOrganizeOpen(false)}
              >
                <X size={16} />
              </button>
            </header>
            <QuietFilterSwitch<OrganizePreset>
              label="选择要整理的时间范围"
              value={organizePreset}
              options={organizeOptions}
              onChange={(next) => {
                const now = Date.now();
                setClockMs(now);
                if (next === 'custom' && organizePreset !== 'custom') {
                  if (organizeRange.kind === 'bounded') {
                    const nextInputs =
                      organizePreset === 'gap'
                        ? enclosingMinuteInputs(organizeRange.from, organizeRange.to)
                        : {
                            fromText: secToInput(Math.floor(organizeRange.from / 60) * 60),
                            toText: secToInput(Math.min(organizeRange.to, nowSec(now))),
                          };
                    setOrganizeCustom(nextInputs);
                  } else {
                    setOrganizeCustom(defaultCustomInputs(now));
                  }
                }
                setOrganizePreset(next);
              }}
            />
            {organizePreset === 'custom' ? (
              <CustomTimeInputs
                mode="organize"
                value={organizeCustom}
                resolved={organizeRange}
                onChange={(next) => {
                  setClockMs(Date.now());
                  setOrganizeCustom(next);
                }}
              />
            ) : (
              <div
                className={cn(
                  'weq-ge-organize-preview',
                  organizeRange.kind === 'invalid' && 'is-error',
                )}
              >
                <Clock size={14} aria-hidden />
                <span>
                  {organizeRange.kind === 'bounded'
                    ? `${formatSecFull(organizeRange.from)} — ${formatSecFull(organizeRange.to)}（约 ${formatSpanLabel(organizeRange.from, organizeRange.to)}，北京时间）`
                    : organizeRange.kind === 'invalid'
                      ? organizeRange.error
                      : ''}
                </span>
              </div>
            )}
            <footer className="weq-ge-organize-foot">
              <button type="button" className="weq-set-btn" onClick={() => setOrganizeOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary"
                disabled={Boolean(busy) || !textConfigured || organizeRange.kind !== 'bounded'}
                onClick={() => void runReanalyze()}
              >
                开始整理
              </button>
            </footer>
          </div>
        </Modal>
      ) : null}
    </OverlayLayer>
  );
}
