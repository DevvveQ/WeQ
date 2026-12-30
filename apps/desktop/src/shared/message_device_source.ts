import {
  bundledQqClientBuildCatalog,
  resolveQqClientBuild,
  type QqClientBuild,
  type QqClientBuildCatalog,
  type QqClientBuildInference,
  type QqClientBuildVersionRange,
  type QqClientPlatform,
  type QqClientProduct,
} from '@weq/codec/qq-client-builds';
import {
  FRIEND_ACCEPT_GREETING_TEXT,
  LIVE_CLIENT_CLUSTER_RULES,
  SYSTEM_DEVICE_FROM_APP_IDS,
  analyzeOfflineClientCluster,
  analyzeOfflineClientClusterFromBlob,
  inferLiveClientClusterFromElems,
  inferOfflineClientCluster,
  inferOfflineClientClusterFromBlob,
  isNonClientDeviceFromAppId,
  systemDeviceFromAppIdKind,
  type LiveClientClusterRule,
  type LiveWireClientClusterHint,
  type OfflineClientClusterAnalysis,
  type OfflineClientClusterDiagnostic,
  type OfflineClientClusterHint,
  type OfflineClientClusterKind,
  type SystemDeviceFromAppIdKind,
} from '@weq/codec/client-cluster';

export {
  FRIEND_ACCEPT_GREETING_TEXT,
  LIVE_CLIENT_CLUSTER_RULES,
  SYSTEM_DEVICE_FROM_APP_IDS,
  analyzeOfflineClientCluster,
  analyzeOfflineClientClusterFromBlob,
  inferLiveClientClusterFromElems,
  inferOfflineClientCluster,
  inferOfflineClientClusterFromBlob,
  isNonClientDeviceFromAppId,
  systemDeviceFromAppIdKind,
  type LiveClientClusterRule,
  type LiveWireClientClusterHint,
  type OfflineClientClusterAnalysis,
  type OfflineClientClusterDiagnostic,
  type OfflineClientClusterHint,
  type OfflineClientClusterKind,
  type SystemDeviceFromAppIdKind,
};

export const SYSTEM_DEVICE_FROM_APP_ID_LABELS: Readonly<
  Record<SystemDeviceFromAppIdKind, { title: string; method: string; source: string }>
> = {
  'friend-verify': {
    title: '系统代发消息',
    method: '系统代发',
    source: '好友关系系统代发（3233）',
  },
  'location-share-fallback': {
    title: '系统兼容提示',
    method: '兼容提示',
    source: '位置共享兼容提示（3130）',
  },
};

export type DeviceHostPlatform = 'windows' | 'macos' | 'linux';

export type MessageSendOrigin = 'desktop' | 'web' | 'remote' | 'mcp';

export const SEND_ORIGIN_LABELS: Readonly<Record<MessageSendOrigin, string>> = {
  desktop: '桌面端',
  web: 'Web',
  remote: 'Remote',
  mcp: 'MCP',
};

export interface MessageDeviceSourceWire {
  /** 只在当前私聊窗口派生，不写回实时来源索引。 */
  sequenceHint?: {
    platform: OfflineClientClusterKind;
    group?: number;
    side?: 'previous' | 'next' | 'both';
  };
  fromAppId?: number;
  fromInstId?: number;
  /** 实时 MsgPush 经 `generalFlags(37)` / `elemTags` 推断出的粗略端簇（私聊 166 缺 `from_instid` 时尤为关键）。 */
  liveCluster?: OfflineClientClusterKind;
  /** 命中的实时端簇推断规则标识（供详情页精确还原命中的实时规则与子字段；旧记录可为空）。 */
  liveRule?: LiveClientClusterRule;
  /** 实时 MsgPush 原始元素 tag 顺序（如 `[1, 9, 37]`），供详情页排障。 */
  elemTags?: number[];
  /** 私聊 `msgType=166` 实时 `contentHead.sequence`（同人不同端各自独立跳号）。 */
  clientSeq?: number;
  /** 已知为本机 WeQ 发出的消息标记（持久化于来源索引，供抑制簇 A、详情提示与宿主归属判断）。 */
  sentFromWeq?: true;
  /** 本机 WeQ 发送时的宿主系统（供无 `fromInstId` 的私聊显示设备标识与统计，不写入 `fromInstId`）。 */
  hostPlatform?: DeviceHostPlatform;
  /** 本机 WeQ 发起发送的入口来源（仅底层留档与详情排障，不改变图标与统计口径）。 */
  sendOrigin?: MessageSendOrigin;
}

