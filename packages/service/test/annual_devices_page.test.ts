import { describe, expect, it } from 'vitest';
import { devicesPage } from '../src/account/annual_report/pages/devices/compute';
import type { ReportQueries } from '../src/account/annual_report/types';
import { DEFAULT_REPORT_SCOPE } from '../src/account/annual_report/types';

function makeQueries(
  c2c: {
    totals: { android: number; ios: number; desktop: number; bot: number };
    peers: Array<{ peerUid: string; android: number; ios: number; desktop: number; bot: number }>;
  },
  group: { android: number; ios: number; desktop: number; bot: number },
  live: Awaited<ReturnType<ReportQueries['devices']['liveSummary']>> = null,
): ReportQueries {
  return {
    devices: {
      clusterTally: async () => ({
        c2c,
        group: { totals: group, peers: [] },
      }),
      liveSummary: async () => live,
    },
  } as unknown as ReportQueries;
}

describe('devicesPage 年度常用设备分布计算', () => {
  it('分别统计离线端簇、多端好友与机器人，并保留独立实时记录汇总', async () => {
    const q = makeQueries(
      {
        totals: { android: 40, ios: 25, desktop: 15, bot: 2 },
        peers: [
          { peerUid: 'a', android: 30, ios: 0, desktop: 10, bot: 0 }, // 双端（各>=3且>=10%）
          { peerUid: 'b', android: 10, ios: 0, desktop: 1, bot: 0 }, // 单端（桌面<3）
          { peerUid: 'c', android: 0, ios: 25, desktop: 4, bot: 0 }, // 双端
          { peerUid: 'bot_peer', android: 0, ios: 0, desktop: 0, bot: 2 }, // 纯机器人不计好友
        ],
      },
      { android: 20, ios: 10, desktop: 5, bot: 4 },
      {
        total: 12,
        botCount: 3,
        officialCount: 1,
        platforms: [
          { kind: 'windows', label: 'Windows QQ', count: 8, share: 8 / 12 },
          { kind: 'android', label: 'Android QQ', count: 4, share: 4 / 12 },
        ],
        topBuilds: [
          {
            subAppId: '537391628',
            label: 'Windows QQ 9.9.36',
            platformLabel: 'Windows QQ',
            count: 8,
            origin: 'verified',
          },
        ],
      },
    );

    const availability = await devicesPage.availability!({
      year: 2026,
      scope: DEFAULT_REPORT_SCOPE,
      q,
      dataRevision: 'rev',
    });
    expect(availability.available).toBe(true);

    const data = await devicesPage.compute({
      year: 2026,
      scope: DEFAULT_REPORT_SCOPE,
      q,
      signal: new AbortController().signal,
      dataRevision: 'rev',
    });

    expect(data.topKind).toBe('android');
    expect(data.c2cTotal).toBe(80);
    expect(data.groupTotal).toBe(35);
    expect(data.clusterTotal).toBe(80);
    expect(data.botTotal).toBe(6);
    expect(data.friendTotal).toBe(3);
    expect(data.multiDeviceFriendCount).toBe(2);
    expect(data.clusters.map((item) => [item.key, item.count, item.friendCount])).toEqual([
      ['android', 40, 2],
      ['ios', 25, 1],
      ['desktop', 15, 0],
    ]);
    expect(data.live?.total).toBe(12);
    expect(data.live?.botCount).toBe(3);
    expect(data.live?.officialCount).toBe(1);
  });

  it('只有群聊 Android 线索时不据此显示设备分布', async () => {
    const q = makeQueries(
      { totals: { android: 0, ios: 0, desktop: 0, bot: 5 }, peers: [] },
      { android: 30, ios: 0, desktop: 0, bot: 2 },
      null,
    );
    const availability = await devicesPage.availability!({
      year: 2026,
      scope: DEFAULT_REPORT_SCOPE,
      q,
      dataRevision: 'rev',
    });
    expect(availability.available).toBe(false);
  });
});
