import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { LocationSharePanel } from '@renderer/im-template/template/locationSharePanel';
import { locationShareTargetOf } from '@renderer/lib/conversationIdentity';
import { createTemplateDemoData } from './support/templateDemoData';

const start = vi.hoisted(() => vi.fn());
const stop = vi.hoisted(() => vi.fn());
const report = vi.hoisted(() => vi.fn());
const query = vi.hoisted(() => vi.fn());
vi.mock('@renderer/trpc/client', () => ({
  client: {
    account: {
      locationShareStop: { mutate: stop },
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
  stop.mockResolvedValue({ ok: true });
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
  query.mockResolvedValue({ ok: true, status: 2, members: [] });
  try {
    await act(async () => render(1));
    const begin = host.querySelector<HTMLButtonElement>('.lbs-primary')!;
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
    expect(stop).toHaveBeenCalledTimes(1);
    expect(sendCard).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    query.mockClear();
    start.mockResolvedValueOnce({ ok: true });
    report.mockResolvedValue({ ok: true, interval: 2 });
    query
      .mockResolvedValueOnce({ ok: true, status: 2, members: [] })
      .mockResolvedValue({ ok: true, status: 1, members: [] });
    await act(async () => render(1));
    query.mockClear();
    await act(async () => host.querySelector<HTMLButtonElement>('.lbs-primary')!.click());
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
    expect(stop).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
  }
});

it('主动加入不补卡，推送刷新、限流退避和定时查询各自只发送一次，停止后不再请求', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');
  const root = createRoot(host);
  const onSendCard = vi.fn();
  start.mockResolvedValue({ ok: true });
  stop.mockResolvedValue({ ok: true });
  report.mockResolvedValue({ ok: true, interval: 2 });
  query.mockResolvedValue({
    ok: true,
    status: 1,
    members: [{ uin: 20002, longitude: 116.4, latitude: 39.9, joinedAt: 1, reportedAt: 1 }],
    interval: 5,
  });
  const render = (operation: 1 | 2) =>
    root.render(
      h(LocationSharePanel, {
        scene: 'group',
        peer: 70001,
        selfUin: 10001,
        selfName: '我',
        conversationName: '群',
        onSendCard,
        event: {
          scene: 'group',
          peer: 70001,
          operatorUin: 20002,
          operation,
          timestampMs: Date.now(),
        },
      }),
    );
  const advance = async (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  try {
    await act(async () => render(1));
    expect(start).not.toHaveBeenCalled();
    // idle 打开自动静默探查 1 次，清空计数后再测加入后的查询节奏
    expect(query).toHaveBeenCalledTimes(1);
    query.mockClear();
    const joinBtn = host.querySelector<HTMLButtonElement>('.lbs-primary')!;
    expect(joinBtn.textContent).toContain('加入位置共享');
    await act(async () => joinBtn.click());
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ join: true }));
    expect(onSendCard).not.toHaveBeenCalled();
    await advance(1500);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 1 }));
    query.mockResolvedValueOnce({ ok: false, code: 10102 });
    act(() => render(2));
    await advance(100);
    expect(query).toHaveBeenCalledTimes(2);
    await advance(4900);
    expect(query).toHaveBeenCalledTimes(2);
    await advance(100);
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 0 }));
    expect(report).toHaveBeenCalledTimes(4);
    await act(async () => host.querySelector<HTMLButtonElement>('.lbs-stop')!.click());
    await advance(10000);
    expect(query).toHaveBeenCalledTimes(3);
    expect(report).toHaveBeenCalledTimes(4);
  } finally {
    act(() => root.unmount());
  }
  expect(stop).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledWith(
    expect.objectContaining({ scene: 'group', peer: 70001, selfUin: 10001 }),
  );
});

