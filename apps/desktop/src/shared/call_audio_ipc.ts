/**
 * 通话实时音频的**二进制 IPC 通道**。
 *
 * 为什么不用 tRPC：通话音频按 50 Hz（每 20 ms 一帧 640 字节 PCM）双向传输。
 * 经 tRPC + superjson 时，每个 `Uint8Array` 会被展开成十进制数字 JSON 数组并经过
 * 请求/响应往返或订阅序列化，主进程与渲染层在 50 Hz 下持续产生高频 GC 与事件循环抖动。
 *
 * 走 Electron 原生通道时：
 *   - 上行（麦克风 / 系统音频 / 群通话麦克风）：`ipcRenderer.send` 结构化克隆，fire-and-forget；
 *   - 下行（1:1 对端音频 / 群通话成员音频）：`MessageChannelMain` 专用端口二进制直推。
 *
 * 只用于 Electron；Web 构建下 `window.weq?.callAudio` 为 undefined，调用方改走
 * `/call-audio` 二进制 WebSocket（并在不可用时回退到现有 tRPC 通道）。
 */

/** 一帧通话 PCM 的固定字节数：16 kHz、单声道、16-bit 小端、20 ms（320 采样）。 */
export const CALL_AUDIO_FRAME_BYTES = 640;

/** 渲染层 → 主进程：1:1 通话麦克风 PCM。 */
export const CALL_AUDIO_PUSH_CHANNEL = 'call:audio-push';
/** 渲染层 → 主进程：录音采集的系统音频 PCM。 */
export const CALL_AUDIO_SYSTEM_PUSH_CHANNEL = 'call:system-audio-push';
/** 渲染层 → 主进程：订阅 1:1 通话对端音频（建立 MessagePort）。 */
export const CALL_AUDIO_SUBSCRIBE_CHANNEL = 'call:audio-subscribe';
/** 主进程 → 渲染层：下发 1:1 通话音频 MessagePort。 */
export const CALL_AUDIO_PORT_CHANNEL = 'call:audio-port';

/** 渲染层 → 主进程：群通话麦克风 PCM。 */
export const GROUP_AUDIO_PUSH_CHANNEL = 'group-call:audio-push';
/** 渲染层 → 主进程：订阅群通话成员音频（建立 MessagePort）。 */
export const GROUP_AUDIO_SUBSCRIBE_CHANNEL = 'group-call:audio-subscribe';
/** 主进程 → 渲染层：下发群通话音频 MessagePort。 */
export const GROUP_AUDIO_PORT_CHANNEL = 'group-call:audio-port';

export interface CallAudioPushFrame {
  pcm: Uint8Array;
  muted: boolean;
}

export interface GroupAudioPushFrame {
  id: string;
  pcm: Uint8Array;
}

export interface GroupAudioDelivery {
  uin: number;
  pcm: Uint8Array;
}

/** preload 暴露给渲染层的通话音频二进制桥。 */
export interface CallAudioBridge {
  pushAudio(frame: CallAudioPushFrame): void;
  pushSystemAudio(pcm: Uint8Array): void;
  subscribeCallAudio(onFrame: (pcm: Uint8Array) => void): () => void;
  pushGroupAudio(frame: GroupAudioPushFrame): void;
  subscribeGroupAudio(id: string, onFrame: (frame: GroupAudioDelivery) => void): () => void;
}
