import {
  bundledQqClientBuildCatalog,
  resolveQqClientBuild,
  type QqClientBuild,
  type QqClientBuildCatalog,
  type QqClientBuildInference,
  type QqClientPlatform,
  type QqClientProduct,
} from '@weq/codec/qq-client-builds';
import {
  ANY_CLIENT_POSSIBLE,
  analyzeOfflineClientCluster,
  analyzeOfflineClientClusterFromBlob,
  describeClusterPossibilities,
  inferLiveClientClusterFromElems,
  inferOfflineClientCluster,
  inferOfflineClientClusterFromBlob,
  type LiveWireClientClusterHint,
  type OfflineClientClusterAnalysis,
  type OfflineClientClusterDiagnostic,
  type OfflineClientClusterHint,
  type OfflineClientClusterKind,
} from '@weq/codec/client-cluster';

export {
  ANY_CLIENT_POSSIBLE,
  analyzeOfflineClientCluster,
  analyzeOfflineClientClusterFromBlob,
  describeClusterPossibilities,
  inferLiveClientClusterFromElems,
  inferOfflineClientCluster,
  inferOfflineClientClusterFromBlob,
  type LiveWireClientClusterHint,
  type OfflineClientClusterAnalysis,
  type OfflineClientClusterDiagnostic,
  type OfflineClientClusterHint,
  type OfflineClientClusterKind,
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

/** 主聊天流设备来源图标；机器人（3091 或 52346.29101）留空仅保留发言者行 .bot-badge。 */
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
}

