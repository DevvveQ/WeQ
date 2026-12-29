import { act, createElement as h, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EchoPageData, OverviewPageData, ReportPageManifest } from '@weq/service';
import { PageSnapshots } from '../src/renderer/src/components/PageSnapshots';
import { AnnualReportView } from '../src/renderer/src/views/annual-report/AnnualReportView';
import { Odometer } from '../src/renderer/src/views/annual-report/Odometer';
import { OverviewPage } from '../src/renderer/src/views/annual-report/pages/OverviewPage';
import { EchoPage } from '../src/renderer/src/views/annual-report/pages/EchoPage';
import { FriendsPage } from '../src/renderer/src/views/annual-report/pages/FriendsPage';
import { OpenersPage } from '../src/renderer/src/views/annual-report/pages/OpenersPage';
import { RhythmPage } from '../src/renderer/src/views/annual-report/pages/RhythmPage';
import { AtPage } from '../src/renderer/src/views/annual-report/pages/AtPage';
import { PokePage } from '../src/renderer/src/views/annual-report/pages/PokePage';
import { DevicesPage } from '../src/renderer/src/views/annual-report/pages/DevicesPage';
import { buildReportHtml } from '../src/renderer/src/views/annual-report/exportHtml';

const overviewData: OverviewPageData = {
  year: 2025,
  totalSent: 1234,
  totalReceived: 567,
  c2cSent: 600,
  groupSent: 634,
  spanDays: 365,
  firstMessageTime: null,
};

const echoData: EchoPageData = {
  year: 2025,
  runs: 5,
  messages: 58,
  participated: 3,
  mineLongest: {
    groupCode: '10086',
    groupName: '复读机测试群',
    count: 42,
    text: '+1',
  },
  longest: {
    groupCode: '10086',
    groupName: '复读机测试群',
    count: 42,
    text: '+1',
  },
};

const overviewManifest: ReportPageManifest = {
  id: 'overview',
  title: '年度总览',
  description: '',
  order: 1,
  version: '1',
  apiVersion: 1,
  category: '总览',
  enabledByDefault: true,
};

const echoManifest: ReportPageManifest = {
  id: 'echo',
  title: '复读',
  description: '',
  order: 2,
  version: '1',
  apiVersion: 1,
  category: '群聊',
  enabledByDefault: true,
};

const deckMock = vi.hoisted(() => ({
  pages: [] as ReportPageManifest[],
  manifestOverride: null as
    | ((input: { year?: number }) => {
        data?: { year: number; availableYears: number[]; pages: ReportPageManifest[] };
        isLoading?: boolean;
        isFetching?: boolean;
      })
    | null,
  query: vi.fn<(_input: { year: number; pageId: string }) => Promise<unknown>>(),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    account: {
      annualReport: {
        getManifest: {
          useQuery: (input: { year?: number }) => {
            if (deckMock.manifestOverride) return deckMock.manifestOverride(input);
            const year = input.year ?? 2025;
            return {
              data: { year, availableYears: [2024, 2025], pages: deckMock.pages },
              isLoading: false,
              isFetching: false,
            };
          },
        },
      },
    },
  },
  client: {
    account: {
      annualReport: {
        getPageData: { query: deckMock.query },
        promotePageData: { mutate: vi.fn(async () => undefined) },
        demotePageData: { mutate: vi.fn(async () => undefined) },
        cancelPageData: { mutate: vi.fn(async () => undefined) },
      },
    },
  },
}));

const cleanup: Array<() => void> = [];
let reducedMotion = false;

function installMatchMedia(matches: boolean): void {
  reducedMotion = matches;
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })),
  );
}

function mount(element: ReactElement): {
  host: HTMLElement;
  rerender: (next: ReactElement) => void;
} {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(element));
  cleanup.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return {
    host,
    rerender: (next: ReactElement) => act(() => root.render(next)),
  };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  installMatchMedia(false);
  deckMock.manifestOverride = null;
  deckMock.pages = [overviewManifest, echoManifest];
  deckMock.query.mockImplementation(async ({ pageId }) => {
    if (pageId === 'overview') return { status: 'ok', data: overviewData };
    if (pageId === 'echo') return { status: 'ok', data: echoData };
    return { status: 'unavailable', data: null };
  });
});

afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('Odometer 在静止、起跑、滚动三种状态下保持一致的等高 flex 格，不销毁 .weq-od-digit', () => {
  const view = mount(h(Odometer, { value: 1234, active: false }));
  const root = view.host.querySelector('.weq-od')!;
  expect(root.getAttribute('data-odometer-state')).toBe('idle');
  expect(root.getAttribute('aria-label')).toBe('1,234');
  // 起跑态保留全部 4 个数位窗口和 1 个千分位分隔符，滚轮停在起跑位 0（.is-idle）
  expect(root.querySelectorAll('.weq-od-digit')).toHaveLength(4);
  expect(root.querySelectorAll('.weq-od-sep')).toHaveLength(1);
  expect(root.querySelectorAll('.weq-od-reel.is-idle')).toHaveLength(4);
  expect(root.querySelector('.weq-od-reel.is-idle .weq-od-cell')?.textContent).toBe('0');

  view.rerender(h(Odometer, { value: 1234, active: true, delayMs: 200, stagger: 50 }));
  expect(root.getAttribute('data-odometer-state')).toBe('rolling');
  expect(root.querySelectorAll('.weq-od-digit')).toHaveLength(4);
  expect(root.querySelectorAll('.weq-od-reel.is-idle')).toHaveLength(0);
  const reels = [...root.querySelectorAll<HTMLElement>('.weq-od-reel')];
  expect(reels).toHaveLength(4);
  expect(reels[0]!.style.animationDelay).toBe('200ms');
  // 逗号占 position=1，因此第二位数字位于 position=2
  expect(reels[1]!.style.animationDelay).toBe('300ms');
  expect(reels[0]!.querySelectorAll('.weq-od-cell')).toHaveLength(30);

  // instant 模式用于静止展示终值（如未选中的主场轮盘卡），同样保持等高 .weq-od-digit / .weq-od-cell
  view.rerender(h(Odometer, { value: 1234, active: false, instant: true }));
  expect(root.getAttribute('data-odometer-state')).toBe('static');
  expect(root.querySelectorAll('.weq-od-digit')).toHaveLength(4);
  expect(root.querySelectorAll('.weq-od-cell')).toHaveLength(4);
  expect(root.textContent).toBe('1,234');
});

