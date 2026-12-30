// 明确不能回拨 / 重新发起的 subType（群通话结束提示与群课堂）。
const NON_CALLABLE_SUBTYPES = new Set<number>([
  16, // GROUP_VOICE_ENDED
  25, // GROUP_VIDEO_ENDED
  27, // GROUP_CLASSROOM_STARTED
  29, // GROUP_CLASSROOM_ENDED
]);

// 当旧记录缺少 callMethod 时的兜底映射。
const VOICE_FALLBACK_SUBTYPES = new Set<number>([
  1, // GROUP_VOICE_STARTED
  7, // VOICE_ACCEPTED
  8, // VOICE_REJECTED_BY_US
  9, // VOICE_PEER_NO_ANSWER
  10, // VOICE_CANCELED_BY_US
  11, // VOICE_REJECTED_BY_PEER
  13, // VOICE_HANDLED_OTHER_DEVICE
]);

const VIDEO_FALLBACK_SUBTYPES = new Set<number>([
  2, // VIDEO_ACCEPTED
  3, // VIDEO_REJECTED_BY_US
  5, // VIDEO_ACCEPTED_LEGACY
  6, // VIDEO_REJECTED_BY_PEER
  12, // VIDEO_HANDLED_OTHER_DEVICE
  26, // GROUP_VIDEO_STARTED
]);

/**
 * 解析一条通话记录对应的可拨打媒体类型。
 * 仅语音（callMethod=1）与视频（callMethod=2）支持点击直接发起；屏幕共享、远程协助、
 * 群课堂及结束提示均返回 null。
 */
export function resolveCallActionMedia(
  callMethod: unknown,
  subType: unknown,
): 'audio' | 'video' | null {
  const sub = Number(subType);
  if (NON_CALLABLE_SUBTYPES.has(sub)) return null;
  const hasMethod = callMethod !== undefined && callMethod !== null && callMethod !== '';
  const method = hasMethod ? Number(callMethod) : Number.NaN;
  if (method === 1) return 'audio';
  if (method === 2) return 'video';
  if (method === 0 || method === 3 || method === 5) return null;
  if (VOICE_FALLBACK_SUBTYPES.has(sub)) return 'audio';
  if (VIDEO_FALLBACK_SUBTYPES.has(sub)) return 'video';
  return null;
}
