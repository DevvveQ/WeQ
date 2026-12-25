import { useEffect, useRef, useState } from 'react';
import { thinkingLevelLabel } from '@weq/agentlab/thinking';
import { useEffortFire } from './useEffortFire';

/**
 * 思考档位滑条：levels 首项为空串时表示「跟随模型」，其余为模型真实支持的档位（从低到高）。
 * 档位不足两个时禁用且不可拖动；当前值不在档位内时显示最接近的有效档位。
 */
export function EffortSlider({
  levels,
  value,
  disabled,
  onChange,
}: {
  levels: string[];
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
  const max = Math.max(levels.length - 1, 0);
  const unavailable = levels.length < 2;
  const index = levels.indexOf(value);
  const clampedIndex = index >= 0 ? index : 0;
  const displayPos = dragPos ?? clampedIndex;
  const boundedPos = Math.min(Math.max(displayPos, 0), max);
  const nearestIndex = Math.min(Math.max(Math.round(boundedPos), 0), max);
  const current = levels[nearestIndex] ?? levels[0] ?? '';
  const full = !unavailable && nearestIndex === max;
  const progress = max > 0 ? Math.min(Math.max(boundedPos / max, 0), 1) : 0;
  const label = current ? thinkingLevelLabel(current) : levels.length > 0 ? '跟随模型' : '不支持';
  const hint = unavailable ? '当前模型不支持选择思考等级' : label;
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
          {levels.map((dot) => (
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
