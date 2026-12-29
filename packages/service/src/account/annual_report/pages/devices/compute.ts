import {
  emptyBotSourceCounts,
  type BotSourceCounts,
  type ClientClusterCounts,
  type ClientClusterTally,
  type PeerClusterTally,
} from '@weq/db';
import type { PageAvailability, ReportPageDefinition, ReportQueries } from '../../types';
import { reportTimePhrase, reportYearUnixRange } from '../../time';
import type {
  DeviceClusterKey,
  DevicesClusterItem,
  DevicesLiveSummary,
  DevicesPageData,
} from './types';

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

type OptionalSplitDeviceQueries = ReportQueries['devices'] & {
  c2cClusterTally?: (startTime: number, endTime: number) => Promise<ClientClusterTally>;
  groupClusterTally?: (startTime: number, endTime: number) => Promise<ClientClusterTally>;
};

function emptyCounts(): ClientClusterCounts {
  return { android: 0, ios: 0, desktop: 0, bot: 0 };
}

function emptyTally(): ClientClusterTally {
  return { totals: emptyCounts(), peers: [] };
}

function normalizeBotBySource(
  raw: Partial<BotSourceCounts> | undefined,
  botTotal: number,
): BotSourceCounts | undefined {
  if (botTotal <= 0 && !raw) return undefined;
  const counts: BotSourceCounts = {
    'third-party': Number(raw?.['third-party'] ?? 0) || 0,
    xiaoq: Number(raw?.xiaoq ?? 0) || 0,
    'ai-agent': Number(raw?.['ai-agent'] ?? 0) || 0,
    'official-other': Number(raw?.['official-other'] ?? 0) || 0,
    'unknown-bot': Number(raw?.['unknown-bot'] ?? 0) || 0,
  };
  const sum =
    counts['third-party'] +
    counts.xiaoq +
    counts['ai-agent'] +
    counts['official-other'] +
    counts['unknown-bot'];
  if (botTotal > sum) {
    counts['unknown-bot'] += botTotal - sum;
  }
  return counts;
}

