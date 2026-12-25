import { afterEach, expect, it, vi } from 'vitest';
import {
  ALL_TIME_YEAR,
  currentReportYear,
  localDateKey,
  normalizeReportYear,
  reportDocumentTitle,
  reportEraLabel,
  reportKindLabel,
  reportNarrativeEra,
  reportPeriodLabel,
  reportSinceLabel,
  reportSpanDays,
  reportTimePhrase,
  reportWholeSpanLabel,
  reportYearUnixRange,
} from '../src/account/annual_report/time';
import { dayIndex } from '../src/account/annual_report/day_runs';
import { reportPages, resolveReportPageManifest } from '../src/account/annual_report/pages';
import { sparkPage } from '../src/account/annual_report/pages/spark/compute';
import { monthsPage } from '../src/account/annual_report/pages/months/compute';
import { DEFAULT_REPORT_SCOPE, type ReportQueries } from '../src/account/annual_report/types';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it.each(['America/Los_Angeles', 'UTC', 'Asia/Shanghai'])('年度边界不受主机时区 %s 影响', (tz) => {
  vi.stubEnv('TZ', tz);
  const now = new Date('2025-12-31T16:00:00Z');
  expect(currentReportYear(now)).toBe(2026);
  expect(normalizeReportYear(undefined, now)).toBe(2026);
  expect(reportYearUnixRange(2026)).toEqual({
    startSec: Date.parse('2026-01-01T00:00:00+08:00') / 1000,
    endSec: Date.parse('2027-01-01T00:00:00+08:00') / 1000,
  });
  expect(localDateKey(now.getTime() / 1000)).toBe('2026-01-01');
  expect(reportSinceLabel(0, now.getTime() / 1000)).toBe('自 2026 年 1 月起');
  expect(reportYearUnixRange(0)).toEqual({ startSec: 0, endSec: 0 });
});

it('日均覆盖起止自然日，午夜与同一天的时间差不改变分母', () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  const oldest = Date.parse('2026-01-01T23:59:59+08:00') / 1000;
  const midnight = new Date('2026-01-02T00:00:00+08:00');
  expect(reportSpanDays(0, oldest, midnight)).toBe(2);
  expect(reportSpanDays(2026, null, midnight)).toBe(2);
  expect(reportSpanDays(2026, null, new Date('2026-01-02T23:59:59+08:00'))).toBe(2);
  expect(reportSpanDays(2024, null, midnight)).toBe(366);
  expect(reportSpanDays(0, null, midnight)).toBe(1);
});

it('连续自然日不被夏令时切换压缩或拉长', () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  for (const days of [
    ['2026-03-07', '2026-03-08', '2026-03-09'],
    ['2026-10-31', '2026-11-01', '2026-11-02'],
  ]) {
    expect(days.slice(1).map((day, i) => dayIndex(day) - dayIndex(days[i]!))).toEqual([1, 1]);
  }
});

it('跨年瞬间的火花正文窗口、滚动补足和月份使用同一北京口径', async () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00+08:00'));
  const unused = () => {
    throw new Error('不应读取无关分析来源');
  };
  const tallies = vi.fn<ReportQueries['c2c']['peerDayTallies']>().mockResolvedValue([]);
  tallies.mockResolvedValueOnce([{ peerUid: 'u_peer', date: '2026-01-01', total: 2, mine: 1 }]);
  const messages = vi.fn<ReportQueries['c2c']['peerMessagesInWindow']>().mockResolvedValue([]);
  const q: ReportQueries = {
    c2c: {
      peerDayTallies: tallies,
      peerMessagesInWindow: messages,
      peerProfiles: async () => [],
      initiationTallies: unused,
    },
    buddies: { list: async () => [] },
    overview: { countByDirection: unused },
    dress: { tally: unused, names: unused },
    emoji: { names: unused },
    speech: { sentBatches: unused },
    group: {
      countRows: unused,
      weeklyCounts: unused,
      speechBatches: unused,
      standing: unused,
      interactionTally: unused,
      details: unused,
      memberBriefs: unused,
      allActiveMembers: unused,
    },
    meta: {
      oldestMessageTime: unused,
      yearsWithMessages: unused,
      selfIdentity: unused,
      botUids: unused,
    },
    rhythm: { sentWeekdayHourlyTallies: unused },
    qzone: { canQuery: unused, posts: unused, likeCount: unused },
  };
  const ctx = {
    year: 2026,
    scope: DEFAULT_REPORT_SCOPE,
    q,
    signal: new AbortController().signal,
    dataRevision: 'synthetic',
  };
  const data = await sparkPage.compute(ctx);
  const start = Date.parse('2026-01-01T00:00:00+08:00') / 1000;
  const end = Date.parse('2027-01-01T00:00:00+08:00') / 1000;
  expect(messages).toHaveBeenCalledWith('u_peer', start, start + 86400);
  // 滚动补足合并为单次连续窗口查询，避免对 c2c_msg_table 重复扫描两遍。
  expect(tallies).toHaveBeenCalledTimes(1);
  expect(tallies).toHaveBeenCalledWith(Date.parse('2025-02-01T00:00:00+08:00') / 1000, end);
  expect(data.wallWindow).toEqual({ fromYear: 2025, fromMonth: 2, toYear: 2026, toMonth: 1 });
  expect((await monthsPage.compute(ctx)).monthCount).toBe(1);
});

