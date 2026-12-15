import { useEffect, useRef, useState } from 'react';
import { useEffortFire } from './useEffortFire';

const OFF = 'off';

function effortLabel(effort: string) {
  return effort === OFF ? '不指定' : effort;
}

export function EffortSlider({
  levels,
  inherited,
  value,
  disabled,
  onChange,
}: {
  levels: string[];
  inherited: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [dragPos, setDragPos] = useState<number | null>(null);
  const [animating, setAnimating] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wasFull = useRef(false);
  const draggingRef = useRef(false);
  const dragPosRef = useRef<number | null>(null);
  const index = levels.indexOf(value);
  const max = levels.length - 1;
  const unavailable = max < 2;
  const clampedIndex = Math.max(0, index);
  const displayPos = dragPos ?? clampedIndex;
  const boundedPos = Math.min(Math.max(displayPos, 0), Math.max(max, 0));
  const nearestIndex = Math.min(Math.max(Math.round(boundedPos), 0), Math.max(max, 0));
  const current = levels[nearestIndex] ?? value;
  const full = !unavailable && nearestIndex === max;
  const progress = max > 0 ? Math.min(Math.max(boundedPos / max, 0), 1) : 0;
  const label = current ? effortLabel(current) : `默认（${effortLabel(inherited)}）`;
  const hint = unavailable ? '当前模型未声明思考档位' : label;
  const disabledState = disabled || unavailable;
  const maskEdge = Math.min(progress * 100 + 2, 100);
  const canvasStyle = {
    maskImage: `linear-gradient(to right, black 0%, black ${maskEdge}%, transparent ${maskEdge}%)`,
    WebkitMaskImage: `linear-gradient(to right, black 0%, black ${maskEdge}%, transparent ${maskEdge}%)`,
  };

  useEffortFire(canvasRef, full, progress);

  // 进入最高档时复刻参考实现的翻转上浮动画。
  useEffect(() => {
    if (full && !wasFull.current) {
      wasFull.current = true;
      setAnimating(true);
      const timer = window.setTimeout(() => setAnimating(false), 460);
      return () => window.clearTimeout(timer);
    }
    if (!full) {
      wasFull.current = false;
      setAnimating(false);
    }
  }, [full]);

  const finishDrag = (commit: boolean) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const pos = dragPosRef.current;
    dragPosRef.current = null;
    setDragPos(null);
    if (!commit || pos === null || disabledState) return;
    const nextIndex = Math.min(Math.max(Math.round(pos), 0), max);
    const next = levels[nextIndex];
    if (next !== undefined && next !== value) onChange(next);
  };

  return (
    <div
      className="weq-effort-slider"
      data-full={full}
      data-active={full}
      data-disabled={disabledState}
      title={hint}
    >
      <div className="weq-effort-slider__head">
        <span className="weq-effort-slider__label">思考</span>
        <span
          className={`weq-effort-slider__status${full ? ' is-glowing' : ''}${
            animating ? ' is-animating' : ''
          }`}
        >
          {label}
        </span>
      </div>
      <div className="weq-effort-slider__track">
        <div className="weq-effort-slider__dots" aria-hidden="true">
          {[0, 1, 2, 3, 4].map((dot) => (
            <span key={dot} className="weq-effort-slider__dot" />
          ))}
        </div>
        <canvas
          ref={canvasRef}
          className="weq-effort-slider__canvas"
          style={canvasStyle}
          aria-hidden="true"
        />
        <input
          type="range"
          min={0}
          max={max}
          step="any"
          value={boundedPos}
          disabled={disabledState}
          aria-label="本会话思考强度"
          aria-valuetext={label}
          title={hint}
          onKeyDown={(event) => {
            if (disabledState) return;
            let nextIndex = clampedIndex;
            if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') nextIndex -= 1;
            else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') nextIndex += 1;
            else if (event.key === 'Home') nextIndex = 0;
            else if (event.key === 'End') nextIndex = max;
            else return;
            event.preventDefault();
            nextIndex = Math.min(Math.max(nextIndex, 0), max);
            const next = levels[nextIndex];
            if (next !== undefined && next !== value) onChange(next);
          }}
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary || disabledState) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            draggingRef.current = true;
            dragPosRef.current = clampedIndex;
            setDragPos(clampedIndex);
          }}
          onChange={(event) => {
            const pos = event.currentTarget.valueAsNumber;
            if (!Number.isFinite(pos)) return;
            if (draggingRef.current) {
              dragPosRef.current = pos;
              setDragPos(pos);
              return;
            }
            const nextIndex = Math.min(Math.max(Math.round(pos), 0), max);
            const next = levels[nextIndex];
            if (next !== undefined && next !== value) onChange(next);
          }}
          onPointerUp={() => finishDrag(true)}
          onLostPointerCapture={() => finishDrag(false)}
          onPointerCancel={() => finishDrag(false)}
        />
      </div>
    </div>
  );
}
