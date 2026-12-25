import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SetEmojiItem } from '@weq/codec';
import { SetEmojiReactions } from '../src/renderer/src/components/SetEmojiReactions';
import {
  inferReactionEmojiType,
  resolveDisplayReactions,
} from '../src/renderer/src/components/SetEmojiReactions.shared';
import { useReactionFeedback } from '../src/renderer/src/hooks/useReactionFeedback';

const likersMock = vi.hoisted(() => ({
  query: vi.fn(() => ({
    data: { pages: [{ items: [] }] },
    hasNextPage: false,
    isLoading: false,
    isError: false,
    isFetching: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
  })),
}));

vi.mock('../src/renderer/src/components/Toast.shared', () => ({
  useToast: { getState: () => ({ push: vi.fn() }) },
  useToastApi: () => ({ push: vi.fn() }),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    account: {
      getSelfProfile: { useQuery: () => ({ data: { uin: '10001' } }) },
      messageReactionUsers: { useInfiniteQuery: likersMock.query },
    },
  },
}));
vi.mock('../src/renderer/src/hooks/useAvatarUrl', () => ({ useAvatarUrl: () => null }));

const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  for (const el of document.querySelectorAll('.reaction-likers')) el.remove();
});

describe('贴表情闪烁修复回归测试 (#41)', () => {
  it('a) 新贴 Unicode 表情在 pending 态即带上 emojiType=2，直接渲染真实字形不闪 Smile 占位', () => {
    expect(inferReactionEmojiType('76')).toBe(1);
    expect(inferReactionEmojiType('12349')).toBe(2);
    expect(inferReactionEmojiType('128522')).toBe(2);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    // 12349 (〽) 不在硬编码 68 项表内且非 Extended_Pictographic，必须靠 emojiType=2 渲染真实字符。
    act(() =>
      root.render(
        h(SetEmojiReactions, {
          list: [],
          groupId: '10001',
          sequence: 42,
          interaction: {
            onChange: vi.fn(),
            busy: true,
            pending: { code: '12349', isSet: true, snapshot: [] },
          },
        }),
      ),
    );

    const glyph = host.querySelector('.face-emoji-unicode');
    expect(glyph?.textContent).toBe('〽');
    expect(host.querySelector('.face-emoji-fallback')).toBeNull();
  });

  it('b) 仅目标表情进入 disabled/busy，同消息其余表情保持可交互与可悬停', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    const list: SetEmojiItem[] = [
      { emojiId: '14', emojiType: 1, setNum: 3, isSelfSet: true },
      { emojiId: '76', emojiType: 1, setNum: 2, isSelfSet: false },
    ];
    const onChange = vi.fn();
    act(() =>
      root.render(
        h(SetEmojiReactions, {
          list,
          groupId: '10001',
          sequence: 42,
          interaction: {
            onChange,
            busy: true,
            pending: { code: '76', emojiType: 1, isSet: true, snapshot: list },
          },
        }),
      ),
    );

    const btn14 = host.querySelector<HTMLButtonElement>('[data-weq-reaction-code="14"]')!;
    const btn76 = host.querySelector<HTMLButtonElement>('[data-weq-reaction-code="76"]')!;
    expect(btn76.disabled).toBe(true);
    expect(btn76.getAttribute('aria-busy')).toBe('true');
    expect(btn14.disabled).toBe(false);
    expect(btn14.getAttribute('aria-busy')).toBeNull();
  });

  it('c) 确认瞬间同帧退出 pending 且读回推进后遇短暂空表不回弹旧计数或旧顺序', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    const before: SetEmojiItem[] = [
      { emojiId: '14', emojiType: 1, setNum: 2, isSelfSet: true },
      { emojiId: '76', emojiType: 1, setNum: 2, isSelfSet: false },
    ];

    let feedback!: ReturnType<typeof useReactionFeedback>;
    const observedSnapshots: Array<{ pending: boolean; codes: string[]; count76: string }> = [];

    function Probe({ list }: { list: SetEmojiItem[] }) {
      feedback = useReactionFeedback('acc:grp', [{ id: 'm1', setEmojiList: list }]);
      const items = resolveDisplayReactions(list, feedback.pending ?? undefined);
      observedSnapshots.push({
        pending: Boolean(feedback.pending),
        codes: items.map((item) => item.emojiId),
        count76: String(items.find((item) => item.emojiId === '76')?.setNum ?? 0),
      });
      return h(SetEmojiReactions, {
        list,
        groupId: '10001',
        sequence: 42,
        interaction: {
          onChange: vi.fn(),
          busy: Boolean(feedback.pending),
          pending: feedback.pending ?? undefined,
        },
      });
    }

    const render = (list: SetEmojiItem[]) => act(() => root.render(h(Probe, { list })));
    render(before);

    const confirmed = vi.fn();
    let task!: ReturnType<typeof feedback.begin>;
    act(() => {
      task = feedback.begin('m1', '76', true, before, confirmed, 1);
    });

    // 读回先于回执抵达，且服务端重排了顺序（76 在前）
    const updated: SetEmojiItem[] = [
      { emojiId: '76', emojiType: 1, setNum: 3, isSelfSet: true },
      { emojiId: '14', emojiType: 1, setNum: 2, isSelfSet: true },
    ];
    render(updated);
    expect(observedSnapshots.at(-1)).toEqual({
      pending: true,
      codes: ['76', '14'],
      count76: '3',
    });

    // 回执到达前若偶发读回空列表，应保持已观察到的 3，绝不闪回旧快照的 2
    render([]);
    expect(observedSnapshots.at(-1)).toEqual({
      pending: true,
      codes: ['76', '14'],
      count76: '3',
    });

    // 再次读回非空并收到回执：当帧即清除 pending，不出现确认后仍挂 spinner 的中间帧
    render(updated);
    observedSnapshots.length = 0;
    act(() => task.acknowledge());
    expect(observedSnapshots[0]).toEqual({
      pending: false,
      codes: ['76', '14'],
      count76: '3',
    });
    expect(confirmed).toHaveBeenCalledWith(updated[0]);
  });

  it('c2) 非空读回不再复活已被他人撤回的无关旧表情', () => {
    const snapshot: SetEmojiItem[] = [
      { emojiId: '14', emojiType: 1, setNum: 1, isSelfSet: false },
      { emojiId: '76', emojiType: 1, setNum: 2, isSelfSet: false },
    ];
    const current: SetEmojiItem[] = [{ emojiId: '76', emojiType: 1, setNum: 3, isSelfSet: true }];
    const items = resolveDisplayReactions(current, {
      code: '76',
      emojiType: 1,
      isSet: true,
      snapshot,
    });
    expect(items.map((item) => item.emojiId)).toEqual(['76']);
  });

  it('d) 切换不同表情时重新挂载 ReactionLikersPanel 且清理旧残影，不重叠跳闪', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    // 预设一个遗留的退场残影节点，验证新面板挂载时自动清理
    const ghost = document.createElement('div');
    ghost.className = 'reaction-likers weq-surface-exiting';
    document.body.append(ghost);

    const list: SetEmojiItem[] = [
      { emojiId: '14', emojiType: 1, setNum: 2, isSelfSet: false },
      { emojiId: '76', emojiType: 1, setNum: 5, isSelfSet: true },
    ];

    act(() =>
      root.render(
        h(SetEmojiReactions, {
          list,
          groupId: '10001',
          sequence: 42,
          interaction: { onChange: vi.fn() },
        }),
      ),
    );

    const btn14 = host.querySelector<HTMLButtonElement>('[data-weq-reaction-code="14"]')!;
    const btn76 = host.querySelector<HTMLButtonElement>('[data-weq-reaction-code="76"]')!;

    act(() =>
      btn14.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, clientX: 80, clientY: 120 }),
      ),
    );
    act(() => vi.advanceTimersByTime(180));
    const firstPanel = document.querySelector<HTMLElement>('.reaction-likers');
    expect(firstPanel).not.toBeNull();
    expect(firstPanel?.getAttribute('aria-label')).toBe('14 的回应人');
    expect(document.querySelector('.reaction-likers.weq-surface-exiting')).toBeNull();

    // 再次划过同一枚已打开的芯片不应跳变坐标
    const leftBefore = firstPanel!.style.left;
    act(() =>
      btn14.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, clientX: 260, clientY: 300 }),
      ),
    );
    act(() => vi.advanceTimersByTime(200));
    expect(document.querySelector<HTMLElement>('.reaction-likers')).toBe(firstPanel);
    expect(firstPanel!.style.left).toBe(leftBefore);

    // 切换到另一枚芯片：因 key 隔离应挂载全新面板实例，不复用旧 DOM
    act(() =>
      btn76.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, clientX: 160, clientY: 120 }),
      ),
    );
    act(() => vi.advanceTimersByTime(180));
    const panels = document.querySelectorAll<HTMLElement>('.reaction-likers');
    expect(panels).toHaveLength(1);
    expect(panels[0]).not.toBe(firstPanel);
    expect(panels[0]?.getAttribute('aria-label')).toBe('76 的回应人');
  });

  it('e) 首次贴的新表情（setNum=0）悬停时不弹出空名单面板', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    act(() =>
      root.render(
        h(SetEmojiReactions, {
          list: [],
          groupId: '10001',
          sequence: 42,
          interaction: {
            onChange: vi.fn(),
            busy: true,
            pending: { code: '76', emojiType: 1, isSet: true, snapshot: [] },
          },
        }),
      ),
    );

    const btn = host.querySelector<HTMLButtonElement>('[data-weq-reaction-code="76"]')!;
    act(() => btn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })));
    act(() => vi.advanceTimersByTime(300));
    expect(document.querySelector('.reaction-likers')).toBeNull();
  });

  it('e2) 撤回表情导致该芯片消失时自动关闭对应悬停名单，不留孤儿面板', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    const list: SetEmojiItem[] = [{ emojiId: '14', emojiType: 1, setNum: 1, isSelfSet: true }];
    act(() =>
      root.render(
        h(SetEmojiReactions, {
          list,
          groupId: '10001',
          sequence: 42,
          interaction: { onChange: vi.fn() },
        }),
      ),
    );
    const btn = host.querySelector<HTMLButtonElement>('[data-weq-reaction-code="14"]')!;
    act(() => btn.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })));
    act(() => vi.advanceTimersByTime(180));
    expect(document.querySelector('.reaction-likers')).not.toBeNull();

    // 该表情从列表中移除后，悬停面板同步关闭
    act(() =>
      root.render(
        h(SetEmojiReactions, {
          list: [],
          groupId: '10001',
          sequence: 42,
          interaction: { onChange: vi.fn() },
        }),
      ),
    );
    expect(document.querySelector('.reaction-likers')).toBeNull();
  });
});
