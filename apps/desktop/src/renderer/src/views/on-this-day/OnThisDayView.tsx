import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Dices,
  Eye,
  LocateFixed,
  RefreshCw,
  RotateCcw,
  UserRound,
  UsersRound,
} from 'lucide-react';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import {
  beijingCalendarParts,
  formatBeijingDateKey,
  formatBeijingMonthDay,
  type OnThisDayConversation,
  type OnThisDayHighlight,
  type OnThisDayResponse,
  type OnThisDayYearSlice,
} from '@weq/service/on-this-day';
import { EmptyState } from '../../components/EmptyState';
import { LoadingIndicator } from '../../components/LoadingIndicator';
import { QqAvatar } from '../../components/QqAvatar';
import { DefaultAvatar } from '../../im-template/template/defaultAvatar';
import { trpc } from '../../trpc/client';
import { OnThisDayDatePicker } from './OnThisDayDatePicker';
import { OnThisDayPhotoWall } from './OnThisDayPhotoWall';
import {
  resolveOnThisDayAvatarSource,
  type FeatureGapPreviewTarget,
  type FeatureMessageLocateTarget,
  type OnThisDayViewProps,
} from './types';
import './on-this-day.css';

function shiftMonthDay(month: number, day: number, delta: number): { month: number; day: number } {
  // 以闰年 2024 为循环日历基线，允许平滑翻阅 2 月 29 日与跨年首尾。
  const d = new Date(Date.UTC(2024, month - 1, day + delta));
  return { month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function ConversationCapsule({
  conv,
  onOpenGapPreview,
  onLocateMessage,
  onOpenConversation,
}: {
  conv: OnThisDayConversation;
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
  onLocateMessage?: (target: FeatureMessageLocateTarget) => void;
  onOpenConversation?: (target: { kind: 'group' | 'c2c'; conv: string }) => void;
}) {
  const msgId = conv.sampleMsgId || conv.firstMsgId || undefined;
  const msgSeq = conv.sampleMsgSeq || conv.firstMsgSeq || undefined;
  const sendTime = conv.sampleSendTime || conv.firstSendTime || undefined;
  const avatar = useMemo(
    () => resolveOnThisDayAvatarSource(conv.kind, conv.conv, conv.uin, conv.avatarUrl),
    [conv.kind, conv.conv, conv.uin, conv.avatarUrl],
  );

  const handlePrimaryClick = () => {
    if (onOpenGapPreview) {
      onOpenGapPreview({
        kind: conv.kind,
        conv: conv.conv,
        title: conv.name,
        msgId,
        msgSeq,
      });
    } else if (onLocateMessage && (msgId || msgSeq)) {
      onLocateMessage({ kind: conv.kind, conv: conv.conv, msgId, msgSeq, sendTime });
    } else {
      onOpenConversation?.({ kind: conv.kind, conv: conv.conv });
    }
  };

  const handleLocate = () => {
    if (onLocateMessage && (msgId || msgSeq)) {
      onLocateMessage({ kind: conv.kind, conv: conv.conv, msgId, msgSeq, sendTime });
    } else {
      onOpenConversation?.({ kind: conv.kind, conv: conv.conv });
    }
  };

  return (
    <div className="weq-otd-conv-pill">
      <button type="button" className="weq-otd-conv-main" onClick={handlePrimaryClick}>
        <span className="weq-otd-avatar" aria-hidden>
          {avatar.url || avatar.uin ? (
            <QqAvatar url={avatar.url} uin={avatar.uin} size={28} />
          ) : (
            <DefaultAvatar seed={conv.conv || conv.name} />
          )}
        </span>
        <span className="weq-otd-conv-info">
          <span className="weq-otd-conv-name" title={conv.name}>
            {conv.name}
          </span>
          <span className="weq-otd-conv-meta">
            {conv.kind === 'group' ? (
              <UsersRound size={11} aria-hidden />
            ) : (
              <UserRound size={11} aria-hidden />
            )}
            <span>{conv.messageCount} 条</span>
          </span>
        </span>
      </button>

      {(onLocateMessage || onOpenConversation) && (
        <>
          <span className="weq-otd-conv-sep" aria-hidden />
          <button
            type="button"
            className="weq-otd-conv-locate"
            title="定位会话"
            aria-label={`定位到 ${conv.name} 的原消息`}
            onClick={handleLocate}
          >
            <LocateFixed size={13} aria-hidden />
          </button>
        </>
      )}
    </div>
  );
}

function HighlightCard({
  item,
  onOpenGapPreview,
  onLocateMessage,
}: {
  item: OnThisDayHighlight;
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
  onLocateMessage?: (target: FeatureMessageLocateTarget) => void;
}) {
  return (
    <article className="weq-otd-quote-card">
      <div className="weq-otd-quote-body">
        <span className="weq-otd-quote-mark" aria-hidden>
          “
        </span>
        <p className="weq-otd-quote-text">{item.text}</p>
      </div>

      <footer className="weq-otd-quote-foot">
        <div className="weq-otd-quote-origin">
          <span className="weq-otd-quote-sender">{item.isSelf ? '我' : item.senderName}</span>
          <span className="weq-otd-quote-conv" title={item.convName}>
            {item.convName}
          </span>
          <span className="weq-otd-quote-time">{item.timeText}</span>
        </div>

        <div className="weq-otd-quote-actions">
          {onOpenGapPreview && (
            <button
              type="button"
              className="weq-otd-mini-btn"
              onClick={() =>
                onOpenGapPreview({
                  kind: item.kind,
                  conv: item.conv,
                  title: item.convName,
                  msgId: item.msgId,
                  msgSeq: item.msgSeq,
                  senderUid: item.senderUid,
                  senderUin: item.senderUin,
                })
              }
            >
              <Eye size={13} aria-hidden />
              <span>前后文</span>
            </button>
          )}
          {onLocateMessage && (
            <button
              type="button"
              className="weq-otd-mini-btn is-accent"
              onClick={() =>
                onLocateMessage({
                  kind: item.kind,
                  conv: item.conv,
                  msgId: item.msgId,
                  msgSeq: item.msgSeq,
                  sendTime: item.sendTime,
                })
              }
            >
              <LocateFixed size={13} aria-hidden />
              <span>定位</span>
            </button>
          )}
        </div>
      </footer>
    </article>
  );
}

function YearSpread({
  slice,
  isBlindBoxFocus,
  onOpenGapPreview,
  onLocateMessage,
  onOpenConversation,
  onOpenInCalendar,
}: {
  slice: OnThisDayYearSlice;
  isBlindBoxFocus: boolean;
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
  onLocateMessage?: (target: FeatureMessageLocateTarget) => void;
  onOpenConversation?: (target: { kind: 'group' | 'c2c'; conv: string }) => void;
  onOpenInCalendar?: (dateKey: string) => void;
}) {
  return (
    <section
      className={`weq-otd-year-section${isBlindBoxFocus ? ' is-blindbox-focus' : ''}`}
      aria-label={`${slice.year} 年记录`}
    >
      <div className="weq-otd-rail-node" aria-hidden>
        <span className="weq-otd-rail-dot" />
      </div>

      <article className="weq-otd-spread">
        <header className="weq-otd-spread-head">
          <div className="weq-otd-spread-title-row">
            <h2 className="weq-otd-year-num">{slice.year}</h2>
            <span className={`weq-otd-era-badge${slice.yearsAgo === 0 ? ' is-current' : ''}`}>
              {slice.eraLabel}
            </span>
            {isBlindBoxFocus && <span className="weq-otd-blindbox-badge">抽中年份</span>}
          </div>
          <div className="weq-otd-spread-stats">
            <span>{slice.dateKey}</span>
            <span>{slice.totalMessages} 条消息</span>
            <span>{slice.activeConversations} 个活跃会话</span>
            {onOpenInCalendar ? (
              <button
                type="button"
                className="weq-otd-mini-btn weq-otd-calendar-link"
                onClick={() => onOpenInCalendar(slice.dateKey)}
              >
                <CalendarDays size={12} aria-hidden />
                <span>当日日历</span>
              </button>
            ) : null}
          </div>
        </header>

        {slice.conversations.length > 0 && (
          <div className="weq-otd-block">
            <div className="weq-otd-block-head">
              <span className="weq-otd-block-label">活跃会话</span>
              <span className="weq-otd-block-meta">点击预览当日记录</span>
            </div>
            <div className="weq-otd-conv-strip">
              {slice.conversations.map((conv) => (
                <ConversationCapsule
                  key={`${conv.kind}:${conv.conv}`}
                  conv={conv}
                  onOpenGapPreview={onOpenGapPreview}
                  onLocateMessage={onLocateMessage}
                  onOpenConversation={onOpenConversation}
                />
              ))}
            </div>
          </div>
        )}

        <OnThisDayPhotoWall
          year={slice.year}
          dateKey={slice.dateKey}
          photos={slice.photos}
          onOpenGapPreview={onOpenGapPreview}
          onLocateMessage={onLocateMessage}
        />

        {slice.highlights.length > 0 && (
          <div className="weq-otd-block">
            <div className="weq-otd-block-head">
              <span className="weq-otd-block-label">精选片段</span>
              <span className="weq-otd-block-meta">{slice.highlights.length} 条</span>
            </div>
            <div className="weq-otd-quote-grid">
              {slice.highlights.map((item) => (
                <HighlightCard
                  key={item.id}
                  item={item}
                  onOpenGapPreview={onOpenGapPreview}
                  onLocateMessage={onLocateMessage}
                />
              ))}
            </div>
          </div>
        )}
      </article>
    </section>
  );
}

export function OnThisDayView({
  onLocateMessage,
  onOpenGapPreview,
  onOpenConversation,
  initialDate,
  dateRevision,
  onOpenInCalendar,
}: OnThisDayViewProps = {}) {
  const initialToday = useMemo(() => beijingCalendarParts(Date.now()), []);
  const [selected, setSelected] = useState<{ month: number; day: number }>(() =>
    initialDate
      ? { month: initialDate.month, day: initialDate.day }
      : {
          month: initialToday.month,
          day: initialToday.day,
        },
  );
  const [includeCurrentYear, setIncludeCurrentYear] = useState(true);
  const [blindBoxData, setBlindBoxData] = useState<OnThisDayResponse | null>(null);
  const [drawnKeys, setDrawnKeys] = useState<string[]>([]);
  const [travelState, setTravelState] = useState<'idle' | 'flipping' | 'revealing'>('idle');
  const [blindBoxError, setBlindBoxError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const revealTimerRef = useRef<number | null>(null);
  const appliedExternalDate = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!initialDate) return;
    const signature = `${dateRevision ?? 0}:${initialDate.month}-${initialDate.day}`;
    if (appliedExternalDate.current === signature) return;
    appliedExternalDate.current = signature;
    setBlindBoxError(null);
    setBlindBoxData(null);
    setTravelState('idle');
    setSelected({ month: initialDate.month, day: initialDate.day });
    scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [initialDate, dateRevision]);

  useEffect(() => {
    return () => {
      if (revealTimerRef.current !== null) window.clearTimeout(revealTimerRef.current);
    };
  }, []);

  const dayQuery = trpc.account.onThisDay.getDay.useQuery(
    {
      month: selected.month,
      day: selected.day,
      includeCurrentYear,
    },
    {
      enabled: !blindBoxData,
      staleTime: 2 * 60_000,
      refetchOnWindowFocus: false,
    },
  );

  const randomMutation = trpc.account.onThisDay.randomDay.useMutation();

  const data: OnThisDayResponse | undefined = blindBoxData ?? dayQuery.data;
  const todayMonth = data?.todayMonth ?? initialToday.month;
  const todayDay = data?.todayDay ?? initialToday.day;
  const activeMonth = data?.month ?? selected.month;
  const activeDay = data?.day ?? selected.day;
  const isToday = activeMonth === todayMonth && activeDay === todayDay && !blindBoxData;

  const selectDate = useCallback((month: number, day: number) => {
    setBlindBoxError(null);
    setBlindBoxData(null);
    setTravelState('idle');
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
        includeCurrentYear,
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
  }, [drawnKeys, includeCurrentYear, randomMutation]);

  const handleToggleCurrentYear = useCallback(() => {
    setIncludeCurrentYear((prev) => !prev);
    if (blindBoxData) {
      setBlindBoxData(null);
    }
  }, [blindBoxData]);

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
      : includeCurrentYear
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
                className={`weq-otd-chip-toggle${includeCurrentYear ? ' is-on' : ''}`}
                aria-pressed={includeCurrentYear}
                onClick={handleToggleCurrentYear}
              >
                {includeCurrentYear ? '含今年' : '仅往年'}
              </button>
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
              {data.years.map((slice) => (
                <YearSpread
                  key={slice.year}
                  slice={slice}
                  isBlindBoxFocus={Boolean(data.isBlindBox && data.blindBoxYear === slice.year)}
                  onOpenGapPreview={onOpenGapPreview}
                  onLocateMessage={onLocateMessage}
                  onOpenConversation={onOpenConversation}
                  onOpenInCalendar={onOpenInCalendar}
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
