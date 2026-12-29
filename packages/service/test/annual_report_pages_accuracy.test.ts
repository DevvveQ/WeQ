/**
 * 年度报告各页聚合口径、故障隔离与文本清洗离线单测。
 *
 * 对应实测审计修复：
 *  - #1 devices 群聊线索故障隔离；
 *  - #6 spark 开口天数与连击不计纯接收日、rolling 不串年；
 *  - #8 months 与 friends 全年双向口径一致；
 *  - #9 联系人兜底严禁截取 NT Base64 UID（消灭 QQ czIw）；
 *  - #10 openers 占比榜最低样本门槛与阶梯放宽；
 *  - #11 dress 示例气泡过滤数字 ID / URL / 代码噪声与温和回退；
 *  - #17 report-mate 中文序数去多余空格。
 */

import { describe, expect, it } from 'vitest';
import {
  normalizeNumericUin,
  resolveContactDisplayName,
  resolveGroupDisplayName,
} from '../src/account/annual_report/pages/contact-name';
import { devicesPage } from '../src/account/annual_report/pages/devices/compute';
import {
  dressPage,
  isNoisyDressSample,
  selectDressSamples,
} from '../src/account/annual_report/pages/dress/compute';
import { friendsPage } from '../src/account/annual_report/pages/friends/compute';
import { personWithName } from '../src/account/annual_report/pages/interaction-shared';
import { computeMateOverlap } from '../src/account/annual_report/pages/mate/aggregate';
import { monthsPage } from '../src/account/annual_report/pages/months/compute';
import { openersPage } from '../src/account/annual_report/pages/openers/compute';
import { summarizeSparkTallies } from '../src/account/annual_report/pages/spark/aggregate';
import { sparkPage } from '../src/account/annual_report/pages/spark/compute';
import { mateHeadline, mateRankLabel } from '../src/account/annual_report/report-mate';
import { DEFAULT_REPORT_SCOPE, type ReportQueries } from '../src/account/annual_report/types';

const ctxBase = {
  scope: DEFAULT_REPORT_SCOPE,
  dataRevision: 'test',
};