export interface DeviceSourcePresentation {
  /** 主聊天流展示图标；机器人返回 null（由发言者行 .bot-badge 承担）。 */
  iconKind: DeviceSourceIconKind | null;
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

function formatBuildVersion(
  build: Pick<QqClientBuild, 'versions'> | Pick<QqClientBuildInference, 'versions' | 'buildNumber'>,
): string | null {
  const versions = 'versions' in build ? build.versions : undefined;
  if (versions?.length) return versions.at(-1) ?? null;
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
  const withChannel = (base: string) => (channelText ? `${base} · ${channelText}` : base);
  if (isBuildOnlyInference && version) {
    const shortName =
      product === 'watch' ? 'QQ 手表' : product === 'tim' ? 'TIM' : PLATFORM_LABELS[platform];
    return withChannel(`${shortName} · ${version}`);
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
  const menuLabel = (label: string) => (fromInstId ? `${label} · ${fromInstId}` : label);
  switch (cluster) {
    case 'bot':
      return {
        iconKind: null,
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
  const suffix = ` · 本段第 ${hint.group} 组`;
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
    if (sendType === 1 && !suppressAndroidCluster) return resolveLocalClientFallback(null);
    return null;
  }

  if (fromAppId === 3091) {
    return {
      iconKind: null,
      iconLabel: null,
      menuLabel: '机器人',
      platformLabel: '机器人',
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
      const isBuildOnly = !b.versions?.length && Boolean(b.buildNumber);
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
  if (!fromInstId && sendType === 1 && !suppressAndroidCluster) {
    return resolveLocalClientFallback(fromAppId);
  }

  if (fromInstId) {
    return {
      iconKind: 'unknown',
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
  'qq-subid-supplement': 'GuZhi223 补充表',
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

export interface DeviceCaptureCoverageInfo {
  hasRecords: boolean;
  earliestAt: number | null;
  latestAt: number | null;
  prevAt: number | null;
  nextAt: number | null;
}

export interface DeviceLiveCaptureInfo {
  enabled: boolean;
  coverage: DeviceCaptureCoverageInfo;
}

export interface DeviceSectionGapExplanation {
  reason: string;
  possibleClients: string;
}

export interface DeviceOverrideGapExplanation {
  reason: string;
  possibleClients: string | null;
}

const CAPTURE_GAP_THRESHOLD_MS = 60_000;

export function describePossibleClientsFallback(input: {
  liveCluster?: OfflineClientClusterKind | null;
  offlineCluster?: OfflineClientClusterKind | null;
  offlineDiagnostic?: OfflineClientClusterDiagnostic | null;
  scope?: 'group' | 'c2c';
  isSelfOrOtherEnd?: boolean;
}): string {
  const usableLive =
    input.liveCluster && !(input.isSelfOrOtherEnd && input.liveCluster === 'android-main')
      ? input.liveCluster
      : null;
  const usableOffline =
    input.offlineCluster && !(input.isSelfOrOtherEnd && input.offlineCluster === 'android-main')
      ? input.offlineCluster
      : null;
  const cluster = usableLive ?? usableOffline;
  if (cluster) {
    return describeClusterPossibilities(cluster, input.scope, {
      isSelfOrOtherEnd: input.isSelfOrOtherEnd,
    });
  }
  return input.offlineDiagnostic?.possibleClients ?? ANY_CLIENT_POSSIBLE;
}

/** 为「实时来源记录」栏生成信息不足的原因与可能客户端说明；信息充分时返回 null。 */
export function describeLiveSourceGap(input: {
  live: MessageDeviceSourceWire | null;
  resolved: DeviceSourcePresentation | null;
  liveCapture?: DeviceLiveCaptureInfo | null;
  msgTimeMs?: number | null;
  scope?: 'group' | 'c2c';
  hasTarget: boolean;
  isForwardSnapshot: boolean;
  localSent: boolean;
  isRoaming: boolean;
  isSentFromWeq: boolean;
  isSelfOrOtherEnd?: boolean;
  detailsLoading: boolean;
  detailsError: boolean;
  offlineCluster?: OfflineClientClusterKind | null;
  offlineDiagnostic?: OfflineClientClusterDiagnostic | null;
  formatTime: (ms: number) => string;
}): DeviceSectionGapExplanation | null {
  if (input.detailsLoading && !input.live) return null;
  const fallbackClients = describePossibleClientsFallback({
    liveCluster: input.live?.liveCluster,
    offlineCluster: input.offlineCluster,
    offlineDiagnostic: input.offlineDiagnostic,
    scope: input.scope,
    isSelfOrOtherEnd: input.isSelfOrOtherEnd,
  });

  const resolved = input.resolved;
  // sequenceHint 与 sendType=1（local-client）在 live 为空时也能生成 resolved，优先按对应分支解释。
  if (!input.live && resolved?.matchKind !== 'sequence' && resolved?.matchKind !== 'local-client') {
    if (input.detailsError && input.hasTarget) {
      return {
        reason: '读取实时来源记录失败，暂时无法确认是否存在构建号或实时端特征。',
        possibleClients: fallbackClients,
      };
    }
    if (input.isForwardSnapshot) {
      return {
        reason: '转发包里的快照消息没有独立的实时来源记录（仅原消息在原会话实时收到时才有记录）。',
        possibleClients: fallbackClients,
      };
    }
    if (input.localSent) {
      return {
        reason: '本地发送缓存消息尚未关联到实时回推记录，暂无捕获到的构建号。',
        possibleClients: input.isSentFromWeq
          ? '本机 WeQ 发送的消息（具体客户端取决于宿主系统或后续回推的构建号）'
          : fallbackClients,
      };
    }
    if (input.isRoaming) {
      return {
        reason: '这条消息来自漫游补拉，未经过实时推送通道，因此没有捕获到构建号。',
        possibleClients: fallbackClients,
      };
    }
    if (!input.hasTarget) {
      return {
        reason: '当前来源没有可查询的本地实时来源索引。',
        possibleClients: fallbackClients,
      };
    }
    const capture = input.liveCapture;
    if (capture && input.msgTimeMs && input.msgTimeMs > 0 && capture.coverage.hasRecords) {
      const { earliestAt, latestAt, prevAt, nextAt } = capture.coverage;
      if (earliestAt !== null && input.msgTimeMs < earliestAt) {
        return {
          reason: `消息发送时间早于本机首次实时捕获（${input.formatTime(earliestAt)}，北京时间），当时尚未开始记录。`,
          possibleClients: fallbackClients,
        };
      }
      if (
        prevAt !== null &&
        nextAt !== null &&
        input.msgTimeMs > prevAt &&
        input.msgTimeMs < nextAt &&
        nextAt - prevAt >= CAPTURE_GAP_THRESHOLD_MS
      ) {
        return {
          reason: `消息发送前后（${input.formatTime(prevAt)} 至 ${input.formatTime(nextAt)}，北京时间）本机未收到任何实时推送，当时可能处于 WeQ 未运行、重启或断线期间，或该时段恰好无其他新消息。`,
          possibleClients: fallbackClients,
        };
      }
      if (latestAt !== null && input.msgTimeMs > latestAt) {
        return {
          reason: `消息发送时间晚于当前最新捕获记录（${input.formatTime(latestAt)}，北京时间），实时记录可能尚未写入或采集暂未恢复。`,
          possibleClients: fallbackClients,
        };
      }
    }
    if (capture && !capture.enabled) {
      return {
        reason: '当前未开启完整模式实时采集，不会记录新消息的发送端构建号。',
        possibleClients: fallbackClients,
      };
    }
    if (capture && !capture.coverage.hasRecords) {
      return {
        reason: '本机尚未捕获到任何实时来源记录（可能刚开启完整模式，或尚未收到新推送）。',
        possibleClients: fallbackClients,
      };
    }
    return {
      reason: capture
        ? '当时完整模式有其他实时捕获，但未收到这条消息（可能为历史补拉、非实时推送帧、未采集的消息类型，或先由 QQ 客户端落库）。'
        : '未捕获到此消息的实时发送端记录（仅完整模式在线实时收到的消息可记录构建号）。',
      possibleClients: fallbackClients,
    };
  }

  if (!resolved) {
    return {
      reason: '已记录实时帧元数据，但未携带构建号（from_instid），实时元素组合也未命中端簇规则。',
      possibleClients: fallbackClients,
    };
  }

  switch (resolved.matchKind) {
    case 'override':
      if (resolved.override?.platform === 'unknown') {
        const auto = resolved.autoBuild;
        return {
          reason: '手动标注未指定具体平台，仅作自定义备注展示。',
          possibleClients: auto
            ? `${PLATFORM_LABELS[auto.platform]}${auto.product ? ` ${productLabel(auto.product)}` : ''}（自动匹配原值）`
            : fallbackClients,
        };
      }
      return null;
    case 'verified': {
      const autoBuild = resolved.autoBuild;
      const missingVersion = !autoBuild?.versions?.length;
      const formsCount = autoBuild && 'forms' in autoBuild ? (autoBuild.forms?.length ?? 0) : 0;
      const multiForm = formsCount > 1;
      const unknownMobileForm = Boolean(
        formsCount === 0 &&
          autoBuild?.platform &&
          supportsDeviceForm(autoBuild.platform, autoBuild.product),
      );
      if (!missingVersion && !multiForm && !unknownMobileForm) return null;
      const parts = ['构建号已收录'];
      if (missingVersion) parts.push('当前目录尚未登记具体营销版本号');
      if (multiForm) parts.push('手机与平板共用该构建号，无法进一步区分形态');
      else if (unknownMobileForm) parts.push('当前目录未标明手机或平板形态');
      return {
        reason: `${parts.join('，')}。`,
        possibleClients:
          multiForm || unknownMobileForm
            ? `${resolved.platformLabel}（手机或平板）`
            : resolved.platformLabel,
      };
    }
    case 'inferred': {
      const autoBuild = resolved.autoBuild;
      const inference = autoBuild && 'inference' in autoBuild ? autoBuild.inference : null;
      const hasVersionHint =
        inference?.rule === 'harmony-cross-evidence' && Boolean(inference.versionHint);
      const missingVersion = !autoBuild?.versions?.length;
      const noUniqueForm = !(autoBuild && 'forms' in autoBuild && autoBuild.forms?.length === 1);
      const parts: string[] = ['该构建号未在已核验清单中直接登记，当前结果由规则推断'];
      if (hasVersionHint) {
        parts.push('鸿蒙推测版本仅供参考，不向相邻编号外推');
      } else if (inference?.rule === 'harmony-cross-evidence') {
        parts.push('未登记对应版本号，不向相邻编号外推');
      } else if (missingVersion) {
        parts.push('缺少具体营销版本号');
      }
      if (
        noUniqueForm &&
        autoBuild?.platform &&
        supportsDeviceForm(autoBuild.platform, autoBuild.product)
      ) {
        parts.push('无法区分手机与平板形态');
      }
      return {
        reason: `${parts.join('，')}。`,
        possibleClients:
          autoBuild?.platform &&
          noUniqueForm &&
          supportsDeviceForm(autoBuild.platform, autoBuild.product)
            ? `${PLATFORM_LABELS[autoBuild.platform]} 手机或平板 ${productLabel(autoBuild.product)}`
            : resolved.platformLabel,
      };
    }
    case 'app-id':
      if (resolved.fromAppId === 1) {
        return {
          reason: '仅捕获到经典来源标识（from_appid=1），无具体构建号与版本号。',
          possibleClients: '经典版 PCQQ（已实测 9.7.25），暂未排除 TIM PC',
        };
      }
      if (resolved.fromAppId === 3091) {
        return {
          reason: '来源标识为机器人（3091），不包含具体运行平台或客户端版本。',
          possibleClients: '第三方机器人或官方机器人',
        };
      }
      if (resolved.fromAppId === 1016) {
        return {
          reason: '来源标识为公众号（1016），不包含具体客户端版本。',
          possibleClients: '公众号服务端消息',
        };
      }
      return null;
    case 'unknown':
      return {
        reason: `构建号 ${resolved.fromInstId ?? '未知'} 暂未收录在当前构建目录中，也未命中已验证的同批次规则（可能是新版本、特殊渠道、内测版或未登记产品线）。`,
        possibleClients: fallbackClients,
      };
    case 'host-platform':
      return {
        reason:
          '本机 WeQ 发出时未回推真实构建号（私聊 166 常见），仅记录了宿主系统，无 QQ 版本号。',
        possibleClients: `${resolved.platformLabel}（本机 WeQ 发送）`,
      };
    case 'local-client':
      return {
        reason: input.localSent
          ? '本地发送缓存尚未记录真实构建号，仅确认由本机 QQ 或未记录宿主系统的历史 WeQ 发出。'
          : '仅确认由本机 QQ 或未记录宿主系统的历史 WeQ 发出，缺少构建号与端特征。',
        possibleClients: '本机桌面端 QQ（Windows / macOS / Linux）或历史 WeQ 发送',
      };
    case 'live-flags':
      return {
        reason: resolved.fromInstId
          ? `构建号 ${resolved.fromInstId} 暂未收录，仅能依据实时元素特征给出粗略端簇。`
          : '实时消息未携带构建号（from_instid，常见于私聊 166/208），仅能依据元素特征给出粗略端簇。',
        possibleClients: fallbackClients,
      };
    case 'offline-40801':
      return {
        reason: resolved.fromInstId
          ? `构建号 ${resolved.fromInstId} 暂未收录，实时侧也未命中端簇规则，仅能依据本地 40801 字段给出粗略端簇。`
          : '实时侧未提供可用构建号或特征，仅能依据本地 40801 字段给出粗略端簇。',
        possibleClients: fallbackClients,
      };
    case 'sequence':
      return {
        reason: '本条消息缺少构建号与自身端特征，仅根据相邻私聊消息的平台推测。',
        possibleClients: input.live?.sequenceHint?.platform
          ? describeClusterPossibilities(input.live.sequenceHint.platform, input.scope, {
              isSelfOrOtherEnd: input.isSelfOrOtherEnd,
            })
          : fallbackClients,
      };
  }
}

/** 为「标注与纠错」栏不可用时提供具体原因与（确属信息不足时的）可能客户端。 */
export function describeOverrideGap(input: {
  canEditOverride: boolean;
  hasTarget: boolean;
  subAppId: string | null;
  live: MessageDeviceSourceWire | null;
  detailsLoading: boolean;
  detailsError: boolean;
  liveGap: DeviceSectionGapExplanation | null;
  possibleClients: string;
}): DeviceOverrideGapExplanation | null {
  if (input.canEditOverride) return null;
  if (!input.subAppId && input.detailsLoading) return null;
  const resolvedClients = input.liveGap?.possibleClients ?? input.possibleClients;
  if (!input.subAppId && input.detailsError && input.hasTarget) {
    return {
      reason: '读取构建号信息失败，请稍后重新打开详情查看。',
      possibleClients: resolvedClients,
    };
  }
  if (!input.subAppId) {
    const whyNoBuild = !input.live
      ? input.liveGap
        ? '未捕获到实时来源记录，具体原因见上方「实时来源记录」'
        : '缺少实时来源记录'
      : input.live.fromAppId === 1
        ? '经典端仅带 from_appid=1，未下发独立构建号'
        : input.live.fromAppId === 3091 || input.live.fromAppId === 1016
          ? `来源标识 ${input.live.fromAppId} 为机器人或公众号，不按构建号归类`
          : '服务端未在该实时消息中下发构建号（from_instid，私聊 166/208 常见）';
    return {
      reason: `当前消息未记录客户端构建号，暂不支持手动标注：${whyNoBuild}。手动标注按构建号保存在本机，所有账号共用。`,
      possibleClients: resolvedClients,
    };
  }
  return {
    reason: `当前视图不支持修改构建号（${input.subAppId}）的手动标注，请在原会话的消息详情中操作。`,
    possibleClients: input.liveGap ? input.liveGap.possibleClients : null,
  };
}
