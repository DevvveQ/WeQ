// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RING_GAIN,
  DEFAULT_RING_INTERVAL_MS,
  startCallRingtone,
} from '../src/renderer/src/lib/callRingtone';

interface FakeAudioParam {
  value: number;
  setValueAtTime: ReturnType<typeof vi.fn>;
  linearRampToValueAtTime: ReturnType<typeof vi.fn>;
  exponentialRampToValueAtTime: ReturnType<typeof vi.fn>;
  cancelScheduledValues: ReturnType<typeof vi.fn>;
}

function createFakeParam(): FakeAudioParam {
  const param: FakeAudioParam = {
    value: 0,
    setValueAtTime: vi.fn((value: number) => {
      param.value = value;
      return param;
    }),
    linearRampToValueAtTime: vi.fn((value: number) => {
      param.value = value;
      return param;
    }),
    exponentialRampToValueAtTime: vi.fn((value: number) => {
      param.value = value;
      return param;
    }),
    cancelScheduledValues: vi.fn(() => param),
  };
  return param;
}

function createFakeAudioContext(initialState: AudioContextState = 'running') {
  const oscillators: Array<{
    type: OscillatorType;
    frequency: FakeAudioParam;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    onended: (() => void) | null;
  }> = [];
  const gains: Array<{
    gain: FakeAudioParam;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  const filters: Array<{
    type: BiquadFilterType;
    frequency: FakeAudioParam;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];

  const ctx = {
    state: initialState as AudioContextState,
    currentTime: 10,
    destination: { kind: 'destination' },
    resume: vi.fn(async () => {
      ctx.state = 'running';
    }),
    close: vi.fn(async () => {
      ctx.state = 'closed';
    }),
    createOscillator: vi.fn(() => {
      const osc = {
        type: 'sine' as OscillatorType,
        frequency: createFakeParam(),
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null as (() => void) | null,
      };
      oscillators.push(osc);
      return osc;
    }),
    createGain: vi.fn(() => {
      const node = {
        gain: createFakeParam(),
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      gains.push(node);
      return node;
    }),
    createBiquadFilter: vi.fn(() => {
      const filter = {
        type: 'lowpass' as BiquadFilterType,
        frequency: createFakeParam(),
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      filters.push(filter);
      return filter;
    }),
  };

  const Ctor = vi.fn(function AudioContextMock() {
    return ctx;
  }) as unknown as typeof AudioContext;

  return { Ctor, ctx, oscillators, gains, filters };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('startCallRingtone', () => {
  it('立即播放双音风铃和声并按节奏循环调度', () => {
    vi.useFakeTimers();
    const { Ctor, ctx, oscillators, gains, filters } = createFakeAudioContext();

    const handle = startCallRingtone({ AudioContextCtor: Ctor });
    expect(handle.active).toBe(true);
    expect(filters).toHaveLength(1);
    expect(filters[0]!.type).toBe('lowpass');
    // 主增益柔和不刺耳
    expect(gains[0]!.gain.setValueAtTime).toHaveBeenCalledWith(DEFAULT_RING_GAIN, ctx.currentTime);
    // 首轮两音 × (正弦基频 + 三角泛音) = 4 个振荡器
    expect(oscillators).toHaveLength(4);
    expect(oscillators.map((osc) => osc.type)).toEqual(['sine', 'triangle', 'sine', 'triangle']);

    // 每个音符都有防咔嗒的柔顺起音与释音包络
    for (const env of gains.slice(1)) {
      expect(env.gain.setValueAtTime).toHaveBeenCalledWith(0.0001, expect.any(Number));
      expect(env.gain.linearRampToValueAtTime).toHaveBeenCalledOnce();
      expect(env.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(
        0.0001,
        expect.any(Number),
      );
    }

    // 自然停顿期间不重复触发，到达间隔后触发第二轮
    vi.advanceTimersByTime(DEFAULT_RING_INTERVAL_MS - 100);
    expect(oscillators).toHaveLength(4);
    ctx.currentTime += DEFAULT_RING_INTERVAL_MS / 1000;
    vi.advanceTimersByTime(100);
    expect(oscillators).toHaveLength(8);

    handle.stop();
  });

  it('stop() 清理定时器、停止并断开所有节点、关闭 AudioContext 且幂等', () => {
    vi.useFakeTimers();
    const { Ctor, ctx, oscillators, gains, filters } = createFakeAudioContext();

    const handle = startCallRingtone({ AudioContextCtor: Ctor });
    // 模拟第一枚振荡器自然播放完毕并自动断开
    oscillators[0]!.onended?.();
    expect(oscillators[0]!.disconnect).toHaveBeenCalledOnce();

    handle.stop();
    expect(handle.active).toBe(false);
    expect(ctx.close).toHaveBeenCalledOnce();
    expect(filters[0]!.disconnect).toHaveBeenCalled();
    expect(gains[0]!.disconnect).toHaveBeenCalled();
    // 仍在播的振荡器全部被 stop 并断开
    for (const osc of oscillators.slice(1)) {
      expect(osc.stop).toHaveBeenCalled();
      expect(osc.disconnect).toHaveBeenCalled();
    }

    // 停止后推进时间不再调度新音符，重复 stop 不再关闭
    const countAfterStop = oscillators.length;
    vi.advanceTimersByTime(DEFAULT_RING_INTERVAL_MS * 3);
    expect(oscillators).toHaveLength(countAfterStop);
    handle.stop();
    expect(ctx.close).toHaveBeenCalledOnce();
  });

  it('处于 suspended 状态时尝试 resume，被策略拦截时安全静默', async () => {
    vi.useFakeTimers();
    const { Ctor, ctx } = createFakeAudioContext('suspended');
    ctx.resume.mockRejectedValueOnce(new Error('NotAllowedError'));

    const handle = startCallRingtone({ AudioContextCtor: Ctor });
    expect(ctx.resume).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(handle.active).toBe(true);
    handle.stop();
  });

  it('无 Web Audio 环境或构造失败时返回安全的无操作句柄', () => {
    vi.stubGlobal('AudioContext', undefined);
    vi.stubGlobal('webkitAudioContext', undefined);

    const missing = startCallRingtone();
    expect(missing.active).toBe(false);
    expect(() => missing.stop()).not.toThrow();

    const throwingCtor = vi.fn(function ThrowingAudioContext() {
      throw new Error('audio blocked');
    }) as unknown as typeof AudioContext;
    const failed = startCallRingtone({ AudioContextCtor: throwingCtor });
    expect(failed.active).toBe(false);
    expect(() => failed.stop()).not.toThrow();
  });
});
