/** 连续输入/短暂停顿的合并间隔（毫秒），也作为「未发送」判定阈值。 */
export const INPUT_STATUS_ACTIVE_GAP_MS = 30_000;
/** 判断对方回复消息是否属于本段输入时，容忍推送乱序与秒级时间戳取整的提前量（毫秒）。 */
export const INPUT_STATUS_ORDER_TOLERANCE_MS = 2_000;

export interface InputStatusEventWire {
  id: number;
  uid: string;
  /** 段首输入时间（Unix 毫秒）。 */
  at: number;
  /** 段尾输入或停止时间（Unix 毫秒）。旧记录缺省等于 at。 */
  endedAt: number;
  /** 同段内观测到的输入推送次数。 */
  sampleCount: number;
  /** 是否收到过有效的停止推送。 */
  stopped: boolean;
  /** 该段开始前已收到的对方最新消息时间（服务端时间戳，Unix 毫秒）。 */
  afterMsgAt?: number;
  /** 该段开始前 `afterMsgAt` 同一秒内已收到的对方消息 random 标识。 */
  afterMsgRandoms?: string[];
}

export interface InputStatusBadgeStateWire {
  uid: string;
  /** 最近一次尚未查看且未收到后续消息的输入时间（Unix 毫秒）。 */
  unseenAt: number;
}

/** 将已确定的输入时间跨度格式化为粗略时长。 */
export function formatInputStatusDuration(startMs: number, endMs: number): string | null {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const spanMs = endMs - startMs;
  if (spanMs < 1_000) return null;
  const seconds = Math.round(spanMs / 1_000);
  if (seconds < 60) return `约 ${Math.max(1, seconds)} 秒`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `约 ${Math.max(1, minutes)} 分钟`;
  const hours = Math.round(minutes / 60);
  return `约 ${Math.max(1, hours)} 小时`;
}
