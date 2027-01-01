import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Compass,
  Dices,
  LocateFixed,
  MessageSquareText,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Users,
  User as UserIcon,
} from 'lucide-react';
import {
  beijingCalendarParts,
  formatBeijingDateKey,
  formatBeijingMonthDay,
  type OnThisDayConversation,
  type OnThisDayHighlight,
  type OnThisDayResponse,
  type OnThisDayYearSlice,
} from '@weq/service/on-this-day';
import { trpc } from '../../trpc/client';
import { OnThisDayDatePicker } from './OnThisDayDatePicker';
import { OnThisDayPhotoWall } from './OnThisDayPhotoWall';
import {
  initialChar,
  resolveOnThisDayAvatar,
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

function ConvAvatar({
  kind,
  conv,
  uin,
  name,
  avatarUrl,
}: {
  kind: 'c2c' | 'group';
  conv: string;
  uin: string;
  name: string;
  avatarUrl?: string | null;
}) {
  const src = useMemo(
    () => resolveOnThisDayAvatar(kind, conv, uin, avatarUrl),
    [kind, conv, uin, avatarUrl],
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (src && !failed) {
    return (
      <img
        src={src}
        alt=""
        className="weq-otd-avatar-img"
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <span className="weq-otd-avatar-fallback" aria-hidden>
      {initialChar(name)}
    </span>
  );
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
      <button
        type="button"
        className="weq-otd-conv-main"
        onClick={handlePrimaryClick}
        title={`预览 ${conv.name} 当天聊天记录`}
      >
        <span className="weq-otd-avatar">
          <ConvAvatar
            kind={conv.kind}
            conv={conv.conv}
            uin={conv.uin}
            name={conv.name}
            avatarUrl={conv.avatarUrl}
          />
        </span>
        <span className="weq-otd-conv-info">
          <span className="weq-otd-conv-name">{conv.name}</span>
          <span className="weq-otd-conv-meta">
            {conv.kind === 'group' ? (
              <Users size={11} aria-hidden />
            ) : (
              <UserIcon size={11} aria-hidden />
            )}
            <span>{conv.messageCount} 条</span>
          </span>
        </span>
      </button>

      {(onLocateMessage || onOpenConversation) && (
        <button
          type="button"
          className="weq-otd-conv-locate"
          onClick={handleLocate}
          title={`在消息中定位 ${conv.name}`}
          aria-label={`定位到 ${conv.name} 的原消息`}
        >
          <LocateFixed size={13} aria-hidden />
        </button>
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
          <span className="weq-otd-quote-sep" aria-hidden>
            ·
          </span>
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
              title="在只读浮窗中预览前后文"
            >
              <MessageSquareText size={13} aria-hidden />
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
              title="直跳该条原消息"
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
}: {
  slice: OnThisDayYearSlice;
  isBlindBoxFocus: boolean;
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
  onLocateMessage?: (target: FeatureMessageLocateTarget) => void;
  onOpenConversation?: (target: { kind: 'group' | 'c2c'; conv: string }) => void;
}) {
  return (
    <section
      className={`weq-otd-year-section${isBlindBoxFocus ? ' is-blindbox-focus' : ''}`}
      aria-label={`${slice.year} 年回忆`}
    >
      <div className="weq-otd-rail-node" aria-hidden>
        <span className="weq-otd-rail-dot" />
      </div>

      <article className="weq-otd-spread">
        <span className="weq-otd-watermark" aria-hidden>
          {slice.year}
        </span>

        <header className="weq-otd-spread-head">
          <div className="weq-otd-spread-title-row">
            <h2 className="weq-otd-year-num">{slice.year}</h2>
            <span className={`weq-otd-era-badge${slice.yearsAgo === 0 ? ' is-current' : ''}`}>
              {slice.eraLabel}
            </span>
            {isBlindBoxFocus && (
              <span className="weq-otd-blindbox-badge">
                <Sparkles size={11} aria-hidden />
                <span>盲盒落点</span>
              </span>
            )}
          </div>
          <div className="weq-otd-spread-stats">
            <span>{slice.dateKey}</span>
            <span aria-hidden>·</span>
            <span>{slice.totalMessages} 条消息</span>
            <span aria-hidden>·</span>
            <span>{slice.activeConversations} 个活跃会话</span>
          </div>
        </header>

        {slice.conversations.length > 0 && (
          <div className="weq-otd-block">
            <div className="weq-otd-block-head">
              <span className="weq-otd-block-label">活跃会话</span>
              <span className="weq-otd-block-meta">点击胶囊可预览当日上下文</span>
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
              <span className="weq-otd-block-meta">{slice.highlights.length} 条高光</span>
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
}: OnThisDayViewProps = {}) {
  const initialToday = useMemo(() => beijingCalendarParts(Date.now()), []);
  const [selected, setSelected] = useState<{ month: number; day: number }>({
    month: initialToday.month,
    day: initialToday.day,
  });
  const [includeCurrentYear, setIncludeCurrentYear] = useState(true);
  const [blindBoxData, setBlindBoxData] = useState<OnThisDayResponse | null>(null);
  const [drawnKeys, setDrawnKeys] = useState<string[]>([]);
  const [travelState, setTravelState] = useState<'idle' | 'flipping' | 'revealing'>('idle');
  const [blindBoxError, setBlindBoxError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const revealTimerRef = useRef<number | null>(null);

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
      // 保证翻页动效至少持续 260ms，带来清晰的仪式感且不拖沓（减少动画偏好时立即揭示）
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
      setBlindBoxError(error instanceof Error ? error.message : '开启时光盲盒失败，请稍后再试');
    }
  }, [drawnKeys, includeCurrentYear, randomMutation]);

  const handleToggleCurrentYear = useCallback(() => {
    setIncludeCurrentYear((prev) => !prev);
    if (blindBoxData) {
      // 切换「含今年 / 仅往年」时以当前日期重新查询，保证视图一致
      setBlindBoxData(null);
    }
  }, [blindBoxData]);

  const loading = (!blindBoxData && dayQuery.isLoading) || travelState === 'flipping';
  const queryError =
    blindBoxError ||
    (!blindBoxData && dayQuery.error instanceof Error ? dayQuery.error.message : null);

  const mastheadSubtitle = useMemo(() => {
    if (!data) return '正在翻阅北京时间同日历史切片…';
    if (data.isBlindBox && data.blindBoxYear) {
      return `盲盒穿越至 ${data.blindBoxYear} 年 ${formatBeijingMonthDay(data.month, data.day)} · 该日跨越 ${data.totalYears} 年共 ${data.totalMessagesAcrossYears} 条记忆`;
    }
    if (data.totalYears > 0) {
      return `跨越 ${data.totalYears} 年的记忆 · 共 ${data.totalMessagesAcrossYears} 条聊天切片`;
    }
    return '北京时间全历史同月同日切片';
  }, [data]);

  return (
    <div ref={scrollRef} className="weq-otd-page">
      <div className="weq-otd-shell">
        <header className={`weq-otd-masthead${blindBoxData ? ' is-blindbox' : ''}`}>
          <div className="weq-otd-masthead-top">
            <span className="weq-otd-kicker">
              <Compass size={13} aria-hidden />
              <span>{blindBoxData ? 'BLIND BOX · 盲盒穿越' : 'ON THIS DAY · 那年今日'}</span>
              <span className="weq-otd-kicker-tz">北京时间 UTC+8</span>
            </span>

            <div className="weq-otd-top-toggles">
              <button
                type="button"
                className={`weq-otd-chip-toggle${includeCurrentYear ? ' is-on' : ''}`}
                aria-pressed={includeCurrentYear}
                onClick={handleToggleCurrentYear}
                title={
                  includeCurrentYear
                    ? '当前包含今年记录，点击切换为仅看往年'
                    : '当前仅看往年记录，点击包含今年'
                }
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
                  title="前一天"
                  aria-label="前一天"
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
                  title="后一天"
                  aria-label="后一天"
                  onClick={() => {
                    const next = shiftMonthDay(activeMonth, activeDay, 1);
                    selectDate(next.month, next.day);
                  }}
                >
                  <ChevronRight size={16} />
                </button>
              </div>

              {!isToday && (
                <button
                  type="button"
                  className="weq-otd-btn weq-otd-btn-ghost"
                  onClick={handleBackToday}
                >
                  <RotateCcw size={14} aria-hidden />
                  <span>回到今日</span>
                </button>
              )}

              <button
                type="button"
                className={`weq-otd-btn weq-otd-btn-blindbox${randomMutation.isLoading ? ' is-busy' : ''}`}
                disabled={randomMutation.isLoading}
                onClick={() => void handleBlindBox()}
              >
                <Dices size={15} className="weq-otd-dice-icon" aria-hidden />
                <span>
                  {randomMutation.isLoading
                    ? '正在穿越…'
                    : blindBoxData
                      ? '再换一天'
                      : '随机穿越一天'}
                </span>
              </button>
            </div>
          </div>
        </header>

        <main className={`weq-otd-stage is-${travelState}`}>
          {queryError ? (
            <div className="weq-otd-state-card" role="alert">
              <p className="weq-otd-state-title">翻阅记忆时遇到一点波折</p>
              <p className="weq-otd-state-desc">{queryError}</p>
              <button
                type="button"
                className="weq-otd-btn weq-otd-btn-ghost"
                onClick={() => {
                  setBlindBoxError(null);
                  void dayQuery.refetch();
                }}
              >
                <RefreshCw size={14} aria-hidden />
                <span>重新读取</span>
              </button>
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
              <span className="weq-otd-loading-hint">
                {travelState === 'flipping'
                  ? '正在开启时光盲盒，寻找一个值得重温的日子…'
                  : '正在翻阅历年今日的聊天片段…'}
              </span>
            </div>
          ) : !data || data.years.length === 0 ? (
            <div className="weq-otd-empty-card">
              <span className="weq-otd-empty-emblem" aria-hidden>
                <Sparkles size={22} />
              </span>
              <h2 className="weq-otd-empty-title">
                {data && !data.hasAnyHistory
                  ? '这里还没有本地聊天记忆'
                  : `历史上的 ${formatBeijingMonthDay(activeMonth, activeDay)}，安静地留白了`}
              </h2>
              <p className="weq-otd-empty-desc">
                {data && !data.hasAnyHistory
                  ? '当前账号库里暂未读取到可切片的历史消息，打开包含记录的账号或静态备份后即可重温往昔。'
                  : '这一天没有留下聊过天的痕迹。不如拆开一枚时光盲盒，随机穿越去看看历史里热闹的一天。'}
              </p>
              {(!data || data.hasAnyHistory) && (
                <div className="weq-otd-empty-actions">
                  <button
                    type="button"
                    className="weq-otd-btn weq-otd-btn-blindbox"
                    disabled={randomMutation.isLoading}
                    onClick={() => void handleBlindBox()}
                  >
                    <Dices size={15} aria-hidden />
                    <span>随机穿越一天</span>
                  </button>
                  {!isToday && (
                    <button
                      type="button"
                      className="weq-otd-btn weq-otd-btn-ghost"
                      onClick={handleBackToday}
                    >
                      <RotateCcw size={14} aria-hidden />
                      <span>回到今天</span>
                    </button>
                  )}
                </div>
              )}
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