export interface MessageDeviceSourceRecord extends MessageDeviceSourceWire {
  capturedAt: number;
}

export type DeviceSourceForm = 'phone' | 'pad';

export type DeviceSourceInferredKind = 'weak' | 'sequence';

export interface MessageDeviceOverride {
  subAppId: string;
  platform: QqClientPlatform | 'unknown';
  product?: QqClientProduct;
  form?: DeviceSourceForm;
  label: string;
  updatedAt: number;
}

/** 主聊天流设备来源图标；机器人与 3091 候选均留空，发言者徽标另按明确证据判断。 */
export type DeviceSourceIconKind =
  | 'windows'
  | 'macos'
  | 'linux'
  | 'android'
  | 'ios'
  | 'harmonyos'
  | 'tim'
  | 'desktop'
  | 'pad'
  | 'watch'
  | 'official'
  | 'unknown';

export type DeviceSourceMatchKind =
  | 'sequence'
  | 'verified'
  | 'inferred'
  | 'override'
  | 'app-id'
  | 'live-flags'
  | 'offline-40801'
  | 'host-platform'
  | 'local-client'
  | 'unknown';

export interface ResolveDeviceSourceOptions {
  /** 已知为本机 WeQ 发出的消息（`localSent` / `sentFromWeq`）：抑制簇 A 误报并在无真实构建号时回落宿主端／本机 QQ。 */
  isSentFromWeq?: boolean;
  /** 已知为本账号发出但未确认是否来自 WeQ（如年度报告汇总）：仅抑制簇 A，不冒称本机宿主。 */
  isSelf?: boolean;
  /** QQ 本地数据库 `40013` 发送来源（`1` 表示写入当前数据库的本机 QQ 客户端）。 */
  sendType?: number | string;
  /**
   * 是否允许将裸 `40013 = 1`（`SendType.LOCAL`）解释为当前桌面端「本机 QQ 发送」。
   * 默认 true；静态备份与手机备份必须传 false，避免将备份源端的本地发送记录误判为本机桌面 QQ。
   */
  allowLocalSendType?: boolean;
}

export type DeviceSourceEntityKind = 'bot' | 'bot-candidate' | 'official';

export interface DeviceSourcePresentation {
  /** 主聊天流展示图标；机器人返回 null（由发言者行 .bot-badge 承担）。 */
  iconKind: DeviceSourceIconKind | null;
  /** 特殊发信实体语义分类（消费方直接按结构化字段分流，无需嗅探 fromAppId 或中文文案）。 */
  entityKind?: DeviceSourceEntityKind;
  /** 是否属于推断/弱特征结果（非已核验构建、手动标注、本机宿主/客户端或明确官方 appId）。 */
  inferred: boolean;
  /** 可区分的硬件形态角标（仅明确为平板时输出 'pad'，粗簇不补造）。 */
  iconForm?: DeviceSourceForm;
  /** 主聊天流图标悬停提示与无障碍名称。 */
  iconLabel: string | null;
  /** 右键／长按菜单底部元数据行的简洁文案（平台 + 可用版本号或构建号）。 */
  menuLabel: string | null;
  /** 详情页展示的平台/形态名称。 */
  platformLabel: string;
  /** 详情页展示的版本说明；缺失版本时不补造。 */
  versionLabel: string | null;
  /** 面向用户的直白来源说明。 */
  originLabel: string;
  /** 底层来源分类：与构建表同批次规则分开记录 offline-40801。 */
  matchKind: DeviceSourceMatchKind;
  /** 原始构建号（仅非空有效值）。 */
  fromInstId: string | null;
  fromAppId: number | null;
  /** 自动查表或推断结果（即使存在手动标注也保留供纠错对照）。 */
  autoBuild?: QqClientBuild | QqClientBuildInference | null;
  autoMatchKind?: 'verified' | 'inferred' | 'unknown';
  override?: MessageDeviceOverride | null;
  offlineCluster?: OfflineClientClusterKind | null;
}

