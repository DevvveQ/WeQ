import {
  bundledQqClientBuildCatalog,
  resolveQqClientBuild,
  type QqClientBuild,
  type QqClientBuildCatalog,
  type QqClientBuildInference,
  type QqClientPlatform,
  type QqClientProduct,
} from '@weq/codec/qq-client-builds';

export interface MessageDeviceSourceWire {
  fromAppId?: number;
  fromInstId?: number;
}

export interface MessageDeviceSourceRecord extends MessageDeviceSourceWire {
  capturedAt: number;
}

export interface MessageDeviceOverride {
  subAppId: string;
  platform: QqClientPlatform | 'unknown';
  product?: QqClientProduct;
  label: string;
  updatedAt: number;
}

export type DeviceSourceIconKind =
  | 'windows'
  | 'macos'
  | 'linux'
  | 'android'
  | 'ios'
  | 'harmonyos'
  | 'pad'
  | 'watch'
  | 'bot'
  | 'official';

export interface DeviceSourcePresentation {
  /** 主聊天流展示图标；未知端返回 null，主聊天流不展示文字或未知占位。 */
  iconKind: DeviceSourceIconKind | null;
  /** 主聊天流图标悬停提示与无障碍名称。 */
  iconLabel: string | null;
  /** 右键／长按菜单底部元数据行的简洁文案（平台 + 具体版本号，不含内部术语）。 */
  menuLabel: string | null;
  /** 详情页展示的平台/形态名称。 */
  platformLabel: string;
  /** 详情页展示的版本说明；推断记录缺失版本时不补造。 */
  versionLabel: string | null;
  /** 面向用户的直白来源说明。 */
  originLabel: string;
  /** 是否来自已核验精确表。 */
  matchKind: 'verified' | 'inferred' | 'override' | 'app-id' | 'unknown';
  /** 原始构建号（仅非空有效值）。 */
  fromInstId: string | null;
  fromAppId: number | null;
  /** 自动查表或推断结果（即使存在手动标注也保留供纠错对照）。 */
  autoBuild?: QqClientBuild | QqClientBuildInference | null;
  autoMatchKind?: 'verified' | 'inferred' | 'unknown';
  override?: MessageDeviceOverride | null;
}

