import { useEffect, useRef, useState } from 'react';
import { CalendarDays, RotateCcw } from 'lucide-react';

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

function maxDayForMonth(month: number): number {
  if (month === 2) return 29;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function OnThisDayDatePicker({
  month,
  day,
  todayMonth,
  todayDay,
  onSelect,
}: {
  month: number;
  day: number;
  todayMonth: number;
  todayDay: number;
  onSelect: (month: number, day: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draftMonth, setDraftMonth] = useState(month);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDraftMonth(month);
  }, [month]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const daysCount = maxDayForMonth(draftMonth);
  const days = Array.from({ length: daysCount }, (_, i) => i + 1);

  return (
    <div ref={wrapRef} className="weq-otd-picker-wrap">
      <button
        type="button"
        className={`weq-otd-btn weq-otd-btn-ghost${open ? ' is-active' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((prev) => !prev)}
        title="按月日手动切换"
      >
        <CalendarDays size={15} aria-hidden />
        <span>
          {month} 月 {day} 日
        </span>
      </button>

      {open && (
        <div className="weq-otd-picker-pop" role="dialog" aria-label="选择月日">
          <div className="weq-otd-picker-head">
            <span className="weq-otd-picker-title">挑选任意月日</span>
            <button
              type="button"
              className="weq-otd-picker-today"
              onClick={() => {
                onSelect(todayMonth, todayDay);
                setOpen(false);
              }}
            >
              <RotateCcw size={12} aria-hidden />
              <span>今天</span>
            </button>
          </div>

          <div className="weq-otd-picker-months" role="tablist" aria-label="月份">
            {MONTHS.map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={draftMonth === m}
                className={`weq-otd-picker-month${draftMonth === m ? ' is-selected' : ''}`}
                onClick={() => setDraftMonth(m)}
              >
                {m}月
              </button>
            ))}
          </div>

          <div className="weq-otd-picker-days" role="grid" aria-label={`${draftMonth}月日期`}>
            {days.map((d) => {
              const isSelected = draftMonth === month && d === day;
              const isTodayCell = draftMonth === todayMonth && d === todayDay;
              return (
                <button
                  key={d}
                  type="button"
                  className={`weq-otd-picker-day${isSelected ? ' is-selected' : ''}${isTodayCell ? ' is-today' : ''}`}
                  onClick={() => {
                    onSelect(draftMonth, d);
                    setOpen(false);
                  }}
                >
                  {d}
                </button>
              );
            })}
          </div>
          {draftMonth === 2 && (
            <p className="weq-otd-picker-note">2 月 29 日仅在闰年命中历史记录</p>
          )}
        </div>
      )}
    </div>
  );
}