export const PLATFORM_LABELS: Readonly<Record<QqClientPlatform | 'unknown', string>> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  android: 'Android',
  ios: 'iOS',
  harmonyos: 'HarmonyOS',
  unknown: '未知平台',
};

const PRODUCT_LABELS: Readonly<Record<QqClientProduct, string>> = {
  qq: 'QQ',
  tim: 'TIM',
  watch: 'QQ 手表',
  hd: 'QQ HD',
};

export const DEVICE_FORM_LABELS: Readonly<Record<DeviceSourceForm, string>> = {
  phone: '手机',
  pad: '平板',
};

export function supportsDeviceForm(
  platform: QqClientPlatform | 'unknown',
  product?: QqClientProduct,
): boolean {
  if (product === 'watch') return false;
  if (product === 'tim') return true;
  return (
    platform === 'android' ||
    platform === 'ios' ||
    platform === 'harmonyos' ||
    platform === 'unknown'
  );
}

export function normalizePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d{1,12}$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function normalizeHostPlatform(value: unknown): DeviceHostPlatform | undefined {
  if (value === 'windows' || value === 'macos' || value === 'linux') return value;
  return undefined;
}

export function normalizeSendOrigin(value: unknown): MessageSendOrigin | undefined {
  if (value === 'desktop' || value === 'web' || value === 'remote' || value === 'mcp') return value;
  return undefined;
}

export function nodeHostPlatform(
  platform: string = process.platform,
): DeviceHostPlatform | undefined {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  if (platform === 'linux') return 'linux';
  return undefined;
}

function normalizeSendType(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d{1,3}$/.test(value)) return Number(value);
  return null;
}

function platformLabelOf(
  platform: QqClientPlatform | 'unknown',
  product?: QqClientProduct,
  forms?: readonly string[],
): string {
  const isPad = forms?.length === 1 && forms[0] === 'pad' && supportsDeviceForm(platform, product);
  if (product === 'watch') return 'QQ 手表';
  if (product === 'tim') {
    if (platform === 'unknown') return isPad ? 'TIM 平板' : 'TIM';
    return isPad ? `${PLATFORM_LABELS[platform]} 平板 TIM` : `${PLATFORM_LABELS[platform]} TIM`;
  }
  if (isPad) {
    if (platform === 'ios') return 'iPad QQ';
    if (platform === 'android') return 'Android 平板 QQ';
    if (platform === 'harmonyos') return 'HarmonyOS 平板 QQ';
    if (platform === 'unknown') return '平板 QQ';
  }
  if (product === 'hd') return `${PLATFORM_LABELS[platform]} QQ HD`;
  if (platform === 'unknown') return '未知平台';
  return `${PLATFORM_LABELS[platform]} QQ`;
}

function iconMetaForPlatform(
  platform: QqClientPlatform | 'unknown',
  product?: QqClientProduct,
  forms?: readonly string[],
): { iconKind: DeviceSourceIconKind; iconForm?: DeviceSourceForm } {
  const isPad = forms?.length === 1 && forms[0] === 'pad' && supportsDeviceForm(platform, product);
  if (product === 'watch') return { iconKind: 'watch' };
  if (product === 'tim') {
    return { iconKind: 'tim', ...(isPad ? { iconForm: 'pad' as const } : {}) };
  }
  switch (platform) {
    case 'windows':
    case 'macos':
    case 'linux':
      return { iconKind: platform };
    case 'android':
    case 'ios':
    case 'harmonyos':
      return { iconKind: platform, ...(isPad ? { iconForm: 'pad' as const } : {}) };
    default:
      return isPad ? { iconKind: 'pad' } : { iconKind: 'unknown' };
  }
}

