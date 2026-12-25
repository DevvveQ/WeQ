import type { CSSProperties, ReactElement } from 'react';
import { usePrefersReducedMotion } from './Odometer.shared';

/**
 * 机械里程表式数字。每一位是一条 0-9 的独立数字轮，进场时整条轮子从 0 转到
 * 目标位，高位先落定、低位后落定 —— 这是报告开篇「巨大数字」的主角动画，
 * 比单纯的数值 count-up 更有质感（数位宽度全程不变，不会抖动排版）。
 *
 * 三种状态（static / idle / rolling）共享完全一致的 1.2em 等高 flex 格与
 * overflow:hidden 盒模型，避免状态切换时行高与基线抖动：
 * - `prefers-reduced-motion` 或 `instant`：直接呈现完整终值（不卡在 0）；
 * - `!active`（等待起跑）：停在 0 起跑位，避免首帧先闪终值再滚回 0；
 * - `active`：按 `delayMs + position * stagger` 滚落到目标位。
 */

/** 落定前多转几圈，纯粹为了手感。 */
const LOOPS = 2;
const REEL_DIGITS = Array.from({ length: (LOOPS + 1) * 10 }, (_, i) => i % 10);
const formatNumber = new Intl.NumberFormat('en-US');
/** 每个数字的高度系数（与 CSS 中 .weq-od-cell 的 height 保持一致） */
const DIGIT_HEIGHT = 1.2;

export function Odometer({
  value,
  active,
  durationMs = 1500,
  stagger = 85,
  delayMs = 0,
  instant = false,
  className,
}: {
  value: number;
  active: boolean;
  /** 单个数字轮的滚动时长。 */
  durationMs?: number;
  /** 相邻数位的落定间隔，从最高位往低位递增。 */
  stagger?: number;
  /** 整组数字开始滚动前的起跑延迟（期间由动画 fill-mode: both 稳停在 0）。 */
  delayMs?: number;
  /** 不滚动画、直接静止展示完整终值（仍保持同一等高 flex 格几何）。 */
  instant?: boolean;
  className?: string;
}): ReactElement {
  const text = formatNumber.format(Math.max(0, Math.round(value)));
  const reduce = usePrefersReducedMotion();
  const cls = className ? `weq-od ${className}` : 'weq-od';
  const mode = reduce || instant ? 'static' : active ? 'rolling' : 'idle';
  const chars = [...text];

  return (
    <span className={cls} role="text" aria-label={text} data-odometer-state={mode}>
      {chars.map((char, position) => {
        if (!/\d/.test(char)) {
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: 数位按位置渲染,位置即稳定键
            <span className="weq-od-sep" key={position} aria-hidden>
              {char}
            </span>
          );
        }
        if (mode === 'static') {
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: 数位按位置渲染,位置即稳定键
            <span className="weq-od-digit" key={position} aria-hidden>
              <span className="weq-od-cell">{char}</span>
            </span>
          );
        }
        const target = LOOPS * 10 + Number(char);
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: 数位按位置渲染,位置即稳定键
          <span className="weq-od-digit" key={position} aria-hidden>
            <span
              className={mode === 'idle' ? 'weq-od-reel is-idle' : 'weq-od-reel'}
              style={
                mode === 'rolling'
                  ? ({
                      '--rp-reel-end': `-${target * DIGIT_HEIGHT}em`,
                      animationDuration: `${durationMs}ms`,
                      animationDelay: `${delayMs + position * stagger}ms`,
                    } as CSSProperties)
                  : undefined
              }
            >
              {REEL_DIGITS.map((digit, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: 数字轮按固定顺序渲染,位置即稳定键
                <span className="weq-od-cell" key={index}>
                  {digit}
                </span>
              ))}
            </span>
          </span>
        );
      })}
    </span>
  );
}
