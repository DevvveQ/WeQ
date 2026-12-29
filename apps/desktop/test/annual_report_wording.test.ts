import { act, createElement as h, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ALL_TIME_YEAR, type ReportPageManifest } from '@weq/service';
import { annualReportExportOutput } from '../src/shared/annual_report_export';
import {
  buildReportHtml,
  type ExportSlide,
} from '../src/renderer/src/views/annual-report/exportHtml';
import { AnnualReportEntry } from '../src/renderer/src/views/annual-report/AnnualReportEntry';
import { OverviewPage } from '../src/renderer/src/views/annual-report/pages/OverviewPage';
import { DressPage } from '../src/renderer/src/views/annual-report/pages/DressPage';
import { SparkPage } from '../src/renderer/src/views/annual-report/pages/SparkPage';
import { FriendsPage } from '../src/renderer/src/views/annual-report/pages/FriendsPage';
import { OpenersPage } from '../src/renderer/src/views/annual-report/pages/OpenersPage';
import { RhythmPage } from '../src/renderer/src/views/annual-report/pages/RhythmPage';
import { VoicePage } from '../src/renderer/src/views/annual-report/pages/VoicePage';
import { HomePage } from '../src/renderer/src/views/annual-report/pages/HomePage';
import { AtPage } from '../src/renderer/src/views/annual-report/pages/AtPage';
import { PokePage } from '../src/renderer/src/views/annual-report/pages/PokePage';
import { EchoPage } from '../src/renderer/src/views/annual-report/pages/EchoPage';
import { MonthsPage } from '../src/renderer/src/views/annual-report/pages/MonthsPage';
import { MatePage } from '../src/renderer/src/views/annual-report/pages/MatePage';
import { DevicesPage } from '../src/renderer/src/views/annual-report/pages/DevicesPage';
import { QzoneMemoriesPage } from '../src/renderer/src/views/annual-report/pages/QzoneMemoriesPage';
import { EndPage } from '../src/renderer/src/views/annual-report/pages/EndPage';

const mockState = vi.hoisted(() => ({
  year: 0,
  overlay: { current: null as HTMLDivElement | null },
  homeCardIndex: { current: 0 },
}));

vi.mock('../src/renderer/src/views/annual-report/reportContext', () => ({
  useReportView: () => ({
    year: mockState.year,
    scopeLabel: '私聊 + 群聊',
    readScope: { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' },
    slides: [],
    reportFontId: 0,
    setReportFontId: vi.fn(),
    registerPageGuard: () => () => {},
    homeCardIndex: mockState.homeCardIndex,
    overlayHostRef: mockState.overlay,
  }),
}));

vi.mock('../src/renderer/src/views/annual-report/useDressAssets', () => ({
  DRESS_CASE_ITEMS: 5,
  useDressAssets: () => ({ bubbles: new Map(), fonts: new Set(), widgets: new Map() }),
}));

vi.mock('../src/renderer/src/views/annual-report/useSelfFace', () => ({
  useSelfFace: () => ({ nick: '测试用户', avatarUrl: '', pendantUrl: '' }),
}));

vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => ({
    binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' },
    settings: { isLoading: false },
    serverLocation: null,
    chooseServerLocation: vi.fn(),
    prepareSave: vi.fn(),
    isCurrent: () => true,
  }),
}));

vi.mock('../src/renderer/src/components/Toast.shared', () => ({
  useToast: () => vi.fn(),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      getGroupAlbumAccessState: { query: vi.fn(async () => ({ qqOnline: false })) },
    },
  },
}));

const FORBIDDEN_ALL_TIME = /这一年|全年|今年|本年|当年|历史以来，这一年/;

function makeManifest(id: string, title: string): ReportPageManifest {
  return {
    id,
    title,
    description: '',
    order: 1,
    version: '1',
    apiVersion: 1,
    category: '测试',
    enabledByDefault: true,
  };
}

const cleanup: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mockState.year = ALL_TIME_YEAR;
  mockState.homeCardIndex.current = 0;
});

afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  vi.unstubAllGlobals();
});

function renderNode(element: ReactElement): HTMLElement {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(element));
  cleanup.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

function collectVisibleAndAriaText(root: HTMLElement): string {
  const ariaLabels = [...root.querySelectorAll('[aria-label]')]
    .map((el) => el.getAttribute('aria-label') ?? '')
    .join('\n');
  return `${root.textContent ?? ''}\n${ariaLabels}`;
}

const ALL_TIME_FIXTURES = {
  overview: {
    year: ALL_TIME_YEAR,
    totalSent: 1200,
    totalReceived: 980,
    c2cSent: 500,
    groupSent: 700,
    spanDays: 400,
    firstMessageTime: Date.parse('2024-03-01T00:00:00+08:00') / 1000,
  },
  dressEmptyShelves: {
    year: ALL_TIME_YEAR,
    totalSent: 200,
    decorated: 40,
    outfitCount: 1,
    outfits: [
      {
        key: '0:1:0',
        bubbleId: 0,
        fontId: 1,
        widgetId: 0,
        bubbleName: '',
        fontName: '默认字体',
        widgetName: '',
        count: 40,
        samples: [],
      },
    ],
    bubble: { total: 0, distinct: 0, items: [] },
    font: { total: 0, distinct: 0, items: [] },
    widget: { total: 0, distinct: 0, items: [] },
  },
  dressEmptyOutfits: {
    year: ALL_TIME_YEAR,
    totalSent: 200,
    decorated: 0,
    outfitCount: 0,
    outfits: [],
    bubble: { total: 0, distinct: 0, items: [] },
    font: { total: 0, distinct: 0, items: [] },
    widget: { total: 0, distinct: 0, items: [] },
  },
  spark: {
    year: ALL_TIME_YEAR,
    sentTotal: 500,
    activeDays: 90,
    longestSelfRun: 12,
    topDay: {
      year: 2025,
      month: 5,
      day: 1,
      peerUid: 'u1',
      peerName: '小张',
      total: 88,
      mine: 44,
      words: ['哈哈'],
    },
    spark: { days: 7, peerUid: 'u1', peerName: '小张' },
    wallYears: [2025],
    wallYear: 2025,
    wallDays: [{ year: 2025, month: 5, day: 1, count: 12 }],
    wallWindow: null,
  },
  friends: {
    year: ALL_TIME_YEAR,
    friendCount: 2,
    totalMessages: 400,
    sparkTop: [{ peerUid: 'u1', peerUin: '10002', peerName: '小张', value: 7, messages: 200 }],
    messageTop: [{ peerUid: 'u1', peerUin: '10002', peerName: '小张', value: 200, messages: 200 }],
  },
  openers: {
    year: ALL_TIME_YEAR,
    peerCount: 2,
    totalStarts: 20,
    selfStarts: 12,
    peerStarts: 8,
    selfRatio: 0.6,
    mostMine: {
      peerUid: 'u1',
      peerUin: '10002',
      peerName: '小张',
      selfStarts: 8,
      peerStarts: 2,
      totalStarts: 10,
    },
    mostPeer: null,
    balanced: null,
  },
  rhythm: {
    year: ALL_TIME_YEAR,
    sentTotal: 100,
    activeHours: 10,
    peakHour: 22,
    peakCount: 20,
    hourly: Array.from({ length: 24 }, (_, hour) => (hour === 22 ? 20 : 1)),
    weekdayHourly: Array.from({ length: 7 }, () => Array(24).fill(1)),
    windows: [{ kind: 'night' as const, label: '夜猫子', count: 50, share: 0.5, avgPerHour: 12 }],
    label: { kind: 'night' as const, word: '夜猫子', english: 'NIGHT OWL', span: '22:00 – 02:00' },
  },
  voiceEmptyWord: {
    year: ALL_TIME_YEAR,
    sentTotal: 50,
    textMessages: 10,
    word: null,
    cloud: [],
    faces: [],
    faceTotal: 0,
    pic: null,
    picTotal: 0,
  },
  home: {
    year: ALL_TIME_YEAR,
    activeGroupCount: 3,
    groupSentTotal: 300,
    top: {
      groupCode: '88888',
      groupName: '测试群',
      sentCount: 150,
      groupTotal: 500,
      memberCount: 20,
      memberLevel: 5,
      levelName: '活跃',
      customTitle: '',
      role: 'member' as const,
      topics: [{ word: '周末', count: 15 }],
    },
    groups: [
      {
        groupCode: '88888',
        groupName: '测试群',
        sentCount: 150,
        totalCount: 500,
        memberCount: 20,
        weekly: [1, 2, 3],
      },
    ],
  },
  atNoTop: {
    year: ALL_TIME_YEAR,
    atTotal: 0,
    atPeople: 0,
    atTop: null,
    atMeTotal: 5,
    atMePeople: 2,
    atMeTop: null,
  },
  pokeNoTop: {
    year: ALL_TIME_YEAR,
    pokeTotal: 0,
    pokeTop: null,
    pokeMeTotal: 3,
    pokeMeTop: null,
  },
  echoEmpty: {
    year: ALL_TIME_YEAR,
    runs: 0,
    messages: 0,
    participated: 0,
    mineLongest: null,
    longest: null,
  },
  monthsEmpty: {
    year: ALL_TIME_YEAR,
    friendCount: 0,
    totalMessages: 0,
    monthCount: 0,
    champion: null,
    championMonths: 0,
    months: [],
    carryoverMonths: [],
  },
  mate: {
    year: ALL_TIME_YEAR,
    groupCount: 2,
    personCount: 10,
    top: null,
    more: [],
  },
  devices: {
    year: ALL_TIME_YEAR,
    c2cTotal: 20,
    groupTotal: 10,
    clusterTotal: 20,
    botTotal: 0,
    friendTotal: 2,
    multiDeviceFriendCount: 0,
    clusters: [{ key: 'ios' as const, label: 'iOS / iPad', count: 20, share: 1, friendCount: 2 }],
    live: null,
  },
  qzone: {
    year: ALL_TIME_YEAR,
    total: 5,
    firstPostTime: Date.parse('2023-06-01T00:00:00+08:00') / 1000,
    highlight: null,
    gallery: [],
  },
  end: {
    year: ALL_TIME_YEAR,
  },
};

