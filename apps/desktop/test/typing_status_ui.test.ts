import { act, createElement, createRef, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TypingStatus } from '../src/renderer/src/components/qq-actions/ChatActions';
import { VoiceTypingStatus } from '../src/renderer/src/components/qq-actions/VoiceTypingStatus';
import type { TypingStatusSettings } from '@weq/service';

const session = vi.hoisted(() => ({
  available: true,
  busy: false,
  binding: { expectedAccountUin: '10000', expectedAccountConfigId: 'test' },
  result: null,
  run: vi.fn(),
  send: vi.fn(),
  preferences: { mode: 'off', allowed: [] } as TypingStatusSettings,
  error: false,
  listeners: new Set<() => void>(),
}));
vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => session,
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: { account: { qqActions: { inputStatus: { mutate: session.send } } } },
  trpc: {
    bootstrap: {
      getTypingStatusSettings: {
        useQuery: () => ({
          data: useSyncExternalStore(
            (listener) => {
              session.listeners.add(listener);
              return () => {
                session.listeners.delete(listener);
              };
            },
            () => session.preferences,
          ),
          isError: session.error,
        }),
      },
      setTypingStatusMode: { useMutation: () => ({ isLoading: false }) },
      setTypingStatusAllowed: { useMutation: () => ({ isLoading: false }) },
    },
    useUtils: () => ({
      bootstrap: {
        getTypingStatusSettings: {
          cancel: async () => {},
          setData: (_input: undefined, next: TypingStatusSettings) => {
            session.preferences = next;
            for (const listener of session.listeners) listener();
          },
        },
        getSettings: { invalidate: async () => {} },
      },
    }),
  },
}));