describe('#1 devicesPage 群聊线索故障隔离', () => {
  it.each([
    [5, 0],
    [0, 3],
    [5, 3],
    [0, 0],
  ])(
    '实时设备为零时保留候选 %i 条和公众号 %i 条，均不进入设备分母或单独使页面可用',
    async (botCount, officialCount) => {
      let android = 4;
      const live = { total: 0, botCount, officialCount, platforms: [], topBuilds: [] };
      const q = {
        devices: {
          clusterTally: async () => ({
            c2c: { totals: { android, ios: 0, desktop: 0, bot: 0 }, peers: [] },
          }),
          liveSummary: async () => live,
        },
      } as unknown as ReportQueries;
      const ctx = { ...ctxBase, year: 2026, q };
      expect((await devicesPage.availability!(ctx)).available).toBe(true);
      const data = await devicesPage.compute({ ...ctx, signal: new AbortController().signal });
      expect(data.live).toEqual(botCount || officialCount ? live : null);
      expect(data.clusterTotal).toBe(4);
      expect(data.clusters[0]?.share).toBe(1);
      expect(data.botTotal).toBe(0);
      android = 0;
      expect((await devicesPage.availability!(ctx)).available).toBe(false);
    },
  );
  it('clusterTally 缺少 group 字段时私聊特征与实时设备照常产出', async () => {
    const q = {
      devices: {
        clusterTally: async () => ({
          c2c: {
            totals: { android: 12, ios: 8, desktop: 4, bot: 1 },
            peers: [{ peerUid: 'u_a', android: 12, ios: 0, desktop: 4, bot: 0 }],
          },
          group: undefined as never,
        }),
        liveSummary: async () => ({
          total: 5,
          botCount: 0,
          officialCount: 0,
          platforms: [{ kind: 'windows', label: 'Windows QQ', count: 5, share: 1 }],
          topBuilds: [],
        }),
      },
    } as unknown as ReportQueries;

    const avail = await devicesPage.availability!({ ...ctxBase, year: 2026, q });
    expect(avail.available).toBe(true);

    const data = await devicesPage.compute({
      ...ctxBase,
      year: 2026,
      q,
      signal: new AbortController().signal,
    });
    expect(data.c2cTotal).toBe(24);
    expect(data.clusterTotal).toBe(24);
    expect(data.groupTotal).toBe(0);
    expect(data.botTotal).toBe(1);
    expect(data.topKind).toBe('android');
    expect(data.live?.total).toBe(5);
  });

  it('拆分查询中群聊线索超时/失败时静默降级，不拖垮私聊与实时记录', async () => {
    const q = {
      devices: {
        c2cClusterTally: async () => ({
          totals: { android: 6, ios: 10, desktop: 2, bot: 0 },
          peers: [{ peerUid: 'u_a', android: 0, ios: 10, desktop: 0, bot: 0 }],
        }),
        groupClusterTally: async () => {
          throw new Error('database_query_execution_timeout');
        },
        clusterTally: async () => {
          throw new Error('should not be called when split queries exist');
        },
        liveSummary: async () => null,
      },
    } as unknown as ReportQueries;

    const avail = await devicesPage.availability!({ ...ctxBase, year: 2023, q });
    expect(avail.available).toBe(true);

    const data = await devicesPage.compute({
      ...ctxBase,
      year: 2023,
      q,
      signal: new AbortController().signal,
    });
    expect(data.topKind).toBe('ios');
    expect(data.c2cTotal).toBe(18);
    expect(data.groupTotal).toBe(0);
  });

  it('离线聚合超时但实时设备记录有数据时，优雅降级仅展示实时记录', async () => {
    const q = {
      devices: {
        clusterTally: async () => {
          throw new Error('database_query_execution_timeout');
        },
        liveSummary: async () => ({
          total: 9,
          botCount: 1,
          officialCount: 0,
          platforms: [{ kind: 'macos', label: 'macOS QQ', count: 9, share: 1 }],
          topBuilds: [],
        }),
      },
    } as unknown as ReportQueries;

    const avail = await devicesPage.availability!({ ...ctxBase, year: 2026, q });
    expect(avail.available).toBe(true);

    const data = await devicesPage.compute({
      ...ctxBase,
      year: 2026,
      q,
      signal: new AbortController().signal,
    });
    expect(data.clusterTotal).toBe(0);
    expect(data.topKind).toBeNull();
    expect(data.live?.total).toBe(9);
  });

  it('离线聚合超时且无实时设备数据时照常抛出错误，且不吞掉 AbortError', async () => {
    const q = {
      devices: {
        clusterTally: async () => {
          throw new Error('database_query_execution_timeout');
        },
        liveSummary: async () => null,
      },
    } as unknown as ReportQueries;

    await expect(
      devicesPage.compute({
        ...ctxBase,
        year: 2026,
        q,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('database_query_execution_timeout');

    const abortController = new AbortController();
    abortController.abort(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const qAbort = {
      devices: {
        clusterTally: async () => {
          throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        },
        liveSummary: async () => ({
          total: 3,
          botCount: 0,
          officialCount: 0,
          platforms: [],
          topBuilds: [],
        }),
      },
    } as unknown as ReportQueries;

    await expect(
      devicesPage.compute({
        ...ctxBase,
        year: 2026,
        q: qAbort,
        signal: abortController.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('#6 spark/aggregate.ts 开口天数与连击口径', () => {
  it('mine === 0 的纯接收日不计入开口天数、不桥接最长连续发言且不写入绿墙', () => {
    const summary = summarizeSparkTallies({
      year: 2026,
      rolling: null,
      tallies: [
        { peerUid: 'u_a', date: '2026-05-01', total: 5, mine: 2 },
        { peerUid: 'u_a', date: '2026-05-02', total: 4, mine: 1 },
        // 连续 3 天只收不发（mine === 0）
        { peerUid: 'u_a', date: '2026-05-03', total: 8, mine: 0 },
        { peerUid: 'u_b', date: '2026-05-04', total: 3, mine: 0 },
        { peerUid: 'u_a', date: '2026-05-05', total: 6, mine: 0 },
        // 恢复发言 3 天
        { peerUid: 'u_a', date: '2026-05-06', total: 2, mine: 2 },
        { peerUid: 'u_b', date: '2026-05-07', total: 5, mine: 3 },
        { peerUid: 'u_a', date: '2026-05-08', total: 1, mine: 1 },
      ],
    });

    expect(summary.sentTotal).toBe(9);
    expect(summary.activeDays).toBe(5);
    expect(summary.longestSelfRun).toBe(3);
    expect(summary.wallDays.every((d) => d.count > 0)).toBe(true);
    expect(summary.wallDays.map((d) => d.day)).toEqual([1, 2, 6, 7, 8]);
  });

  it('rolling 窗口开启时去年补足段仅服务绿墙，不串入当年开口天数与连击', () => {
    const rolling = { fromYear: 2025, fromMonth: 6, toYear: 2026, toMonth: 5 };
    const summary = summarizeSparkTallies({
      year: 2026,
      rolling,
      tallies: [
        // 去年补足段连续 4 天发言，紧接今年 1 月 1 日
        { peerUid: 'u_a', date: '2025-12-28', total: 4, mine: 2 },
        { peerUid: 'u_a', date: '2025-12-29', total: 4, mine: 2 },
        { peerUid: 'u_a', date: '2025-12-30', total: 4, mine: 2 },
        { peerUid: 'u_a', date: '2025-12-31', total: 4, mine: 2 },
        // 去年纯接收日不应进绿墙
        { peerUid: 'u_b', date: '2025-12-20', total: 10, mine: 0 },
        // 今年仅 1/1、1/2 发过言，1/3 纯接收
        { peerUid: 'u_a', date: '2026-01-01', total: 5, mine: 3 },
        { peerUid: 'u_a', date: '2026-01-02', total: 5, mine: 1 },
        { peerUid: 'u_a', date: '2026-01-03', total: 5, mine: 0 },
      ],
    });

    expect(summary.sentTotal).toBe(4);
    expect(summary.activeDays).toBe(2);
    expect(summary.longestSelfRun).toBe(2);
    expect(summary.wallWindow).toEqual(rolling);
    expect(summary.wallYears).toEqual([2025, 2026]);
    expect(summary.wallYear).toBe(2026);
    expect(summary.wallDays.map((d) => `${d.year}-${d.month}-${d.day}`)).toEqual([
      '2025-12-28',
      '2025-12-29',
      '2025-12-30',
      '2025-12-31',
      '2026-1-1',
      '2026-1-2',
    ]);
  });

  it('历史以来（year = 0）同样不在 mine === 0 的白格处虚假续连', () => {
    const summary = summarizeSparkTallies({
      year: 0,
      rolling: null,
      tallies: [
        { peerUid: 'u_a', date: '2024-12-31', total: 3, mine: 1 },
        { peerUid: 'u_a', date: '2025-01-01', total: 9, mine: 0 },
        { peerUid: 'u_a', date: '2025-01-02', total: 4, mine: 2 },
      ],
    });
    expect(summary.activeDays).toBe(2);
    expect(summary.longestSelfRun).toBe(1);
  });
});

describe('#8 monthsPage 与 friendsPage 全年双向口径一致', () => {
  it('按全年判定双向好友后再按月汇总，总数、好友数与各月之和完全对齐', async () => {
    const tallies = [
      // 好友 A：1 月双向 20 条，2 月仅收到 5 条（单月单向、全年双向）
      { peerUid: 'u_a', date: '2025-01-10', total: 20, mine: 10 },
      { peerUid: 'u_a', date: '2025-02-15', total: 5, mine: 0 },
      // 好友 B：3 月我单向发 3 条，4 月对方单向回 4 条（每月皆单向、全年双向）
      { peerUid: 'u_b', date: '2025-03-31', total: 3, mine: 3 },
      { peerUid: 'u_b', date: '2025-04-01', total: 4, mine: 0 },
      // 推送/陌生人 C：全年只收不发（全年单向，不应入榜）
      { peerUid: 'u_c', date: '2025-01-12', total: 50, mine: 0 },
      { peerUid: 'u_c', date: '2025-02-12', total: 30, mine: 0 },
    ];

    const q = {
      c2c: {
        peerDayTallies: async () => tallies,
        peerProfiles: async () => [
          { uid: 'u_a', uin: '10001', nick: '小甲', remark: '' },
          { uid: 'u_b', uin: '10002', nick: '小乙', remark: '' },
        ],
      },
      meta: {
        botUids: async () => new Set<string>(),
        selfIdentity: async () => ({ uid: 'u_self', uin: '99999' }),
      },
    } as unknown as ReportQueries;

    const signal = new AbortController().signal;
    const [friends, months] = await Promise.all([
      friendsPage.compute({ ...ctxBase, year: 2025, q, signal }),
      monthsPage.compute({ ...ctxBase, year: 2025, q, signal }),
    ]);

    expect(friends.friendCount).toBe(2);
    expect(friends.totalMessages).toBe(32);
    expect(months.friendCount).toBe(friends.friendCount);
    expect(months.totalMessages).toBe(friends.totalMessages);

    const monthSum = months.months.reduce((sum, cell) => sum + cell.monthMessages, 0);
    expect(monthSum).toBe(friends.totalMessages);

    expect(months.months[0]?.monthMessages).toBe(20);
    expect(months.months[1]?.monthMessages).toBe(5);
    expect(months.months[1]?.top?.peerUid).toBe('u_a');
    expect(months.months[2]?.monthMessages).toBe(3);
    expect(months.months[2]?.top?.peerUid).toBe('u_b');
    expect(months.months[3]?.monthMessages).toBe(4);
    expect(months.months[3]?.top?.peerUid).toBe('u_b');
  });
});

describe('#9 统一联系人名称兜底（彻底消灭 QQ czIw）', () => {
  it('基础工具：仅对真实纯数字 QQ 取尾号，绝不截取 NT Base64 UID', () => {
    expect(normalizeNumericUin('123456789')).toBe('123456789');
    expect(normalizeNumericUin('0')).toBe('');
    expect(normalizeNumericUin('u_AbCdEfGhczIw')).toBe('');

    expect(
      resolveContactDisplayName({
        names: ['   ', ''],
        uin: 'u_AbCdEfGhczIw',
        role: 'friend',
      }),
    ).toBe('某位好友');
    expect(
      resolveContactDisplayName({
        names: [undefined],
        uin: '',
        role: 'group-member',
      }),
    ).toBe('某位群友');
    expect(
      resolveContactDisplayName({
        names: [''],
        uin: '123456789',
        role: 'friend',
      }),
    ).toBe('QQ 6789');
    expect(
      resolveContactDisplayName({
        names: ['  备注名  ', '昵称'],
        uin: '123456789',
        role: 'friend',
      }),
    ).toBe('备注名');

    expect(resolveGroupDisplayName('', '10086')).toBe('群 10086');
    expect(resolveGroupDisplayName('10086', '10086')).toBe('群 10086');
    expect(resolveGroupDisplayName('周末约饭群', '10086')).toBe('周末约饭群');
  });

  it('spark / friends / months / openers / mate / interaction-shared 均不产出 QQ czIw', async () => {
    const ntUid = 'u_AbCdEfGhczIw';
    const numericUinUid = 'u_RealUinPeer';
    const signal = new AbortController().signal;

    const q = {
      c2c: {
        peerDayTallies: async () => [
          { peerUid: ntUid, date: '2025-05-01', total: 20, mine: 10 },
          { peerUid: numericUinUid, date: '2025-05-02', total: 8, mine: 4 },
        ],
        initiationTallies: async () => [
          { peerUid: ntUid, total: 12, mine: 10, theirs: 2, myMessages: 20, theirMessages: 10 },
          {
            peerUid: numericUinUid,
            total: 12,
            mine: 2,
            theirs: 10,
            myMessages: 8,
            theirMessages: 20,
          },
        ],
        peerMessagesInWindow: async () => [],
        peerProfiles: async () => [
          // ntUid 缺失资料；numericUinUid 无昵称但有真实数字 QQ 号
          { uid: numericUinUid, uin: '987654321', nick: '', remark: '' },
        ],
      },
      group: {
        memberBriefs: async () => [],
      },
      meta: {
        botUids: async () => new Set<string>(),
        selfIdentity: async () => ({ uid: 'u_self', uin: '10000' }),
      },
    } as unknown as ReportQueries;

    const [spark, friends, months, openers] = await Promise.all([
      sparkPage.compute({ ...ctxBase, year: 2025, q, signal }),
      friendsPage.compute({ ...ctxBase, year: 2025, q, signal }),
      monthsPage.compute({ ...ctxBase, year: 2025, q, signal }),
      openersPage.compute({ ...ctxBase, year: 2025, q, signal }),
    ]);

    expect(spark.topDay?.peerName).toBe('某位好友');
    expect(spark.spark?.peerName).toBe('某位好友');
    expect(friends.messageTop[0]?.peerName).toBe('某位好友');
    expect(friends.messageTop[1]?.peerName).toBe('QQ 4321');
    expect(months.champion?.peerName).toBe('某位好友');
    expect(openers.mostMine?.peerName).toBe('某位好友');
    expect(openers.mostPeer?.peerName).toBe('QQ 4321');

    const mate = computeMateOverlap({
      year: 2025,
      groups: [
        { groupCode: '1001', groupName: '', memberCount: 3 },
        { groupCode: '1002', groupName: '测试二群', memberCount: 3 },
      ],
      memberRows: [
        { groupCode: '1001', uid: 'u_self', uin: '10000', nick: '我', card: '' },
        { groupCode: '1001', uid: ntUid, uin: '', nick: '', card: '' },
        { groupCode: '1002', uid: 'u_self', uin: '10000', nick: '我', card: '' },
        { groupCode: '1002', uid: ntUid, uin: '', nick: '', card: '' },
      ],
      buddies: [],
      self: { uid: 'u_self', uin: '10000' },
      botUids: [],
    });
    expect(mate.top?.name).toBe('某位群友');
    expect(mate.top?.groups.some((g) => g.groupName === '群 1001')).toBe(true);

    const interactionNoUin = await personWithName(
      q,
      { targetUid: ntUid, targetUin: '', groupCode: '1001', count: 5, displayName: '' },
      new Map([['1001', '测试群']]),
    );
    expect(interactionNoUin?.name).toBe('某位群友');

    const interactionWithUin = await personWithName(
      q,
      {
        targetUid: numericUinUid,
        targetUin: '987654321',
        groupCode: '1001',
        count: 5,
        displayName: '',
      },
      new Map([['1001', '测试群']]),
    );
    expect(interactionWithUin?.name).toBe('QQ 4321');
  });
});

describe('#10 openersPage 最低样本门槛与阶梯放宽', () => {
  it('默认应用 10 场样本门槛，防止 4/4 = 100% 低频联系人霸榜', async () => {
    const q = {
      c2c: {
        initiationTallies: async () => [
          // 低频 100%：4/4，不应占「你发起占比最高」
          { peerUid: 'u_low_mine', total: 4, mine: 4, theirs: 0, myMessages: 10, theirMessages: 2 },
          // 低频 100%：2/2，不应占「TA 发起占比最高」
          { peerUid: 'u_low_peer', total: 2, mine: 0, theirs: 2, myMessages: 2, theirMessages: 8 },
          // 低频 50%：2/4，不应胜过 49 场的均衡好友
          { peerUid: 'u_low_bal', total: 4, mine: 2, theirs: 2, myMessages: 10, theirMessages: 10 },
          // 高频候选（≥10 场）
          {
            peerUid: 'u_real_mine',
            total: 20,
            mine: 18,
            theirs: 2,
            myMessages: 60,
            theirMessages: 20,
          },
          {
            peerUid: 'u_real_peer',
            total: 15,
            mine: 2,
            theirs: 13,
            myMessages: 20,
            theirMessages: 55,
          },
          {
            peerUid: 'u_real_bal',
            total: 49,
            mine: 24,
            theirs: 25,
            myMessages: 120,
            theirMessages: 125,
          },
        ],
        peerProfiles: async () => [
          { uid: 'u_real_mine', uin: '1001', nick: '常找的人', remark: '' },
          { uid: 'u_real_peer', uin: '1002', nick: '常找我的人', remark: '' },
          { uid: 'u_real_bal', uin: '1003', nick: '势均力敌', remark: '' },
        ],
      },
      meta: {
        botUids: async () => new Set<string>(),
        selfIdentity: async () => ({ uid: 'u_self', uin: '9999' }),
      },
    } as unknown as ReportQueries;

    const data = await openersPage.compute({
      ...ctxBase,
      year: 2026,
      q,
      signal: new AbortController().signal,
    });

    expect(data.mostMine?.peerUid).toBe('u_real_mine');
    expect(data.mostPeer?.peerUid).toBe('u_real_peer');
    expect(data.balanced?.peerUid).toBe('u_real_bal');
  });

  it('所有联系人均不足 10 场时自动阶梯放宽，避免出现空卡', async () => {
    const q = {
      c2c: {
        initiationTallies: async () => [
          { peerUid: 'u_tiny', total: 2, mine: 2, theirs: 0, myMessages: 4, theirMessages: 1 },
          { peerUid: 'u_mid_mine', total: 6, mine: 5, theirs: 1, myMessages: 15, theirMessages: 5 },
          { peerUid: 'u_mid_peer', total: 5, mine: 1, theirs: 4, myMessages: 5, theirMessages: 14 },
          { peerUid: 'u_mid_bal', total: 4, mine: 2, theirs: 2, myMessages: 8, theirMessages: 8 },
        ],
        peerProfiles: async () => [
          { uid: 'u_mid_mine', uin: '2001', nick: '阶梯甲', remark: '' },
          { uid: 'u_mid_peer', uin: '2002', nick: '阶梯乙', remark: '' },
          { uid: 'u_mid_bal', uin: '2003', nick: '阶梯丙', remark: '' },
        ],
      },
      meta: {
        botUids: async () => new Set<string>(),
        selfIdentity: async () => ({ uid: 'u_self', uin: '9999' }),
      },
    } as unknown as ReportQueries;

    const data = await openersPage.compute({
      ...ctxBase,
      year: 2023,
      q,
      signal: new AbortController().signal,
    });

    // 阶梯落到 5 场，仍优先选 5/6 而非 2/2
    expect(data.mostMine?.peerUid).toBe('u_mid_mine');
    expect(data.mostPeer?.peerUid).toBe('u_mid_peer');
    expect(data.balanced?.peerUid).toBe('u_mid_bal');
  });
});

describe('#11 dressPage 示例气泡过滤噪声文本', () => {
  it('准确识别纯数字、长数字 ID、URL、路径、代码与纯符号噪声', () => {
    expect(isNoisyDressSample('7516482138209213223')).toBe(true);
    expect(isNoisyDressSample('订单号 7516482138209213223')).toBe(true);
    expect(isNoisyDressSample('123456')).toBe(true);
    expect(isNoisyDressSample('https://github.com/DevvveQ/WeQ')).toBe(true);
    expect(isNoisyDressSample('www.example.com/path')).toBe(true);
    expect(isNoisyDressSample('/Users/foo/bar/test.ts')).toBe(true);
    expect(isNoisyDressSample('{"code":0,"msg":"ok"}')).toBe(true);
    expect(isNoisyDressSample('const fn = (a) => a === 1')).toBe(true);
    expect(isNoisyDressSample('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isNoisyDressSample('---===+++')).toBe(true);
    expect(isNoisyDressSample('@小明')).toBe(true);

    expect(isNoisyDressSample('今天晚饭去吃火锅吗')).toBe(false);
    expect(isNoisyDressSample('好吧...')).toBe(false);
    expect(isNoisyDressSample('Happy New Year 2026!')).toBe(false);
  });

  it('过滤噪声并优先保留长度适中的自然聊天句子；全噪声时温和回退并控长', () => {
    expect(
      selectDressSamples([
        '7516482138209213223',
        'https://example.com/very/long/url',
        '今天晚饭去吃火锅吗',
        '这是一句非常非常非常长长长长长长长长长长长长长长长长长长的话…',
      ]),
    ).toEqual(['今天晚饭去吃火锅吗']);

    // 全部都是较长自然句时，在标点处优雅裁短
    const trimmed = selectDressSamples([
      '今天下午去公园散步了，顺便买了一杯很好喝的冰美式，晚风也很舒服',
    ]);
    expect(trimmed).toHaveLength(1);
    expect(trimmed[0]!.length).toBeLessThanOrEqual(24);
    expect(trimmed[0]).toContain('今天下午去公园散步了');

    // 全部都是噪声时温和回退一条，优先避开长 URL 且限制长度
    const fallback = selectDressSamples([
      'https://example.com/very/long/url/with/query?foo=bar&baz=123',
      '7516482138209213223',
    ]);
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toBe('7516482138209213223');
    expect(fallback[0]!.length).toBeLessThanOrEqual(20);
  });

  it('dressPage.compute 端到端产出干净气泡示例', async () => {
    const q = {
      dress: {
        tally: async () => ({
          bubble: { 101: 50 },
          font: { 202: 50 },
          widget: { 303: 50 },
          decorated: 50,
          outfits: {
            '101:202:303': {
              bubbleId: 101,
              fontId: 202,
              widgetId: 303,
              count: 50,
              samples: [
                '7516482138209213223',
                'https://example.com/foo/bar',
                '周末一起去看电影吧！',
              ],
              firstTime: 1700000000,
              lastTime: 1700003600,
            },
          },
        }),
        names: () => ({}),
      },
      overview: {
        countByDirection: async () => ({
          c2cSent: 40,
          c2cReceived: 30,
          groupSent: 20,
          groupReceived: 100,
        }),
      },
    } as unknown as ReportQueries;

    const data = await dressPage.compute({
      ...ctxBase,
      year: 2026,
      q,
      signal: new AbortController().signal,
    });
    expect(data.outfits[0]?.samples).toEqual(['周末一起去看电影吧！']);
  });
});

describe('#17 report-mate.ts 中文序数格式', () => {
  it('中文序数不夹杂多余空格', () => {
    expect(mateRankLabel(0)).toBe('榜首');
    expect(mateRankLabel(1)).toBe('第二位');
    expect(mateRankLabel(2)).toBe('第三位');
    expect(mateRankLabel(4)).toBe('第五位');
    expect(mateRankLabel(8)).toBe('第九位');
    expect(mateHeadline({ name: '阿明' }, 1)).toBe('阿明，第二位的同路人');
    expect(mateHeadline({ name: '阿明' }, 0)).toBe('阿明，和你圈子重叠最深的人');
  });
});
