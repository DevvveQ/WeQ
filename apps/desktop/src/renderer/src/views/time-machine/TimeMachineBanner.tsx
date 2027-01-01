import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Dices,
  History,
  LogOut,
  Pause,
  Play,
} from 'lucide-react';
import { OverlayLayer } from '../../components/OverlayLayer';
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
import { TimeMachineScrubber } from './TimeMachineScrubber';
import { fetchRandomHistoricalDateKey } from './timeMachineApi';
import { findNextTimelineEventSec } from './timelineDerivation';
import type { TimeMachineDayEvent } from './types';

export interface TimeMachineBannerProps {
  events?: readonly TimeMachineDayEvent[];
  quarterHourCounts?: readonly number[];
  loadingTimeline?: boolean;
  totalDayEventCount?: number;
}

const PLAYBACK_TICK_MS = 250;
const EVENT_STEP_INTERVAL_MS = 900;

/**
 * 覆盖整个 WeQ 窗口顶部的常驻「时光机」控制条：
 * - 清晰标识只读历史模拟态
 * - 日期切换（< 前一天 / 快速选日期 / 后一天 >）、实时冻结时钟（HH:mm）
 * - 24 小时可拖拽活跃刻度时间轴（00:00–23:59）
 * - 播放 / 暂停与倍速切换（1x / 10x / 60x / 按事件推进）
 * - 醒目的「回到现在」主退出按钮
 */
