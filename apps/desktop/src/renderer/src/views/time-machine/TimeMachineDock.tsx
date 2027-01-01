import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Dices,
  History,
  LogOut,
  Pause,
  Play,
} from 'lucide-react';
import {
  TIME_MACHINE_SPEEDS,
  TIME_MACHINE_SPEED_LABELS,
  asOfSecToClock,
  dateKeyToDayBounds,
  formatBeijingDateLabel,
  isValidDateKey,
  randomHistoricalDateKey,
  shiftDateKey,
  todayBeijingDateKey,
  useTimeMachineStore,
  type TimeMachineSpeed,
} from '../../state/timeMachine';
import { client } from '../../trpc/client';
import { TimeMachineScrubber } from './TimeMachineScrubber';
import { findNextTimelineEventSec } from './timelineDerivation';
import './time-machine.css';

const PLAYBACK_TICK_MS = 250;
const EVENT_STEP_INTERVAL_MS = 900;

async function fetchRandomHistoricalDateKey(): Promise<string | null> {
  try {
    type RandomDayRes = { year?: number; month?: number; day?: number; dateKey?: string } | null;
    const account = (
      client as unknown as {
        account?: {
          onThisDay?: {
            randomDay?: {
              mutate?: (input?: Record<string, unknown>) => Promise<RandomDayRes>;
              query?: (input?: Record<string, unknown>) => Promise<RandomDayRes>;
            };
          };
        };
      }
    )?.account;
    const proc = account?.onThisDay?.randomDay;
    const res = proc?.mutate ? await proc.mutate({}) : await proc?.query?.({});
    if (!res) return null;
    if (typeof res.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(res.dateKey)) {
      return res.dateKey;
    }
    if (res.year && res.month && res.day) {
      return `${res.year}-${String(res.month).padStart(2, '0')}-${String(res.day).padStart(2, '0')}`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 极轻悬浮时光机控制器（挂载在根部，不侵占任何业务页面布局）：
 * - 默认收起为底部中央的半透明毛玻璃小胶囊（仅时间 + 播放/暂停 + 展开 + 回到现在）
 * - 点击展开后呈出日期切换、24 小时活跃刻度轴与倍速回放
 * - 切日时自动刷新资料/收藏/空间查询，驱动整个真实 WeQ 无缝同步到目标时刻
 */
export function TimeMachineDock() {
  const active = useTimeMachineStore((s) => s.active);
  const targetDateKey = useTimeMachineStore((s) => s.targetDateKey);
  const asOfSec = useTimeMachineStore((s) => s.asOfSec);
  const playing = useTimeMachineStore((s) => s.playing);
  const speed = useTimeMachineStore((s) => s.speed);
  const dayTimeline = useTimeMachineStore((s) => s.dayTimeline);
  const sessionBinding = useTimeMachineStore((s) => s.sessionContext.binding);
  const enter = useTimeMachineStore((s) => s.enter);
  const exit = useTimeMachineStore((s) => s.exit);
  const setAsOfSec = useTimeMachineStore((s) => s.setAsOfSec);
  const stepDay = useTimeMachineStore((s) => s.stepDay);
  const togglePlay = useTimeMachineStore((s) => s.togglePlay);
  const setPlaying = useTimeMachineStore((s) => s.setPlaying);
  const setSpeed = useTimeMachineStore((s) => s.setSpeed);

  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [draftDate, setDraftDate] = useState(targetDateKey);
  const [rollingRandom, setRollingRandom] = useState(false);
  const dockRef = useRef<HTMLDivElement>(null);
  const prevAsOfRef = useRef<{ dateKey: string; asOfSec: number }>({
    dateKey: targetDateKey,
    asOfSec,
  });

  useEffect(() => {
    setDraftDate(targetDateKey);
  }, [targetDateKey]);

  // 即使在主页/收藏/空间等非消息视图开启时光机，也携带完整账号绑定预热当日 24h 时间轴（自动并发去重）。
  useEffect(() => {
    if (!active || !sessionBinding) return;
    if (dayTimeline?.dateKey === targetDateKey) return;
    void client.account.listRecentContacts
      .query({ ...sessionBinding, limit: 1, cursor: 0 })
      .catch(() => {});
  }, [active, targetDateKey, dayTimeline?.dateKey, sessionBinding]);

  // 同日向回拖动或点击回放（23:59 → 00:00）时立即失效内存会话列表查询，确保侧边栏完整回退。
  useEffect(() => {
    const prev = prevAsOfRef.current;
    prevAsOfRef.current = { dateKey: targetDateKey, asOfSec };
    if (!active) return;
    if (prev.dateKey === targetDateKey && asOfSec < prev.asOfSec) {
      void queryClient.invalidateQueries({
        predicate: (query) => {
          const key = query.queryKey;
          return (
            Array.isArray(key) &&
            Array.isArray(key[0]) &&
            key[0][0] === 'account' &&
            key[0][1] === 'listRecentContacts'
          );
        },
      });
    }
  }, [active, targetDateKey, asOfSec, queryClient]);

  // 点击外部或按 Esc 收起展开面板，让画面回到纯沉浸态。
  useEffect(() => {
    if (!active || (!expanded && !pickerOpen)) return;
    const onPointerDown = (event: PointerEvent) => {
      if (dockRef.current && !dockRef.current.contains(event.target as Node)) {
        setPickerOpen(false);
        setExpanded(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (pickerOpen) setPickerOpen(false);
        else setExpanded(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [active, expanded, pickerOpen]);

  // 24h 回放推进循环：支持 1x / 10x / 60x 与按事件推进，到 23:59:59 自动暂停。
  const eventsRef = useRef(dayTimeline?.events ?? []);
  eventsRef.current = dayTimeline?.events ?? [];

  useEffect(() => {
    if (!active || !playing) return;
    if (speed === 'event') {
      const timer = window.setInterval(() => {
        const state = useTimeMachineStore.getState();
        if (!state.active || !state.playing) return;
        const { dayEndSec } = dateKeyToDayBounds(state.targetDateKey);
        const nextEvSec = findNextTimelineEventSec(eventsRef.current, state.asOfSec);
        if (nextEvSec !== null && nextEvSec <= dayEndSec) {
          state.setAsOfSec(nextEvSec);
        } else {
          state.setAsOfSec(dayEndSec);
          state.setPlaying(false);
        }
      }, EVENT_STEP_INTERVAL_MS);
      return () => window.clearInterval(timer);
    }

    let accumulator = 0;
    const timer = window.setInterval(() => {
      const state = useTimeMachineStore.getState();
      if (!state.active || !state.playing) return;
      const { dayEndSec } = dateKeyToDayBounds(state.targetDateKey);
      accumulator += (speed * PLAYBACK_TICK_MS) / 1000;
      const stepSec = Math.floor(accumulator);
      if (stepSec <= 0) return;
      accumulator -= stepSec;
      const next = Math.min(dayEndSec, state.asOfSec + stepSec);
      state.setAsOfSec(next);
      if (next >= dayEndSec) {
        state.setPlaying(false);
      }
    }, PLAYBACK_TICK_MS);
    return () => window.clearInterval(timer);
  }, [active, playing, speed]);

  const todayKey = todayBeijingDateKey();
  const bounds = useMemo(() => dateKeyToDayBounds(targetDateKey), [targetDateKey]);
  const dateLabel = useMemo(() => formatBeijingDateLabel(targetDateKey), [targetDateKey]);
  const clock = useMemo(() => asOfSecToClock(targetDateKey, asOfSec), [targetDateKey, asOfSec]);
  const canStepNext = targetDateKey < todayKey;

  if (!active) return null;

  const handleApplyDate = (nextKey: string) => {
    if (!isValidDateKey(nextKey)) return;
    enter(nextKey);
    setPickerOpen(false);
  };

  const handleRandomDay = async () => {
    setRollingRandom(true);
    try {
      const remoteKey = await fetchRandomHistoricalDateKey();
      const picked = remoteKey && isValidDateKey(remoteKey) ? remoteKey : randomHistoricalDateKey();
      enter(picked);
      setPickerOpen(false);
    } finally {
      setRollingRandom(false);
    }
  };

  const cycleSpeed = () => {
    const idx = TIME_MACHINE_SPEEDS.indexOf(speed);
    const nextSpeed: TimeMachineSpeed =
      TIME_MACHINE_SPEEDS[(idx + 1) % TIME_MACHINE_SPEEDS.length] ?? 60;
    setSpeed(nextSpeed);
  };

  return (
    <div
      ref={dockRef}
      className={`weq-tm-dock${expanded ? ' is-expanded' : ''}`}
      role="region"
      aria-label="时光机控制器"
      data-playing={playing ? 'true' : undefined}
    >
      {expanded ? (
        <div className="weq-tm-panel">
          <div className="weq-tm-panel-top">
            <div className="weq-tm-day-nav" role="group" aria-label="日期切换">
              <button
                type="button"
                className="weq-tm-icon-btn"
                aria-label="前一天"
                title="前一天"
                onClick={() => stepDay(-1)}
              >
                <ChevronLeft size={15} aria-hidden />
              </button>
              <button
                type="button"
                className={`weq-tm-date-trigger${pickerOpen ? ' is-open' : ''}`}
                aria-expanded={pickerOpen}
                title="选择历史日期"
                onClick={() => setPickerOpen((open) => !open)}
              >
                <CalendarDays size={13} aria-hidden />
                <span>{dateLabel.full}</span>
              </button>
              <button
                type="button"
                className="weq-tm-icon-btn"
                aria-label="后一天"
                title={canStepNext ? '后一天' : '已到今日'}
                disabled={!canStepNext}
                onClick={() => stepDay(1)}
              >
                <ChevronRight size={15} aria-hidden />
              </button>
            </div>

            <div className="weq-tm-panel-actions">
              <button
                type="button"
                className="weq-tm-speed-btn"
                aria-label={`回放速度：${TIME_MACHINE_SPEED_LABELS[speed]}，点击切换`}
                title="切换回放倍速"
                onClick={cycleSpeed}
              >
                {TIME_MACHINE_SPEED_LABELS[speed]}
              </button>
              <button
                type="button"
                className="weq-tm-icon-btn"
                aria-label="随机一天"
                title="随机回到某一天"
                disabled={rollingRandom}
                onClick={() => void handleRandomDay()}
              >
                <Dices size={14} aria-hidden />
              </button>
            </div>
          </div>

          {pickerOpen ? (
            <div className="weq-tm-picker-inline" role="group" aria-label="快速选日期">
              <input
                type="date"
                className="weq-tm-date-input"
                aria-label="前往日期"
                max={todayKey}
                value={draftDate}
                onChange={(event) => {
                  const value = event.target.value;
                  setDraftDate(value);
                  if (isValidDateKey(value)) handleApplyDate(value);
                }}
              />
              <button
                type="button"
                className="weq-tm-preset-btn"
                onClick={() => handleApplyDate(shiftDateKey(todayKey, -1))}
              >
                昨天
              </button>
              <button
                type="button"
                className="weq-tm-preset-btn"
                onClick={() => handleApplyDate(shiftDateKey(todayKey, -30))}
              >
                30 天前
              </button>
              <button
                type="button"
                className="weq-tm-preset-btn"
                onClick={() => handleApplyDate(shiftDateKey(todayKey, -365))}
              >
                一年前
              </button>
            </div>
          ) : null}

          <TimeMachineScrubber
            dateKey={targetDateKey}
            dayStartSec={bounds.dayStartSec}
            asOfSec={asOfSec}
            events={dayTimeline?.events ?? []}
            quarterHourCounts={dayTimeline?.summary.quarterHourCounts}
            onChangeAsOfSec={setAsOfSec}
            onScrubStart={() => {
              if (playing) setPlaying(false);
            }}
          />
        </div>
      ) : null}

      <div className="weq-tm-pill">
        <button
          type="button"
          className="weq-tm-pill-main"
          aria-expanded={expanded}
          title={expanded ? '收起时间轴' : '展开时间轴与日期切换'}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <History size={13} className="weq-tm-pill-icon" aria-hidden />
          <span className="weq-tm-pill-date">{targetDateKey}</span>
          <time className="weq-tm-pill-clock" dateTime={`${targetDateKey}T${clock.hhmmss}+08:00`}>
            {playing ? clock.hhmmss : clock.hhmm}
          </time>
          {expanded ? (
            <ChevronDown size={13} className="weq-tm-pill-chevron" aria-hidden />
          ) : (
            <ChevronUp size={13} className="weq-tm-pill-chevron" aria-hidden />
          )}
        </button>

        <span className="weq-tm-pill-divider" aria-hidden />

        <button
          type="button"
          className={`weq-tm-pill-btn${playing ? ' is-playing' : ''}`}
          aria-label={playing ? '暂停回放' : '播放当日回放'}
          title={playing ? '暂停回放' : '回放这一天'}
          onClick={togglePlay}
        >
          {playing ? <Pause size={13} aria-hidden /> : <Play size={13} aria-hidden />}
        </button>

        <button
          type="button"
          className="weq-tm-pill-exit"
          aria-label="回到现在"
          title="退出时光机，回到现在"
          onClick={() => exit()}
        >
          <LogOut size={13} aria-hidden />
          <span>回到现在</span>
        </button>
      </div>
    </div>
  );
}
