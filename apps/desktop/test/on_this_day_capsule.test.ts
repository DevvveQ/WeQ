import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OnThisDayPhoto } from '@weq/service/on-this-day';
import { MAIN_VIEW_NAVIGATE_EVENT } from '../src/renderer/src/views/FeatureExperiencesHost.shared';
import {
  ON_THIS_DAY_ANCHOR_STORAGE_KEY,
  clearPendingOnThisDayAnchor,
  consumePendingOnThisDayAnchor,
  peekPendingOnThisDayAnchor,
  subscribeOnThisDayAnchor,
  type OnThisDayCalendarNavigationPayload,
  type OnThisDayNavigationAnchor,
} from '../src/renderer/src/views/on-this-day/navigationAnchor';
import { ChatHomeOnThisDayCapsule } from '../src/renderer/src/views/on-this-day/ChatHomeOnThisDayCapsule';
import {
  isPhotoStrictlyMatched,
  normalizeCapsuleCandidates,
  type OnThisDayCapsuleSummaryPayload,
} from '../src/renderer/src/views/on-this-day/ChatHomeOnThisDayCapsule.shared';

const state = vi.hoisted(() => ({
  summary: undefined as OnThisDayCapsuleSummaryPayload | undefined,
}));

vi.mock('../src/renderer/src/components/QqAvatar', () => ({
  QqAvatar: ({ url, uin }: { url?: string | null; uin?: string | null }) =>
    createElement('span', {
      className: 'weq-avatar-img',
      'data-avatar-url': url ?? '',
      'data-avatar-uin': uin ?? '',
    }),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    account: {
      onThisDay: {
        summary: {
          useQuery: () => ({ data: state.summary, isLoading: false }),
        },
      },
    },
  },
}));

function makePhoto(overrides: Partial<OnThisDayPhoto> = {}): OnThisDayPhoto {
  return {
    id: 'photo-md5-1',
    md5: '0123456789abcdef0123456789abcdef',
    fileName: 'sunset.jpg',
    fileToken: 'tok-1',
    originalUrl: 'https://example.com/orig.jpg',
    thumbnailUrl: 'https://example.com/thumb.jpg',
    imgWidth: 1200,
    imgHeight: 900,
    fileSize: 204800,
    kind: 'c2c',
    conv: 'u_alice',
    convName: '阿狸',
    senderName: '阿狸',
    senderUid: 'u_alice',
    senderUin: '10002',
    msgId: 'msg-photo-1',
    msgSeq: '10',
    sendTime: 1714560000,
    timeText: '18:40',
    ...overrides,
  };
}