export interface OfflineClientClusterHint {
  kind: 'android-main' | 'desktop' | 'ios-ipad' | 'bot';
  label: string;
  basis: string;
  note: string;
  botType?: 1 | 2;
  /** 私聊收到纯文本 40013=0 为较干净参考，群聊为较弱参考。 */
  scope: 'c2c' | 'group';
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

export function normalizePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d{1,12}$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function platformLabelOf(
  platform: QqClientPlatform | 'unknown',
  product?: QqClientProduct,
  forms?: readonly string[],
): string {
  if (product === 'watch') return 'QQ 手表';
  if (product === 'tim') {
    return `${PLATFORM_LABELS[platform]} TIM`;
  }
  if (forms?.length === 1 && forms[0] === 'pad') {
    if (platform === 'ios') return 'iPad QQ';
    if (platform === 'android') return 'Android 平板 QQ';
  }
  if (product === 'hd') return `${PLATFORM_LABELS[platform]} QQ HD`;
  if (platform === 'unknown') return '未知平台';
  return `${PLATFORM_LABELS[platform]} QQ`;
}

function iconKindForPlatform(
  platform: QqClientPlatform | 'unknown',
  product?: QqClientProduct,
  forms?: readonly string[],
): DeviceSourceIconKind | null {
  if (product === 'watch') return 'watch';
  if (forms?.length === 1 && forms[0] === 'pad') return 'pad';
  switch (platform) {
    case 'windows':
    case 'macos':
    case 'linux':
    case 'android':
    case 'ios':
    case 'harmonyos':
      return platform;
    default:
      return null;
  }
}

function formatBuildVersion(
  build: Pick<QqClientBuild, 'versions'> | Pick<QqClientBuildInference, 'versions' | 'buildNumber'>,
): string | null {
  const versions = 'versions' in build ? build.versions : undefined;
  if (versions?.length) return versions.at(-1) ?? null;
  if ('buildNumber' in build && build.buildNumber) return `构建 ${build.buildNumber}`;
  return null;
}

function compactMenuText(
  platform: QqClientPlatform | 'unknown',
  product?: QqClientProduct,
  forms?: readonly string[],
  version?: string | null,
): string {
  const base = platformLabelOf(platform, product, forms);
  return version ? `${base} ${version}` : base;
}

/**
 * 将实时捕获的 `(fromAppId, fromInstId)` 解析为面向用户的三层展示信息。
 * 不向主展示与常规菜单暴露内部规则名、层号或置信度术语。
 */
export function resolveDeviceSourcePresentation(
  source: MessageDeviceSourceWire | null | undefined,
  catalog: QqClientBuildCatalog = bundledQqClientBuildCatalog,
  overrides?: Readonly<Record<string, MessageDeviceOverride>> | null,
): DeviceSourcePresentation | null {
  if (!source) return null;
  const fromAppId = normalizePositiveInt(source.fromAppId) ?? null;
  const fromInstIdNum = normalizePositiveInt(source.fromInstId);
  const fromInstId = fromInstIdNum ? String(fromInstIdNum) : null;
  if (!fromAppId && !fromInstId) return null;

  if (fromAppId === 3091) {
    return {
      iconKind: 'bot',
      iconLabel: '机器人',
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
    const iconKind = iconKindForPlatform(override.platform, override.product);
    const fallbackPlatform = platformLabelOf(override.platform, override.product);
    const menuLabel = label || fallbackPlatform;
    return {
      iconKind,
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

  if (fromAppId === 1001 || (fromAppId === null && auto && auto.matchKind !== 'unknown')) {
    if (auto?.matchKind === 'verified') {
      const b = auto.build;
      const version = formatBuildVersion(b);
      const menuLabel = compactMenuText(b.platform, b.product, b.forms, version);
      return {
        iconKind: iconKindForPlatform(b.platform, b.product, b.forms),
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
      const menuLabel = compactMenuText(b.platform, b.product, b.forms, version);
      return {
        iconKind: iconKindForPlatform(b.platform, b.product, b.forms),
        iconLabel: menuLabel,
        menuLabel,
        platformLabel: platformLabelOf(b.platform, b.product, b.forms),
        versionLabel: version,
        originLabel: '按同批次规则推断',
        matchKind: 'inferred',
        fromInstId,
        fromAppId,
        autoBuild: b,
        autoMatchKind: 'inferred',
      };
    }
  }

  if (fromInstId) {
    return {
      iconKind: null,
      iconLabel: null,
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

function readVarint(bytes: Uint8Array, offset: number): { value: bigint; next: number } | null {
  let result = 0n;
  let shift = 0n;
  let cursor = offset;
  while (cursor < bytes.length && shift < 70n) {
    const byte = bytes[cursor++]!;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: cursor };
    shift += 7n;
  }
  return null;
}

function skipWireValue(bytes: Uint8Array, offset: number, wireType: number): number | null {
  switch (wireType) {
    case 0: {
      const varint = readVarint(bytes, offset);
      return varint ? varint.next : null;
    }
    case 1:
      return offset + 8 <= bytes.length ? offset + 8 : null;
    case 2: {
      const length = readVarint(bytes, offset);
      if (!length) return null;
      const len = Number(length.value);
      if (!Number.isSafeInteger(len) || len < 0 || length.next + len > bytes.length) return null;
      return length.next + len;
    }
    case 5:
      return offset + 4 <= bytes.length ? offset + 4 : null;
    default:
      return null;
  }
}

/** 读取 40801 内层字段是否显式出现（包括值为 0 / false 的键）。 */
function parse40801TagPresence(bytes: Uint8Array): { tags: Set<number>; botType?: number } {
  const tags = new Set<number>();
  let botType: number | undefined;
  let inner: Uint8Array | null = null;
  let offset = 0;
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset);
    if (!key) break;
    const tag = Number(key.value >> 3n);
    const wireType = Number(key.value & 7n);
    if (tag === 40801 && wireType === 2) {
      const length = readVarint(bytes, key.next);
      if (!length) break;
      const len = Number(length.value);
      if (!Number.isSafeInteger(len) || len < 0 || length.next + len > bytes.length) break;
      inner = bytes.subarray(length.next, length.next + len);
      break;
    }
    const next = skipWireValue(bytes, key.next, wireType);
    if (next === null) break;
    offset = next;
  }
  if (!inner) return { tags };
  offset = 0;
  while (offset < inner.length) {
    const key = readVarint(inner, offset);
    if (!key) break;
    const tag = Number(key.value >> 3n);
    const wireType = Number(key.value & 7n);
    tags.add(tag);
    if (tag === 52346 && wireType === 2) {
      const length = readVarint(inner, key.next);
      if (!length) break;
      const len = Number(length.value);
      if (!Number.isSafeInteger(len) || len < 0 || length.next + len > inner.length) break;
      const sub = inner.subarray(length.next, length.next + len);
      let subOffset = 0;
      while (subOffset < sub.length) {
        const subKey = readVarint(sub, subOffset);
        if (!subKey) break;
        const subTag = Number(subKey.value >> 3n);
        const subWire = Number(subKey.value & 7n);
        if (subTag === 29101 && subWire === 0) {
          const val = readVarint(sub, subKey.next);
          if (val) botType = Number(val.value);
          break;
        }
        const subNext = skipWireValue(sub, subKey.next, subWire);
        if (subNext === null) break;
        subOffset = subNext;
      }
      offset = length.next + len;
      continue;
    }
    const next = skipWireValue(inner, key.next, wireType);
    if (next === null) break;
    offset = next;
  }
  return { tags, botType };
}

function decodeHexBytes(hex: string): Uint8Array | null {
  const clean = hex.trim();
  if (!clean || clean.length % 2 !== 0 || !/^[\da-f]+$/i.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let index = 0; index < out.length; index++) {
    out[index] = Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

function recordIntColumn(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value);
  return null;
}

const CLUSTER_NOTE_C2C =
  '仅依据本地消息特征字段推断，不区分 iPhone 与 iPad；若实时抓包已捕获到具体构建号，以实时记录为准。';
const CLUSTER_NOTE_GROUP =
  '群聊消息特征易受群名牌字段影响，参考准确性低于私聊纯文本；若实时抓包已捕获到具体构建号，以实时记录为准。';
const ANDROID_EXTRA_TAGS = [41519, 41520, 41521, 41522, 41523, 41524, 41525, 41532] as const;

/**
 * 仅针对纯文本（40011/40012 = 2/1，优先私聊 40013=0）与明确机器人扩展 52346.29101
 * 给出本地 40801 参考端簇推断，仅用于「查看详情 → 设备来源」。
 */
export function inferOfflineClientCluster(
  table: string,
  columns: Readonly<Record<string, unknown>>,
): OfflineClientClusterHint | null {
  const scope = table === 'c2c_msg_table' ? 'c2c' : table === 'group_msg_table' ? 'group' : null;
  if (!scope) return null;
  const rawBlob = columns['40801'];
  const bytes =
    rawBlob instanceof Uint8Array
      ? rawBlob
      : rawBlob &&
          typeof rawBlob === 'object' &&
          'data' in rawBlob &&
          typeof (rawBlob as { data: unknown }).data === 'string'
        ? decodeHexBytes((rawBlob as { data: string }).data)
        : null;
  if (!bytes?.length) return null;

  const { tags, botType } = parse40801TagPresence(bytes);
  if (botType === 1 || botType === 2) {
    return {
      kind: 'bot',
      botType,
      label: botType === 1 ? '第三方机器人' : '小Q（官方 AI）',
      basis: `40801.52346.29101=${botType}`,
      note: '来自本地消息的机器人扩展字段。',
      scope,
    };
  }

  const msgType = recordIntColumn(columns['40011']);
  const subType = recordIntColumn(columns['40012']);
  const sendType = recordIntColumn(columns['40013']);
  // 仅限收到的纯文本消息（40013=0 且 40011/40012 = 2/1），排除媒体/转发及本人历史发包指纹。
  if (msgType !== 2 || subType !== 1 || sendType !== 0) return null;

  const has41511 = tags.has(41511);
  const has41512 = tags.has(41512);
  const has41521 = tags.has(41521);
  const has41532 = tags.has(41532);
  const has41531 = tags.has(41531);
  const presentExtra = ANDROID_EXTRA_TAGS.filter((tag) => tags.has(tag));
  const note = scope === 'c2c' ? CLUSTER_NOTE_C2C : CLUSTER_NOTE_GROUP;

  if (scope === 'c2c') {
    if (has41511 && has41512 && presentExtra.length > 0) {
      return {
        kind: 'android-main',
        label: 'Android 主线特征',
        basis: `含 41511, 41512, ${presentExtra.join(', ')}`,
        note,
        scope,
      };
    }
    if (has41511 && has41512 && presentExtra.length === 0) {
      return {
        kind: 'ios-ipad',
        label: 'iOS / iPad 特征',
        basis: '含 41511, 41512，缺 41519..41525 与 41532',
        note,
        scope,
      };
    }
    if (has41511 && !has41512 && presentExtra.length === 0) {
      return {
        kind: 'desktop',
        label: '桌面端特征',
        basis: '仅含 41511，缺 41512 与移动端扩展键',
        note,
        scope,
      };
    }
    return null;
  }

  if (has41511 && has41512 && (has41521 || has41532)) {
    return {
      kind: 'android-main',
      label: 'Android 主线特征',
      basis: `含 41511, 41512${has41521 ? ', 41521' : ''}${has41532 ? ', 41532' : ''}`,
      note,
      scope,
    };
  }
  if (has41511 && has41512 && !has41521 && !has41532) {
    return {
      kind: 'ios-ipad',
      label: 'iOS / iPad 特征',
      basis: '含 41511, 41512，缺 41521 与 41532',
      note,
      scope,
    };
  }
  if (!has41511 && !has41512 && !has41521 && !has41532 && has41531) {
    return {
      kind: 'desktop',
      label: '桌面端特征',
      basis: '仅含 41531，缺 41511, 41512, 41521, 41532',
      note,
      scope,
    };
  }
  return null;
}
