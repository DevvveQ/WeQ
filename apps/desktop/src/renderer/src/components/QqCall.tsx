import * as timeFormat from '@weq/time';
/**
 * Renders a `call` element (语音 / 视频 / 屏幕共享 / 远程协作) as an icon + the
 * pre-formatted `callSummary` line. Drawn inside the normal bubble (no chrome
 * takeover) — that's what the user asked for: an icon glyph and the summary,
 * with failed/rejected/missed calls in red.
 *
 * The kind comes from `callMethod` (the CallType enum: 1 voice, 2 video, 3
 * screen share, 5 remote assist); the connected/failed split comes from
 * `subType` (the CallSubType enum). We keep both as plain numbers and use a
 * small constant set for the accepted values so we don't have to import the
 * codec enum from the renderer.
 *
 * WeQ 自己录的通话音频挂在旁边（`recordingForMessage`）。匹配是 best-effort：
 * 通话结束后 QQ 客户端才会写这条 call 消息，双方都用 WeQ 时可能压根没有它 ——
 * 查不到就只渲染原来那行摘要。
 */

import {
  useContext,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from 'react';
import { trpc } from '../trpc/client';
import { QqIcon, type QqIconName } from '../lib/qqIcons';
import { recordingUrl } from '../lib/resourceUrl';
import { CallActionContext, ForwardCarrierContext } from '../state/messageContext';
import type { CallConv } from './QqMessageContent';

// CallSubType values that mean "the call actually connected". Every other
// value (rejected by either side, handled on another device, plain failure)
// gets the red treatment. See packages/codec/src/element/types.ts.
//
// 群聊的「发起」（1/26）也算非失败 —— 那是一通电话的开头，不是未接来电。群聊的
// 「已结束」（16/25）走灰条（GroupCallEndedMessage），走不到这里，但导出/转发等
// 旁路会，所以一并列上。
const CONNECTED_SUBTYPES = new Set<number>([
  1, // GROUP_VOICE_STARTED
  2, // VIDEO_ACCEPTED
  5, // VIDEO_ACCEPTED_LEGACY — 旧版客户端的视频接通
  7, // VOICE_ACCEPTED
  16, // GROUP_VOICE_ENDED
  19, // SCREEN_SHARE_ACCEPTED
  25, // GROUP_VIDEO_ENDED
  26, // GROUP_VIDEO_STARTED
  27, // GROUP_CLASSROOM_STARTED
  29, // GROUP_CLASSROOM_ENDED
  33, // REMOTE_ASSIST_ACCEPTED
]);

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

// subType 优先覆盖 callMethod 选图标（用于 callMethod 未知的新类型）。
const SUBTYPE_ICON: Record<number, QqIconName> = {
  27: 'groupClass', // GROUP_CLASSROOM_STARTED
  29: 'groupClass', // GROUP_CLASSROOM_ENDED
};

// CallType (callMethod) → display label + 图标（QQ 图标集，见 lib/qqIcons）。0 是群通话
// 结束提示，QQ 不在这条消息里区分语音/视频（只能看 subType），所以用挂断的话筒图标。
const CALL_KIND: Record<number, { label: string; icon: QqIconName }> = {
  0: { label: '通话已结束', icon: 'hangup' },
  1: { label: '语音通话', icon: 'telephone' },
  2: { label: '视频通话', icon: 'videoCall' },
  3: { label: '屏幕共享', icon: 'shareScreen' },
  5: { label: '远程协作', icon: 'remoteControl' },
};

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

export function QqCall({
  callMethod,
  subType,
  callSummary,
  sendTimeMs = 0,
  msgId = '',
  conv = null,
}: {
  callMethod: unknown;
  subType: unknown;
  callSummary: unknown;
  /** 消息发送时刻（毫秒）—— 录音匹配的时间窗依据。 */
  sendTimeMs?: number;
  /** 消息 id —— 录音匹配的精确键。 */
  msgId?: string;
  /** 会话身份；为 null 时不查录音。 */
  conv?: CallConv | null;
}): ReactElement {
  const startCall = useContext(CallActionContext);
  const forwardCarrier = useContext(ForwardCarrierContext);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const method = Number(callMethod);
  const sub = Number(subType);
  const kind: { label: string; icon: QqIconName } = CALL_KIND[method] ?? {
    label: '通话',
    icon: 'telephone',
  };
  const icon = SUBTYPE_ICON[sub] ?? kind.icon;

  // Summary lines are pre-localized by QQ — join them with "，" so multi-line
  // summaries (e.g. "通话时长 00:12，已结束") read as one line in the bubble.
  const summary = Array.isArray(callSummary)
    ? (callSummary as unknown[]).filter((s) => typeof s === 'string' && s.length > 0).join('，')
    : '';
  const text = summary || kind.label;

  const connected = CONNECTED_SUBTYPES.has(sub);
  const recording = useCallRecording(conv, sendTimeMs, msgId, connected);
  const actionMedia =
    !forwardCarrier && startCall ? resolveCallActionMedia(callMethod, subType) : null;
  const actionLabel =
    actionMedia === 'video'
      ? conv?.kind === 'group'
        ? '发起群视频通话'
        : '点击发起视频通话'
      : actionMedia === 'audio'
        ? conv?.kind === 'group'
          ? '发起群语音通话'
          : '点击发起语音通话'
        : '';

  const handleStartCall = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (!actionMedia || !startCall || startingRef.current) return;
    // 拖拽划词复制摘要文案时不误触拨打。
    const selected = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
    if (selected && selected.length > 0) return;
    event.stopPropagation();
    startingRef.current = true;
    setStarting(true);
    void Promise.resolve(startCall(actionMedia)).finally(() => {
      startingRef.current = false;
      if (mountedRef.current) setStarting(false);
    });
  };

  return (
    <span className={`weq-call-msg${connected ? '' : ' weq-call-msg-failed'}`}>
      {actionMedia ? (
        <button
          type="button"
          className="weq-call-msg-trigger"
          onClick={handleStartCall}
          disabled={starting}
          title={actionLabel}
          aria-label={`${text}，${actionLabel}`}
        >
          <QqIcon className="weq-call-msg-icon" name={icon} size={16} />
          <span className="weq-call-msg-text">{text}</span>
        </button>
      ) : (
        <>
          <QqIcon className="weq-call-msg-icon" name={icon} size={16} />
          <span className="weq-call-msg-text">{text}</span>
        </>
      )}
      {recording ? (
        <CallRecordingButton id={recording.id} durationSec={recording.durationSec} />
      ) : null}
    </span>
  );
}

