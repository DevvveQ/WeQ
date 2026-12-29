import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { LocationSharePanel } from '@renderer/im-template/template/locationSharePanel';
import { locationShareTargetOf } from '@renderer/lib/conversationIdentity';
import { createTemplateDemoData } from './support/templateDemoData';

const start = vi.hoisted(() => vi.fn());
const report = vi.hoisted(() => vi.fn());
const query = vi.hoisted(() => vi.fn());
vi.mock('@renderer/trpc/client', () => ({
  client: {
    account: {
      locationShareStart: { mutate: start },
      locationShareReport: { mutate: report },
      locationShareQuery: { query },
    },
  },
}));
vi.mock('@renderer/im-template/template/locationShareMap', () => ({
  LocationShareMap: () => null,
}));
vi.mock('@renderer/im-template/template/locationShareJoystick', () => ({
  LocationShareJoystick: () => null,
}));

afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('房间等待期间目标变成临时会话，迟到成功不能发卡或启动心跳', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');
  const root = createRoot(host);
  const sendCard = vi.fn();
  const source = createTemplateDemoData().conversations.find((row) => row.type === 'direct')!;
  const direct = {
    ...source,
    chatType: 1,
    otherUser: { ...source.otherUser, identityValue: '20002' },
  };
  const render = (chatType: number) => {
    const target = locationShareTargetOf({ ...direct, chatType, tempSourceGroupCode: '70001' });
    root.render(
      target
        ? h(LocationSharePanel, {
            ...target,
            selfUin: 10001,
            expectedAccountConfigId: 'fixture',
            selfName: '我',
            conversationName: '好友',
            disabled: false,
            onSendCard: sendCard,
            onClose: vi.fn(),
          })
        : null,
    );
  };
  let finish!: () => void;
  start.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ok: true });
      }),
  );
  try {
    act(() => render(1));
    const begin = host.querySelector<HTMLButtonElement>('button[title="开始共享"]')!;
    act(() => {
      begin.click();
      begin.click();
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        scene: 'c2c',
        peer: 20002,
        selfUin: 10001,
        expectedAccountConfigId: 'fixture',
      }),
    );
    act(() => render(100));
    await act(async () => {
      finish();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(sendCard).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    start.mockResolvedValueOnce({ ok: true });
    report.mockResolvedValue({ ok: true, interval: 2 });
    query.mockResolvedValue({ status: 1, members: [] });
    act(() => render(1));
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[title="开始共享"]')!.click(),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(sendCard).toHaveBeenCalledTimes(1);
    for (const fn of [report, query]) {
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn).toHaveBeenCalledWith(
        expect.objectContaining({
          scene: 'c2c',
          peer: 20002,
          selfUin: 10001,
          expectedAccountConfigId: 'fixture',
        }),
      );
    }
    act(() => render(100));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(report).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
  }
});
