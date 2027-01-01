import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ChevronLeft, ChevronRight, Dices, RefreshCw, RotateCcw } from 'lucide-react';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import {
  beijingCalendarParts,
  formatBeijingDateKey,
  formatBeijingMonthDay,
} from '@weq/service/on-this-day';
import { EmptyState } from '../../components/EmptyState';
import { LoadingIndicator } from '../../components/LoadingIndicator';
import { DayMemorySlice } from './DayMemorySlice';
import { availableModulesForSlice } from './DayMemorySlice.shared';
import { OnThisDayDatePicker } from './OnThisDayDatePicker';
import { SourceFilterPopover } from './SourceFilterPopover';
import {
  loadOnThisDayPreferences,
  saveOnThisDayPreferences,
  type OnThisDayModuleKey,
  type OnThisDayPreferences,
  type OnThisDayResponseExt,
  type OnThisDayViewProps,
} from './types';
import {
  useOnThisDayDayQuery,
  useOnThisDayOnlineEnrichmentQuery,
  useOnThisDayRandomMutation,
} from './useOnThisDayQueries';
import './on-this-day.css';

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

function shiftMonthDay(month: number, day: number, delta: number): { month: number; day: number } {
  // 以闰年 2024 为循环日历基线，允许平滑翻阅 2 月 29 日与跨年首尾。
  const d = new Date(Date.UTC(2024, month - 1, day + delta));
  return { month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function OnThisDayView({
  onLocateMessage,
  onOpenGapPreview,
  onOpenConversation,
  onOpenDayPreview,
  initialDate,
  dateRevision,
  onOpenInCalendar,
  scope,
  anchor,
  onEnterTimeMachine,
}: OnThisDayViewProps = {}) {
  const initialToday = useMemo(() => beijingCalendarParts(Date.now()), []);
  const [selected, setSelected] = useState<{ month: number; day: number }>(() =>
    anchor
      ? { month: anchor.month, day: anchor.day }
      : initialDate
        ? { month: initialDate.month, day: initialDate.day }
        : {
            month: initialToday.month,
            day: initialToday.day,
          },
  );
  const [preferences, setPreferences] = useState<OnThisDayPreferences>(() =>
    loadOnThisDayPreferences(),
  );
  const [activeModule, setActiveModule] = useState<OnThisDayModuleKey | 'all'>('all');
  const [blindBoxData, setBlindBoxData] = useState<OnThisDayResponseExt | null>(null);
  const [drawnKeys, setDrawnKeys] = useState<string[]>([]);
  const [travelState, setTravelState] = useState<'idle' | 'flipping' | 'revealing'>('idle');
  const [blindBoxError, setBlindBoxError] = useState<string | null>(null);
  const [highlightAnchorId, setHighlightAnchorId] = useState<string | null>(
    () => anchor?.anchorId ?? null,
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const revealTimerRef = useRef<number | null>(null);
  const appliedExternalDate = useRef<string | undefined>(undefined);

  const updatePreferences = useCallback((next: OnThisDayPreferences) => {
    setPreferences(next);
    saveOnThisDayPreferences(next);
  }, []);

  useEffect(() => {
    if (!initialDate) return;
    const signature = `${dateRevision ?? 0}:${initialDate.month}-${initialDate.day}`;
    if (appliedExternalDate.current === signature) return;
    appliedExternalDate.current = signature;
    setBlindBoxError(null);
    setBlindBoxData(null);
    setTravelState('idle');
    setActiveModule('all');
    setSelected({ month: initialDate.month, day: initialDate.day });
    scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [initialDate, dateRevision]);

  useEffect(() => {
    if (!anchor) return;
    setBlindBoxError(null);
    setBlindBoxData(null);
    setActiveModule('all');
    setSelected({ month: anchor.month, day: anchor.day });
    setHighlightAnchorId(anchor.anchorId);
  }, [anchor]);

  useEffect(() => {
    return () => {
      if (revealTimerRef.current !== null) window.clearTimeout(revealTimerRef.current);
    };
  }, []);

  const dayQuery = useOnThisDayDayQuery(
    {
      month: selected.month,
      day: selected.day,
      includeCurrentYear: preferences.includeCurrentYear,
      chatScope: preferences.chatScope,
      ...(scope ? { scope } : {}),
      includeMail: preferences.includeMail,
    },
    {
      enabled: !blindBoxData,
      staleTime: 2 * 60_000,
      refetchOnWindowFocus: false,
    },
  );

  const randomMutation = useOnThisDayRandomMutation();

  const data: OnThisDayResponseExt | undefined = blindBoxData ?? dayQuery.data;
  const todayMonth = data?.todayMonth ?? initialToday.month;
  const todayDay = data?.todayDay ?? initialToday.day;
  const activeMonth = data?.month ?? selected.month;
  const activeDay = data?.day ?? selected.day;
  const isToday = activeMonth === todayMonth && activeDay === todayDay && !blindBoxData;

  const yearNumbers = useMemo(() => (data?.years ?? []).map((y) => y.year), [data?.years]);
  const onlineQuery = useOnThisDayOnlineEnrichmentQuery(
    {
      month: activeMonth,
      day: activeDay,
      years: yearNumbers,
      ...(scope ? { scope } : {}),
      includeQzone: preferences.showQzone && isToday,
      includeSignatures: true,
      includeAvatars: true,
      includeSports: true,
      includeMail: preferences.includeMail,
    },
    {
      enabled: Boolean(
        data && data.years.length > 0 && (preferences.showQzone || preferences.includeMail),
      ),
      staleTime: 10 * 60_000,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );

  const enrichment = onlineQuery.data ?? null;

  // 锚点滚动 + 轻高亮脉冲
  useEffect(() => {
    if (!highlightAnchorId || !data?.years.length) return;
    const container = scrollRef.current;
    if (!container) return;
    const escaped = highlightAnchorId.replace(/["\\]/g, '\\$&');
    const targetEl =
      container.querySelector<HTMLElement>(`[data-anchor-id="${escaped}"]`) ??
      (anchor?.year
        ? container.querySelector<HTMLElement>(`[data-year-slice="${anchor.year}"]`)
        : null);
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    const timer = window.setTimeout(() => setHighlightAnchorId(null), 2400);
    return () => window.clearTimeout(timer);
  }, [highlightAnchorId, data?.years.length, anchor?.year]);

  const availableModules = useMemo(() => {
    const merged = new Set<OnThisDayModuleKey>();
    const years = data?.years ?? [];
    years.forEach((slice, index) => {
      const set = availableModulesForSlice(slice, {
        enrichment,
        responseBirthdays: data?.birthdays,
        includeResponseBirthdays: index === 0,
        preferences,
      });
      for (const m of set) merged.add(m);
    });
    return MODULE_ORDER.filter((m) => merged.has(m));
  }, [data?.years, data?.birthdays, enrichment, preferences]);

  useEffect(() => {
    if (activeModule !== 'all' && !availableModules.includes(activeModule)) {
      setActiveModule('all');
    }
  }, [activeModule, availableModules]);

  const selectDate = useCallback((month: number, day: number) => {
    setBlindBoxError(null);
    setBlindBoxData(null);
    setTravelState('idle');
    setActiveModule('all');
    setSelected({ month, day });
    scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  const handleBackToday = useCallback(() => {
    selectDate(todayMonth, todayDay);
  }, [selectDate, todayMonth, todayDay]);

  const handleBlindBox = useCallback(async () => {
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
        ...(scope ? { scope } : {}),
      });
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      const elapsed = performance.now() - startedAt;
      if (!reduced && elapsed < 260) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 260 - elapsed));
      }
      setBlindBoxData(result);
      setSelected({ month: result.month, day: result.day });
      if (result.blindBoxYear) {
        const key = formatBeijingDateKey(result.blindBoxYear, result.month, result.day);
        setDrawnKeys((prev) => (prev.includes(key) ? prev : [...prev.slice(-79), key]));
      }
      setTravelState('revealing');
      scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
      revealTimerRef.current = window.setTimeout(() => {
        setTravelState('idle');
        revealTimerRef.current = null;
      }, 520);
    } catch (error) {
      setTravelState('idle');
      setBlindBoxError(error instanceof Error ? error.message : '随机切换日期失败，请稍后再试');
    }
  }, [drawnKeys, preferences.includeCurrentYear, preferences.chatScope, randomMutation, scope]);

  const handleToggleCurrentYear = useCallback(() => {
    updatePreferences({
      ...preferences,
      includeCurrentYear: !preferences.includeCurrentYear,
    });
    if (blindBoxData) {
      setBlindBoxData(null);
    }
  }, [blindBoxData, preferences, updatePreferences]);

  const loading = (!blindBoxData && dayQuery.isLoading) || travelState === 'flipping';
  const queryError =
    blindBoxError ||
    (!blindBoxData && dayQuery.error instanceof Error ? dayQuery.error.message : null);

  const mastheadSubtitle = useMemo(() => {
    if (!data) return '正在读取历年同日消息…';
    if (data.isBlindBox && data.blindBoxYear) {
      return `已随机切换到 ${data.blindBoxYear} 年 ${formatBeijingMonthDay(data.month, data.day)}，跨 ${data.totalYears} 年共 ${data.totalMessagesAcrossYears} 条消息`;
    }
    if (data.totalYears > 0) {
      return `跨 ${data.totalYears} 年，共 ${data.totalMessagesAcrossYears} 条消息`;
    }
    return '按北京时间整理历年同日消息';
  }, [data]);

  const emptyTitle =
    data && !data.hasAnyHistory
      ? '暂无本地聊天记录'
      : preferences.includeCurrentYear
        ? `${formatBeijingMonthDay(activeMonth, activeDay)} 没有聊天记录`
        : `往年 ${formatBeijingMonthDay(activeMonth, activeDay)} 没有聊天记录`;

  return (
    <div ref={scrollRef} className="weq-otd-page">
      <div className="weq-otd-shell">
        <header className={`weq-otd-masthead${blindBoxData ? ' is-blindbox' : ''}`}>
          <div className="weq-otd-masthead-top">
            <span className="weq-otd-kicker">{blindBoxData ? '随机一日' : '那年今日'}</span>

            <div className="weq-otd-top-toggles">
              <button
                type="button"
                className={`weq-otd-chip-toggle${preferences.includeCurrentYear ? ' is-on' : ''}`}
                aria-pressed={preferences.includeCurrentYear}
                onClick={handleToggleCurrentYear}
              >
                {preferences.includeCurrentYear ? '含今年' : '仅往年'}
              </button>
              <SourceFilterPopover preferences={preferences} onChange={updatePreferences} />
            </div>
          </div>

          <div className="weq-otd-masthead-main">
            <div className="weq-otd-date-block">
              <h1 className="weq-otd-date-title">
                <span className="weq-otd-date-num">{activeMonth}</span>
                <span className="weq-otd-date-unit">月</span>
                <span className="weq-otd-date-num">{activeDay}</span>
                <span className="weq-otd-date-unit">日</span>
              </h1>
              <p className="weq-otd-subtitle">{mastheadSubtitle}</p>
            </div>

            <div className="weq-otd-controls">
              <div className="weq-otd-date-nav" role="group" aria-label="切换日期">
                <button
                  type="button"
                  className="weq-otd-icon-btn"
                  aria-label="前一天"
                  title="前一天"
                  onClick={() => {
                    const prev = shiftMonthDay(activeMonth, activeDay, -1);
                    selectDate(prev.month, prev.day);
                  }}
                >
                  <ChevronLeft size={16} />
                </button>
                <OnThisDayDatePicker
                  month={activeMonth}
                  day={activeDay}
                  todayMonth={todayMonth}
                  todayDay={todayDay}
                  onSelect={selectDate}
                />
                <button
                  type="button"
                  className="weq-otd-icon-btn"
                  aria-label="后一天"
                  title="后一天"
                  onClick={() => {
                    const next = shiftMonthDay(activeMonth, activeDay, 1);
                    selectDate(next.month, next.day);
                  }}
                >
                  <ChevronRight size={16} />
                </button>
              </div>

              {!isToday && (
                <button type="button" className="weq-set-btn" onClick={handleBackToday}>
                  <RotateCcw size={14} aria-hidden />
                  <span>回到今天</span>
                </button>
              )}

              <button
                type="button"
                className={`weq-set-btn weq-set-btn-primary weq-otd-btn-blindbox${randomMutation.isLoading ? ' is-busy' : ''}`}
                disabled={randomMutation.isLoading}
                onClick={() => void handleBlindBox()}
              >
                <Dices size={15} className="weq-otd-dice-icon" aria-hidden />
                <span>
                  {randomMutation.isLoading ? '切换中…' : blindBoxData ? '再换一天' : '随机看一天'}
                </span>
              </button>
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

        <main className={`weq-otd-stage is-${travelState}`}>
          {queryError ? (
            <div className="weq-otd-state-card" role="alert">
              <EmptyState
                variant="compact"
                icon={<AlertCircle />}
                title="读取记录失败"
                body={queryError}
                action={
                  <button
                    type="button"
                    className="weq-set-btn"
                    onClick={() => {
                      setBlindBoxError(null);
                      void dayQuery.refetch();
                    }}
                  >
                    <RefreshCw size={14} aria-hidden />
                    <span>重新读取</span>
                  </button>
                }
              />
            </div>
          ) : loading ? (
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
                {travelState === 'flipping' ? '正在随机查找有记录的一天…' : '正在读取历年同日消息…'}
              </LoadingIndicator>
            </div>
          ) : !data || data.years.length === 0 ? (
            <div className="weq-otd-empty-card">
              <EmptyState
                icon={<FEATURE_ICONS.onThisDay />}
                title={emptyTitle}
                body={
                  data && !data.hasAnyHistory
                    ? '当前账号还没有可读取的历史消息，切换有记录的账号或导入备份后即可查看。'
                    : '这一天没有聊天记录，可以随机看看其他有记录的日子。'
                }
                action={
                  !data || data.hasAnyHistory ? (
                    <div className="weq-otd-empty-actions">
                      <button
                        type="button"
                        className="weq-set-btn weq-set-btn-primary"
                        disabled={randomMutation.isLoading}
                        onClick={() => void handleBlindBox()}
                      >
                        <Dices size={15} aria-hidden />
                        <span>随机看一天</span>
                      </button>
                      {!isToday && (
                        <button type="button" className="weq-set-btn" onClick={handleBackToday}>
                          <RotateCcw size={14} aria-hidden />
                          <span>回到今天</span>
                        </button>
                      )}
                    </div>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <div className="weq-otd-timeline">
              {data.years.map((slice, index) => (
                <DayMemorySlice
                  key={slice.year}
                  slice={slice}
                  mode="cross-year"
                  enrichment={enrichment}
                  responseBirthdays={data.birthdays}
                  includeResponseBirthdays={index === 0}
                  preferences={preferences}
                  activeModule={activeModule}
                  isBlindBoxFocus={Boolean(data.isBlindBox && data.blindBoxYear === slice.year)}
                  highlightAnchorId={highlightAnchorId}
                  onOpenDayPreview={onOpenDayPreview}
                  onOpenGapPreview={onOpenGapPreview}
                  onLocateMessage={onLocateMessage}
                  onOpenConversation={onOpenConversation}
                  onOpenInCalendar={onOpenInCalendar}
                  onEnterTimeMachine={onEnterTimeMachine}
                />
              ))}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

export default OnThisDayView;