export function deviceSummaryKey(
  presentation: Pick<DeviceSourcePresentation, 'iconKind' | 'iconForm'>,
): string {
  const base = presentation.iconKind ?? 'unknown';
  return presentation.iconForm === 'pad' ? `${base}:pad` : base;
}

export function deviceSourceInferredKind(
  matchKind: DeviceSourceMatchKind,
): DeviceSourceInferredKind | undefined {
  if (matchKind === 'sequence') return 'sequence';
  if (matchKind === 'inferred' || matchKind === 'live-flags' || matchKind === 'offline-40801') {
    return 'weak';
  }
  return undefined;
}

function formatCompactVersions(versions: readonly string[]): string | null {
  if (!versions.length) return null;
  if (versions.length === 1) return versions[0] ?? null;
  if (versions.length === 2) {
    const first = versions[0]!;
    const second = versions[1]!;
    const a = first.match(/^(\d+\.\d+\.\d+)-(\d+)$/);
    const b = second.match(/^(\d+\.\d+\.\d+)-(\d+)$/);
    if (a && b && a[1] === b[1]) return `${a[1]}-${a[2]} / ${b[2]}`;
    return `${first} / ${second}`;
  }
  return `${versions[0]} 等 ${versions.length} 版`;
}

function formatVersionRange(range?: QqClientBuildVersionRange): string | null {
  if (!range?.min || !range.max) return null;
  return range.min === range.max ? range.min : `${range.min}–${range.max}`;
}

function formatBuildVersion(
  build:
    | Pick<QqClientBuild, 'versions'>
    | Pick<QqClientBuildInference, 'versions' | 'versionRange' | 'buildNumber'>,
): string | null {
  const versions = 'versions' in build ? build.versions : undefined;
  if (versions?.length) return formatCompactVersions(versions);
  if ('versionRange' in build && build.versionRange) {
    return formatVersionRange(build.versionRange);
  }
  if ('buildNumber' in build && build.buildNumber) return `构建 ${build.buildNumber}`;
  return null;
}

const DEVICE_CHANNEL_LABELS: Readonly<Record<string, string>> = {
  official: '官方',
  AppStore: 'App Store',
};

function formatDeviceChannelLabel(channel: string): string {
  return DEVICE_CHANNEL_LABELS[channel] ?? channel;
}

export function formatDeviceChannels(
  channels?: readonly string[] | null,
  separator = ' / ',
): string | null {
  if (!channels?.length) return null;
  const labels = [...new Set(channels.map(formatDeviceChannelLabel).filter(Boolean))];
  return labels.length ? labels.join(separator) : null;
}

function compactMenuText(
  platform: QqClientPlatform | 'unknown',
  product?: QqClientProduct,
  forms?: readonly string[],
  version?: string | null,
  isBuildOnlyInference = false,
  channels?: readonly string[] | null,
): string {
  const channelText = formatDeviceChannels(channels);
  const withChannel = (base: string) => (channelText ? `${base}（${channelText}）` : base);
  if (isBuildOnlyInference && version) {
    const shortName =
      product === 'watch' ? 'QQ 手表' : product === 'tim' ? 'TIM' : PLATFORM_LABELS[platform];
    return withChannel(`${shortName} ${version}`);
  }
  if (!version && !product && (!forms || forms.length === 0)) {
    return withChannel(PLATFORM_LABELS[platform]);
  }
  const base = platformLabelOf(platform, product, forms);
  return withChannel(version ? `${base} ${version}` : base);
}

