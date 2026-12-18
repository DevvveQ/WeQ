/**
 * 群聊事件分析窗口：分「事件时间线」与「漫画」两页。
 *
 * 事件页按时间线浏览事件：悬停或点击展开完整进展、结论、参与者与来源消息。
 * 漫画页独立选择事件、配置风格并生成群友漫画。只处理当前群；事件与漫画长期保存在本机。
 * 漫画只可预览、复制、保存、重新生成、删除，不会自动发送。来源消息失效时给出反馈。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  BookImage,
  BookOpenCheck,
  Brush,
  Check,
  ChevronDown,
  Clapperboard,
  Clock,
  Copy,
  Download,
  Eye,
  EyeOff,
  Frame,
  Image as ImageIcon,
  Images,
  ListChecks,
  ListTree,
  Loader2,
  MapPin,
  MessageSquare,
  Palette,
  PenLine,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  UserRound,
  Users,
  WandSparkles,
  X,
} from 'lucide-react';
import {
  COMIC_STYLES,
  COMIC_STYLE_IDS,
  GROUP_EVENTS_MAX_COMIC_EVENTS,
  type ComicStyleId,
} from '@weq/service/group-event-styles';
import type { GroupComic, GroupEvent, GroupEventsJobSnapshot, PreparedComic } from '@weq/service';
import { trpc } from '../trpc/client';
import { useDialog } from './Dialog.shared';
import { Avatar } from '../im-template/template/primitives';
import { resolveAvatar } from '../lib/avatarResolver';
import { isMemberUin, type GroupMemberLookup } from '../lib/groupMemberRefresh';
import { useGroupMemberResolver } from '../hooks/useGroupMemberResolver';
import type { GroupMemberWire, UserProfileWire } from '../views/workspace/types';
import { EmptyState } from './EmptyState';
import { OverlayLayer } from './OverlayLayer';
import { cn } from '../im-template/template/classNames';
import { requestOpenSettings } from '../lib/callSettingsBridge';
import '../styles/group-events.css';

type RangePreset = '24h' | '3d' | '7d' | 'custom';
type EventsTab = 'events' | 'comics';

const PRESET_SECONDS: Record<Exclude<RangePreset, 'custom'>, number> = {
  '24h': 86_400,
  '3d': 3 * 86_400,
  '7d': 7 * 86_400,
};

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function formatTime(sec: number): string {
  const d = new Date(sec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatClock(sec: number): string {
  const d = new Date(sec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatFullTime(sec: number): string {
  const d = new Date(sec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toLocalInput(sec: number): string {
  const d = new Date(sec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromLocalInput(value: string): number | null {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function eventOverlaps(event: GroupEvent, from: number, to: number): boolean {
  return event.evidence.some((item) => item.time >= from && item.time < to);
}

function eventWeight(event: GroupEvent): number {
  return event.evidence.length * 10 + event.participants.length;
}

function jobPhaseLabel(job: GroupEventsJobSnapshot): string {
  switch (job.phase) {
    case 'reading':
      return '读取消息';
    case 'analyzing':
      return '整理事件';
    case 'storyboard':
      return '生成分镜';
    case 'drawing':
      return '绘制漫画';
    case 'saving':
      return '保存结果';
  }
}

/** 漫画生成 / 读取时的骨架屏占位，配合 CSS shimmer 动画。 */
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
  const utils = trpc.useUtils();
  const initialNow = useRef(nowSec());
  const [tab, setTab] = useState<EventsTab>('events');
  const [preset, setPreset] = useState<RangePreset>('24h');
  const [range, setRange] = useState(() => ({
    from: initialNow.current - PRESET_SECONDS['24h'],
    to: initialNow.current,
  }));
  const [customFrom, setCustomFrom] = useState(() => toLocalInput(initialNow.current - 86_400));
  const [customTo, setCustomTo] = useState(() => toLocalInput(initialNow.current));
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectionTouched, setSelectionTouched] = useState(false);
  const [style, setStyle] = useState<ComicStyleId>('japanese');
  const [customStyle, setCustomStyle] = useState('');
  const [anonymous, setAnonymous] = useState(false);
  const [extraPrompt, setExtraPrompt] = useState('');
  const [prepared, setPrepared] = useState<PreparedComic | null>(null);
  const [characterDescriptions, setCharacterDescriptions] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [localJob, setLocalJob] = useState<GroupEventsJobSnapshot | null>(null);
  const [sourceFeedback, setSourceFeedback] = useState<string | null>(null);
  const [previewComicId, setPreviewComicId] = useState<string | null>(null);
  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const [hoveredEventId, setHoveredEventId] = useState<string | null>(null);
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);
  const [styleInitialized, setStyleInitialized] = useState(false);

  const statusQuery = trpc.settings.groupEvents.getStatus.useQuery(undefined, {
    refetchOnWindowFocus: false,
  });
  const stateQuery = trpc.account.groupEvents.getGroupState.useQuery(
    { groupId },
    {
      refetchOnWindowFocus: false,
      refetchInterval: localJob?.status === 'running' ? 1500 : false,
    },
  );
  const state = stateQuery.data;
  const job = localJob ?? state?.job ?? null;
  const running = job?.status === 'running';

  useEffect(() => {
    if (statusQuery.data && !styleInitialized) {
      setStyle(statusQuery.data.comicStyle);
      setCustomStyle(statusQuery.data.customStylePrompt);
      setStyleInitialized(true);
    }
  }, [statusQuery.data, styleInitialized]);

  const invalidateState = useCallback(() => {
    void utils.account.groupEvents.getGroupState.invalidate({ groupId });
    void utils.account.groupEvents.getGroupSettings?.invalidate?.({ groupId });
  }, [utils, groupId]);

  trpc.account.groupEvents.onJob.useSubscription(
    { groupId },
    {
      onData: (next) => {
        setLocalJob(next);
        if (next.status !== 'running' || next.partial) invalidateState();
      },
    },
  );

  const reanalyze = trpc.account.groupEvents.reanalyze.useMutation();
  const cancelJob = trpc.account.groupEvents.cancel.useMutation();
  const retryJob = trpc.account.groupEvents.retry.useMutation();
  const deleteEvent = trpc.account.groupEvents.deleteEvent.useMutation();
  const prepareComic = trpc.account.groupEvents.prepareComic.useMutation();
  const generateComic = trpc.account.groupEvents.generateComic.useMutation();
  const retryComic = trpc.account.groupEvents.retryComic.useMutation();
  const deleteComic = trpc.account.groupEvents.deleteComic.useMutation();
  const setGroupSettings = trpc.account.groupEvents.setGroupSettings?.useMutation?.();
  const [enablingAuto, setEnablingAuto] = useState(false);

  async function enableAutoAnalyze(): Promise<void> {
    if (!setGroupSettings || enablingAuto) return;
    setEnablingAuto(true);
    try {
      await setGroupSettings.mutateAsync({
        groupId,
        patch: { enabled: true, autoAnalyze: true },
      });
      await Promise.all([
        utils.account.groupEvents.getGroupSettings?.invalidate?.({ groupId }),
        invalidateState(),
      ]);
    } catch (error) {
      showError('开启自动整理失败', error instanceof Error ? error.message : String(error));
      void utils.account.groupEvents.getGroupSettings?.invalidate?.({ groupId });
      void invalidateState();
    } finally {
      setEnablingAuto(false);
    }
  }

  const events = useMemo(() => state?.events ?? [], [state?.events]);
  const comics = state?.comics ?? [];
  const rangeEvents = useMemo(
    () =>
      events
        .filter((event) => eventOverlaps(event, range.from, range.to))
        .sort((a, b) => b.startTime - a.startTime),
    [events, range.from, range.to],
  );

  const { missingMembers, resolveMembers } = useGroupMemberResolver(0, lookupMembers);
  useEffect(() => {
    const missing = new Set<string>();
    for (const event of rangeEvents) {
      for (const { uid } of event.participants) {
        if (!isMemberUin(uid) && !isMemberUin(profiles.get(uid)?.uin ?? '')) missing.add(uid);
      }
    }
    resolveMembers(groupId, missing, new Set(), () => true);
  }, [groupId, rangeEvents, profiles, resolveMembers]);

  function participantAvatar(uid: string) {
    const profile = profiles.get(uid);
    const uin = [uid, profile?.uin, missingMembers[groupId]?.[uid]?.uin].find(
      (value) => value && isMemberUin(value),
    );
    return resolveAvatar({ uin, profileAvatarUrl: profile?.avatarUrl, size: 100 });
  }

  // 预选主要事件；时间变化时移除失效选择。
  useEffect(() => {
    const valid = new Set(rangeEvents.map((event) => event.id));
    setSelectedIds((prev) => {
      const next = new Set(selectionTouched ? [...prev].filter((id) => valid.has(id)) : []);
      if (!selectionTouched) {
        const main = [...rangeEvents]
          .sort((a, b) => eventWeight(b) - eventWeight(a))
          .slice(0, GROUP_EVENTS_MAX_COMIC_EVENTS)
          .map((event) => event.id);
        for (const id of main) next.add(id);
      }
      return prev.size === next.size && [...prev].every((id) => next.has(id)) ? prev : next;
    });
  }, [rangeEvents, selectionTouched]);

  const selectionKey = JSON.stringify(
    rangeEvents.filter((e) => selectedIds.has(e.id)).map((e) => [e.id, e.updatedAt]),
  );
  // 选择或时间变化后，已准备的角色表失效。
  useEffect(() => {
    setPrepared(null);
    setCharacterDescriptions({});
  }, [range.from, range.to, anonymous, selectionKey]);

  const selectedEvents = useMemo(
    () => rangeEvents.filter((event) => selectedIds.has(event.id)),
    [rangeEvents, selectedIds],
  );
  const tooManySelected = selectedEvents.length > GROUP_EVENTS_MAX_COMIC_EVENTS;

  const applyPreset = (next: RangePreset) => {
    setPreset(next);
    if (next === 'custom') {
      setCustomFrom(toLocalInput(range.from));
      setCustomTo(toLocalInput(range.to));
      return;
    }
    const to = nowSec();
    const from = to - PRESET_SECONDS[next];
    setRange({ from, to });
    setCustomFrom(toLocalInput(from));
    setCustomTo(toLocalInput(to));
  };

  const applyCustomRange = (nextFromText: string, nextToText: string) => {
    setCustomFrom(nextFromText);
    setCustomTo(nextToText);
    const from = fromLocalInput(nextFromText);
    const to = fromLocalInput(nextToText);
    if (from == null || to == null || to <= from) return;
    setRange({ from, to });
  };

  async function runReanalyze(): Promise<void> {
    if (busy || running) return;
    setBusy('reanalyze');
    setSourceFeedback(null);
    try {
      const snapshot = await reanalyze.mutateAsync({ groupId, from: range.from, to: range.to });
      setLocalJob(snapshot);
      invalidateState();
    } catch (error) {
      showError('重新整理失败', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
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

  async function runDeleteEvent(eventId: string): Promise<void> {
    if (busy) return;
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

  async function runPrepareComic(): Promise<void> {
    if (busy || selectedEvents.length === 0 || tooManySelected) return;
    setBusy('prepare');
    try {
      const result = await prepareComic.mutateAsync({
        groupId,
        from: range.from,
        to: range.to,
        eventIds: selectedEvents.map((event) => event.id),
        anonymous,
      });
      setPrepared(result);
      const descriptions: Record<string, string> = {};
      for (const character of result.characters)
        descriptions[character.code] = character.description;
      setCharacterDescriptions(descriptions);
    } catch (error) {
      showError('准备漫画失败', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  async function runGenerateComic(): Promise<void> {
    if (busy || selectedEvents.length === 0 || tooManySelected) return;
    setBusy('generate');
    try {
      const comic = await generateComic.mutateAsync({
        groupId,
        request: {
          from: range.from,
          to: range.to,
          eventIds: selectedEvents.map((event) => event.id),
          style,
          customStyle: style === 'custom' ? customStyle.trim() : undefined,
          anonymous,
          extraPrompt: extraPrompt.trim() || undefined,
          characterDescriptions: prepared ? characterDescriptions : undefined,
        },
      });
      setPrepared(null);
      setPreviewComicId(comic.id);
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
      setPreviewComicId(comic.id);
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
      if (previewComicId === comicId) {
        setPreviewComicId(null);
        setPreviewImage(null);
      }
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

  const previewComic = comics.find((comic) => comic.id === previewComicId) ?? null;
  const previewQuery = trpc.account.groupEvents.getComicImage.useQuery(
    { groupId, comicId: previewComicId ?? '' },
    { enabled: Boolean(previewComicId && previewComic?.imageFile), refetchOnWindowFocus: false },
  );
  useEffect(() => {
    setPreviewImage(previewQuery.data ?? null);
  }, [previewQuery.data]);

  async function copyComicImage(): Promise<void> {
    if (!previewImage) return;
    try {
      let blob = await (await fetch(previewImage)).blob();
      if (blob.type !== 'image/png') {
        const bitmap = await createImageBitmap(blob);
        try {
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
          blob = await new Promise<Blob>((resolve, reject) =>
            canvas.toBlob(
              (value) => (value ? resolve(value) : reject(new Error('图片转换失败'))),
              'image/png',
            ),
          );
        } finally {
          bitmap.close();
        }
      }
      const ClipboardItemCtor = (globalThis as unknown as { ClipboardItem?: typeof ClipboardItem })
        .ClipboardItem;
      if (!navigator.clipboard?.write || !ClipboardItemCtor) {
        throw new Error('当前环境不支持复制图片到剪贴板。');
      }
      await navigator.clipboard.write([
        new ClipboardItemCtor({ [blob.type || 'image/png']: blob }),
      ]);
      setSourceFeedback('漫画已复制到剪贴板。');
    } catch (error) {
      showError('复制漫画失败', error instanceof Error ? error.message : String(error));
    }
  }

  function saveComicImage(comic: GroupComic): void {
    if (!previewImage) return;
    const ext =
      comic.mimeType === 'image/jpeg' ? 'jpg' : comic.mimeType === 'image/webp' ? 'webp' : 'png';
    const link = document.createElement('a');
    link.href = previewImage;
    link.download = `group-${groupId}-comic-${comic.id}.${ext}`;
    link.click();
  }

  const textConfigured = state?.textConfigured ?? statusQuery.data?.textConfigured ?? false;
  const imageConfigured = state?.imageConfigured ?? statusQuery.data?.imageConfigured ?? false;
  const lastFailed = state?.lastFailed ?? null;
  const truncated = Boolean(state?.pendingGap);
  const retryingComicId = busy?.startsWith('retry:') ? busy.slice('retry:'.length) : null;

  return (
    <OverlayLayer
      presentation="modal"
      title="群聊事件"
      className={cn('modal-scrim', 'weq-group-events-scrim')}
      onClose={onClose}
    >
      <section
        className="weq-group-events"
        role="dialog"
        aria-label={`群聊事件：${groupName}`}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="weq-group-events-head">
          <div className="weq-group-events-title">
            <Clapperboard size={18} aria-hidden />
            <div>
              <strong>群聊事件</strong>
              <span title={groupName}>{groupName}</span>
            </div>
          </div>
          <div className="weq-ge-tabs" role="tablist" aria-label="群聊事件页面">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'events'}
              className={cn('weq-ge-tab', tab === 'events' && 'is-active')}
              onClick={() => setTab('events')}
            >
              <ListTree size={15} aria-hidden />
              事件时间线
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'comics'}
              className={cn('weq-ge-tab', tab === 'comics' && 'is-active')}
              onClick={() => setTab('comics')}
            >
              <BookImage size={15} aria-hidden />
              漫画
              {comics.length > 0 ? <span className="weq-ge-tab-badge">{comics.length}</span> : null}
            </button>
          </div>
          <button
            className="icon-button"
            type="button"
            title="关闭"
            aria-label="关闭"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>

        <div className="weq-group-events-body">
          {!textConfigured ? (
            <div className="weq-group-events-banner is-warn" role="status">
              <AlertTriangle size={15} aria-hidden />
              <span>未配置文本模型，请先在 设置 → AI → 群聊事件 中选择文本模型。</span>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft"
                onClick={() => {
                  onClose();
                  requestOpenSettings('groupEvents');
                }}
              >
                去配置模型
              </button>
            </div>
          ) : null}
          {state && !state.settings.enabled && setGroupSettings ? (
            <div className="weq-group-events-banner" role="status">
              <Sparkles size={15} aria-hidden />
              <span>未开启自动整理，可手动整理或直接开启</span>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary"
                disabled={enablingAuto}
                onClick={() => void enableAutoAnalyze()}
              >
                {enablingAuto ? <Loader2 size={14} className="is-spin" /> : null}
                开启自动整理
              </button>
            </div>
          ) : null}
          {tab === 'comics' && !imageConfigured ? (
            <div className="weq-group-events-banner is-warn" role="status">
              <ImageIcon size={15} aria-hidden />
              <span>
                生图模型未配置，请先在 设置 → AI → API 供应商 的「生图模型」中添加，并在 设置 → AI →
                群聊事件 中选择。
              </span>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft"
                onClick={() => {
                  onClose();
                  requestOpenSettings('apiProviders');
                }}
              >
                去配置生图模型
              </button>
            </div>
          ) : null}

          {tab === 'events' ? (
            <div className="weq-ge-page" role="tabpanel" aria-label="事件时间线">
              <div className="weq-group-events-toolbar">
                <div className="weq-group-events-presets" role="group" aria-label="时间范围">
                  {(
                    [
                      ['24h', '最近 24 小时'],
                      ['3d', '最近 3 天'],
                      ['7d', '最近 7 天'],
                      ['custom', '自定义'],
                    ] as Array<[RangePreset, string]>
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={cn('weq-set-btn', preset === id && 'weq-set-btn-primary')}
                      aria-pressed={preset === id}
                      onClick={() => applyPreset(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="weq-group-events-actions">
                  <button
                    type="button"
                    className="weq-set-btn weq-set-btn-primary"
                    disabled={Boolean(busy) || running || !textConfigured}
                    onClick={() => void runReanalyze()}
                  >
                    {busy === 'reanalyze' ? (
                      <Loader2 size={14} className="is-spin" />
                    ) : (
                      <RefreshCw size={14} />
                    )}
                    重新整理
                  </button>
                  {running ? (
                    <button type="button" className="weq-set-btn" onClick={() => void runCancel()}>
                      <X size={14} />
                      取消
                    </button>
                  ) : null}
                  {lastFailed && !running ? (
                    <button
                      type="button"
                      className="weq-set-btn"
                      disabled={Boolean(busy)}
                      onClick={() => void runRetry()}
                    >
                      <RotateCcw size={14} />
                      重试
                    </button>
                  ) : null}
                </div>
              </div>

              {preset === 'custom' ? (
                <div className="weq-group-events-custom-range">
                  <label>
                    <span>开始</span>
                    <input
                      type="datetime-local"
                      className="weq-set-input"
                      value={customFrom}
                      onChange={(event) => applyCustomRange(event.target.value, customTo)}
                    />
                  </label>
                  <label>
                    <span>结束</span>
                    <input
                      type="datetime-local"
                      className="weq-set-input"
                      value={customTo}
                      onChange={(event) => applyCustomRange(customFrom, event.target.value)}
                    />
                  </label>
                </div>
              ) : null}

              <div className="weq-group-events-range-note">
                <Clock size={13} aria-hidden />
                <span>
                  {formatFullTime(range.from)} — {formatFullTime(range.to)}
                </span>
                {state?.nextAutoCheckAt ? (
                  <span className="weq-group-events-muted">
                    下次自动检查：{formatFullTime(Math.floor(state.nextAutoCheckAt / 1000))}
                  </span>
                ) : null}
              </div>

              {truncated ? (
                <div className="weq-group-events-banner is-warn" role="status">
                  <AlertTriangle size={15} aria-hidden />
                  <span>
                    待补整理{' '}
                    {state?.pendingGap
                      ? `${formatFullTime(state.pendingGap.from)} — ${formatFullTime(state.pendingGap.to)}`
                      : ''}
                  </span>
                </div>
              ) : null}

              {job ? (
                <div
                  className={cn(
                    'weq-group-events-job',
                    job.status === 'failed' && 'is-error',
                    job.status === 'cancelled' && 'is-warn',
                  )}
                  role="status"
                >
                  {job.status === 'running' ? (
                    <>
                      <Loader2 size={14} className="is-spin" aria-hidden />
                      <span>
                        {jobPhaseLabel(job)} · 批次 {job.completedBatches}/
                        {Math.max(job.totalBatches, 1)}
                        {job.partial ? ' · 部分预览' : ''}
                      </span>
                    </>
                  ) : job.status === 'completed' ? (
                    <>
                      <Check size={14} aria-hidden />
                      <span>整理完成{job.comicId ? '，已生成漫画' : ''}</span>
                    </>
                  ) : job.status === 'cancelled' ? (
                    <>
                      <AlertTriangle size={14} aria-hidden />
                      <span>已取消，未完成范围不会记为已整理。</span>
                    </>
                  ) : (
                    <>
                      <AlertTriangle size={14} aria-hidden />
                      <span>整理失败：{job.error ?? '未知错误'}</span>
                    </>
                  )}
                </div>
              ) : null}
              {lastFailed && !running && !job ? (
                <div className="weq-group-events-banner is-warn" role="status">
                  <AlertTriangle size={15} aria-hidden />
                  <span>上次整理失败：{lastFailed.error}。可点击「重试」重新整理该范围。</span>
                </div>
              ) : null}
              {sourceFeedback ? (
                <div className="weq-group-events-banner" role="status">
                  <MapPin size={15} aria-hidden />
                  <span>{sourceFeedback}</span>
                </div>
              ) : null}

              <section className="weq-group-events-section" aria-label="事件时间线">
                <div className="weq-group-events-section-head">
                  <h3>事件时间线</h3>
                  <span className="weq-group-events-muted">
                    所选时间范围内 {rangeEvents.length} 个事件
                  </span>
                </div>
                {stateQuery.isLoading ? (
                  <div className="weq-group-events-loading">
                    <Loader2 size={16} className="is-spin" aria-hidden /> 正在读取事件…
                  </div>
                ) : stateQuery.error ? (
                  <div className="weq-group-events-banner is-warn" role="alert">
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
                ) : rangeEvents.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Clapperboard />}
                    title="所选时间范围内暂无事件"
                    body="可调整时间范围，或点击「重新整理」整理这段时间的群聊。"
                    action={
                      <button
                        type="button"
                        className="weq-set-btn weq-set-btn-primary"
                        disabled={Boolean(busy) || running || !textConfigured}
                        onClick={() => void runReanalyze()}
                      >
                        重新整理
                      </button>
                    }
                  />
                ) : (
                  <ol className="weq-ge-timeline">
                    {rangeEvents.map((event) => {
                      const expanded = hoveredEventId === event.id || expandedEventId === event.id;
                      const extraParticipants = Math.max(event.participants.length - 4, 0);
                      return (
                        <li
                          key={event.id}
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
                              setExpandedEventId((prev) => (prev === event.id ? null : event.id))
                            }
                            onKeyDown={(keyEvent) => {
                              if (keyEvent.key === 'Enter' || keyEvent.key === ' ') {
                                keyEvent.preventDefault();
                                setExpandedEventId((prev) => (prev === event.id ? null : event.id));
                              }
                            }}
                            onFocus={() => setHoveredEventId(event.id)}
                            onBlur={() =>
                              setHoveredEventId((prev) => (prev === event.id ? null : prev))
                            }
                          >
                            <div className="weq-ge-tl-top">
                              <time className="weq-ge-tl-time">
                                <Clock size={12} aria-hidden />
                                {formatTime(event.startTime)}
                              </time>
                              <h4 className="weq-ge-tl-title" title={event.title}>
                                {event.title}
                              </h4>
                              <ChevronDown className="weq-ge-tl-chevron" size={16} aria-hidden />
                              <button
                                type="button"
                                className="icon-button weq-ge-tl-delete"
                                title="删除事件"
                                aria-label={`删除事件：${event.title}`}
                                onClick={(clickEvent) => {
                                  clickEvent.stopPropagation();
                                  void runDeleteEvent(event.id);
                                }}
                              >
                                <Trash2 size={15} />
                              </button>
                            </div>
                            <div className="weq-ge-tl-row">
                              <div className="weq-ge-avatars" aria-hidden>
                                {event.participants.slice(0, 4).map((participant) => (
                                  <span key={participant.uid} className="weq-ge-avatar">
                                    <Avatar
                                      name={participant.name}
                                      avatarUrl={participantAvatar(participant.uid)}
                                      resolution="small"
                                      seed={participant.uid}
                                    />
                                  </span>
                                ))}
                                {extraParticipants > 0 ? (
                                  <span className="weq-ge-avatar-more">+{extraParticipants}</span>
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
                                      {event.participants.map((participant) => (
                                        <span
                                          key={participant.uid}
                                          className="weq-group-events-participant"
                                        >
                                          <Avatar
                                            name={participant.name}
                                            avatarUrl={participantAvatar(participant.uid)}
                                            resolution="small"
                                            seed={participant.uid}
                                          />
                                          <span title={participant.name}>{participant.name}</span>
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
                                        {formatTime(event.startTime)} — {formatTime(event.endTime)}
                                      </span>
                                      <span>
                                        更新于 {formatClock(Math.floor(event.updatedAt / 1000))}
                                      </span>
                                      <span>来源 {event.evidence.length} 条</span>
                                    </div>
                                    <div className="weq-group-events-evidence-list">
                                      {event.evidence.map((item) => (
                                        <button
                                          key={item.id}
                                          type="button"
                                          className="weq-group-events-source"
                                          title="定位到原消息"
                                          onClick={(clickEvent) => {
                                            clickEvent.stopPropagation();
                                            void locateSource(item.id);
                                          }}
                                        >
                                          <MapPin size={12} aria-hidden />
                                          <span>{formatTime(item.time)}</span>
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
                )}
              </section>
            </div>
          ) : (
            <div className="weq-ge-page" role="tabpanel" aria-label="漫画">
              <div className="weq-group-events-toolbar">
                <div className="weq-group-events-presets" role="group" aria-label="时间范围">
                  {(
                    [
                      ['24h', '最近 24 小时'],
                      ['3d', '最近 3 天'],
                      ['7d', '最近 7 天'],
                      ['custom', '自定义'],
                    ] as Array<[RangePreset, string]>
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={cn('weq-set-btn', preset === id && 'weq-set-btn-primary')}
                      aria-pressed={preset === id}
                      onClick={() => applyPreset(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="weq-group-events-range-note">
                  <Clock size={13} aria-hidden />
                  <span>
                    {formatFullTime(range.from)} — {formatFullTime(range.to)}
                  </span>
                </div>
              </div>

              {preset === 'custom' ? (
                <div className="weq-group-events-custom-range">
                  <label>
                    <span>开始</span>
                    <input
                      type="datetime-local"
                      className="weq-set-input"
                      value={customFrom}
                      onChange={(event) => applyCustomRange(event.target.value, customTo)}
                    />
                  </label>
                  <label>
                    <span>结束</span>
                    <input
                      type="datetime-local"
                      className="weq-set-input"
                      value={customTo}
                      onChange={(event) => applyCustomRange(customFrom, event.target.value)}
                    />
                  </label>
                </div>
              ) : null}

              <section className="weq-group-events-section" aria-label="选择事件">
                <div className="weq-group-events-section-head">
                  <h3 className="weq-ge-section-title">
                    <ListChecks size={15} aria-hidden />
                    选择事件
                  </h3>
                  <span className="weq-group-events-muted">
                    已选 {selectedEvents.length} / {GROUP_EVENTS_MAX_COMIC_EVENTS}
                  </span>
                </div>
                {rangeEvents.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<ListChecks />}
                    title="暂无可选事件"
                    body="所选时间范围内暂无事件，可在「事件时间线」页重新整理。"
                    action={
                      <button
                        type="button"
                        className="weq-set-btn"
                        onClick={() => setTab('events')}
                      >
                        <ListTree size={14} />
                        去事件时间线
                      </button>
                    }
                  />
                ) : (
                  <ul className="weq-ge-pick-list">
                    {rangeEvents.map((event) => {
                      const checked = selectedIds.has(event.id);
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
                              onChange={(change) => {
                                setSelectionTouched(true);
                                setSelectedIds((prev) => {
                                  const next = new Set(prev);
                                  if (change.target.checked) next.add(event.id);
                                  else next.delete(event.id);
                                  return next;
                                });
                              }}
                            />
                            <span className="weq-ge-pick-main">
                              <strong>{event.title}</strong>
                              <span className="weq-ge-pick-meta">
                                <Clock size={11} aria-hidden />
                                {formatTime(event.startTime)}
                                <span>·</span>
                                <Users size={11} aria-hidden />
                                {event.participants.length} 人
                              </span>
                            </span>
                            <span className="weq-ge-avatars" aria-hidden>
                              {event.participants.slice(0, 3).map((participant) => (
                                <span key={participant.uid} className="weq-ge-avatar">
                                  <Avatar
                                    name={participant.name}
                                    avatarUrl={participantAvatar(participant.uid)}
                                    resolution="small"
                                    seed={participant.uid}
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
                      一次最多生成 {GROUP_EVENTS_MAX_COMIC_EVENTS} 个事件，当前已选{' '}
                      {selectedEvents.length} 个。请减少选择或拆成多次生成，避免遗漏事件。
                    </span>
                  </div>
                ) : null}
              </section>

              <section className="weq-group-events-section" aria-label="生成漫画">
                <div className="weq-group-events-section-head">
                  <h3 className="weq-ge-section-title">
                    <WandSparkles size={15} aria-hidden />
                    生成群友漫画
                  </h3>
                  <span className="weq-group-events-muted">将生成 1 张竖版漫画</span>
                </div>
                <div className="weq-group-events-comic-form">
                  <label className="weq-group-events-field">
                    <span className="weq-ge-field-label">
                      <Palette size={13} aria-hidden />
                      风格
                    </span>
                    <select
                      className="weq-set-input"
                      aria-label="漫画风格"
                      value={style}
                      onChange={(event) => setStyle(event.target.value as ComicStyleId)}
                    >
                      {COMIC_STYLE_IDS.map((id) => (
                        <option key={id} value={id}>
                          {COMIC_STYLES[id].label}
                        </option>
                      ))}
                    </select>
                  </label>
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
                        placeholder="描述画风、线条与配色"
                        value={customStyle}
                        onChange={(event) => setCustomStyle(event.target.value)}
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
                      onChange={(event) => setExtraPrompt(event.target.value)}
                    />
                  </label>
                  <label className="weq-group-events-anon">
                    <input
                      type="checkbox"
                      checked={anonymous}
                      onChange={(event) => setAnonymous(event.target.checked)}
                    />
                    <span className="weq-ge-field-label">
                      {anonymous ? <EyeOff size={13} aria-hidden /> : <Eye size={13} aria-hidden />}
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
                      {prepared.characters.map((character) => (
                        <li key={character.code}>
                          <label>
                            <span>
                              {character.code} · {character.name}
                            </span>
                            <textarea
                              className="weq-set-input"
                              rows={2}
                              maxLength={400}
                              value={characterDescriptions[character.code] ?? character.description}
                              onChange={(event) =>
                                setCharacterDescriptions((prev) => ({
                                  ...prev,
                                  [character.code]: event.target.value,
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
                        disabled={
                          Boolean(busy) ||
                          running ||
                          selectedEvents.length === 0 ||
                          tooManySelected ||
                          !textConfigured ||
                          !imageConfigured
                        }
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
                      disabled={
                        Boolean(busy) ||
                        running ||
                        selectedEvents.length === 0 ||
                        tooManySelected ||
                        !textConfigured ||
                        !imageConfigured
                      }
                      onClick={() => void runGenerateComic()}
                    >
                      <Clapperboard size={14} />
                      {busy === 'generate' ? '生成中…' : '生成漫画'}
                    </button>
                  </div>
                </div>
                {selectedEvents.length === 0 && rangeEvents.length > 0 ? (
                  <p className="weq-group-events-muted">请至少选择一个事件后再生成漫画。</p>
                ) : null}
                {busy === 'generate' ? (
                  <ComicSkeleton label="正在生成漫画：模型正在分镜与绘制，通常需要数十秒，请稍候…" />
                ) : null}
              </section>

              <section className="weq-group-events-section" aria-label="已保存漫画">
                <div className="weq-group-events-section-head">
                  <h3 className="weq-ge-section-title">
                    <Images size={15} aria-hidden />
                    已保存漫画
                  </h3>
                  <span className="weq-group-events-muted">{comics.length} 张</span>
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
                              {comic.styleLabel} · {comic.anonymous ? '匿名' : '群昵称'}
                              {comic.auto ? ' · 自动' : ''}
                            </strong>
                            <span className="weq-group-events-muted">
                              {formatFullTime(Math.floor(comic.createdAt / 1000))} ·{' '}
                              {comic.sourceEventIds.length} 个事件 · {comic.panels.length} 格
                            </span>
                            {comic.status === 'failed' ? (
                              <span className="weq-group-events-error">
                                生成失败：{comic.error ?? '未知错误'}
                              </span>
                            ) : null}
                          </div>
                          <div className="weq-group-events-comic-buttons">
                            {comic.status === 'ready' ? (
                              <button
                                type="button"
                                className="weq-set-btn"
                                onClick={() => {
                                  setPreviewComicId(comic.id);
                                  setPreviewImage(null);
                                }}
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
                {retryingComicId ? <ComicSkeleton label="正在重新生成漫画，请稍候…" /> : null}
                {previewComic ? (
                  <div className="weq-group-events-preview">
                    <div className="weq-group-events-section-head">
                      <h4 className="weq-ge-section-title">
                        <BookOpenCheck size={14} aria-hidden />
                        漫画预览
                      </h4>
                      <div className="weq-group-events-comic-buttons">
                        <button
                          type="button"
                          className="weq-set-btn"
                          disabled={!previewImage}
                          onClick={() => void copyComicImage()}
                        >
                          <Copy size={14} />
                          复制
                        </button>
                        <button
                          type="button"
                          className="weq-set-btn"
                          disabled={!previewImage}
                          onClick={() => saveComicImage(previewComic)}
                        >
                          <Download size={14} />
                          保存
                        </button>
                      </div>
                    </div>
                    {previewQuery.isLoading ? (
                      <ComicSkeleton label="正在读取漫画图片…" />
                    ) : previewImage ? (
                      <img
                        className="weq-group-events-preview-image"
                        src={previewImage}
                        alt={`群友漫画：${previewComic.styleLabel}`}
                      />
                    ) : (
                      <div className="weq-group-events-banner is-warn" role="status">
                        <AlertTriangle size={15} aria-hidden />
                        <span>图片文件不存在或已被移除，可点击「重新生成」重绘。</span>
                      </div>
                    )}
                    {previewComic.panels.length > 0 ? (
                      <ol className="weq-group-events-panels">
                        {previewComic.panels.map((panel, index) => (
                          // biome-ignore lint/suspicious/noArrayIndexKey: 保存的分镜按固定格序展示，不可排序，允许重复画面。
                          <li key={`${previewComic.id}-${index}`}>
                            <strong className="weq-ge-panel-title">
                              <Clapperboard size={13} aria-hidden />第 {index + 1} 格 ·{' '}
                              {panel.eventCode}
                              {panel.caption ? ` · ${panel.caption}` : ''}
                            </strong>
                            <span className="weq-ge-panel-text">
                              <Frame size={12} aria-hidden />
                              {panel.scene} · {panel.action}
                            </span>
                            {panel.dialogue ? (
                              <em className="weq-ge-panel-dialogue">
                                <MessageSquare size={12} aria-hidden />「{panel.dialogue}」
                              </em>
                            ) : null}
                          </li>
                        ))}
                      </ol>
                    ) : null}
                  </div>
                ) : null}
              </section>
            </div>
          )}
        </div>
      </section>
    </OverlayLayer>
  );
}
