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
  expect(html).toContain('有记录以来，这里的人都在聊');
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