function resolveClusterFallback(
  cluster: OfflineClientClusterKind,
  fromAppId: number | null,
  sourceKind: 'live-flags' | 'offline-40801',
  fromInstId: string | null = null,
): DeviceSourcePresentation {
  const originLabel = sourceKind === 'live-flags' ? '根据实时消息特征推断' : '根据本地消息特征推断';
  const offlineCluster = sourceKind === 'offline-40801' ? cluster : null;
  const menuLabel = (label: string) => (fromInstId ? `${label}（${fromInstId}）` : label);
  switch (cluster) {
    case 'bot':
      return {
        iconKind: null,
        entityKind: 'bot',
        inferred: true,
        iconLabel: null,
        menuLabel: '机器人',
        platformLabel: '机器人',
        versionLabel: null,
        originLabel,
        matchKind: sourceKind,
        fromInstId,
        fromAppId,
        offlineCluster,
      };
    case 'android-main':
      return {
        iconKind: 'android',
        inferred: true,
        iconLabel: 'Android',
        menuLabel: menuLabel('Android'),
        platformLabel: 'Android 主线特征',
        versionLabel: null,
        originLabel,
        matchKind: sourceKind,
        fromInstId,
        fromAppId,
        offlineCluster,
      };
    case 'ios-ipad':
      return {
        iconKind: 'ios',
        inferred: true,
        iconLabel: 'iOS / iPad',
        menuLabel: menuLabel('iOS / iPad'),
        platformLabel: 'iOS / iPad 特征',
        versionLabel: null,
        originLabel,
        matchKind: sourceKind,
        fromInstId,
        fromAppId,
        offlineCluster,
      };
    case 'desktop':
      return {
        iconKind: 'desktop',
        inferred: true,
        iconLabel: '桌面端',
        menuLabel: menuLabel('桌面端'),
        platformLabel: '桌面端特征',
        versionLabel: null,
        originLabel,
        matchKind: sourceKind,
        fromInstId,
        fromAppId,
        offlineCluster,
      };
  }
}

function resolveHostPlatformFallback(
  hostPlatform: DeviceHostPlatform,
  fromAppId: number | null,
): DeviceSourcePresentation {
  const label = PLATFORM_LABELS[hostPlatform];
  return {
    iconKind: hostPlatform,
    inferred: false,
    iconLabel: label,
    menuLabel: label,
    platformLabel: platformLabelOf(hostPlatform),
    versionLabel: null,
    originLabel: '本机 WeQ 发送记录（宿主系统）',
    matchKind: 'host-platform',
    fromInstId: null,
    fromAppId,
  };
}

function resolveLocalClientFallback(fromAppId: number | null): DeviceSourcePresentation {
  return {
    iconKind: 'desktop',
    inferred: false,
    iconLabel: '本机 QQ',
    menuLabel: '本机 QQ',
    platformLabel: '本机 QQ 客户端',
    versionLabel: null,
    originLabel: '根据本地发送来源记录',
    matchKind: 'local-client',
    fromInstId: null,
    fromAppId,
  };
}

/**
 * 将实时捕获的 `(fromAppId, fromInstId, liveCluster)` 与可选的本地 `40801` 参考端簇解析为展示信息。
 * 不向主展示与常规菜单暴露内部规则名、层号或置信度术语。
 */
