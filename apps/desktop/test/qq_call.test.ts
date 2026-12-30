import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Window as HappyWindow } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QqCall } from '../src/renderer/src/components/QqCall';
import { resolveCallActionMedia } from '../src/renderer/src/components/QqCall.shared';
import { CallActionContext, ForwardCarrierContext } from '../src/renderer/src/state/messageContext';

const mocks = vi.hoisted(() => ({
  recording: null as null | { id: string; durationSec: number },
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    call: {
      recordingForMessage: {
        useQuery: () => ({ data: mocks.recording }),
      },
    },
  },
}));

const cleanups: Array<() => void> = [];

function mount(node: ReturnType<typeof h>) {
  const win = new HappyWindow();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevAudio = globalThis.Audio;
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: win.document, configurable: true });
  Object.defineProperty(globalThis, 'Audio', {
    value: class FakeAudio {
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      play = vi.fn(async () => {});
      pause = vi.fn();
    },
    configurable: true,
  });

  const host = win.document.createElement('div');
  win.document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(node);
  });

  cleanups.push(() => {
    act(() => {
      root.unmount();
    });
    win.close();
    Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true });
    Object.defineProperty(globalThis, 'Audio', { value: prevAudio, configurable: true });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  });

  return host;
}

afterEach(() => {
  mocks.recording = null;
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe('resolveCallActionMedia', () => {
  it('按 callMethod 识别语音与视频通话并排除不支持的类型', () => {
    expect(resolveCallActionMedia(1, 8)).toBe('audio');
    expect(resolveCallActionMedia(1, 10)).toBe('audio');
    expect(resolveCallActionMedia(1, 7)).toBe('audio');
    expect(resolveCallActionMedia(1, 1)).toBe('audio');

    expect(resolveCallActionMedia(2, 3)).toBe('video');
    expect(resolveCallActionMedia(2, 2)).toBe('video');
    expect(resolveCallActionMedia(2, 26)).toBe('video');

    expect(resolveCallActionMedia(3, 19)).toBeNull();
    expect(resolveCallActionMedia(5, 34)).toBeNull();
    expect(resolveCallActionMedia(0, 16)).toBeNull();
    expect(resolveCallActionMedia(0, 25)).toBeNull();
    expect(resolveCallActionMedia(1, 27)).toBeNull();
    expect(resolveCallActionMedia(0, 29)).toBeNull();
  });

  it('缺少 callMethod 时按历史 subType 兜底', () => {
    expect(resolveCallActionMedia(undefined, 8)).toBe('audio');
    expect(resolveCallActionMedia(null, 8)).toBe('audio');
    expect(resolveCallActionMedia(undefined, 3)).toBe('video');
    expect(resolveCallActionMedia(undefined, 34)).toBeNull();
  });
});

describe('QqCall 点击拨打', () => {
  it('在主聊天时间线点击未接听语音与视频气泡会发起对应通话', async () => {
    const startCall = vi.fn();
    const host = mount(
      h(
        CallActionContext.Provider,
        { value: startCall },
        h(
          'div',
          null,
          h(QqCall, {
            callMethod: 1,
            subType: 8,
            callSummary: ['未接听，点击回拨'],
            conv: { kind: 'c2c', conv: 'u_peer' },
          }),
          h(QqCall, {
            callMethod: 2,
            subType: 3,
            callSummary: ['未接听，点击回拨'],
            conv: { kind: 'c2c', conv: 'u_peer' },
          }),
        ),
      ),
    );

    const triggers = host.querySelectorAll<HTMLButtonElement>('.weq-call-msg-trigger');
    expect(triggers).toHaveLength(2);

    await act(async () => {
      triggers[0]!.click();
      await Promise.resolve();
    });
    await act(async () => {
      triggers[1]!.click();
      await Promise.resolve();
    });

    expect(startCall).toHaveBeenNthCalledWith(1, 'audio');
    expect(startCall).toHaveBeenNthCalledWith(2, 'video');
  });

  it('发起中的异步通话忽略重复点击并在完成后恢复', async () => {
    let release!: () => void;
    const startCall = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const host = mount(
      h(
        CallActionContext.Provider,
        { value: startCall },
        h(QqCall, {
          callMethod: 1,
          subType: 10,
          callSummary: ['已取消，点击重拨'],
        }),
      ),
    );

    const trigger = host.querySelector<HTMLButtonElement>('.weq-call-msg-trigger')!;
    act(() => {
      trigger.click();
    });
    expect(trigger.disabled).toBe(true);
    act(() => {
      trigger.click();
    });
    expect(startCall).toHaveBeenCalledTimes(1);

    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(trigger.disabled).toBe(false);
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });
    expect(startCall).toHaveBeenCalledTimes(2);
  });

  it('点录音播放按钮不会误触发拨打，点摘要仍可回拨', async () => {
    mocks.recording = { id: 'rec-1', durationSec: 12 };
    const startCall = vi.fn();
    const host = mount(
      h(
        CallActionContext.Provider,
        { value: startCall },
        h(QqCall, {
          callMethod: 1,
          subType: 7,
          callSummary: ['通话时长 00:12'],
          sendTimeMs: 1_700_000_000_000,
          msgId: 'm1',
          conv: { kind: 'c2c', conv: 'u_peer' },
        }),
      ),
    );

    const playBtn = host.querySelector<HTMLButtonElement>('.weq-call-msg-recording-play')!;
    const trigger = host.querySelector<HTMLButtonElement>('.weq-call-msg-trigger')!;
    expect(trigger.contains(playBtn)).toBe(false);

    await act(async () => {
      playBtn.click();
      await Promise.resolve();
    });
    expect(startCall).not.toHaveBeenCalled();

    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });
    expect(startCall).toHaveBeenCalledWith('audio');
  });

  it('无上下文、合并转发内或屏幕共享类型保持纯展示不渲染拨打按钮', () => {
    const startCall = vi.fn();
    const host = mount(
      h(
        'div',
        null,
        h(QqCall, {
          callMethod: 1,
          subType: 8,
          callSummary: ['未接听，点击回拨'],
        }),
        h(
          CallActionContext.Provider,
          { value: startCall },
          h(
            ForwardCarrierContext.Provider,
            { value: { msgId: 'carrier-1', kind: 'c2c' } },
            h(QqCall, {
              callMethod: 1,
              subType: 8,
              callSummary: ['未接听，点击回拨'],
            }),
          ),
          h(QqCall, {
            callMethod: 3,
            subType: 19,
            callSummary: ['通话时长 01:00'],
          }),
        ),
      ),
    );

    expect(host.querySelectorAll('.weq-call-msg-trigger')).toHaveLength(0);
    expect(startCall).not.toHaveBeenCalled();
  });
});
