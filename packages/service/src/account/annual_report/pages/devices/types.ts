/** 年度「常用设备分布」（devices）数据契约。 */

export type DeviceClusterKey = 'android' | 'ios' | 'desktop';

/** 离线 `40801` 参考端簇单项（仅含人类端，机器人单独计数）。 */
export type DevicesClusterItem = {
  key: DeviceClusterKey;
  label: string;
  count: number;
  share: number;
  c2cCount: number;
  groupCount: number;
  /** 私聊中最常使用该端簇的好友数量。 */
  friendCount: number;
};

/** 完整模式实时捕获的平台分布项。 */
export type DevicesLivePlatformItem = {
  kind: string;
  label: string;
  count: number;
  share: number;
};

/** 完整模式实时捕获的高频构建版本。 */
export type DevicesLiveBuildItem = {
  subAppId: string;
  label: string;
  platformLabel: string;
  count: number;
  origin: 'verified' | 'inferred' | 'override' | 'unknown';
};

/** 完整模式实时捕获汇总（与离线 `40801` 推断严格分开）。 */
export type DevicesLiveSummary = {
  total: number;
  botCount: number;
  officialCount: number;
  platforms: DevicesLivePlatformItem[];
  topBuilds: DevicesLiveBuildItem[];
};

export type DevicesPageData = {
  year: number;
  /** 离线端簇占比最高项；无离线样本时为 null。 */
  topKind: DeviceClusterKey | null;
  /** 离线参考人类消息总数（私聊 2/1 + 群聊 2/1 与 9/33）。 */
  clusterTotal: number;
  c2cTotal: number;
  groupTotal: number;
  /** 离线识别到的机器人消息数（不计入人类占比）。 */
  botTotal: number;
  /** 纳入私聊主导端统计的好友人数。 */
  friendTotal: number;
  /** 私聊中至少使用两种端簇（各 ≥3 条且占比 ≥10%）的好友人数。 */
  multiDeviceFriendCount: number;
  clusters: DevicesClusterItem[];
  /** 完整模式实时记录汇总；未开启或尚无记录时为 null。 */
  live: DevicesLiveSummary | null;
};