it('时间口径辅助函数在自然年与历史以来口径下产出通顺文案', () => {
  expect(reportPeriodLabel(2025)).toBe('2025');
  expect(reportPeriodLabel(ALL_TIME_YEAR)).toBe('历史以来');
  expect(reportEraLabel(2025)).toBe('2025 年');
  expect(reportEraLabel(ALL_TIME_YEAR)).toBe('历史以来');
  expect(reportNarrativeEra(2025)).toBe('2025 年');
  expect(reportNarrativeEra(ALL_TIME_YEAR)).toBe('有记录以来');
  expect(reportTimePhrase(2025)).toBe('这一年');
  expect(reportTimePhrase(ALL_TIME_YEAR)).toBe('有记录以来');
  expect(reportWholeSpanLabel(2025)).toBe('全年');
  expect(reportWholeSpanLabel(ALL_TIME_YEAR)).toBe('累计');
  expect(reportKindLabel(2025)).toBe('年度报告');
  expect(reportKindLabel(ALL_TIME_YEAR)).toBe('全部记录');
  expect(reportDocumentTitle(2025)).toBe('2025 年度报告');
  expect(reportDocumentTitle(ALL_TIME_YEAR)).toBe('历史以来聊天报告');
});

it('历史以来口径下全部页面 manifest 与空数据 availability.reason 不残留年度硬编码', async () => {
  const forbidden = /这一年|今年|全年|本年|年度/;
  const emptyQueries: ReportQueries = {
    overview: {
      countByDirection: async () => ({
        c2cSent: 0,
        c2cReceived: 0,
        groupSent: 0,
        groupReceived: 0,
      }),
    },
    dress: {
      tally: async () => ({
        bubble: {},
        font: {},
        widget: {},
        outfits: [],
        decorated: 0,
      }),
      names: async () => ({ bubble: {}, font: {}, widget: {} }),
    },
    emoji: { names: async () => ({}) },
    speech: { sentBatches: async function* () {} },
    group: {
      countRows: async () => [],
      weeklyCounts: async () => [],
      speechBatches: async function* () {},
      standing: async () => null,
      interactionTally: async () => ({
        poke: { total: 0, top: null },
        pokeMe: { total: 0, top: null },
        at: { total: 0, distinct: 0, top: null },
        atMe: { total: 0, distinct: 0, topGroup: null },
        echo: { runs: 0, messages: 0, participatedRuns: 0, mineLongest: null, longest: null },
      }),
      details: async () => [],
      memberBriefs: async () => [],
      allActiveMembers: async () => new Map(),
    },
    buddies: { list: async () => [] },
    c2c: {
      peerDayTallies: async () => [],
      peerMessagesInWindow: async () => [],
      peerProfiles: async () => [],
      initiationTallies: async () => [],
    },
    rhythm: {
      sentWeekdayHourlyTallies: async () => Array.from({ length: 7 }, () => Array(24).fill(0)),
    },
    qzone: { canQuery: () => true, posts: async () => [], likeCount: async () => null },
    devices: {
      clusterTally: async () => ({
        c2c: { totals: { android: 0, ios: 0, desktop: 0, bot: 0 }, peers: [] },
        group: { totals: { android: 0, ios: 0, desktop: 0, bot: 0 }, peers: [] },
      }),
      liveSummary: async () => null,
    },
    meta: {
      oldestMessageTime: async () => null,
      yearsWithMessages: async () => [],
      selfIdentity: async () => ({ uid: 'u_self', uin: '10001' }),
      botUids: async () => new Set(),
    },
  };

  for (const page of reportPages) {
    const allTimeManifest = resolveReportPageManifest(page, ALL_TIME_YEAR);
    expect(allTimeManifest.title, `${page.manifest.id} title`).not.toMatch(forbidden);
    expect(allTimeManifest.description, `${page.manifest.id} description`).not.toMatch(forbidden);

    const annualManifest = resolveReportPageManifest(page, 2025);
    expect(annualManifest.title.length).toBeGreaterThan(0);

    if (page.availability) {
      const availability = await page.availability({
        year: ALL_TIME_YEAR,
        scope: DEFAULT_REPORT_SCOPE,
        q: emptyQueries,
        dataRevision: 'synthetic',
      });
      if (availability.reason) {
        expect(availability.reason, `${page.manifest.id} reason`).not.toMatch(forbidden);
      }
    }
  }
});