/**
 * 查这条消息有没有对应的录音。
 *
 * 只在**接通**的通话上查：未接 / 被拒的那条不可能有录音，省一次 IPC。`staleTime`
 * 给一分钟 —— 录音在通话结束时就已经写进索引，之后不会变；唯一会变的是
 * 「这次查询顺手把 msgId 认领给这条录音」，那不影响展示。
 */
function useCallRecording(
  conv: CallConv | null,
  sendTimeMs: number,
  msgId: string,
  connected: boolean,
) {
  const enabled = Boolean(conv?.conv) && connected && sendTimeMs > 0;
  const query = trpc.call.recordingForMessage.useQuery(
    {
      kind: conv?.kind ?? 'c2c',
      conv: conv?.conv ?? '',
      sendTimeMs,
      ...(msgId ? { msgId } : {}),
    },
    { enabled, staleTime: 60_000, refetchOnWindowFocus: false },
  );
  return query.data ?? null;
}

/** 气泡里的播放按钮：与语音消息同一套交互（点一下播、再点停）。 */
function CallRecordingButton({ id, durationSec }: { id: string; durationSec: number }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    setPlaying(false);
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
  }, [id]);

  const toggle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    let audio = audioRef.current;
    if (!audio) {
      audio = new Audio(recordingUrl(id));
      audio.onended = () => setPlaying(false);
      audio.onerror = () => setPlaying(false);
      audioRef.current = audio;
    }
    if (playing) {
      audio.pause();
      setPlaying(false);
      return;
    }
    void audio
      .play()
      .then(() => setPlaying(true))
      .catch(() => setPlaying(false));
  };

  return (
    <button
      type="button"
      className={`weq-call-msg-recording-play${playing ? ' is-playing' : ''}`}
      onClick={toggle}
      title={`播放通话录音（${formatDuration(durationSec)}）`}
      aria-label="播放通话录音"
      aria-pressed={playing}
    >
      {playing ? <QqIcon name="pause" size={12} /> : <QqIcon name="play" size={12} />}
    </button>
  );
}

function formatDuration(seconds: number): string {
  return timeFormat.formatDuration(Math.max(0, seconds), 'call');
}