function mountCapsule(props: { enabled: boolean; revealReady?: boolean }) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = (nextProps = props) =>
    act(() => {
      root.render(createElement(ChatHomeOnThisDayCapsule, nextProps));
    });
  render();
  return {
    host,
    render,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe('ChatHomeOnThisDayCapsule & navigationAnchor', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    state.summary = undefined;
    clearPendingOnThisDayAnchor();
    vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearPendingOnThisDayAnchor();
  });

  it('兼容旧版单条 summary 载荷：不展示换一条按钮，点击仍派发完整锚点', () => {
    state.summary = {
      hasData: true,
      month: 5,
      day: 1,
      todayDateKey: '2026-05-01',
      yearCount: 2,
      featuredYear: 2024,
      yearsAgo: 2,
      eraLabel: '2 年前的今天',
      convKind: 'c2c',
      conv: 'u_alice',
      convName: '阿狸',
      convUin: '10002',
      convAvatarUrl: null,
      excerpt: '那晚的晚霞很温柔',
    };

    const navPayloads: OnThisDayCalendarNavigationPayload[] = [];
    const anchorEvents: OnThisDayNavigationAnchor[] = [];
    const onNav = (event: Event) => {
      navPayloads.push((event as CustomEvent<OnThisDayCalendarNavigationPayload>).detail);
    };
    window.addEventListener(MAIN_VIEW_NAVIGATE_EVENT, onNav);
    const unsub = subscribeOnThisDayAnchor((anchor) => anchorEvents.push(anchor));

    const view = mountCapsule({ enabled: true });
    try {
      act(() => {
        vi.advanceTimersByTime(500);
      });

      const capsule = view.host.querySelector('.weq-otd-capsule');
      expect(capsule).not.toBeNull();
      expect(capsule!.classList.contains('has-cycle')).toBe(false);
      expect(capsule!.querySelector('button[aria-label="换一条回忆"]')).toBeNull();
      expect(capsule!.textContent).toContain('2 年前的今天');
      expect(capsule!.textContent).toContain('聊过');
      expect(capsule!.textContent).toContain('阿狸');
      expect(capsule!.textContent).toContain('那晚的晚霞很温柔');

      act(() => {
        capsule!.querySelector<HTMLButtonElement>('.weq-otd-capsule-main')!.click();
      });

      expect(navPayloads).toHaveLength(1);
      expect(navPayloads[0]).toMatchObject({
        view: 'calendar',
        calendarMode: 'on-this-day',
        anchor: {
          year: 2024,
          month: 5,
          day: 1,
          source: 'chat_highlight',
          anchorId: 'conv:c2c:u_alice',
          convKind: 'c2c',
          conv: 'u_alice',
          collapseCalendar: true,
        },
      });
      expect(anchorEvents).toEqual([navPayloads[0]!.anchor]);
      expect(JSON.parse(window.sessionStorage.getItem(ON_THIS_DAY_ANCHOR_STORAGE_KEY)!)).toEqual(
        navPayloads[0]!.anchor,
      );
      expect(peekPendingOnThisDayAnchor()).toEqual(navPayloads[0]!.anchor);
      expect(consumePendingOnThisDayAnchor()).toEqual(navPayloads[0]!.anchor);
      expect(window.sessionStorage.getItem(ON_THIS_DAY_ANCHOR_STORAGE_KEY)).toBeNull();
      expect(consumePendingOnThisDayAnchor()).toBeNull();
    } finally {
      unsub();
      window.removeEventListener(MAIN_VIEW_NAVIGATE_EVENT, onNav);
      view.unmount();
    }
  });

  it('多条候选支持循环换一条、严格无嵌套按钮，并随不同来源切换徽标与视觉载体', () => {
    const matchedPhoto = makePhoto({ conv: 'u_alice', kind: 'c2c', msgId: 'm-photo-1' });
    const mismatchedPhoto = makePhoto({ conv: 'u_other_person', kind: 'c2c', msgId: 'm-wrong' });

    state.summary = {
      hasData: true,
      month: 5,
      day: 1,
      todayDateKey: '2026-05-01',
      yearCount: 4,
      featuredYear: 2025,
      yearsAgo: 1,
      eraLabel: '1 年前',
      candidates: [
        {
          id: 'c-photo',
          source: 'chat_photo',
          year: 2025,
          month: 5,
          day: 1,
          eraLabel: '1 年前',
          anchorId: 'photo:photo-md5-1',
          convKind: 'c2c',
          conv: 'u_alice',
          convUin: '10002',
          convName: '阿狸',
          msgId: 'm-photo-1',
          excerpt: '海边日落',
          thumbnailPhoto: matchedPhoto,
        },
        {
          id: 'c-mismatch',
          source: 'chat_highlight',
          year: 2024,
          month: 5,
          day: 1,
          eraLabel: '2 年前',
          anchorId: 'highlight:m-2',
          convKind: 'group',
          conv: '900001',
          convUin: '900001',
          convName: '摄影小分队',
          msgId: 'm-2',
          excerpt: '周末去拍樱花',
          badge: '群精华',
          // 故意注入跨会话失配照片，前端必须拒绝并回退群头像
          thumbnailPhoto: mismatchedPhoto,
        },
        {
          id: 'c-sign',
          source: 'signature_history',
          year: 2023,
          month: 5,
          day: 1,
          eraLabel: '3 年前',
          anchorId: 'sig:2023-05-01',
          excerpt: '慢一点，等风来',
        },
        {
          id: 'c-qzone',
          source: 'qzone_memory',
          year: 2022,
          month: 5,
          day: 1,
          eraLabel: '4 年前',
          anchorId: 'qzone:tid-9',
          excerpt: '毕业照拍完啦',
          thumbnailUrl: 'https://example.com/qzone-cover.jpg',
        },
      ],
    };

    const view = mountCapsule({ enabled: true });
    try {
      act(() => {
        vi.advanceTimersByTime(500);
      });

      const capsule = view.host.querySelector('.weq-otd-capsule')!;
      expect(capsule.classList.contains('has-cycle')).toBe(true);
      expect(capsule.querySelectorAll('button button')).toHaveLength(0);

      // 第 1 条：严格匹配照片 -> 渲染 is-photo
      expect(capsule.querySelector('.weq-otd-capsule-media.is-photo img')).not.toBeNull();
      expect(capsule.querySelector('.weq-otd-capsule-source')?.textContent).toBe('聊过');

      const cycleBtn = capsule.querySelector<HTMLButtonElement>('button[aria-label="换一条回忆"]')!;

      // 第 2 条：跨会话失配照片被拒 -> 回退到群头像 is-avatar
      act(() => cycleBtn.click());
      expect(capsule.querySelector('.weq-otd-capsule-media.is-photo')).toBeNull();
      expect(capsule.querySelector('.weq-otd-capsule-media.is-avatar')).not.toBeNull();
      expect(capsule.querySelector('.weq-otd-capsule-source')?.textContent).toBe('群精华');
      expect(capsule.textContent).toContain('摄影小分队');

      // 第 3 条：历史签名 -> 语义图标 is-icon + 「签名」标签
      act(() => cycleBtn.click());
      expect(capsule.querySelector('.weq-otd-capsule-media.is-icon')).not.toBeNull();
      expect(capsule.querySelector('.weq-otd-capsule-source')?.textContent).toBe('签名');
      expect(capsule.textContent).toContain('慢一点，等风来');

      // 第 4 条：空间动态含 thumbnailUrl -> 渲染 is-photo + 「空间」标签
      act(() => cycleBtn.click());
      const qzoneImg = capsule.querySelector<HTMLImageElement>(
        '.weq-otd-capsule-media.is-photo img',
      );
      expect(qzoneImg?.getAttribute('src')).toBe('https://example.com/qzone-cover.jpg');
      expect(capsule.querySelector('.weq-otd-capsule-source')?.textContent).toBe('空间');

      // 第 5 次点击回到第 1 条
      act(() => cycleBtn.click());
      expect(capsule.textContent).toContain('海边日落');
    } finally {
      view.unmount();
    }
  });

  it('前端二次防线彻底拦截 anti_recall，全部为 anti_recall 时不渲染胶囊', () => {
    state.summary = {
      hasData: true,
      month: 5,
      day: 1,
      todayDateKey: '2026-05-01',
      yearCount: 1,
      featuredYear: 2025,
      yearsAgo: 1,
      eraLabel: '1 年前',
      excerpt: '不应回退到旧字段',
      candidates: [
        {
          id: 'recall-only',
          source: 'anti_recall',
          year: 2025,
          month: 5,
          day: 1,
          eraLabel: '1 年前',
          anchorId: 'recall:99',
          excerpt: '对方撤回了一条消息',
        },
      ],
    };

    expect(normalizeCapsuleCandidates(state.summary)).toEqual([]);

    const view = mountCapsule({ enabled: true });
    try {
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(view.host.querySelector('.weq-otd-capsule')).toBeNull();
    } finally {
      view.unmount();
    }
  });

  it('isPhotoStrictlyMatched 严格验证会话与照片归属', () => {
    const photo = makePhoto({ conv: 'u_a', kind: 'c2c', msgId: 'm1' });
    expect(
      isPhotoStrictlyMatched(
        { source: 'chat_photo', convKind: 'c2c', conv: 'u_a', msgId: 'm1' },
        photo,
      ),
    ).toBe(true);
    expect(
      isPhotoStrictlyMatched(
        { source: 'chat_photo', convKind: 'c2c', conv: 'u_b', msgId: 'm1' },
        photo,
      ),
    ).toBe(false);
    expect(
      isPhotoStrictlyMatched(
        { source: 'chat_photo', convKind: 'group', conv: 'u_a', msgId: 'm1' },
        photo,
      ),
    ).toBe(false);
    expect(
      isPhotoStrictlyMatched(
        { source: 'chat_photo', convKind: 'c2c', conv: 'u_a', msgId: 'm2' },
        photo,
      ),
    ).toBe(false);
    expect(
      isPhotoStrictlyMatched(
        { source: 'chat_highlight', convKind: 'c2c', conv: 'u_a', msgId: 'm2' },
        photo,
      ),
    ).toBe(true);
  });
});