export function resolveDeviceSourcePresentation(
  source: MessageDeviceSourceWire | null | undefined,
  catalog: QqClientBuildCatalog = bundledQqClientBuildCatalog,
  overrides?: Readonly<Record<string, MessageDeviceOverride>> | null,
  offlineCluster?: OfflineClientClusterKind | null,
  options?: ResolveDeviceSourceOptions,
): DeviceSourcePresentation | null {
  const hint = source?.sequenceHint;
  const direct = resolveDirectSource(source, catalog, overrides, offlineCluster, options);
  if (
    !hint ||
    isNonClientDeviceFromAppId(source?.fromAppId) ||
    options?.isSelf ||
    options?.isSentFromWeq ||
    source?.sentFromWeq ||
    (options?.sendType != null && Number(options.sendType) !== 0)
  )
    return direct;
  if (!direct && !source?.fromInstId && !source?.liveCluster && !offlineCluster) {
    const inferred = resolveClusterFallback(
      hint.platform,
      source?.fromAppId ?? null,
      'offline-40801',
    );
    return {
      ...inferred,
      offlineCluster: null,
      matchKind: 'sequence',
      iconLabel: `${inferred.iconLabel}（推测）`,
      menuLabel: `${inferred.menuLabel}（推测）`,
      originLabel:
        hint.side === 'previous' || hint.side === 'next'
          ? `仅参考对方的${hint.side === 'previous' ? '上一条' : '下一条'}消息，时间差不超过 60 秒，发送端序号相差 1 至 4`
          : '前后私聊消息的平台一致，两侧时间差各不超过 60 秒，发送端序号各相差 1 至 4',
    };
  }
  if (
    !hint.group ||
    !direct?.iconKind ||
    !direct.menuLabel ||
    !direct.iconLabel ||
    !['live-flags', 'offline-40801', 'verified'].includes(direct.matchKind)
  )
    return direct;
  const suffix = `，本段第 ${hint.group} 组`;
  return { ...direct, menuLabel: direct.menuLabel + suffix, iconLabel: direct.iconLabel + suffix };
}

