import type { ClientClusterCounts, PeerClusterTally } from '@weq/db';
import type { PageAvailability, ReportPageDefinition } from '../../types';
import { reportTimePhrase, reportYearUnixRange } from '../../time';
import type { DeviceClusterKey, DevicesClusterItem, DevicesPageData } from './types';

const CLUSTER_META: ReadonlyArray<{ key: DeviceClusterKey; label: string }> = [
  { key: 'android', label: 'Android' },
  { key: 'ios', label: 'iOS / iPad' },
  { key: 'desktop', label: '桌面端' },
];

const CLUSTER_ORDER: Readonly<Record<DeviceClusterKey, number>> = {
  android: 0,
  ios: 1,
  desktop: 2,
};

function humanTotal(counts: ClientClusterCounts): number {
  return counts.android + counts.ios + counts.desktop;
}

function summarizePeers(peers: readonly PeerClusterTally[]) {
  const friendCounts: Record<DeviceClusterKey, number> = {
    android: 0,
    ios: 0,
    desktop: 0,
  };
  let friendTotal = 0;
  let multiDeviceFriendCount = 0;

  for (const peer of peers) {
    const total = humanTotal(peer);
    if (total <= 0) continue;
    friendTotal += 1;

    const entries: Array<[DeviceClusterKey, number]> = [
      ['android', peer.android],
      ['ios', peer.ios],
      ['desktop', peer.desktop],
    ];
    entries.sort((a, b) => b[1] - a[1] || CLUSTER_ORDER[a[0]] - CLUSTER_ORDER[b[0]]);
    friendCounts[entries[0]![0]] += 1;

    const significantKinds = entries.filter(([, count]) => count >= 3 && count / total >= 0.1);
    if (significantKinds.length >= 2) multiDeviceFriendCount += 1;
  }

  return { friendCounts, friendTotal, multiDeviceFriendCount };
}

/**
 * 常用设备分布 —— 同时展示「完整模式实时捕获」（精确平台/版本）与「本地消息特征参考」
 * （`40801` 离线端簇，只用私聊 2/1 计算占比，群聊单列），两套数据源严格分开统计、不混算占比。
 */
export const devicesPage: ReportPageDefinition<DevicesPageData> = {
  manifest: {
    id: 'devices',
    title: '常用设备分布',
    description: '这一年，聊天那头的人都在用什么设备回你。',
    order: 15,
    version: '0.1.0',
    apiVersion: 1,
    category: '设备',
    enabledByDefault: true,
  },
  resolveManifest: (year) => ({
    description: `${reportTimePhrase(year)}，聊天那头的人都在用什么设备回你。`,
  }),
  // 实时捕获索引与手动标注会独立于 msg.db 变化，避免磁盘旧缓存盖住最新统计。
  cacheable: false,
  availability: async ({ year, q }): Promise<PageAvailability> => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const [clusters, live] = await Promise.all([
      q.devices.clusterTally(startSec, endSec),
      q.devices.liveSummary(startSec, endSec),
    ]);
    const available = humanTotal(clusters.c2c.totals) > 0 || (live?.total ?? 0) > 0;
    return {
      available,
      reason: available ? undefined : '这段时间没有可识别的设备记录',
    };
  },
  compute: async ({ year, q }) => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const [raw, live] = await Promise.all([
      q.devices.clusterTally(startSec, endSec),
      q.devices.liveSummary(startSec, endSec),
    ]);
    const c2cTotal = humanTotal(raw.c2c.totals);
    const groupTotal = humanTotal(raw.group.totals);
    // 群聊的桌面端覆盖率较低，命中条数单列，不混入私聊占比。
    const clusterTotal = c2cTotal;
    const botTotal = raw.c2c.totals.bot + raw.group.totals.bot;
    const { friendCounts, friendTotal, multiDeviceFriendCount } = summarizePeers(raw.c2c.peers);

    const clusters: DevicesClusterItem[] = CLUSTER_META.map(({ key, label }) => {
      const c2cCount = raw.c2c.totals[key];
      const groupCount = raw.group.totals[key];
      const count = c2cCount;
      return {
        key,
        label,
        count,
        share: clusterTotal > 0 ? count / clusterTotal : 0,
        c2cCount,
        groupCount,
        friendCount: friendCounts[key],
      };
    }).sort((a, b) => b.count - a.count || CLUSTER_ORDER[a.key] - CLUSTER_ORDER[b.key]);

    const topCluster = clusters[0];
    return {
      year,
      topKind: topCluster && topCluster.count > 0 ? topCluster.key : null,
      clusterTotal,
      c2cTotal,
      groupTotal,
      botTotal,
      friendTotal,
      multiDeviceFriendCount,
      clusters,
      live: live && live.total > 0 ? live : null,
    };
  },
};