export function TimeMachineBanner({
  events = [],
  quarterHourCounts,
  loadingTimeline = false,
  totalDayEventCount,
}: TimeMachineBannerProps) {
  const active = useTimeMachineStore((s) => s.active);
  const targetDateKey = useTimeMachineStore((s) => s.targetDateKey);
  const asOfSec = useTimeMachineStore((s) => s.asOfSec);
  const playing = useTimeMachineStore((s) => s.playing);
  const speed = useTimeMachineStore((s) => s.speed);
  const enter = useTimeMachineStore((s) => s.enter);
  const exit = useTimeMachineStore((s) => s.exit);
  const setAsOfSec = useTimeMachineStore((s) => s.setAsOfSec);
  const stepDay = useTimeMachineStore((s) => s.stepDay);
  const togglePlay = useTimeMachineStore((s) => s.togglePlay);
  const setPlaying = useTimeMachineStore((s) => s.setPlaying);
  const setSpeed = useTimeMachineStore((s) => s.setSpeed);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [draftDate, setDraftDate] = useState(targetDateKey);
  const [rollingRandom, setRollingRandom] = useState(false);
  const dateBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setDraftDate(targetDateKey);
  }, [targetDateKey]);

  const todayKey = todayBeijingDateKey();
  const bounds = useMemo(() => dateKeyToDayBounds(targetDateKey), [targetDateKey]);
  const dateLabel = useMemo(() => formatBeijingDateLabel(targetDateKey), [targetDateKey]);
  const clock = useMemo(() => asOfSecToClock(targetDateKey, asOfSec), [targetDateKey, asOfSec]);
  const canStepNext = targetDateKey < todayKey;

  // 24h 回放推进循环：支持 1x / 10x / 60x 与按事件推进，到 23:59:59 自动暂停。
  const eventsRef = useRef(events);
  eventsRef.current = events;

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
    <header
      className="weq-tm-banner"
      role="region"
      aria-label="时光机控制栏"
      data-playing={playing ? 'true' : undefined}
    >
      <div className="weq-tm-banner-left">
        <span className="weq-tm-badge" title="时光机为严格只读模拟，不会发送消息或改写任何数据">
          <History size={14} aria-hidden />
          <span>时光机 · 只读</span>
        </span>

        <div className="weq-tm-day-nav" role="group" aria-label="日期切换">
          <button
            type="button"
            className="weq-tm-icon-btn"
            aria-label="前一天"
            title="前一天"
            onClick={() => stepDay(-1)}
          >
            <ChevronLeft size={15} aria-hidden />
            <span className="weq-tm-day-nav-label">前一天</span>
          </button>

          <button
            ref={dateBtnRef}
            type="button"
            className={`weq-tm-date-trigger${pickerOpen ? ' is-open' : ''}`}
            aria-haspopup="dialog"
            aria-expanded={pickerOpen}
            title="点击快速选择日期"
            onClick={() => setPickerOpen((open) => !open)}
          >
            <CalendarDays size={14} aria-hidden />
            <span className="weq-tm-date-text">{dateLabel.full}</span>
          </button>

          <button
            type="button"
            className="weq-tm-icon-btn"
            aria-label="后一天"
            title={canStepNext ? '后一天' : '已到今日'}
            disabled={!canStepNext}
            onClick={() => stepDay(1)}
          >
            <span className="weq-tm-day-nav-label">后一天</span>
            <ChevronRight size={15} aria-hidden />
          </button>
        </div>

        <time
          className="weq-tm-clock"
          dateTime={`${targetDateKey}T${clock.hhmmss}+08:00`}
          title={`当前冻结时刻：${targetDateKey} ${clock.hhmmss}（北京时间）`}
        >
          {playing ? clock.hhmmss : clock.hhmm}
        </time>

        {typeof totalDayEventCount === 'number' && !loadingTimeline ? (
          <span className="weq-tm-day-count" title={`当日共 ${totalDayEventCount} 条本地消息`}>
            {totalDayEventCount} 条记录
          </span>
        ) : null}
      </div>

      <div className="weq-tm-banner-center">
        <TimeMachineScrubber
          dateKey={targetDateKey}
          dayStartSec={bounds.dayStartSec}
          asOfSec={asOfSec}
          events={events}
          quarterHourCounts={quarterHourCounts}
          onChangeAsOfSec={setAsOfSec}
          onScrubStart={() => {
            if (playing) setPlaying(false);
          }}
        />
      </div>

      <div className="weq-tm-banner-right">
        <div className="weq-tm-playback" role="group" aria-label="当日回放控制">
          <button
            type="button"
            className={`weq-tm-play-btn${playing ? ' is-playing' : ''}`}
            aria-label={playing ? '暂停回放' : '播放当日回放'}
            title={playing ? '暂停回放' : '从 00:00 或当前时刻播放当日回放'}
            onClick={togglePlay}
          >
            {playing ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}
            <span>{playing ? '暂停' : '回放'}</span>
          </button>

          <button
            type="button"
            className="weq-tm-speed-btn"
            aria-label={`回放速度：${TIME_MACHINE_SPEED_LABELS[speed]}，点击切换`}
            title="点击切换回放倍速（1x / 10x / 60x / 按事件）"
            onClick={cycleSpeed}
          >
            {TIME_MACHINE_SPEED_LABELS[speed]}
          </button>
        </div>

        <button type="button" className="weq-tm-exit-btn" onClick={() => exit(null)}>
          <LogOut size={14} aria-hidden />
          <span>回到现在</span>
        </button>
      </div>

      <OverlayLayer
        open={pickerOpen}
        presentation="popover"
        anchor={dateBtnRef.current}
        anchorPlacement="below"
        className="weq-tm-picker-layer"
        onClose={() => setPickerOpen(false)}
      >
        <div className="weq-tm-picker-pop" role="dialog" aria-label="选择时光机目标日期">
          <div className="weq-tm-picker-row">
            <label className="weq-tm-picker-label" htmlFor="weq-tm-date-input">
              前往日期（北京时间）
            </label>
            <input
              id="weq-tm-date-input"
              type="date"
              className="weq-tm-date-input"
              max={todayKey}
              value={draftDate}
              onChange={(event) => {
                const value = event.target.value;
                setDraftDate(value);
                if (isValidDateKey(value)) {
                  handleApplyDate(value);
                }
              }}
            />
          </div>

          <div className="weq-tm-picker-presets">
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
            <button
              type="button"
              className="weq-tm-preset-btn weq-tm-preset-random"
              disabled={rollingRandom}
              onClick={() => void handleRandomDay()}
            >
              <Dices size={13} aria-hidden />
              <span>{rollingRandom ? '抽取中…' : '随机一天'}</span>
            </button>
          </div>
        </div>
      </OverlayLayer>
    </header>
  );
}