it('prefers-reduced-motion 下 Odometer 与延时展开页面直接呈现完整终值，不卡在 0', () => {
  installMatchMedia(true);

  const od = mount(h(Odometer, { value: 9876, active: false }));
  const odRoot = od.host.querySelector('.weq-od')!;
  expect(odRoot.getAttribute('data-odometer-state')).toBe('static');
  expect(odRoot.textContent).toBe('9,876');
  expect(odRoot.querySelectorAll('.weq-od-digit')).toHaveLength(4);

  const ov = mount(h(OverviewPage, { page: overviewManifest, data: overviewData, active: true }));
  expect(ov.host.querySelector('.weq-ov-rail-track')?.getAttribute('data-open')).toBe('yes');
  expect(ov.host.querySelector('.weq-od')?.textContent).toBe('1,234');

  const ec = mount(h(EchoPage, { page: echoManifest, data: echoData, active: true }));
  expect(ec.host.querySelector('.weq-echo-stack')?.getAttribute('data-drawn')).toBe('yes');
  expect(ec.host.querySelector('.weq-echo-num')?.getAttribute('data-odometer-state')).toBe(
    'static',
  );
  expect(ec.host.querySelector('.weq-echo-num')?.textContent).toBe('42');

  const fr = mount(
    h(FriendsPage, {
      page: { ...overviewManifest, id: 'friends', title: '好友榜' },
      data: {
        year: 2025,
        friendCount: 1,
        totalMessages: 50,
        sparkTop: [{ peerUid: 'u1', peerUin: '10002', peerName: '小张', value: 5, messages: 50 }],
        messageTop: [
          { peerUid: 'u1', peerUin: '10002', peerName: '小张', value: 50, messages: 50 },
        ],
      },
      active: true,
    }),
  );
  expect(fr.host.querySelector('.weq-fr-fuse-burn')?.getAttribute('data-grown')).toBe('true');

  const op = mount(
    h(OpenersPage, {
      page: { ...overviewManifest, id: 'openers', title: '谁先开口' },
      data: {
        year: 2025,
        peerCount: 1,
        totalStarts: 10,
        selfStarts: 6,
        peerStarts: 4,
        selfRatio: 0.6,
        mostMine: null,
        mostPeer: null,
        balanced: null,
      },
      active: true,
    }),
  );
  expect(op.host.querySelector('.weq-op-beam')?.getAttribute('data-open')).toBe('yes');

  const rh = mount(
    h(RhythmPage, {
      page: { ...overviewManifest, id: 'rhythm', title: '我的作息' },
      data: {
        year: 2025,
        sentTotal: 10,
        activeHours: 5,
        peakHour: 22,
        peakCount: 5,
        hourly: Array(24).fill(1),
        weekdayHourly: Array.from({ length: 7 }, () => Array(24).fill(1)),
        windows: [{ kind: 'night', label: '夜猫子', count: 5, share: 0.5, avgPerHour: 1 }],
        label: { kind: 'night', word: '夜猫子', english: 'NIGHT OWL', span: '22:00 – 02:00' },
      },
      active: true,
    }),
  );
  expect(rh.host.querySelector('.weq-rh-pulse')?.getAttribute('data-drawn')).toBe('yes');

  const at = mount(
    h(AtPage, {
      page: { ...overviewManifest, id: 'at', title: '@ 与被 @' },
      data: {
        year: 2025,
        atTotal: 5,
        atPeople: 2,
        atTop: null,
        atMeTotal: 1,
        atMePeople: 1,
        atMeTop: null,
      },
      active: true,
    }),
  );
  expect(at.host.querySelector('.weq-call-arcs-svg')?.getAttribute('data-drawn')).toBe('yes');

  const pk = mount(
    h(PokePage, {
      page: { ...overviewManifest, id: 'poke', title: '戳一戳' },
      data: {
        year: 2025,
        pokeTotal: 3,
        pokeTop: null,
        pokeMeTotal: 2,
        pokeMeTop: null,
      },
      active: true,
    }),
  );
  expect(pk.host.querySelector('.weq-poke-lane')?.getAttribute('data-drawn')).toBe('yes');

  const dev = mount(
    h(DevicesPage, {
      page: { ...overviewManifest, id: 'devices', title: '常用设备分布' },
      data: {
        year: 2025,
        c2cTotal: 10,
        groupTotal: 0,
        clusterTotal: 10,
        botTotal: 0,
        friendTotal: 1,
        multiDeviceFriendCount: 0,
        clusters: [{ key: 'ios', label: 'iOS / iPad', count: 10, share: 1, friendCount: 1 }],
        live: null,
      },
      active: true,
    }),
  );
  expect(dev.host.querySelector('.weq-dev')?.getAttribute('data-drawn')).toBe('yes');
});

it('EchoPage 进场首帧（460ms 延迟前）直接处于带延迟的起跑滚轮态，不先闪终值再回 0', () => {
  vi.useFakeTimers();
  const view = mount(h(EchoPage, { page: echoManifest, data: echoData, active: true }));
  const num = view.host.querySelector<HTMLElement>('.weq-echo-num')!;
  expect(num.getAttribute('data-odometer-state')).toBe('rolling');
  expect(num.getAttribute('aria-label')).toBe('42');
  const reels = [...num.querySelectorAll<HTMLElement>('.weq-od-reel')];
  expect(reels).toHaveLength(2);
  // 首帧就有 460ms animation-delay（配合 CSS fill-mode: both 稳停在 0）
  expect(reels[0]!.style.animationDelay).toBe('460ms');
  expect(reels[1]!.style.animationDelay).toBe('545ms');
  expect(view.host.querySelector('.weq-echo-stack')?.getAttribute('data-drawn')).toBe('no');

  act(() => {
    vi.advanceTimersByTime(460);
  });
  expect(view.host.querySelector('.weq-echo-stack')?.getAttribute('data-drawn')).toBe('yes');
  // 460ms 到点后 Odometer DOM 不重挂载也不闪回
  expect(num.getAttribute('data-odometer-state')).toBe('rolling');
  expect(num.querySelectorAll('.weq-od-reel')).toHaveLength(2);
});