it('历史以来口径下全部渲染页面与入口均不残留「这一年 / 全年」误写', () => {
  const cases: Array<[string, ReactElement]> = [
    [
      'entry-normal',
      h(AnnualReportEntry, {
        manifest: {
          year: ALL_TIME_YEAR,
          availableYears: [2025, ALL_TIME_YEAR],
          scope: { includeC2c: true, includeGroups: true },
          pages: [makeManifest('overview', '历史总览')],
          availablePages: [makeManifest('overview', '历史总览')],
          preferences: { mode: 'default', enabledPageIds: [], order: [], exportPageIds: [] },
        },
        loading: false,
        isFetching: true,
        error: null,
        noOwnData: false,
        selectedYear: ALL_TIME_YEAR,
        onSelectYear: vi.fn(),
        onGenerate: vi.fn(),
      }),
    ],
    [
      'entry-no-own',
      h(AnnualReportEntry, {
        manifest: {
          year: ALL_TIME_YEAR,
          availableYears: [ALL_TIME_YEAR],
          scope: { includeC2c: true, includeGroups: true },
          pages: [],
          availablePages: [],
          preferences: { mode: 'default', enabledPageIds: [], order: [], exportPageIds: [] },
        },
        loading: false,
        isFetching: false,
        error: null,
        noOwnData: true,
        selectedYear: ALL_TIME_YEAR,
        onSelectYear: vi.fn(),
        onGenerate: vi.fn(),
      }),
    ],
    [
      'overview',
      h(OverviewPage, {
        page: makeManifest('overview', '历史总览'),
        data: ALL_TIME_FIXTURES.overview,
        active: true,
      }),
    ],
    [
      'dress',
      h(DressPage, {
        page: makeManifest('dress', '你最喜欢的装扮'),
        data: ALL_TIME_FIXTURES.dressEmptyShelves,
        active: true,
      }),
    ],
    [
      'spark',
      h(SparkPage, {
        page: makeManifest('spark', '私聊火花'),
        data: ALL_TIME_FIXTURES.spark,
        active: true,
      }),
    ],
    [
      'friends',
      h(FriendsPage, {
        page: makeManifest('friends', '好友榜'),
        data: ALL_TIME_FIXTURES.friends,
        active: true,
      }),
    ],
    [
      'openers',
      h(OpenersPage, {
        page: makeManifest('openers', '谁先开口'),
        data: ALL_TIME_FIXTURES.openers,
        active: true,
      }),
    ],
    [
      'rhythm',
      h(RhythmPage, {
        page: makeManifest('rhythm', '我的作息'),
        data: ALL_TIME_FIXTURES.rhythm,
        active: true,
      }),
    ],
    [
      'voice',
      h(VoicePage, {
        page: makeManifest('voice', '我的话'),
        data: ALL_TIME_FIXTURES.voiceEmptyWord,
        active: true,
      }),
    ],
    [
      'home',
      h(HomePage, {
        page: makeManifest('home', '我的主场'),
        data: ALL_TIME_FIXTURES.home,
        active: true,
      }),
    ],
    [
      'at',
      h(AtPage, {
        page: makeManifest('at', '@ 与被 @'),
        data: ALL_TIME_FIXTURES.atNoTop,
        active: true,
      }),
    ],
    [
      'poke',
      h(PokePage, {
        page: makeManifest('poke', '戳一戳'),
        data: ALL_TIME_FIXTURES.pokeNoTop,
        active: true,
      }),
    ],
    [
      'echo',
      h(EchoPage, {
        page: makeManifest('echo', '复读'),
        data: ALL_TIME_FIXTURES.echoEmpty,
        active: true,
      }),
    ],
    [
      'months-empty',
      h(MonthsPage, {
        page: makeManifest('months', '陪你走过12个月'),
        data: ALL_TIME_FIXTURES.monthsEmpty,
        active: true,
      }),
    ],
    [
      'mate',
      h(MatePage, {
        page: makeManifest('mate', '还没加好友的同路人'),
        data: ALL_TIME_FIXTURES.mate,
        active: true,
      }),
    ],
    [
      'devices',
      h(DevicesPage, {
        page: makeManifest('devices', '常用设备分布'),
        data: ALL_TIME_FIXTURES.devices,
        active: true,
      }),
    ],
    [
      'qzone',
      h(QzoneMemoriesPage, {
        page: makeManifest('qzone', 'QQ 空间回忆'),
        data: ALL_TIME_FIXTURES.qzone,
        active: true,
      }),
    ],
    [
      'end',
      h(EndPage, {
        page: makeManifest('end', '这一路，辛苦了'),
        data: ALL_TIME_FIXTURES.end,
        active: true,
      }),
    ],
  ];

  for (const [name, element] of cases) {
    const host = renderNode(element);
    const text = collectVisibleAndAriaText(host);
    expect(text, `页面 ${name} 不应残留年度时间指代`).not.toMatch(FORBIDDEN_ALL_TIME);
  }
});

