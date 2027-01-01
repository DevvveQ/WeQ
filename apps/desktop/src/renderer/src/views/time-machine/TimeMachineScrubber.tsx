import { useCallback, useMemo, useRef, useState } from 'react';
import {
  DAY_LAST_SECOND_OFFSET,
  SECONDS_PER_DAY,
  asOfSecToClock,
  clockToAsOfSec,
} from '../../state/timeMachine';
import { buildActivityBuckets } from './timelineDerivation';
import type { TimeMachineDayEvent } from './types';

const HOUR_MARKS = [
  { hour: 0, label: '00:00' },
  { hour: 6, label: '06:00' },
  { hour: 12, label: '12:00' },
  { hour: 18, label: '18:00' },
  { hour: 24, label: '23:59' },
] as const;

export interface TimeMachineScrubberProps {
  dateKey: string;
  dayStartSec: number;
  asOfSec: number;
  events: readonly TimeMachineDayEvent[];
  quarterHourCounts?: readonly number[];
  disabled?: boolean;
  onChangeAsOfSec: (nextSec: number) => void;
  onScrubStart?: () => void;
}

/**
 * 24 小时交互式时间轴拖动条（00:00–23:59）：
 * - 背景呈现 15 分钟粒度的当日消息活跃刻度（来自 `getDayTimeline`）
 * - 支持鼠标/触控点击与拖拽、键盘方向键与 PageUp/PageDown/Home/End 步进
 * - 所有时间计算严格以 `dayStartSec + [0, 86399]` 为界，不越过当日边界
 */
export function TimeMachineScrubber({
  dateKey,
  dayStartSec,
  asOfSec,
  events,
  quarterHourCounts,
  disabled = false,
  onChangeAsOfSec,
  onScrubStart,
}: TimeMachineScrubberProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [hoverSec, setHoverSec] = useState<number | null>(null);

  const clock = useMemo(() => asOfSecToClock(dateKey, asOfSec), [dateKey, asOfSec]);
  const buckets = useMemo(
    () => buildActivityBuckets(events, dayStartSec, 96, quarterHourCounts),
    [events, dayStartSec, quarterHourCounts],
  );
  const ratio = clock.secondsOfDay / DAY_LAST_SECOND_OFFSET;

  const clientXToSecondsOfDay = useCallback((clientX: number): number => {
    const el = trackRef.current;
    if (!el) return DAY_LAST_SECOND_OFFSET;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return DAY_LAST_SECOND_OFFSET;
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return Math.round(fraction * DAY_LAST_SECOND_OFFSET);
  }, []);

  const commitSeconds = useCallback(
    (secondsOfDay: number) => {
      const clamped = Math.max(0, Math.min(DAY_LAST_SECOND_OFFSET, Math.floor(secondsOfDay)));
      onChangeAsOfSec(clockToAsOfSec(dateKey, clamped));
    },
    [dateKey, onChangeAsOfSec],
  );

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
    onScrubStart?.();
    commitSeconds(clientXToSecondsOfDay(event.clientX));
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    const secOfDay = clientXToSecondsOfDay(event.clientX);
    setHoverSec(secOfDay);
    if (dragging) {
      commitSeconds(secOfDay);
    }
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    setDragging(false);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    let delta: number | null = null;
    if (event.key === 'ArrowLeft') delta = event.shiftKey ? -60 : -300;
    else if (event.key === 'ArrowRight') delta = event.shiftKey ? 60 : 300;
    else if (event.key === 'PageDown') delta = -3600;
    else if (event.key === 'PageUp') delta = 3600;
    else if (event.key === 'Home') {
      event.preventDefault();
      onScrubStart?.();
      commitSeconds(0);
      return;
    } else if (event.key === 'End') {
      event.preventDefault();
      onScrubStart?.();
      commitSeconds(DAY_LAST_SECOND_OFFSET);
      return;
    }
    if (delta !== null) {
      event.preventDefault();
      onScrubStart?.();
      commitSeconds(clock.secondsOfDay + delta);
    }
  };

  const hoverClock = useMemo(() => {
    if (hoverSec === null) return null;
    return asOfSecToClock(dateKey, clockToAsOfSec(dateKey, hoverSec));
  }, [dateKey, hoverSec]);

  return (
    <div className={`weq-tm-scrubber${dragging ? ' is-dragging' : ''}`}>
      <div
        ref={trackRef}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label="24 小时时光机时间轴"
        aria-valuemin={0}
        aria-valuemax={DAY_LAST_SECOND_OFFSET}
        aria-valuenow={clock.secondsOfDay}
        aria-valuetext={`${dateKey} ${clock.hhmm}`}
        aria-disabled={disabled || undefined}
        className="weq-tm-scrubber-track"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={() => setHoverSec(null)}
        onKeyDown={handleKeyDown}
      >
        <div className="weq-tm-scrubber-ticks" aria-hidden>
          {buckets.map((bucket) => {
            const passed = bucket.startSec <= asOfSec;
            const heightPct =
              bucket.count > 0 ? Math.max(24, Math.round(bucket.intensity * 100)) : 12;
            return (
              <span
                key={bucket.index}
                className={`weq-tm-scrubber-tick${bucket.count > 0 ? ' has-activity' : ''}${passed ? ' is-passed' : ''}`}
                style={{ height: `${heightPct}%` }}
              />
            );
          })}
        </div>

        <div className="weq-tm-scrubber-rail" aria-hidden>
          <div className="weq-tm-scrubber-fill" style={{ width: `${ratio * 100}%` }} />
        </div>

        <div className="weq-tm-scrubber-thumb" style={{ left: `${ratio * 100}%` }} aria-hidden />

        {hoverClock && !dragging ? (
          <span
            className="weq-tm-scrubber-tooltip"
            style={{
              left: `${(hoverClock.secondsOfDay / SECONDS_PER_DAY) * 100}%`,
            }}
            aria-hidden
          >
            {hoverClock.hhmm}
          </span>
        ) : null}
      </div>

      <div className="weq-tm-scrubber-axis" aria-hidden>
        {HOUR_MARKS.map((mark) => (
          <span key={mark.hour} className="weq-tm-scrubber-mark">
            {mark.label}
          </span>
        ))}
      </div>
    </div>
  );
}
