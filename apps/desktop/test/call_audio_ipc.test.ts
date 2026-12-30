// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CALL_AUDIO_FRAME_BYTES,
  CALL_AUDIO_PORT_CHANNEL,
  CALL_AUDIO_PUSH_CHANNEL,
  CALL_AUDIO_SUBSCRIBE_CHANNEL,
  CALL_AUDIO_SYSTEM_PUSH_CHANNEL,
  GROUP_AUDIO_PORT_CHANNEL,
  GROUP_AUDIO_PUSH_CHANNEL,
  GROUP_AUDIO_SUBSCRIBE_CHANNEL,
} from '../src/shared/call_audio_ipc';

class FakeMessagePort extends EventEmitter {
  readonly posted: unknown[] = [];
  closed = false;
  started = false;
  postMessage(data: unknown) {
    this.posted.push(data);
  }
  start() {
    this.started = true;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
  const ports: Array<{ port1: FakeMessagePort; port2: FakeMessagePort }> = [];
  return {
    listeners,
    ports,
    c2cManager: null as null | {
      on: EventEmitter['on'];
      off: EventEmitter['off'];
      pushAudio: ReturnType<typeof vi.fn>;
      pushSystemAudio: ReturnType<typeof vi.fn>;
    },
    groupSession: null as null | {
      pushAudio: ReturnType<typeof vi.fn>;
      onAudio: (cb: (pcm: Uint8Array, uin: number) => void) => () => void;
      onUpdate: (cb: (snap: { state: string }) => void) => () => void;
    },
  };
});

vi.mock('electron', () => ({
  MessageChannelMain: class {
    port1 = new FakeMessagePort();
    port2 = new FakeMessagePort();
    constructor() {
      mocks.ports.push({ port1: this.port1, port2: this.port2 });
    }
  },
}));

vi.mock('../src/main/window_account_runtime', () => ({
  accountIpc: {
    on: (channel: string, handler: (event: unknown, ...args: unknown[]) => void) => {
      mocks.listeners.set(channel, handler);
    },
  },
}));

vi.mock('../src/main/call_registry', () => ({
  findCallManager: () => mocks.c2cManager,
}));

vi.mock('../src/main/group_call', () => ({
  currentGroupCall: (id: string) =>
    id === 'grp-1' && mocks.groupSession ? { session: mocks.groupSession } : null,
}));

import { registerCallAudioIpc } from '../src/main/call_audio_ipc';

afterEach(() => {
  mocks.listeners.clear();
  mocks.ports.length = 0;
  mocks.c2cManager = null;
  mocks.groupSession = null;
  vi.restoreAllMocks();
});

