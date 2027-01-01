/**
 * 冷场压缩与实况播控节拍纯函数。
 *
 * 将真实时间戳序列映射为节奏紧凑、不拖沓的舞台出场计划：
 * - 超过阈值的沉默间隔折叠为「冷场压缩」标记；
 * - 正常对话间隔按对数曲线映射到自然阅读节拍（380ms ~ 2100ms），随倍速缩放。
 */

export const DEFAULT_COLD_GAP_THRESHOLD_SEC = 120;
export const DEFAULT_COLD_GAP_PAUSE_MS = 900;
export const DEFAULT_MIN_STEP_DELAY_MS = 380;
export const DEFAULT_MAX_STEP_DELAY_MS = 2100;

export interface ColdGapEvent {
  /** 插入在下标 `beforeIndex` 消息之前的冷场压缩标记（beforeIndex >= 1）。 */
  beforeIndex: number;
  gapSec: number;
  label: string;
}

export interface TheaterStepTiming {
  index: number;
  /** 本条消息相对于上一条消息的真实时间差（秒，首条为 0）。 */
  realDeltaSec: number;
  /** 1x 倍速下出场前等待的毫秒数。 */
  delayMs: number;
  /** 若前面触发了冷场压缩，携带对应冷场事件。 */
  coldGap?: ColdGapEvent;
}

export interface ColdGapScheduleOptions {
  /** 是否启用智能冷场压缩（默认 true）。 */
  compressColdGaps?: boolean;
  /** 冷场判定阈值（秒，默认 120 秒）。 */
  thresholdSec?: number;
  /** 冷场闪现停顿时长（毫秒，1x 基准，默认 900ms）。 */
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

/** 扫描时间线中的所有冷场间隔（不依赖播控节奏）。 */
export function detectColdGaps(
  messages: ReadonlyArray<{ sendTime: number }>,
  thresholdSec = DEFAULT_COLD_GAP_THRESHOLD_SEC,
): ColdGapEvent[] {
  const safeThreshold = Math.max(10, Math.floor(thresholdSec));
  const out: ColdGapEvent[] = [];
  for (let i = 1; i < messages.length; i += 1) {
    const prev = messages[i - 1]!.sendTime;
    const curr = messages[i]!.sendTime;
    const gapSec = Math.max(0, curr - prev);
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

/** 为整场消息计算 1x 基准播控时间轴。 */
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
    // 兼顾上一句字数阅读缓冲 + 真实时间差对数压缩，刷屏快而不糊、慢聊不闷。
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