afterEach(() => {
  session.available = true;
  session.busy = false;
  session.binding = { expectedAccountUin: '10000', expectedAccountConfigId: 'test' };
  session.error = false;
  session.run.mockReset();
  session.send.mockReset();
  session.preferences = { mode: 'off', allowed: [] };
  session.listeners.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('私聊正在输入状态广播', () => {
  it('开启全部后：输入框不再有开关按钮，仍有输入时按十秒节流广播', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(100_000);
    session.preferences = { mode: 'all', allowed: [] };
    session.run.mockImplementation(
      async (task: (binding: typeof session.binding) => Promise<unknown>) => task(session.binding),
    );
    session.send.mockResolvedValue({ ok: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    const editors = [createRef<HTMLDivElement>(), createRef<HTMLDivElement>()];
    for (const ref of editors) ref.current = document.createElement('div');
    const input = (index = 0) =>
      act(async () => {
        editors[index]!.current!.textContent = `正文 ${index}`;
        editors[index]!.current!.dispatchEvent(new Event('input'));
      });
    const render = (uid = 'u_one') =>
      act(async () => root.render(createElement(TypingStatus, { uid, editors })));
    try {
      await render();
      expect(host.querySelector('button')).toBeNull();
      await input();
      await input(1);
      expect(session.send).toHaveBeenCalledTimes(1);
      expect(session.send).toHaveBeenCalledWith({ ...session.binding, uid: 'u_one', eventType: 1 });
      expect(session.run.mock.calls[0]?.slice(1)).toEqual([
        undefined,
        { refreshCaches: false, feedback: 'silent' },
      ]);
      vi.setSystemTime(109_999);
      await input();
      expect(session.send).toHaveBeenCalledTimes(1);
      vi.setSystemTime(110_000);
      await input(1);
      expect(session.send).toHaveBeenCalledTimes(2);
      vi.setSystemTime(120_000);
      session.busy = true;
      await input();
      session.busy = false;
      session.available = false;
      await input();
      expect(session.send).toHaveBeenCalledTimes(2);
      session.available = true;
      await input();
      expect(session.send).toHaveBeenCalledTimes(3);
      act(() => root.unmount());
      await input();
      expect(session.send).toHaveBeenCalledTimes(3);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('清空已广播的输入立即发送停止，重复空输入不重复发送；忙时等当前操作完成', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    session.preferences = { mode: 'all', allowed: [] };
    session.run.mockImplementation(
      async (task: (binding: typeof session.binding) => Promise<unknown>) => task(session.binding),
    );
    const host = document.createElement('div');
    const root = createRoot(host);
    const editors = [createRef<HTMLDivElement>()];
    editors[0]!.current = document.createElement('div');
    const editor = editors[0]!.current!;
    const input = (text: string) =>
      act(async () => {
        editor.textContent = text;
        editor.dispatchEvent(new Event('input'));
      });
    const render = () =>
      act(async () => root.render(createElement(TypingStatus, { uid: 'u_one', editors })));
    try {
      await render();
      await input('');
      expect(session.send).not.toHaveBeenCalled();
      await input('正文');
      await input('');
      await input('');
      expect(session.send.mock.calls.map(([args]) => args.eventType)).toEqual([1, 2]);
      await input('再次输入');
      expect(session.send.mock.calls.map(([args]) => args.eventType)).toEqual([1, 2, 1]);
      session.busy = true;
      await render();
      await input('');
      expect(session.send).toHaveBeenCalledTimes(3);
      session.busy = false;
      await render();
      expect(session.send.mock.calls.map(([args]) => args.eventType)).toEqual([1, 2, 1, 2]);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('默认关闭不广播，切到永久全选后开始广播', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const editors = [createRef<HTMLDivElement>()];
    editors[0]!.current = document.createElement('div');
    const input = () =>
      act(async () => {
        editors[0]!.current!.textContent = '正文';
        editors[0]!.current!.dispatchEvent(new Event('input'));
      });
    try {
      session.run.mockImplementation(
        async (task: (binding: typeof session.binding) => Promise<unknown>) =>
          task(session.binding),
      );
      await act(async () => root.render(createElement(TypingStatus, { uid: 'u_one', editors })));
      await input();
      expect(session.send).not.toHaveBeenCalled();
      session.preferences = { mode: 'all', allowed: [] };
      await act(async () => root.render(createElement(TypingStatus, { uid: 'u_one', editors })));
      await input();
      expect(session.send).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('按会话勾选只发送命中的会话，且按账号与数据源隔离', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const editors = [createRef<HTMLDivElement>()];
    editors[0]!.current = document.createElement('div');
    const input = () =>
      act(async () => {
        editors[0]!.current!.textContent = '正文';
        editors[0]!.current!.dispatchEvent(new Event('input'));
      });
    try {
      session.run.mockImplementation(
        async (task: (binding: typeof session.binding) => Promise<unknown>) =>
          task(session.binding),
      );
      session.preferences = {
        mode: 'selected',
        allowed: [
          {
            accountUin: '10000',
            accountConfigId: 'test',
            uid: 'u_allowed',
            name: '已开启发送的会话',
          },
        ],
      };
      await act(async () =>
        root.render(createElement(TypingStatus, { uid: 'u_allowed', editors })),
      );
      await input();
      expect(session.send).toHaveBeenCalledTimes(1);
      await act(async () => root.render(createElement(TypingStatus, { uid: 'u_other', editors })));
      await input();
      expect(session.send).toHaveBeenCalledTimes(1);
      // 另一数据源的同名 uid 不在允许名单内。
      session.binding = { ...session.binding, expectedAccountConfigId: 'other-source' };
      await act(async () =>
        root.render(createElement(TypingStatus, { uid: 'u_allowed', editors })),
      );
      await input();
      expect(session.send).toHaveBeenCalledTimes(1);
      session.binding = { ...session.binding, expectedAccountConfigId: 'test' };
      await act(async () =>
        root.render(createElement(TypingStatus, { uid: 'u_allowed', editors })),
      );
      await input();
      expect(session.send).toHaveBeenCalledTimes(2);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('读取失败时不广播，恢复后按当前设置继续', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const editors = [createRef<HTMLDivElement>()];
    editors[0]!.current = document.createElement('div');
    try {
      session.run.mockImplementation(
        async (task: (binding: typeof session.binding) => Promise<unknown>) =>
          task(session.binding),
      );
      session.preferences = { mode: 'all', allowed: [] };
      session.error = true;
      await act(async () => root.render(createElement(TypingStatus, { uid: 'u_one', editors })));
      await act(async () => {
        editors[0]!.current!.textContent = '正文';
        editors[0]!.current!.dispatchEvent(new Event('input'));
      });
      expect(session.send).not.toHaveBeenCalled();
      session.error = false;
      await act(async () => root.render(createElement(TypingStatus, { uid: 'u_one', editors })));
      await act(async () => {
        editors[0]!.current!.textContent = '正文';
        editors[0]!.current!.dispatchEvent(new Event('input'));
      });
      expect(session.send).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

it('语音输入仅在实际录音满一秒后广播，暂停发送停止且不重复', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  session.preferences = { mode: 'all', allowed: [] };
  session.run.mockImplementation(
    async (task: (binding: typeof session.binding) => Promise<unknown>) => task(session.binding),
  );
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (recording: boolean) =>
    act(async () => root.render(createElement(VoiceTypingStatus, { uid: 'u_peer', recording })));
  const advance = (ms: number) =>
    act(async () => {
      vi.advanceTimersByTime(ms);
    });
  try {
    await render(false);
    await advance(1500);
    expect(session.send).not.toHaveBeenCalled();
    await render(true);
    await advance(999);
    expect(session.send).not.toHaveBeenCalled();
    await advance(1);
    expect(session.send.mock.calls.map(([args]) => args.eventType)).toEqual([3]);
    await advance(5000);
    expect(session.send).toHaveBeenCalledOnce();
    await render(false);
    expect(session.send.mock.calls.map(([args]) => args.eventType)).toEqual([3, 2]);
    await render(true);
    await advance(400);
    await render(false);
    await advance(1000);
    expect(session.send).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('语音输入遵循同一发送范围，忙时等待；录音结束前未发送的不再补发', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  session.preferences = {
    mode: 'selected',
    allowed: [{ accountUin: '10000', accountConfigId: 'test', uid: 'u_peer', name: '好友' }],
  };
  session.run.mockImplementation(
    async (task: (binding: typeof session.binding) => Promise<unknown>) => task(session.binding),
  );
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (uid: string, recording: boolean) =>
    act(async () => root.render(createElement(VoiceTypingStatus, { uid, recording })));
  const advance = (ms: number) =>
    act(async () => {
      vi.advanceTimersByTime(ms);
    });
  try {
    await render('u_other', true);
    await advance(1000);
    expect(session.send).not.toHaveBeenCalled();
    session.busy = true;
    await render('u_peer', true);
    await advance(1000);
    expect(session.send).not.toHaveBeenCalled();
    session.busy = false;
    await render('u_peer', true);
    expect(session.send.mock.calls.map(([args]) => args.eventType)).toEqual([3]);
    session.busy = true;
    await render('u_peer', true);
    await render('u_peer', false);
    expect(session.send).toHaveBeenCalledOnce();
    session.busy = false;
    await render('u_peer', false);
    expect(session.send.mock.calls.map(([args]) => args.eventType)).toEqual([3, 2]);
    session.busy = true;
    await render('u_peer', true);
    await advance(1000);
    await render('u_peer', false);
    session.busy = false;
    await render('u_peer', false);
    expect(session.send).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