describe('Electron 二进制通话音频 IPC（registerCallAudioIpc）', () => {
  it('校验主窗口来源、帧长度、群音频单帧在途背压以及 MessagePort 订阅释放', async () => {
    const mainFrame = { postMessage: vi.fn() };
    const mainSender = { mainFrame };
    const otherSender = { mainFrame: { postMessage: vi.fn() } };
    const mainEvent = { sender: mainSender, senderFrame: mainFrame };
    const badEvent = { sender: otherSender, senderFrame: otherSender.mainFrame };

    const emitter = new EventEmitter();
    const pushAudio = vi.fn();
    const pushSystemAudio = vi.fn();
    mocks.c2cManager = {
      on: emitter.on.bind(emitter),
      off: emitter.off.bind(emitter),
      pushAudio,
      pushSystemAudio,
    };

    const audioHandlers = new Set<(pcm: Uint8Array, uin: number) => void>();
    const stateHandlers = new Set<(snap: { state: string }) => void>();
    let releaseGroupPush!: () => void;
    const groupPush = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseGroupPush = resolve;
        }),
    );
    mocks.groupSession = {
      pushAudio: groupPush,
      onAudio: (cb) => {
        audioHandlers.add(cb);
        return () => audioHandlers.delete(cb);
      },
      onUpdate: (cb) => {
        stateHandlers.add(cb);
        return () => stateHandlers.delete(cb);
      },
    };

    registerCallAudioIpc(() => mainSender as never);

    const pcm = new Uint8Array(CALL_AUDIO_FRAME_BYTES).fill(0x11);
    const badPcm = new Uint8Array(100);

    // 1. 非主窗口或帧长非法被静默拒绝。
    mocks.listeners.get(CALL_AUDIO_PUSH_CHANNEL)!(badEvent, { pcm, muted: false });
    mocks.listeners.get(CALL_AUDIO_PUSH_CHANNEL)!(mainEvent, { pcm: badPcm, muted: false });
    expect(pushAudio).not.toHaveBeenCalled();

    // 2. 合法 1:1 音频与系统音频直接转交。
    mocks.listeners.get(CALL_AUDIO_PUSH_CHANNEL)!(mainEvent, { pcm, muted: true });
    mocks.listeners.get(CALL_AUDIO_SYSTEM_PUSH_CHANNEL)!(mainEvent, pcm);
    expect(pushAudio).toHaveBeenCalledWith(pcm, true);
    expect(pushSystemAudio).toHaveBeenCalledWith(pcm);

    // 3. 群音频并发单帧在途背压：第一帧未完成前丢弃第二帧。
    mocks.listeners.get(GROUP_AUDIO_PUSH_CHANNEL)!(mainEvent, { id: 'grp-1', pcm });
    mocks.listeners.get(GROUP_AUDIO_PUSH_CHANNEL)!(mainEvent, { id: 'grp-1', pcm });
    expect(groupPush).toHaveBeenCalledOnce();
    releaseGroupPush();
    await Promise.resolve();
    await Promise.resolve();
    mocks.listeners.get(GROUP_AUDIO_PUSH_CHANNEL)!(mainEvent, { id: 'grp-1', pcm });
    expect(groupPush).toHaveBeenCalledTimes(2);

    // 4. 1:1 音频 MessagePort 下行与 state='ended' 自动关闭释放监听器。
    mocks.listeners.get(CALL_AUDIO_SUBSCRIBE_CHANNEL)!(mainEvent, 7);
    expect(mainFrame.postMessage).toHaveBeenCalledWith(CALL_AUDIO_PORT_CHANNEL, 7, [
      mocks.ports[0]!.port2,
    ]);
    const peerPcm = new Uint8Array(CALL_AUDIO_FRAME_BYTES).fill(0x22);
    emitter.emit('event', { type: 'audio', pcm: peerPcm });
    expect(mocks.ports[0]!.port1.posted).toEqual([peerPcm]);
    emitter.emit('event', { type: 'state', call: { state: 'ended' } });
    expect(mocks.ports[0]!.port1.closed).toBe(true);
    expect(emitter.listenerCount('event')).toBe(0);

    // 重新订阅并验证端口收到 close 消息时同样释放监听器。
    mocks.listeners.get(CALL_AUDIO_SUBSCRIBE_CHANNEL)!(mainEvent, 8);
    mocks.ports[1]!.port1.emit('message', { data: 'close' });
    expect(mocks.ports[1]!.port1.closed).toBe(true);
    expect(emitter.listenerCount('event')).toBe(0);

    // 5. 群音频 MessagePort 下行与 ended 自动关闭。
    mocks.listeners.get(GROUP_AUDIO_SUBSCRIBE_CHANNEL)!(mainEvent, 'grp-1', 9);
    expect(mainFrame.postMessage).toHaveBeenCalledWith(GROUP_AUDIO_PORT_CHANNEL, 9, [
      mocks.ports[2]!.port2,
    ]);
    for (const cb of audioHandlers) cb(peerPcm, 555);
    expect(mocks.ports[2]!.port1.posted).toEqual([{ uin: 555, pcm: peerPcm }]);
    for (const cb of stateHandlers) cb({ state: 'ended' });
    expect(mocks.ports[2]!.port1.closed).toBe(true);
    expect(audioHandlers.size).toBe(0);
    expect(stateHandlers.size).toBe(0);
  });
});