function resolveDirectSource(
  source: MessageDeviceSourceWire | null | undefined,
  catalog: QqClientBuildCatalog,
  overrides?: Readonly<Record<string, MessageDeviceOverride>> | null,
  offlineCluster?: OfflineClientClusterKind | null,
  options?: ResolveDeviceSourceOptions,
): DeviceSourcePresentation | null {
  const fromAppId = normalizePositiveInt(source?.fromAppId) ?? null;
  const fromInstIdNum = normalizePositiveInt(source?.fromInstId);
  const fromInstId = fromInstIdNum ? String(fromInstIdNum) : null;
  const hostPlatform = normalizeHostPlatform(source?.hostPlatform) ?? null;
  const knownWeq = Boolean(options?.isSentFromWeq || source?.sentFromWeq);
  const suppressAndroidCluster = Boolean(knownWeq || options?.isSelf);
  const sendType = normalizeSendType(options?.sendType);
  const allowLocalSendType = options?.allowLocalSendType !== false;
  const usableLiveCluster =
    source?.liveCluster && !(suppressAndroidCluster && source.liveCluster === 'android-main')
      ? source.liveCluster
      : null;
  const usableOfflineCluster =
    offlineCluster && !(suppressAndroidCluster && offlineCluster === 'android-main')
      ? offlineCluster
      : null;

  if (!fromAppId && !fromInstId && !usableLiveCluster) {
    if (hostPlatform) return resolveHostPlatformFallback(hostPlatform, null);
    if (knownWeq) return resolveLocalClientFallback(null);
    if (usableOfflineCluster)
      return resolveClusterFallback(usableOfflineCluster, null, 'offline-40801');
    if (sendType === 1 && allowLocalSendType && !suppressAndroidCluster)
      return resolveLocalClientFallback(null);
    return null;
  }

  if (fromAppId === 3091) {
    if (usableOfflineCluster === 'bot') {
      return resolveClusterFallback('bot', fromAppId, 'offline-40801', fromInstId);
    }
    return {
      iconKind: null,
      entityKind: 'bot-candidate',
      inferred: true,
      iconLabel: null,
      menuLabel: '机器人候选',
      platformLabel: '机器人候选',
      versionLabel: null,
      originLabel: '实时来源标识',
      matchKind: 'app-id',
      fromInstId,
      fromAppId,
    };
  }
  if (fromAppId === 1016) {
    return {
      iconKind: 'official',
      entityKind: 'official',
      inferred: false,
      iconLabel: '公众号',
      menuLabel: '公众号',
      platformLabel: '公众号',
      versionLabel: null,
      originLabel: '实时来源标识',
      matchKind: 'app-id',
      fromInstId,
      fromAppId,
    };
  }
  // 服务端系统代发或兼容提示（如 3233 好友验证/通过、3130 位置共享兼容文本）不对应真实发送端，短路阻断旧 liveCluster 与离线 40801 回退。
  if (systemDeviceFromAppIdKind(fromAppId) !== null) {
    return null;
  }

  const auto = fromInstId ? resolveQqClientBuild(fromInstId, catalog) : null;
  const override = fromInstId && overrides ? (overrides[fromInstId] ?? null) : null;

  if (override) {
    const label = override.label.trim();
    const overrideForms = override.form ? [override.form] : undefined;
    const { iconKind, iconForm } = iconMetaForPlatform(
      override.platform,
      override.product,
      overrideForms,
    );
    const fallbackPlatform = platformLabelOf(override.platform, override.product, overrideForms);
    const menuLabel = label || fallbackPlatform;
    return {
      iconKind,
      inferred: false,
      ...(iconForm ? { iconForm } : {}),
      iconLabel: menuLabel,
      menuLabel,
      platformLabel: fallbackPlatform,
      versionLabel: label || null,
      originLabel: '已手动标注',
      matchKind: 'override',
      fromInstId,
      fromAppId,
      autoBuild: auto?.build ?? null,
      autoMatchKind: auto?.matchKind ?? 'unknown',
      override,
    };
  }

  // 实测经典版 PCQQ 9.7.25 群聊固定发出 from_appid=1 / from_instid=1、私聊仅 from_appid=1；暂未排除 TIM PC 同用该标识。
  if (fromAppId === 1 && (!fromInstId || fromInstId === '1')) {
    return {
      iconKind: 'windows',
      inferred: true,
      iconLabel: 'Windows 经典端',
      menuLabel: 'Windows 经典端',
      platformLabel: '经典 Windows 桌面端（PCQQ / TIM）',
      versionLabel: null,
      originLabel: '实时来源标识',
      matchKind: 'app-id',
      fromInstId,
      fromAppId,
      ...(fromInstId ? { autoBuild: null, autoMatchKind: 'unknown' as const } : {}),
    };
  }

  if (fromAppId === 1001 || (auto && auto.matchKind !== 'unknown')) {
    if (auto?.matchKind === 'verified') {
      const b = auto.build;
      const version = formatBuildVersion(b);
      const menuLabel = compactMenuText(b.platform, b.product, b.forms, version, false, b.channels);
      const { iconKind, iconForm } = iconMetaForPlatform(b.platform, b.product, b.forms);
      return {
        iconKind,
        inferred: false,
        ...(iconForm ? { iconForm } : {}),
        iconLabel: menuLabel,
        menuLabel,
        platformLabel: platformLabelOf(b.platform, b.product, b.forms),
        versionLabel: b.versions.length ? b.versions.join(' / ') : null,
        originLabel: '已核验记录',
        matchKind: 'verified',
        fromInstId,
        fromAppId,
        autoBuild: b,
        autoMatchKind: 'verified',
      };
    }
    if (auto?.matchKind === 'inferred') {
      const b = auto.build;
      const version = formatBuildVersion(b);
      const isBuildOnly = !b.versions?.length && !b.versionRange && Boolean(b.buildNumber);
      const menuLabel = compactMenuText(
        b.platform,
        b.product,
        b.forms,
        version,
        isBuildOnly,
        b.channels,
      );
      const { iconKind, iconForm } = iconMetaForPlatform(b.platform, b.product, b.forms);
      return {
        iconKind,
        inferred: true,
        ...(iconForm ? { iconForm } : {}),
        iconLabel: menuLabel,
        menuLabel,
        platformLabel: platformLabelOf(b.platform, b.product, b.forms),
        versionLabel: version,
        originLabel: deviceInferenceLabel(b.inference),
        matchKind: 'inferred',
        fromInstId,
        fromAppId,
        autoBuild: b,
        autoMatchKind: 'inferred',
      };
    }
  }

  if (!fromInstId && hostPlatform) {
    return resolveHostPlatformFallback(hostPlatform, fromAppId);
  }
  if (!fromInstId && knownWeq) {
    return resolveLocalClientFallback(fromAppId);
  }
  // 构建号未收录时也保留实时或本地端簇；私聊 166 通常缺省构建号。
  if (usableLiveCluster) {
    return resolveClusterFallback(usableLiveCluster, fromAppId, 'live-flags', fromInstId);
  }
  if (usableOfflineCluster) {
    return resolveClusterFallback(usableOfflineCluster, fromAppId, 'offline-40801', fromInstId);
  }
  if (!fromInstId && sendType === 1 && allowLocalSendType && !suppressAndroidCluster) {
    return resolveLocalClientFallback(fromAppId);
  }

  if (fromInstId) {
    return {
      iconKind: 'unknown',
      inferred: true,
      iconLabel: `未知端 ${fromInstId}`,
      menuLabel: `未知端 ${fromInstId}`,
      platformLabel: '未知客户端',
      versionLabel: null,
      originLabel: '暂未收录的客户端构建号',
      matchKind: 'unknown',
      fromInstId,
      fromAppId,
      autoBuild: null,
      autoMatchKind: 'unknown',
    };
  }

  return null;
}