it('历史以来口径下导出 HTML 全部页面与标题不残留「这一年 / 全年」或「历史以来 年度报告」', () => {
  const slides: ExportSlide[] = [
    { page: makeManifest('overview', '历史总览'), data: ALL_TIME_FIXTURES.overview },
    { page: makeManifest('dress', '你最喜欢的装扮'), data: ALL_TIME_FIXTURES.dressEmptyShelves },
    { page: makeManifest('dress', '你最喜欢的装扮'), data: ALL_TIME_FIXTURES.dressEmptyOutfits },
    { page: makeManifest('spark', '私聊火花'), data: ALL_TIME_FIXTURES.spark },
    { page: makeManifest('friends', '好友榜'), data: ALL_TIME_FIXTURES.friends },
    { page: makeManifest('openers', '谁先开口'), data: ALL_TIME_FIXTURES.openers },
    { page: makeManifest('rhythm', '我的作息'), data: ALL_TIME_FIXTURES.rhythm },
    { page: makeManifest('voice', '我的话'), data: ALL_TIME_FIXTURES.voiceEmptyWord },
    { page: makeManifest('home', '我的主场'), data: ALL_TIME_FIXTURES.home },
    { page: makeManifest('at', '@ 与被 @'), data: ALL_TIME_FIXTURES.atNoTop },
    { page: makeManifest('poke', '戳一戳'), data: ALL_TIME_FIXTURES.pokeNoTop },
    { page: makeManifest('echo', '复读'), data: ALL_TIME_FIXTURES.echoEmpty },
    { page: makeManifest('months', '陪你走过12个月'), data: ALL_TIME_FIXTURES.monthsEmpty },
    { page: makeManifest('mate', '还没加好友的同路人'), data: ALL_TIME_FIXTURES.mate },
    { page: makeManifest('devices', '常用设备分布'), data: ALL_TIME_FIXTURES.devices },
    { page: makeManifest('qzone', 'QQ 空间回忆'), data: ALL_TIME_FIXTURES.qzone },
    { page: makeManifest('end', '这一路，辛苦了'), data: ALL_TIME_FIXTURES.end },
  ];

  const html = buildReportHtml(ALL_TIME_YEAR, slides);
  expect(html).toContain('<title>历史以来聊天报告</title>');
  expect(html).toContain('WEQ 全部记录');
  expect(html).not.toContain('WEQ 年度报告');
  expect(html).not.toContain('历史以来 年度报告');
  expect(html).not.toMatch(FORBIDDEN_ALL_TIME);
  expect(html).toContain('累计 <b>20%</b> 的发言带着装扮');
  expect(html).toContain('历史以来 / 我的主场');
  expect(html).toContain('历史以来还没有足够多的双向私聊');
});

