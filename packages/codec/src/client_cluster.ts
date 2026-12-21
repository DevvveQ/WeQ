export type OfflineClientClusterKind = 'android-main' | 'desktop' | 'ios-ipad' | 'bot';

export type OfflineClientClusterScope = 'c2c' | 'group';

export interface OfflineClientClusterHint {
  kind: OfflineClientClusterKind;
  /** 主聊天流与右键菜单使用的简洁端名，不含内部层号或置信度术语。 */
  shortLabel: string;
  /** 详情页展示的完整特征名称。 */
  label: string;
  /** 面向用户的直白来源说明，与构建表同批次规则分开。 */
  originLabel: string;
  basis: string;
  note: string;
  botType?: 1 | 2;
  scope: OfflineClientClusterScope;
}

export interface Merged40801Fields {
  /** 合并全部重复 outer tag 40801 分项后的内层字段集合（含 0 / false 显式写入的键）。 */
  tags: Set<number>;
  /** 各分项出现的 41502 取值（如 0=装扮与设备，2=群名牌，22=机器人扩展）。 */
  protoVersions: Set<number>;
  /** 命中 52346.29101 时的机器人类型（1=第三方机器人，2=小Q）。 */
  botType?: number;
  /** 实际解析到的 outer tag 40801 分项数量。 */
  entryCount: number;
}

const CLUSTER_NOTE_C2C =
  '根据本地私聊纯文本的特征字段推断，不区分 iPhone 与 iPad；若实时记录已捕获具体构建号，以实时记录为准。';
const CLUSTER_NOTE_GROUP =
  '根据本地群聊纯文本或引用回复合并后的特征字段推断，不区分具体桌面系统或 iPhone / iPad；若实时记录已捕获具体构建号，以实时记录为准。';
const ORIGIN_LABEL = '根据本地消息特征推断';
const ANDROID_C2C_EXTRA_TAGS = [41519, 41520, 41521, 41522, 41523, 41524, 41525, 41532] as const;
const GROUP_DEVICE_HINT_TAGS = [
  41519, 41520, 41522, 41523, 41524, 41525, 41531, 41533, 41535,
] as const;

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

function parseBotInfo(bytes: Uint8Array): number | undefined {
  let offset = 0;
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset);
    if (!key) break;
    const tag = Number(key.value >> 3n);
    const wireType = Number(key.value & 7n);
    if (tag === 29101 && wireType === 0) {
      const value = readVarint(bytes, key.next);
      return value ? Number(value.value) : undefined;
    }
    const next = skipWireValue(bytes, key.next, wireType);
    if (next === null) break;
    offset = next;
  }
  return undefined;
}

/**
 * 解析并合并 `40801` 列中全部重复出现的 outer tag `40801` 分项。
 *
 * `group_msg_table` 常见第 1 项为群名牌/等级元数据（`41502=2`）、第 2 项才是装扮与设备标记
 * （`41502=0`），机器人消息另带 `41502=22, 52346={29101=1}` 分项；不能在首项命中后中断。
 */
export function parse40801MergedFields(bytes: Uint8Array): Merged40801Fields {
  const tags = new Set<number>();
  const protoVersions = new Set<number>();
  let botType: number | undefined;
  let entryCount = 0;

  let outerOffset = 0;
  while (outerOffset < bytes.length) {
    const key = readVarint(bytes, outerOffset);
    if (!key) break;
    const outerTag = Number(key.value >> 3n);
    const outerWire = Number(key.value & 7n);
    if (outerTag === 40801 && outerWire === 2) {
      const length = readVarint(bytes, key.next);
      if (!length) break;
      const len = Number(length.value);
      if (!Number.isSafeInteger(len) || len < 0 || length.next + len > bytes.length) break;
      const inner = bytes.subarray(length.next, length.next + len);
      entryCount += 1;

      let innerOffset = 0;
      while (innerOffset < inner.length) {
        const innerKey = readVarint(inner, innerOffset);
        if (!innerKey) break;
        const tag = Number(innerKey.value >> 3n);
        const wireType = Number(innerKey.value & 7n);
        tags.add(tag);
        if (tag === 41502 && wireType === 0) {
          const val = readVarint(inner, innerKey.next);
          if (!val) break;
          protoVersions.add(Number(val.value));
          innerOffset = val.next;
          continue;
        }
        if (tag === 52346 && wireType === 2) {
          const subLen = readVarint(inner, innerKey.next);
          if (!subLen) break;
          const size = Number(subLen.value);
          if (!Number.isSafeInteger(size) || size < 0 || subLen.next + size > inner.length) break;
          const parsedBot = parseBotInfo(inner.subarray(subLen.next, subLen.next + size));
          if (parsedBot === 1 || parsedBot === 2) botType = parsedBot;
          innerOffset = subLen.next + size;
          continue;
        }
        const next = skipWireValue(inner, innerKey.next, wireType);
        if (next === null) break;
        innerOffset = next;
      }

      outerOffset = length.next + len;
      continue;
    }
    const next = skipWireValue(bytes, key.next, outerWire);
    if (next === null) break;
    outerOffset = next;
  }

  return { tags, protoVersions, botType, entryCount };
}