it('切页退场期间（rp-slide-out 360ms 内）退场页冻结渲染态：保留 data-enter="in" 与里程表滚轮', async () => {
  vi.useFakeTimers();
  const view = mount(
    h(
      PageSnapshots,
      { scope: 'report-animation-test' },
      h(AnnualReportView, { configuredYear: 2025 }),
    ),
  );

  // 等待首屏 overview 加载完毕
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const firstSlideBefore = view.host.querySelector('.weq-report-slide.is-active')!;
  expect(firstSlideBefore.querySelector('.weq-report-page')?.getAttribute('data-enter')).toBe('in');
  expect(
    firstSlideBefore.querySelector('.weq-ov-hero-num')?.getAttribute('data-odometer-state'),
  ).toBe('rolling');
  expect(firstSlideBefore.querySelectorAll('.weq-od-digit')).toHaveLength(4);

  // 翻到第 2 页（echo）
  await act(async () => {
    view.host.querySelector<HTMLButtonElement>('[aria-label="第 2 页：复读"]')!.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  // 退场过渡期间（360ms 内）：两张 slide 同时存在
  const slides = [...view.host.querySelectorAll<HTMLElement>('.weq-report-slide')];
  expect(slides).toHaveLength(2);
  const leavingSlide = slides.find((slide) => !slide.classList.contains('is-active'))!;
  const enteringSlide = slides.find((slide) => slide.classList.contains('is-active'))!;

  expect(leavingSlide.getAttribute('aria-hidden')).toBe('true');
  // 退场页冻结离开前渲染态：不翻成 data-enter="out"，也不销毁 .weq-od-digit
  expect(leavingSlide.querySelector('.weq-report-page')?.getAttribute('data-enter')).toBe('in');
  expect(leavingSlide.querySelector('.weq-ov-hero-num')?.getAttribute('data-odometer-state')).toBe(
    'rolling',
  );
  expect(leavingSlide.querySelectorAll('.weq-od-digit')).toHaveLength(4);
  expect(enteringSlide.querySelector('.weq-report-page')?.getAttribute('data-enter')).toBe('in');

  // 360ms 退场动画结束后，退场页卸载，仅剩当前页
  await act(async () => {
    vi.advanceTimersByTime(360);
    await Promise.resolve();
  });
  expect(view.host.querySelectorAll('.weq-report-slide')).toHaveLength(1);
});

it('静态导出 HTML 直接渲染完整终值，不依赖滚轮动画也不卡在 0', () => {
  const html = buildReportHtml(2025, [
    { page: overviewManifest, data: overviewData },
    { page: echoManifest, data: echoData },
  ]);
  expect(html).toContain('1,234');
  expect(html).toContain('<b>42</b>');
  expect(html).not.toContain('weq-od-reel');
});

it('两张未就绪状态页之间切页后，360ms 到期、旧页后台完成或当前页就绪都不撤掉 is-instant-status 也不复现退场页', async () => {
  vi.useFakeTimers();
  let resolveOverview!: (value: unknown) => void;
  let resolveEcho!: (value: unknown) => void;
  deckMock.query.mockImplementation(({ pageId }) => {
    if (pageId === 'overview') {
      return new Promise((resolve) => {
        resolveOverview = resolve;
      });
    }
    if (pageId === 'echo') {
      return new Promise((resolve) => {
        resolveEcho = resolve;
      });
    }
    return Promise.resolve({ status: 'unavailable', data: null });
  });

  const view = mount(
    h(
      PageSnapshots,
      { scope: 'report-status-transition-test' },
      h(AnnualReportView, { configuredYear: 2025 }),
    ),
  );

  // 首屏停在加载中的 overview
  expect(view.host.querySelectorAll('.weq-report-slide')).toHaveLength(1);
  expect(view.host.querySelector('.weq-report-page-status')).not.toBeNull();

  // 从加载中的 overview 切到未就绪的 echo：直接无过渡切换，无退场层，带 is-instant-status
  await act(async () => {
    view.host.querySelector<HTMLButtonElement>('[aria-label="第 2 页：复读"]')!.click();
    await Promise.resolve();
  });
  let slides = [...view.host.querySelectorAll<HTMLElement>('.weq-report-slide')];
  expect(slides).toHaveLength(1);
  expect(slides[0]!.classList.contains('is-active')).toBe(true);
  expect(slides[0]!.classList.contains('is-instant-status')).toBe(true);

  // 100ms 时后台降权的 overview 先加载完成：已卸载的 overview 绝不能诈尸重现，echo 也不能去掉 is-instant-status
  await act(async () => {
    vi.advanceTimersByTime(100);
    resolveOverview({ status: 'ok', data: overviewData });
    await Promise.resolve();
    await Promise.resolve();
  });
  slides = [...view.host.querySelectorAll<HTMLElement>('.weq-report-slide')];
  expect(slides).toHaveLength(1);
  expect(slides[0]!.classList.contains('is-instant-status')).toBe(true);

  // 超过 360ms 后：echo 仍保留 is-instant-status，不因退场计时到期突然重播 rp-slide-in
  await act(async () => {
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
  slides = [...view.host.querySelectorAll<HTMLElement>('.weq-report-slide')];
  expect(slides).toHaveLength(1);
  expect(slides[0]!.classList.contains('is-instant-status')).toBe(true);

  // echo 加载完成进入正文后：外层 slide 仍保留 is-instant-status，避免跳变重播 rp-slide-in
  await act(async () => {
    resolveEcho({ status: 'ok', data: echoData });
    await Promise.resolve();
    await Promise.resolve();
  });
  slides = [...view.host.querySelectorAll<HTMLElement>('.weq-report-slide')];
  expect(slides).toHaveLength(1);
  expect(slides[0]!.classList.contains('is-instant-status')).toBe(true);
  expect(slides[0]!.querySelector('.weq-echo')).not.toBeNull();

  // 下一次真正切页（已就绪 echo → 已就绪 overview）恢复正常双向退场/进场过渡
  await act(async () => {
    view.host.querySelector<HTMLButtonElement>('[aria-label="第 1 页：年度总览"]')!.click();
    await Promise.resolve();
  });
  slides = [...view.host.querySelectorAll<HTMLElement>('.weq-report-slide')];
  expect(slides).toHaveLength(2);
  expect(slides.every((slide) => !slide.classList.contains('is-instant-status'))).toBe(true);
});

it('翻页过渡期内前置候选页被摘除时，不反转滑入方向也不重置退场计时器', async () => {
  vi.useFakeTimers();
  const thirdManifest: ReportPageManifest = {
    ...echoManifest,
    id: 'poke',
    title: '戳一戳',
    order: 3,
  };
  deckMock.pages = [overviewManifest, echoManifest, thirdManifest];
  let resolveOverview!: (value: unknown) => void;
  deckMock.query.mockImplementation(({ pageId }) => {
    if (pageId === 'overview') {
      return new Promise((resolve) => {
        resolveOverview = resolve;
      });
    }
    if (pageId === 'echo') return Promise.resolve({ status: 'ok', data: echoData });
    return Promise.resolve({
      status: 'ok',
      data: { year: 2025, pokeTotal: 3, pokeTop: null, pokeMeTotal: 2, pokeMeTop: null },
    });
  });

  const view = mount(
    h(
      PageSnapshots,
      { scope: 'report-drop-direction-test' },
      h(AnnualReportView, { configuredYear: 2025 }),
    ),
  );

  // 先切到已就绪的第 2 页（echo），再往下切到第 3 页（poke），建立 direction=1 的正常过渡
  await act(async () => {
    view.host.querySelector<HTMLButtonElement>('[aria-label="第 2 页：复读"]')!.click();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(400);
  });
  await act(async () => {
    view.host.querySelector<HTMLButtonElement>('[aria-label="第 3 页：戳一戳"]')!.click();
    await Promise.resolve();
  });

  let slides = [...view.host.querySelectorAll<HTMLElement>('.weq-report-slide')];
  expect(slides).toHaveLength(2);
  expect(slides.every((slide) => slide.getAttribute('data-slide-direction') === '1')).toBe(true);

  // 过渡进行到 200ms 时，第 1 页 overview 返回 unavailable 被摘除：当前页序号从 2 降到 1，但方向与退场计时均不受干扰
  await act(async () => {
    vi.advanceTimersByTime(200);
    resolveOverview({ status: 'unavailable', data: null });
    await Promise.resolve();
    await Promise.resolve();
  });
  slides = [...view.host.querySelectorAll<HTMLElement>('.weq-report-slide')];
  expect(slides).toHaveLength(2);
  expect(slides.every((slide) => slide.getAttribute('data-slide-direction') === '1')).toBe(true);

  // 再过 160ms（累计 360ms）原退场页应按时卸载，不能被重置重新等满 360ms
  await act(async () => {
    vi.advanceTimersByTime(160);
    await Promise.resolve();
  });
  expect(view.host.querySelectorAll('.weq-report-slide')).toHaveLength(1);
});

it('正文内顶栏切换年份等待新目录期间不闪回封面，新目录就绪后直接落到第 1 页且无残留退场页', async () => {
  vi.useFakeTimers();
  let manifestState = {
    data: { year: 2025, availableYears: [2024, 2025], pages: [overviewManifest, echoManifest] },
    isLoading: false,
    isFetching: false,
  };
  deckMock.manifestOverride = () => manifestState;

  const view = mount(
    h(PageSnapshots, { scope: 'report-year-switch-no-cover-flash' }, h(AnnualReportView)),
  );

  // 从封面进入 2025 正文第 2 页
  await act(async () => {
    view.host.querySelector<HTMLButtonElement>('.weq-entry-cta')!.click();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(400);
  });
  await act(async () => {
    view.host.querySelector<HTMLButtonElement>('[aria-label="第 2 页：复读"]')!.click();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(400);
  });
  expect(view.host.querySelector('.weq-report-root')?.getAttribute('data-entry')).toBe('no');

  // 模拟 keepPreviousData：点击切换到 2024 年时 manifest 仍暂持 2025 且 isFetching=true
  manifestState = {
    data: { year: 2025, availableYears: [2024, 2025], pages: [overviewManifest, echoManifest] },
    isLoading: false,
    isFetching: true,
  };
  await act(async () => {
    view.host.querySelector<HTMLButtonElement>('.weq-report-year-trigger')!.click();
  });
  await act(async () => {
    const year2024Btn = [
      ...view.host.querySelectorAll<HTMLButtonElement>('.weq-report-year-option'),
    ].find((btn) => btn.textContent?.includes('2024'))!;
    year2024Btn.click();
    await Promise.resolve();
  });

  // 等待 2024 目录返回期间绝不能闪回封面（data-entry="yes"）
  expect(view.host.querySelector('.weq-report-root')?.getAttribute('data-entry')).toBe('no');

  // 2024 目录就绪后直接落到正文第 1 页，不带旧年退场残影
  manifestState = {
    data: { year: 2024, availableYears: [2024, 2025], pages: [overviewManifest, echoManifest] },
    isLoading: false,
    isFetching: false,
  };
  view.rerender(
    h(PageSnapshots, { scope: 'report-year-switch-no-cover-flash' }, h(AnnualReportView)),
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(view.host.querySelector('.weq-report-root')?.getAttribute('data-entry')).toBe('no');
  expect(view.host.querySelectorAll('.weq-report-slide')).toHaveLength(1);
  expect(
    view.host.querySelector('[aria-label="第 1 页：年度总览"]')?.getAttribute('aria-current'),
  ).toBe('true');
});
