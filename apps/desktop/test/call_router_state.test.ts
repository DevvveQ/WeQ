// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActiveCallInfo } from '../src/main/call';

const registryMocks = vi.hoisted(() => ({
  manager: null as (EventEmitter & { current: () => ActiveCallInfo | null }) | null,
}));

vi.mock('../src/main/call_registry', () => ({
  callManagerFor: vi.fn(),
  findCallManager: () => registryMocks.manager,
  withCallStart: async <T>(fn: () => Promise<T>) => fn(),
}));

import { callRouter } from '../src/main/ipc/routers/call';

const sampleCall: ActiveCallInfo = {
  state: 'connected',
  roomId: 'room-1',
  peerUin: '10001',
  peerUid: 'u_10001',
  peerName: '合成好友',
  peerAvatar: '',
  backgroundUrl: '',
  backgroundVideoUrl: '',
  startedAt: 1,
  connectedAt: 2,
  endReason: null,
  lastError: null,
  sentFrames: 10,
  receivedFrames: 12,
  durationSec: 5,
  videoSending: false,
  videoReceiving: false,
  receivedVideoFrames: 0,
  videoInfo: null,
  videoSource: 'camera',
  videoProfile: null,
  recording: null,
};

afterEach(() => {
  registryMocks.manager = null;
});

describe('callRouter.onCallState', () => {
  it('没有活动通话管理器时立即推送 null 并结束，不静默挂起', async () => {
    const caller = callRouter.createCaller({});
    const sub = await caller.onCallState();
    const values: Array<ActiveCallInfo | null> = [];
    let completed = false;
    await new Promise<void>((resolve) => {
      sub.subscribe({
        next: (value) => values.push(value),
        complete: () => {
          completed = true;
          resolve();
        },
      });
    });
    expect(values).toEqual([null]);
    expect(completed).toBe(true);
  });

  it('订阅时立即补发当前快照，并继续推送后续状态与已清理空态', async () => {
    const emitter = new EventEmitter() as EventEmitter & { current: () => ActiveCallInfo | null };
    let current: ActiveCallInfo | null = sampleCall;
    emitter.current = () => current;
    registryMocks.manager = emitter;

    const caller = callRouter.createCaller({});
    const sub1 = await caller.onCallState();
    const values1: Array<ActiveCallInfo | null> = [];
    const handle1 = sub1.subscribe({ next: (value) => values1.push(value) });
    await vi.waitFor(() => expect(values1).toHaveLength(1));
    expect(values1[0]).toEqual(sampleCall);

    const ended: ActiveCallInfo = { ...sampleCall, state: 'ended', endReason: 'hangup' };
    emitter.emit('event', { type: 'state', call: ended });
    expect(values1[1]).toEqual(ended);
    handle1.unsubscribe();

    // 模拟挂断清理后 WebSocket 重连重新订阅：必须立刻收到 null。
    current = null;
    const sub2 = await caller.onCallState();
    const values2: Array<ActiveCallInfo | null> = [];
    const handle2 = sub2.subscribe({ next: (value) => values2.push(value) });
    await vi.waitFor(() => expect(values2).toEqual([null]));
    handle2.unsubscribe();
  });
});