export function productLabel(product?: QqClientProduct): string {
  return PRODUCT_LABELS[product ?? 'qq'];
}

export const DEVICE_BUILD_SOURCE_LABELS: Readonly<Record<string, string>> = {
  weq: 'WeQ 核验锚点',
  qqdecoder: 'CattaFish/qqDecoder',
  'qqnt-patcher': 'CattaFish/QQNT-Patcher',
  'qqnt-patcher-android': 'CattaFish/QQNT-Patcher（明确标注 Android）',
  'napcat-reference': 'NapCat 历史参考表（已归档）',
  'official-android': 'QQ 官方 Android',
  'official-desktop': 'QQ 官方桌面端',
  'qq-subid-supplement': 'GuZhi223 补充表（已归档）',
  'harmony-profiles': '鸿蒙 QQ 手机和平板公开配置',
  'shirobot-presets': 'ShiroBot 预设',
  'android-store-yingyongbao': '应用宝',
  'android-store-huawei': '华为应用市场',
  'android-store-vivo': 'vivo 应用商店',
  'android-store-appchina': '应用汇',
  'telegram-qq-updatelog': 'QQ 更新日志',
};

export function deviceInferenceLabel(inference: QqClientBuildInference['inference']): string {
  return inference.rule === 'harmony-cross-evidence' ? '根据多项证据推断' : '按同批次规则推断';
}

export function deviceBuildEvidence(
  build: QqClientBuild | QqClientBuildInference | null | undefined,
  catalog?: QqClientBuildCatalog,
) {
  if (!build) return null;
  const sources =
    'sources' in build
      ? build.sources.map((key) => ({
          key,
          label: DEVICE_BUILD_SOURCE_LABELS[key] ?? key,
          url: catalog?.sources[key] ?? null,
        }))
      : [];
  return {
    versions: build.versions ?? [],
    versionRange: 'versionRange' in build ? (build.versionRange ?? null) : null,
    sources,
    releaseDates: 'releaseDates' in build ? (build.releaseDates ?? []) : [],
    packages: 'packages' in build ? (build.packages ?? []) : [],
    beta: build.beta === true,
    inference: 'inference' in build ? build.inference : null,
  };
}

export function liveDeviceClusterLabel(
  cluster: OfflineClientClusterKind | undefined,
): string | null {
  if (cluster === 'android-main') return 'Android 主线';
  if (cluster === 'ios-ipad') return 'iOS / iPad';
  if (cluster === 'desktop') return '桌面端';
  if (cluster === 'bot') return '机器人';
  return null;
}