it('自然年口径保留「这一年 / 全年 / 年度报告」且导出文件名区分两种口径', () => {
  expect(annualReportExportOutput(2025, 'html').name).toBe('QQ年度报告_2025');
  expect(annualReportExportOutput(2025, 'png').name).toBe('QQ年度报告_2025_长图');
  expect(annualReportExportOutput(ALL_TIME_YEAR, 'html').name).toBe('QQ聊天报告_历史以来');
  expect(annualReportExportOutput(ALL_TIME_YEAR, 'png').name).toBe('QQ聊天报告_历史以来_长图');

  const html2025 = buildReportHtml(2025, [
    {
      page: makeManifest('dress', '你最喜欢的装扮'),
      data: { ...ALL_TIME_FIXTURES.dressEmptyShelves, year: 2025 },
    },
    {
      page: makeManifest('echo', '复读'),
      data: { ...ALL_TIME_FIXTURES.echoEmpty, year: 2025 },
    },
  ]);
  expect(html2025).toContain('<title>2025 年度报告</title>');
  expect(html2025).toContain('WEQ 年度报告');
  expect(html2025).toContain('全年 <b>20%</b> 的发言带着装扮');
  expect(html2025).toContain('这一年没有换过新的气泡，一直保持原样。');
  expect(html2025).toContain('这一年，群里还没唱到同一句。');
});

