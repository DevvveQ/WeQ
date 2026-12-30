/**
 * 通话实时音频的二进制 IPC 接收与分发端（主进程）。
 *
 * 与 `shared/call_audio_ipc.ts`、`preload/call_audio.ts` 配对：
 * 50 Hz 实时 PCM 不再走 tRPC + superjson，改为 Electron 原生结构化克隆与
 * `MessageChannelMain` 专用端口。
 */

import { MessageChannelMain, type WebContents } from 'electron';
import { getLogger } from '@weq/service';
import {
  CALL_AUDIO_FRAME_BYTES,
  CALL_AUDIO_PORT_CHANNEL,
  CALL_AUDIO_PUSH_CHANNEL,
  CALL_AUDIO_SUBSCRIBE_CHANNEL,
  CALL_AUDIO_SYSTEM_PUSH_CHANNEL,
  GROUP_AUDIO_PORT_CHANNEL,
  GROUP_AUDIO_PUSH_CHANNEL,
  GROUP_AUDIO_SUBSCRIBE_CHANNEL,
  type CallAudioPushFrame,
  type GroupAudioPushFrame,
} from '../shared/call_audio_ipc';
import type { CallEvent } from './call';
import { findCallManager } from './call_registry';
import { currentGroupCall } from './group_call';
import { accountIpc } from './window_account_runtime';

const logger = getLogger().child({ scope: 'call-audio-ipc' });

function asBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

export function registerCallAudioIpc(mainContents: () => WebContents | undefined): void {
  const isMainFrame = (event: Electron.IpcMainEvent) =>
    event.sender === mainContents() && event.senderFrame === event.sender.mainFrame;

  // 群通话 SILK 编码是异步的；同会话只保留一帧在途，防止并发乱序修改帧序号。
  const groupAudioInFlight = new WeakSet<object>();

  accountIpc.on(CALL_AUDIO_PUSH_CHANNEL, (event, raw: unknown) => {
    if (!isMainFrame(event) || !raw || typeof raw !== 'object') return;
    const frame = raw as Partial<CallAudioPushFrame>;
    const pcm = asBytes(frame.pcm);
    if (!pcm || pcm.byteLength !== CALL_AUDIO_FRAME_BYTES) return;
    findCallManager()?.pushAudio(pcm, frame.muted === true);
  });

  accountIpc.on(CALL_AUDIO_SYSTEM_PUSH_CHANNEL, (event, raw: unknown) => {
    if (!isMainFrame(event)) return;
    const pcm = asBytes(raw);
    if (!pcm || pcm.byteLength !== CALL_AUDIO_FRAME_BYTES) return;
    findCallManager()?.pushSystemAudio(pcm);
  });

  accountIpc.on(GROUP_AUDIO_PUSH_CHANNEL, (event, raw: unknown) => {
    if (!isMainFrame(event) || !raw || typeof raw !== 'object') return;
    const frame = raw as Partial<GroupAudioPushFrame>;
    const pcm = asBytes(frame.pcm);
    if (typeof frame.id !== 'string' || !pcm || pcm.byteLength !== CALL_AUDIO_FRAME_BYTES) return;
    const session = currentGroupCall(frame.id)?.session;
    if (!session || groupAudioInFlight.has(session)) return;
    groupAudioInFlight.add(session);
    void session
      .pushAudio(pcm)
      .catch(() => {})
      .finally(() => {
        groupAudioInFlight.delete(session);
      });
  });

  let stopC2cDelivery: (() => void) | undefined;
  accountIpc.on(CALL_AUDIO_SUBSCRIBE_CHANNEL, (event, subscription: unknown) => {
    const frame = event.senderFrame;
    if (!frame || !isMainFrame(event) || typeof subscription !== 'number') return;
    const manager = findCallManager();
    if (!manager) return;
    stopC2cDelivery?.();
    const { port1, port2 } = new MessageChannelMain();
    const onEvent = (callEvent: CallEvent) => {
      if (callEvent.type === 'audio') {
        port1.postMessage(callEvent.pcm);
      } else if (
        callEvent.type === 'state' &&
        (!callEvent.call || callEvent.call.state === 'ended' || callEvent.call.state === 'failed')
      ) {
        close();
      }
    };
    manager.on('event', onEvent);
    function close() {
      if (stopC2cDelivery !== close) return;
      stopC2cDelivery = undefined;
      manager?.off('event', onEvent);
      port1.close();
    }
    stopC2cDelivery = close;
    port1.on('message', ({ data }) => {
      if (data === 'close') close();
    });
    port1.once('close', close);
    port1.start();
    try {
      frame.postMessage(CALL_AUDIO_PORT_CHANNEL, subscription, [port2]);
    } catch (error) {
      close();
      port2.close();
      logger.debug('1:1 通话音频接收窗口已关闭', { error: String(error) });
    }
  });

  let stopGroupDelivery: (() => void) | undefined;
  accountIpc.on(GROUP_AUDIO_SUBSCRIBE_CHANNEL, (event, id: unknown, subscription: unknown) => {
    const frame = event.senderFrame;
    if (!frame || !isMainFrame(event) || typeof id !== 'string' || typeof subscription !== 'number')
      return;
    const session = currentGroupCall(id)?.session;
    if (!session) return;
    stopGroupDelivery?.();
    const { port1, port2 } = new MessageChannelMain();
    const unbindAudio = session.onAudio((pcm, uin) => {
      port1.postMessage({ uin, pcm });
    });
    const unbindState = session.onUpdate(({ state }) => {
      if (state === 'ended' || state === 'failed') close();
    });
    function close() {
      if (stopGroupDelivery !== close) return;
      stopGroupDelivery = undefined;
      unbindAudio();
      unbindState();
      port1.close();
    }
    stopGroupDelivery = close;
    port1.on('message', ({ data }) => {
      if (data === 'close') close();
    });
    port1.once('close', close);
    port1.start();
    try {
      frame.postMessage(GROUP_AUDIO_PORT_CHANNEL, subscription, [port2]);
    } catch (error) {
      close();
      port2.close();
      logger.debug('群通话音频接收窗口已关闭', { error: String(error) });
    }
  });

  logger.debug('通话音频二进制 IPC 已注册');
}