function normalizeClusterTally(
  tally: Partial<ClientClusterTally> | null | undefined,
): ClientClusterTally {
  if (!tally) return emptyTally();
  const totals = tally.totals;
  const bot = Number(totals?.bot ?? 0) || 0;
  const botBySource = normalizeBotBySource(tally.botBySource, bot);
  return {
    totals: {
      android: Number(totals?.android ?? 0) || 0,
      ios: Number(totals?.ios ?? 0) || 0,
      desktop: Number(totals?.desktop ?? 0) || 0,
      bot,
    },
    peers: Array.isArray(tally.peers) ? tally.peers : [],
    ...(botBySource ? { botBySource } : {}),
  };
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

function humanTotal(counts: ClientClusterCounts): number {
  return counts.android + counts.ios + counts.desktop;
}

/**
 * 读取离线端簇与实时设备记录，并将「群聊离线线索」彻底故障隔离：
 *  - 若底层提供拆分查询，群聊线索超时/报错静默降级为 0，不影响私聊特征；
 *  - 若 `clusterTally` 返回缺失/残缺的 `group`，安全归一为全 0；
 *  - 若离线聚合整体失败但实时设备记录已有数据（或反之），降级展示可用的一侧，
 *    避免单一数据源超时把整页拖垮；用户主动取消（AbortError）始终照常透传。
 */
async function readDeviceSources(
  devices: ReportQueries['devices'],
  startSec: number,
  endSec: number,
  signal?: AbortSignal,
): Promise<{
  c2c: ClientClusterTally;
  group: ClientClusterTally;
  live: DevicesLiveSummary | null;
}> {
  const split = devices as OptionalSplitDeviceQueries;

  const readClusters = async (): Promise<{
    c2c: ClientClusterTally;
    group: ClientClusterTally;
  }> => {
    if (typeof split.c2cClusterTally === 'function') {
      const groupPromise =
        typeof split.groupClusterTally === 'function'
          ? split.groupClusterTally(startSec, endSec).catch((error) => {
              if (isAbortError(error, signal)) throw error;
              // 群聊线索本就不参与主占比计算，失败/超时时静默降级。
              return emptyTally();
            })
          : Promise.resolve(emptyTally());
      const [c2cRaw, groupRaw] = await Promise.all([
        split.c2cClusterTally(startSec, endSec),
        groupPromise,
      ]);
      return {
        c2c: normalizeClusterTally(c2cRaw),
        group: normalizeClusterTally(groupRaw),
      };
    }

    const raw = (await devices.clusterTally(startSec, endSec)) as
      | { c2c?: Partial<ClientClusterTally> | null; group?: Partial<ClientClusterTally> | null }
      | null
      | undefined;
    return {
      c2c: normalizeClusterTally(raw?.c2c),
      group: normalizeClusterTally(raw?.group),
    };
  };

  const [clusterResult, liveResult] = await Promise.allSettled([
    readClusters(),
    devices.liveSummary(startSec, endSec),
  ]);

  if (clusterResult.status === 'rejected' && isAbortError(clusterResult.reason, signal)) {
    throw clusterResult.reason;
  }
  if (liveResult.status === 'rejected' && isAbortError(liveResult.reason, signal)) {
    throw liveResult.reason;
  }

  const c2c = clusterResult.status === 'fulfilled' ? clusterResult.value.c2c : emptyTally();
  const group = clusterResult.status === 'fulfilled' ? clusterResult.value.group : emptyTally();
  const live = liveResult.status === 'fulfilled' ? (liveResult.value ?? null) : null;

  const hasC2c = humanTotal(c2c.totals) > 0;
  const hasLive = (live?.total ?? 0) > 0;

  if (clusterResult.status === 'rejected' && !hasLive) {
    throw clusterResult.reason;
  }
  if (liveResult.status === 'rejected' && !hasC2c) {
    throw liveResult.reason;
  }

  return { c2c, group, live };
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
    version: '0.1.1',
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
    const { c2c, live } = await readDeviceSources(q.devices, startSec, endSec);
    const available = humanTotal(c2c.totals) > 0 || (live?.total ?? 0) > 0;
    return {
      available,
      reason: available ? undefined : '这段时间没有可识别的设备记录',
    };
  },
  compute: async ({ year, q, signal }) => {
    const { startSec, endSec } = reportYearUnixRange(year);
    const { c2c, group, live } = await readDeviceSources(q.devices, startSec, endSec, signal);
    const c2cTotal = humanTotal(c2c.totals);
    const groupTotal = humanTotal(group.totals);
    // 群聊的桌面端覆盖率较低，命中条数单列，不混入私聊占比。
    const clusterTotal = c2cTotal;
    const botTotal = c2c.totals.bot + group.totals.bot;
    let botBySource: BotSourceCounts | undefined;
    if (botTotal > 0) {
      botBySource = emptyBotSourceCounts();
      for (const part of [c2c.botBySource, group.botBySource]) {
        if (!part) continue;
        botBySource['third-party'] += part['third-party'];
        botBySource.xiaoq += part.xiaoq;
        botBySource['ai-agent'] += part['ai-agent'];
        botBySource['official-other'] += part['official-other'];
        botBySource['unknown-bot'] += part['unknown-bot'];
      }
      const sum =
        botBySource['third-party'] +
        botBySource.xiaoq +
        botBySource['ai-agent'] +
        botBySource['official-other'] +
        botBySource['unknown-bot'];
      if (botTotal > sum) botBySource['unknown-bot'] += botTotal - sum;
    }
    const { friendCounts, friendTotal, multiDeviceFriendCount } = summarizePeers(c2c.peers);

    const clusters: DevicesClusterItem[] = CLUSTER_META.map(({ key, label }) => {
      const c2cCount = c2c.totals[key];
      const groupCount = group.totals[key];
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
      ...(botBySource ? { botBySource } : {}),
      friendTotal,
      multiDeviceFriendCount,
      clusters,
      // 页面已有可展示的私聊特征时，仍需单列展示不参与实时设备占比的来源。
      live: live && (live.total > 0 || live.botCount > 0 || live.officialCount > 0) ? live : null,
    };
  },
};