it('各单页审计回归：火花滚动月尺、同路人 +N 与换人不闪烁、开口/装扮/主场/作息/好友/@/复读/我的话/空间/设备细节', () => {
  // #6 SparkPage: rollingActive 使用真实滚动月份标尺、显示 yearLabel、区分 is-pad 与 is-0
  const sparkHost = renderNode(
    h(SparkPage, {
      page: makeManifest('spark', '私聊火花'),
      data: {
        ...ALL_TIME_FIXTURES.spark,
        year: 2026,
        wallYears: [2026],
        wallYear: 2026,
        wallWindow: { fromYear: 2025, fromMonth: 4, toYear: 2026, toMonth: 3 },
        wallDays: [{ year: 2026, month: 3, day: 10, count: 12 }],
      },
      active: true,
    }),
  );
  const sparkMarks = [...sparkHost.querySelectorAll('.weq-sp-wall-months span')].map(
    (el) => el.textContent,
  );
  expect(sparkMarks).toEqual(['4', '5', '6', '7', '8', '9', '10', '11', '12', '1', '2', '3']);
  expect(sparkHost.querySelector('.weq-sp-wall-title')?.textContent).toContain('2025 年 4 月');
  expect(sparkHost.querySelectorAll('.weq-sp-wall-cell.is-pad').length).toBeGreaterThan(0);

  // #7 & #17 MatePage: 9 群显示 +4、6 群显示 +1；换人时未移动的小卡节点保留不重挂载
  const makeGroups = (n: number) =>
    Array.from({ length: Math.min(6, n) }, (_, i) => ({
      groupCode: String(1000 + i),
      groupName: `群${i + 1}`,
      memberCount: 50,
    }));
  const mateNine = renderNode(
    h(MatePage, {
      page: makeManifest('mate', '还没加好友的同路人'),
      data: {
        year: 2026,
        groupCount: 12,
        personCount: 200,
        top: {
          uid: 'u1',
          uin: '10001',
          name: '一号同路人',
          sharedCount: 9,
          score: 8.5,
          groups: makeGroups(9),
        },
        more: [
          {
            uid: 'u2',
            uin: '10002',
            name: '二号同路人',
            sharedCount: 6,
            score: 6.2,
            groups: makeGroups(6),
          },
          {
            uid: 'u3',
            uin: '10003',
            name: '三号同路人',
            sharedCount: 5,
            score: 5.1,
            groups: makeGroups(5),
          },
          {
            uid: 'u4',
            uin: '10004',
            name: '四号同路人',
            sharedCount: 4,
            score: 4.1,
            groups: makeGroups(4),
          },
        ],
      },
      active: true,
    }),
  );
  expect(mateNine.querySelector('.weq-mt-crest-plus')?.textContent).toBe('+4');
  const stationaryCardBefore = mateNine.querySelector('[data-mate-card="2"]');
  act(() => {
    mateNine.querySelector<HTMLButtonElement>('[data-mate-card="1"] .weq-mt-switch')!.click();
  });
  expect(mateNine.querySelector('.weq-mt-crest-plus')?.textContent).toBe('+1');
  expect(mateNine.querySelector('[data-mate-card="2"]')).toBe(stationaryCardBefore);

  // #10 OpenersPage: 顶句用 totalStarts，NameSay 不在句尾硬拼裸人名
  const openersHost = renderNode(
    h(OpenersPage, {
      page: makeManifest('openers', '谁先开口'),
      data: {
        ...ALL_TIME_FIXTURES.openers,
        year: 2026,
        totalStarts: 100,
        selfStarts: 30,
        peerStarts: 70,
        selfRatio: 0.3,
      },
      active: true,
    }),
  );
  expect(openersHost.querySelector('.weq-op-lede')?.textContent).toContain('100');
  expect(openersHost.querySelector('.weq-op-lede')?.textContent).not.toContain('30');
  expect(openersHost.querySelector('.weq-op-person-say em')).toBeNull();
  expect(openersHost.querySelector('.weq-op-face')?.getAttribute('data-initial')).toBe('小');

  // #11 & #19 DressPage: 过滤 19 位纯数字样本，5 字字体名用 is-compact，未收录款有优雅文案
  const dressHost = renderNode(
    h(DressPage, {
      page: makeManifest('dress', '你最喜欢的装扮'),
      data: {
        year: 2026,
        totalSent: 1000,
        decorated: 500,
        outfitCount: 3,
        outfits: [
          {
            key: '1:2:0',
            bubbleId: 1,
            fontId: 2,
            widgetId: 0,
            bubbleName: '小猫',
            fontName: '焦糖布丁体',
            widgetName: '',
            count: 74513,
            samples: ['7516482138209213223', 'https://example.com/a', '晚上一起吃饭吗'],
          },
        ],
        bubble: { total: 10, distinct: 1, items: [{ itemId: 1, name: '', count: 10 }] },
        font: {
          total: 20,
          distinct: 2,
          items: [
            { itemId: 2, name: '焦糖布丁体', count: 12 },
            { itemId: 3, name: '', count: 8 },
          ],
        },
        widget: { total: 0, distinct: 0, items: [] },
      },
      active: true,
    }),
  );
  expect(dressHost.querySelector('.weq-dress-bubble.is-hero')?.textContent).toBe('晚上一起吃饭吗');
  expect(dressHost.querySelector('.weq-dress-item-sample.is-compact')?.textContent).toBe(
    '焦糖布丁体',
  );
  expect(dressHost.textContent).toContain('未收录气泡');
  expect(dressHost.textContent).toContain('未收录字体');
  expect(dressHost.textContent).not.toContain('这款字');

  // #17 HomePage: 底部圆点可点击、切卡后 Odometer 静止不闪无关大数、文案改「占群发言」
  const homeHost = renderNode(
    h(HomePage, {
      page: makeManifest('home', '我的主场'),
      data: {
        ...ALL_TIME_FIXTURES.home,
        year: 2026,
        groupSentTotal: 1000,
        groups: [
          {
            groupCode: '1',
            groupName: '一号群',
            sentCount: 380,
            totalCount: 900,
            memberCount: 20,
            weekly: [1, 2],
          },
          {
            groupCode: '2',
            groupName: '二号群',
            sentCount: 210,
            totalCount: 800,
            memberCount: 30,
            weekly: [2, 3],
          },
        ],
      },
      active: true,
    }),
  );
  expect(homeHost.textContent).toContain('占群发言 38%');
  expect(homeHost.textContent).not.toContain('38% 的群聊');
  const dots = homeHost.querySelectorAll<HTMLButtonElement>('.weq-home-wheel-dot');
  expect(dots).toHaveLength(2);
  act(() => {
    dots[1]!.click();
  });
  const activeCardOd = homeHost.querySelector(
    '.weq-home-wheel-card[data-active="yes"] .weq-home-wheel-number',
  );
  expect(activeCardOd?.getAttribute('data-odometer-state')).toBe('static');
  expect(activeCardOd?.textContent).toBe('210');

  // #19 RhythmPage: 23:00 峰值圆点不贴右边界被裁、不重复「24/24 小时有人说话」
  const rhythmHost = renderNode(
    h(RhythmPage, {
      page: makeManifest('rhythm', '我的作息'),
      data: {
        ...ALL_TIME_FIXTURES.rhythm,
        year: 2026,
        activeHours: 24,
        peakHour: 23,
        peakCount: 88,
        hourly: Array.from({ length: 24 }, (_, hour) => (hour === 23 ? 88 : 1)),
      },
      active: true,
    }),
  );
  const peakCx = Number(rhythmHost.querySelector('.weq-rh-pulse-dot')?.getAttribute('cx'));
  expect(peakCx).toBeLessThan(444);
  expect(rhythmHost.textContent).not.toContain('24/24 小时有人说话');

  // #19 FriendsPage: 昵称带 data-privacy-sensitive 与 title，头像带 data-initial
  const friendsHost = renderNode(
    h(FriendsPage, {
      page: makeManifest('friends', '好友榜'),
      data: { ...ALL_TIME_FIXTURES.friends, year: 2026 },
      active: true,
    }),
  );
  expect(
    friendsHost.querySelector('.weq-fr-fuse-name')?.hasAttribute('data-privacy-sensitive'),
  ).toBe(true);
  expect(friendsHost.querySelector('.weq-fr-fuse-name')?.getAttribute('title')).toBe('小张');
  expect(friendsHost.querySelector('.weq-fr-face')?.getAttribute('data-initial')).toBe('小');

  // #19 AtPage: 冠军点落在弧顶中央，明确上弧/下弧归属
  const atHost = renderNode(
    h(AtPage, {
      page: makeManifest('at', '@ 与被 @'),
      data: {
        year: 2026,
        atTotal: 20,
        atPeople: 5,
        atTop: { uid: 'u1', name: '小王', count: 10 },
        atMeTotal: 12,
        atMePeople: 3,
        atMeTop: { groupCode: '1', groupName: '测试群', count: 8 },
      },
      active: true,
    }),
  );
  expect(atHost.textContent).toContain('上弧 · 我喊出去');
  expect(atHost.textContent).toContain('下弧 · 喊我的名字');
  const champCx = Number(
    atHost.querySelector('.weq-call-dot.is-mine.is-champ')?.getAttribute('cx'),
  );
  expect(champCx).toBeCloseTo(560, 0);

  // #19 EchoPage: 超长代码截断且加 is-xl，mineFeatured 文案准确，底栏带隐私属性
  const echoHost = renderNode(
    h(EchoPage, {
      page: makeManifest('echo', '复读'),
      data: {
        year: 2026,
        runs: 4,
        messages: 30,
        participated: 1,
        mineLongest: {
          groupCode: '100',
          groupName: '开发交流群',
          count: 15,
          text: 'const veryLongIdentifier = calculateAnnualReportEchoStack(12345);',
        },
        longest: {
          groupCode: '100',
          groupName: '开发交流群',
          count: 15,
          text: 'const veryLongIdentifier = calculateAnnualReportEchoStack(12345);',
        },
      },
      active: true,
    }),
  );
  expect(echoHost.querySelector('.weq-echo-stack.is-xl')).not.toBeNull();
  expect(echoHost.querySelector('.weq-echo-lede')?.textContent).toContain('在群里被连着接了 15 次');
  expect(echoHost.querySelectorAll('.weq-echo-band-note[data-privacy-sensitive]')).toHaveLength(2);

  // #19 VoicePage: 主角词不进背景词云，「说了 X 次」不重复
  const voiceHost = renderNode(
    h(VoicePage, {
      page: makeManifest('voice', '我的话'),
      data: {
        ...ALL_TIME_FIXTURES.voiceEmptyWord,
        year: 2026,
        word: { word: '好的', count: 1029 },
        cloud: [
          { word: '好的', count: 1029 },
          { word: '明天', count: 500 },
        ],
      },
      active: true,
    }),
  );
  const cloudWords = [...voiceHost.querySelectorAll('.weq-vc-cloud-word')].map(
    (el) => el.textContent,
  );
  expect(cloudWords).toEqual(['明天']);
  expect(voiceHost.querySelector('.weq-vc-mood')?.textContent).not.toContain('说了 1,029 次');

  // #19 QzoneMemoriesPage & DevicesPage
  const qzoneHost = renderNode(
    h(QzoneMemoriesPage, {
      page: makeManifest('qzone', 'QQ 空间回忆'),
      data: { ...ALL_TIME_FIXTURES.qzone, year: 2026 },
      active: true,
    }),
  );
  expect(qzoneHost.textContent).not.toContain('它们没等来多少点赞');

  const devicesHost = renderNode(
    h(DevicesPage, {
      page: makeManifest('devices', '常用设备分布'),
      data: {
        year: 2026,
        c2cTotal: 0,
        groupTotal: 0,
        clusterTotal: 0,
        botTotal: 0,
        friendTotal: 0,
        multiDeviceFriendCount: 0,
        clusters: [],
        live: {
          total: 20,
          botCount: 5,
          officialCount: 0,
          platforms: [{ kind: 'ios', label: 'iOS', count: 20, share: 1 }],
          topBuilds: [],
        },
      },
      active: true,
    }),
  );
  expect(devicesHost.querySelector('footer.weq-dev-band')).toBeNull();
  expect(devicesHost.textContent).toContain('5 条机器人候选（来源 3091）');
  expect(devicesHost.textContent).not.toContain('人类消息');
});