it('主入口进房遇 10100 自动降级建房并补卡；旧卡片入口遇 10100 提示已结束并切回开始共享；补卡失败显式报错', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');
  const root = createRoot(host);
  const onSendCard = vi.fn().mockRejectedValueOnce(new Error('网络超时'));
  stop.mockResolvedValue({ ok: true });
  report.mockResolvedValue({ ok: true, interval: 2 });
  query.mockResolvedValue({
    ok: true,
    status: 1,
    interval: 5,
    members: [{ uin: 20002, longitude: 116.4, latitude: 39.9, joinedAt: 1, reportedAt: 1 }],
  });

  try {
    // 1) 主入口（entryMode='open'）：探到有房 → 发 join:true 收到 10100 → 自动转 join:false 建房并补卡
    start
      .mockResolvedValueOnce({ ok: false, code: 10100, message: 'room closed' })
      .mockResolvedValueOnce({ ok: true, code: 0, message: '', sendCard: true });
    await act(async () => {
      root.render(
        h(LocationSharePanel, {
          scene: 'c2c',
          peer: 20002,
          selfUin: 10001,
          selfName: '我',
          conversationName: '好友',
          entryMode: 'open',
          onSendCard,
        }),
      );
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.lbs-primary')!.click();
    });
    expect(start).toHaveBeenNthCalledWith(1, expect.objectContaining({ join: true }));
    expect(start).toHaveBeenNthCalledWith(2, expect.objectContaining({ join: false }));
    expect(onSendCard).toHaveBeenCalledTimes(1);
    // 补卡失败不再静默吞掉，共享保持 active 且后续多次上报成功不会把卡片告警擦掉
    expect(host.querySelector('.lbs-panel')?.classList.contains('is-active')).toBe(true);
    expect(host.querySelector('.lbs-card-warning')?.textContent).toContain('通知卡片发送失败');
    expect(host.querySelector('.lbs-card-warning')?.textContent).toContain('网络超时');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });
    expect(report).toHaveBeenCalled();
    expect(host.querySelector('.lbs-card-warning')?.textContent).toContain('通知卡片发送失败');
    act(() => {
      host.querySelector<HTMLButtonElement>('.lbs-card-warning-close')!.click();
    });
    expect(host.querySelector('.lbs-card-warning')).toBeNull();

    // 卸载再挂：2) 旧卡片入口（entryMode='join'）遇 10100 提示已结束，按钮自动切回「开始共享」
    act(() => root.unmount());
  } finally {
    // noop
  }

  const host2 = document.createElement('div');
  const root2 = createRoot(host2);
  start.mockReset();
  start.mockResolvedValueOnce({ ok: false, code: 10100, message: 'room closed' });
  query.mockResolvedValue({
    ok: true,
    status: 1,
    interval: 5,
    members: [{ uin: 20002, longitude: 116.4, latitude: 39.9, joinedAt: 1, reportedAt: 1 }],
  });
  try {
    await act(async () => {
      root2.render(
        h(LocationSharePanel, {
          scene: 'c2c',
          peer: 20002,
          selfUin: 10001,
          selfName: '我',
          conversationName: '好友',
          entryMode: 'join',
        }),
      );
    });
    await act(async () => {
      host2.querySelector<HTMLButtonElement>('.lbs-primary')!.click();
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ join: true }));
    expect(host2.querySelector('.lbs-error')?.textContent).toContain('已结束');
    expect(host2.querySelector<HTMLButtonElement>('.lbs-primary')?.textContent).toContain(
      '开始共享',
    );
  } finally {
    act(() => root2.unmount());
  }
});

it('权威空房探查压过旧缓存事件，且 entryMode=join 停止共享回 idle 后主按钮切回开始共享', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');
  const root = createRoot(host);
  const staleEventTs = Date.now() - 10_000;
  start.mockResolvedValue({ ok: true });
  stop.mockResolvedValue({ ok: true });
  report.mockResolvedValue({ ok: true, interval: 2 });
  query.mockResolvedValue({ ok: true, status: 2, members: [], interval: 5 });

  try {
    await act(async () => {
      root.render(
        h(LocationSharePanel, {
          scene: 'c2c',
          peer: 20002,
          selfUin: 10001,
          selfName: '我',
          conversationName: '好友',
          entryMode: 'join',
          event: {
            scene: 'c2c',
            peer: 20002,
            operatorUin: 20002,
            operation: 1,
            timestampMs: staleEventTs,
          },
        }),
      );
    });
    // 服务端权威探查返回 status=2，旧事件不得把主按钮强行留在「加入位置共享」
    expect(host.querySelector<HTMLButtonElement>('.lbs-primary')?.textContent).toContain(
      '开始共享',
    );
    expect(host.querySelector('.lbs-room-status')?.textContent).toContain(
      '当前暂无进行中的位置共享',
    );

    // 重新发起后再停止共享回到 idle，主按钮仍应为「开始共享」而非因 entryMode='join' 错显加入
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.lbs-primary')!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.lbs-stop')!.click();
    });
    expect(host.querySelector<HTMLButtonElement>('.lbs-primary')?.textContent).toContain(
      '开始共享',
    );
  } finally {
    act(() => root.unmount());
  }
});

it('收到群房间关闭推送 operation=4 时，结束活跃共享并清空 idle 邀请态', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');
  const root = createRoot(host);
  start.mockResolvedValue({ ok: true });
  stop.mockResolvedValue({ ok: true });
  report.mockResolvedValue({ ok: true, interval: 2 });
  query.mockResolvedValue({
    ok: true,
    status: 1,
    interval: 5,
    members: [{ uin: 20002, longitude: 116.4, latitude: 39.9, joinedAt: 1, reportedAt: 1 }],
  });

  const renderPanel = (operation?: 1 | 2 | 3 | 4) =>
    root.render(
      h(LocationSharePanel, {
        scene: 'group',
        peer: 70001,
        selfUin: 10001,
        selfName: '我',
        conversationName: '测试群',
        event: operation
          ? {
              scene: 'group',
              peer: 70001,
              operatorUin: operation === 4 ? 0 : 20002,
              operation,
              timestampMs: Date.now() + 1000,
            }
          : undefined,
      }),
    );

  try {
    await act(async () => renderPanel(1));
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.lbs-primary')!.click();
    });
    expect(host.querySelector('.lbs-panel')?.classList.contains('is-active')).toBe(true);

    // 收到 operation=4 关房推送：自动退出活跃态并回到可重新发起的空房 idle 态
    await act(async () => renderPanel(4));
    expect(host.querySelector('.lbs-panel')?.classList.contains('is-active')).toBe(false);
    expect(host.querySelector('.lbs-room-status')?.textContent).toContain(
      '当前暂无进行中的位置共享',
    );
    expect(host.querySelector<HTMLButtonElement>('.lbs-primary')?.textContent).toContain(
      '开始共享',
    );
  } finally {
    act(() => root.unmount());
  }
});