/**
 * 基于已提取的 `40801` BLOB 和消息类型/方向列，给出参考端簇推断结果。
 *
 * 规则与实测口径：
 * - 先判 `52346.29101` 机器人（1=第三方机器人，2=小Q）；
 * - 仅限收到的消息（`40013=0`），排除本机/他端发送（含 WeqBot 硬编码 Android 骨架）；
 * - 私聊（`c2c`）：限 `40011/40012 = 2/1` 纯文本；
 * - 群聊（`group`）：合并全部重复 `40801` 分项后限 `2/1` 纯文本与 `9/33` 引用回复，
 *   用 `41521` 区分 A 与 C（不使用 `41532`），`!41511 && !41512 && !41521` 且存在设备分项判 B。
 */
export function inferOfflineClientClusterFromBlob(
  scope: OfflineClientClusterScope,
  blob: Uint8Array | null | undefined,
  msgType: number | null,
  subType: number | null,
  sendType: number | null,
): OfflineClientClusterHint | null {
  if (!blob || blob.byteLength === 0) return null;
  const { tags, protoVersions, botType, entryCount } = parse40801MergedFields(blob);
  if (entryCount === 0) return null;

  if (botType === 1 || botType === 2) {
    return {
      kind: 'bot',
      botType,
      shortLabel: botType === 1 ? '机器人' : '小Q',
      label: botType === 1 ? '第三方机器人' : '小Q（官方 AI）',
      originLabel: ORIGIN_LABEL,
      basis: `40801.52346.29101=${botType}`,
      note: '来自本地消息的机器人扩展字段。',
      scope,
    };
  }

  if (sendType !== 0) return null;

  const isPlainText = msgType === 2 && subType === 1;
  const isGroupReply = msgType === 9 && subType === 33;
  if (scope === 'c2c' ? !isPlainText : !isPlainText && !isGroupReply) return null;

  const has41511 = tags.has(41511);
  const has41512 = tags.has(41512);
  const has41521 = tags.has(41521);
  const note = scope === 'c2c' ? CLUSTER_NOTE_C2C : CLUSTER_NOTE_GROUP;

  if (scope === 'c2c') {
    const presentExtra = ANDROID_C2C_EXTRA_TAGS.filter((tag) => tags.has(tag));
    if (has41511 && has41512 && presentExtra.length > 0) {
      return {
        kind: 'android-main',
        shortLabel: 'Android',
        label: 'Android 主线特征',
        originLabel: ORIGIN_LABEL,
        basis: `含 41511, 41512, ${presentExtra.join(', ')}`,
        note,
        scope,
      };
    }
    if (has41511 && has41512 && presentExtra.length === 0) {
      return {
        kind: 'ios-ipad',
        shortLabel: 'iOS / iPad',
        label: 'iOS / iPad 特征',
        originLabel: ORIGIN_LABEL,
        basis: '含 41511, 41512，缺 41519..41525 与 41532',
        note,
        scope,
      };
    }
    if (has41511 && !has41512 && presentExtra.length === 0) {
      return {
        kind: 'desktop',
        shortLabel: '桌面端',
        label: '桌面端特征',
        originLabel: ORIGIN_LABEL,
        basis: '仅含 41511，缺 41512 与移动端扩展键',
        note,
        scope,
      };
    }
    return null;
  }

  if (has41521) {
    return {
      kind: 'android-main',
      shortLabel: 'Android',
      label: 'Android 主线特征',
      originLabel: ORIGIN_LABEL,
      basis: '合并分项含 41521',
      note,
      scope,
    };
  }
  if (has41511 && has41512) {
    return {
      kind: 'ios-ipad',
      shortLabel: 'iOS / iPad',
      label: 'iOS / iPad 特征',
      originLabel: ORIGIN_LABEL,
      basis: '合并分项含 41511, 41512，缺 41521',
      note,
      scope,
    };
  }
  const hasGroupDeviceEntry =
    protoVersions.has(0) || GROUP_DEVICE_HINT_TAGS.some((tag) => tags.has(tag));
  if (!has41511 && !has41512 && hasGroupDeviceEntry) {
    return {
      kind: 'desktop',
      shortLabel: '桌面端',
      label: '桌面端特征',
      originLabel: ORIGIN_LABEL,
      basis: '合并分项缺 41511, 41512, 41521',
      note,
      scope,
    };
  }
  return null;
}

/** 面向消息详情原始列记录（BLOB 或 `{ data: hex }`）的便捷封装。 */
export function inferOfflineClientCluster(
  table: string,
  columns: Readonly<Record<string, unknown>>,
): OfflineClientClusterHint | null {
  const scope: OfflineClientClusterScope | null =
    table === 'c2c_msg_table' ? 'c2c' : table === 'group_msg_table' ? 'group' : null;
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
  return inferOfflineClientClusterFromBlob(
    scope,
    bytes,
    recordIntColumn(columns['40011']),
    recordIntColumn(columns['40012']),
    recordIntColumn(columns['40013']),
  );
}
