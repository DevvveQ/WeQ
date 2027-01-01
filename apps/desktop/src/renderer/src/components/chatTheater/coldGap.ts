/**
 * 渲染端冷场压缩与播控时间轴调度（与后端 `packages/service/src/account/chat_theater/cold_gap.ts` 同口径）。
 */

export const DEFAULT_COLD_GAP_THRESHOLD_SEC = 120;
export const DEFAULT_COLD_GAP_PAUSE_MS = 900;
export const DEFAULT_MIN_STEP_DELAY_MS = 380;
export const DEFAULT_MAX_STEP_DELAY_MS = 2100;

export interface ColdGapEvent {
  beforeIndex: number;
  gapSec: number;
  label: string;
}

export interface TheaterStepTiming {
  index: number;
  realDeltaSec: number;
  delayMs: number;
  coldGap?: ColdGapEvent;
}

export interface ColdGapScheduleOptions {
  compressColdGaps?: boolean;
  thresholdSec?: number;
  coldGapPauseMs?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
}

export function formatColdGapDuration(gapSec: number): string {
  const sec = Math.max(1, Math.round(gapSec));
  if (sec < 60) return `${sec} 秒`;
  const totalMin = Math.floor(sec / 60);
  if (totalMin < 60) return `${totalMin} 分钟`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    return remMin > 0 ? `${totalHours} 小时 ${remMin} 分钟` : `${totalHours} 小时`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

export function formatColdGapBanner(gapSec: number): string {
  return `…… 压缩了 ${formatColdGapDuration(gapSec)}冷场 ……`;
}

export function detectColdGaps(
  messages: ReadonlyArray<{ sendTime: number }>,
  thresholdSec = DEFAULT_COLD_GAP_THRESHOLD_SEC,
): ColdGapEvent[] {
  const safeThreshold = Math.max(10, Math.floor(thresholdSec));
  const out: ColdGapEvent[] = [];
  for (let i = 1; i < messages.length; i += 1) {
    const gapSec = Math.max(0, messages[i]!.sendTime - messages[i - 1]!.sendTime);
    if (gapSec >= safeThreshold) {
      out.push({
        beforeIndex: i,
        gapSec,
        label: formatColdGapBanner(gapSec),
      });
    }
  }
  return out;
}

export function buildTheaterSchedule(
  messages: ReadonlyArray<{ sendTime: number; plainText?: string }>,
  options: ColdGapScheduleOptions = {},
): TheaterStepTiming[] {
  const compress = options.compressColdGaps ?? true;
  const thresholdSec = Math.max(
    10,
    Math.floor(options.thresholdSec ?? DEFAULT_COLD_GAP_THRESHOLD_SEC),
  );
  const coldGapPauseMs = options.coldGapPauseMs ?? DEFAULT_COLD_GAP_PAUSE_MS;
  const minDelayMs = options.minDelayMs ?? DEFAULT_MIN_STEP_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_STEP_DELAY_MS;

  return messages.map((msg, index) => {
    if (index === 0) {
      return { index: 0, realDeltaSec: 0, delayMs: 260 };
    }
    const prev = messages[index - 1]!;
    const realDeltaSec = Math.max(0, msg.sendTime - prev.sendTime);
    if (compress && realDeltaSec >= thresholdSec) {
      return {
        index,
        realDeltaSec,
        delayMs: coldGapPauseMs,
        coldGap: {
          beforeIndex: index,
          gapSec: realDeltaSec,
          label: formatColdGapBanner(realDeltaSec),
        },
      };
    }
    const prevLen = (prev.plainText ?? '').length;
    const readBoost = Math.min(480, Math.floor(prevLen / 18) * 120);
    const intervalMs =
      realDeltaSec <= 1 ? minDelayMs : Math.round(minDelayMs + Math.log1p(realDeltaSec) * 340);
    const unclamped = compress
      ? intervalMs + readBoost
      : Math.min(realDeltaSec * 1000, maxDelayMs * 3);
    const delayMs = Math.max(
      minDelayMs,
      Math.min(compress ? maxDelayMs : maxDelayMs * 3, unclamped),
    );
    return { index, realDeltaSec, delayMs };
  });
}
