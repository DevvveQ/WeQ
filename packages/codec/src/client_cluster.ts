import { specialFallbackKind } from '@weqbot/protocol/message-fallbacks';
import type { ConfirmedBotSourceKind } from './bot_source';
import { BOT_MSG_EXT_WIRE_KEY, containsWireBytes } from './wire_prescan';

export type OfflineClientClusterKind = 'android-main' | 'desktop' | 'ios-ipad' | 'bot';

export type OfflineClientClusterScope = 'c2c' | 'group';

export type SystemDeviceFromAppIdKind = 'friend-verify' | 'location-share-fallback';

/** 服务端系统代发或兼容提示通道（不对应真实客户端设备）。 */
export const SYSTEM_DEVICE_FROM_APP_IDS: Readonly<Record<number, SystemDeviceFromAppIdKind>> = {
  3233: 'friend-verify',
  3130: 'location-share-fallback',
};

export function systemDeviceFromAppIdKind(
  fromAppId: number | null | undefined,
): SystemDeviceFromAppIdKind | null {
  if (typeof fromAppId !== 'number' || !Number.isInteger(fromAppId) || fromAppId <= 0) {
    return null;
  }
  return SYSTEM_DEVICE_FROM_APP_IDS[fromAppId] ?? null;
}

/** 非普通人类客户端来源标识：机器人、公众号及服务端系统代发/兼容通道。 */
export function isNonClientDeviceFromAppId(fromAppId: number | null | undefined): boolean {
  return fromAppId === 3091 || fromAppId === 1016 || systemDeviceFromAppIdKind(fromAppId) !== null;
}

export const FRIEND_ACCEPT_GREETING_TEXT = '我们已成功添加为好友，现在可以开始聊天啦～';

const AMBIGUOUS_PRIVATE_SYSTEM_TEXTS = new Set<string>([
  '请求添加你为好友',
  FRIEND_ACCEPT_GREETING_TEXT,
  '[位置共享]请在新版手机QQ查看。',
  '发送了一条泡泡消息，请在最新版本手机QQ查看。',
  '请查看群内的班级作业 (系统发送的提醒，无需回复)',
]);

export interface OfflineClientClusterHint {
  kind: OfflineClientClusterKind;
  /** 主聊天流与右键菜单使用的简洁端名，不含内部层号或置信度术语。 */
  shortLabel: string;
  /** 详情页展示的完整特征名称。 */
  label: string;
  /** 面向用户的直白来源说明，与构建表同批次规则分开。 */
  originLabel: string;
  basis: string;
  /** 转发原图也会保留的图片线索。 */
  forwardedImageRisk?: true;
  note: string;
  botType?: 1 | 2;
  /** 细分机器人来源（区分第三方机器人 / 小Q / AI 智能体 / 其他官方机器人 / 未知来源机器人）。 */
  botSource?: ConfirmedBotSourceKind;
  /** `52346.29101` 原始值（含默认补值 0 或未识别枚举，供排障与依据展示）。 */
  rawBotType?: number;
  scope: OfflineClientClusterScope;
  /** 命中的样本范围说明（区分收到 / 本机 / 他端，以及纯文本 / 引用回复）。 */
  sampleLabel: string;
}

export interface OfflineClientClusterDiagnostic {
  status: 'matched' | 'no-fields' | 'unparsed' | 'unsupported' | 'ambiguous' | 'unmatched';
  reason: string;
  /** 参与端簇判定的关键字段中实际出现的标签号。 */
  presentTags?: number[];
  /** 参与端簇判定的关键字段中缺失的标签号。 */
  missingTags?: number[];
}

export interface OfflineClientClusterAnalysis {
  messageType?: string;
  contentKind?: 'plain-text' | 'picture' | 'other';
  hint: OfflineClientClusterHint | null;
  diagnostic: OfflineClientClusterDiagnostic;
}

export type LiveClientClusterRule =
  | 'group-text-android'
  | 'group-text-ios-pendant'
  | 'group-text-ios-font'
  | 'group-text-desktop'
  | 'gf-41-55'
  | 'c2c-gf-16-96'
  | 'c2c-elem-order-desktop'
  | 'c2c-pic-md5';

export const LIVE_CLIENT_CLUSTER_RULES: readonly LiveClientClusterRule[] = [
  'group-text-android',
  'group-text-ios-pendant',
  'group-text-ios-font',
  'group-text-desktop',
  'gf-41-55',
  'c2c-gf-16-96',
  'c2c-elem-order-desktop',
  'c2c-pic-md5',
];

export interface LiveWireClientClusterHint {
  /** 根据实时 `generalFlags(37)` 与 `elemTags` 推断出的粗略端簇；未命中为 null。 */
  cluster: OfflineClientClusterKind | null;
  /** 命中的实时推断规则标识（仅存在 cluster 时提供，供来源索引持久化与详情展示）。 */
  rule?: LiveClientClusterRule;
  /** 按线包原序提取的元素 tag 号（如 `[1, 9, 37]`），供排障与详情页展示。 */
  elemTags: number[];
  /** 推断依据摘要（仅存在 cluster 时非空）。 */
  basis: string | null;
}

export interface Merged40801Fields {
  /** 合并全部重复 outer tag 40801 分项后的内层字段集合（含 0 / false 显式写入的键）。 */
  tags: Set<number>;
  /** 各分项出现的 41502 取值（如 0=装扮与会员，2=群名牌，22=机器人扩展）。 */
  protoVersions: Set<number>;
  /** 命中 52346.29101 且为已确认枚举时的机器人类型（1=第三方机器人，2=AI 智能体）。 */
  botType?: 1 | 2;
  /** 同一消息出现互斥的明确类型，不以最后写入的标记覆盖前者。 */
  botConflict?: true;
  /** 是否出现 52346 机器人扩展子块（含缺省 29101 或 29101=0 的默认补值场景）。 */
  hasBotExt: boolean;
  /** `52346.29101` 的原始整数值（不把缺失/0 强行补值为 1）。 */
  rawBotType?: number;
  /** 实际解析到的 outer tag 40801 分项数量。 */
  entryCount: number;
}

const CLUSTER_NOTE_C2C = '私聊消息特征只能用来推测平台，不能确定具体版本或机型。';
const CLUSTER_NOTE_GROUP = '群聊消息仅按字段组合推测平台，字段写入零值也算出现。';
const WEQBOT_CLUSTER_A_NOTE = '本账号其他端发出的消息可能与 WeQ/WeqBot 的默认特征重合。';
const ORIGIN_LABEL = '根据本地消息特征推断';
/** 不含 41532：私聊与群聊实测均存在不含 41519..41525（或不含 41521）但含 41532 的非 Android 样本。 */
const ANDROID_C2C_STRICT_TAGS = [41519, 41520, 41521, 41522, 41523, 41524, 41525] as const;
const LIVE_ELEM_KEY_TO_TAG: Readonly<Record<string, number>> = {
  text: 1,
  face: 2,
  onlineImage: 3,
  notOnlineImage: 4,
  transElem: 5,
  marketFace: 6,
  customFace: 8,
  bubble: 9,
  richMsg: 12,
  groupFile: 13,
  extraInfo: 16,
  videoFile: 19,
  wallet: 24,
  generalFlags: 37,
  replyElement: 45,
  lightApp: 51,
  commonElem: 53,
};
const LIVE_PLAIN_TEXT_ALLOWED_KEYS = new Set(['text', 'bubble', 'generalFlags']);
const LIVE_C2C_DESKTOP_ALLOWED_KEYS = new Set(['text', 'bubble', 'generalFlags', 'replyElement']);

type OfflineMatchMode = 'full' | 'partial' | 'c2c-voice';

interface OfflineMessageTypeRule {
  mode: OfflineMatchMode;
  label: string;
}

function classifyOfflineMessageType(
  scope: OfflineClientClusterScope,
  msgType: number | null,
  subType: number | null,
): OfflineMessageTypeRule | null {
  if (msgType === 2 && subType === 1) return { mode: 'full', label: '纯文本' };
  if (msgType === 9 && subType === 33) return { mode: 'full', label: '引用回复' };
  if (msgType === 2 && subType === 17) return { mode: 'full', label: '文本与表情' };
  if (msgType === 2 && subType === 3) {
    return { mode: scope === 'group' ? 'full' : 'partial', label: '图文混排' };
  }
  if (msgType === 6 && subType === 0) {
    return { mode: scope === 'c2c' ? 'c2c-voice' : 'partial', label: '语音' };
  }
  if (msgType === 2 && subType === 2) return { mode: 'partial', label: '图片' };
  if (msgType === 2 && subType === 4096) return { mode: 'partial', label: '表情包' };
  if (msgType === 2 && subType === 16) return { mode: 'partial', label: '表情' };
  return null;
}

function formatSampleLabel(
  scope: OfflineClientClusterScope,
  sendType: number | null,
  typeLabel: string,
): string {
  const dirLabel = sendType === 1 ? '本机发出' : sendType === 2 ? '本账号他端发出' : '收到';
  const scopeLabel = scope === 'c2c' ? '私聊' : '群聊';
  return `${scopeLabel}${dirLabel}${typeLabel}`;
}

function hasDefinedField(obj: unknown, key: string): boolean {
  return (
    obj !== null &&
    typeof obj === 'object' &&
    Object.hasOwn(obj, key) &&
    (obj as Record<string, unknown>)[key] !== undefined
  );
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

function isAsciiHex32(bytes: Uint8Array): boolean {
  if (bytes.byteLength !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const c = bytes[i]!;
    const isDigit = c >= 0x30 && c <= 0x39;
    const isUpper = c >= 0x41 && c <= 0x46;
    const isLower = c >= 0x61 && c <= 0x66;
    if (!isDigit && !isUpper && !isLower) return false;
  }
  return true;
}

function firstLenField(bytes: Uint8Array, targetTag: number): Uint8Array | null {
  let offset = 0;
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset);
    if (!key) break;
    const tag = Number(key.value >> 3n);
    const wireType = Number(key.value & 7n);
    if (wireType === 2 && tag === targetTag) {
      const length = readVarint(bytes, key.next);
      if (!length) break;
      const len = Number(length.value);
      if (!Number.isSafeInteger(len) || len < 0 || length.next + len > bytes.length) break;
      return bytes.subarray(length.next, length.next + len);
    }
    const next = skipWireValue(bytes, key.next, wireType);
    if (next === null) break;
    offset = next;
  }
  return null;
}

export interface PrivateTextContext {
  seq?: number | null;
  clientSeq?: number | null;
  text?: string;
  fromAppId?: number | null;
  /** 会话上下文已确认属于好友验证消息（同 seq 含「以上为验证消息」灰条或紧邻好友通过打招呼）。 */
  friendVerifyContext?: boolean;
}

// 好友验证、好友通过打招呼及系统兼容提示在本地装扮和私聊纯文本里会与桌面端撞脸，不作为桌面端证据。
function ambiguousPrivateText(context?: PrivateTextContext, body?: Uint8Array | null): boolean {
  if (context?.friendVerifyContext) return true;
  if (context?.seq === 1 && context.clientSeq === 1) return true;
  let text = context?.text;
  if (text == null && body?.length && body.length <= 512) {
    const entry = firstLenField(body, 40800);
    if (!entry || entry.byteOffset + entry.length !== body.byteOffset + body.length) return false;
    const content = firstLenField(entry, 45101);
    if (content) text = new TextDecoder().decode(content);
  }
  return !!text && (AMBIGUOUS_PRIVATE_SYSTEM_TEXTS.has(text.trim()) || !!specialFallbackKind(text));
}

function has40800PicMd532Hex(bytes: Uint8Array): boolean {
  let outerOffset = 0;
  while (outerOffset < bytes.length) {
    const key = readVarint(bytes, outerOffset);
    if (!key) break;
    const outerTag = Number(key.value >> 3n);
    const outerWire = Number(key.value & 7n);
    if (outerTag === 40800 && outerWire === 2) {
      const length = readVarint(bytes, key.next);
      if (!length) break;
      const len = Number(length.value);
      if (!Number.isSafeInteger(len) || len < 0 || length.next + len > bytes.length) break;
      const inner = bytes.subarray(length.next, length.next + len);
      let innerOffset = 0;
      let isPic = false;
      let md5Bytes: Uint8Array | null = null;
      while (innerOffset < inner.length) {
        const innerKey = readVarint(inner, innerOffset);
        if (!innerKey) break;
        const tag = Number(innerKey.value >> 3n);
        const wireType = Number(innerKey.value & 7n);
        if (tag === 45002 && wireType === 0) {
          const val = readVarint(inner, innerKey.next);
          if (!val) break;
          if (val.value === 2n) isPic = true;
          innerOffset = val.next;
          continue;
        }
        if (tag === 45424 && wireType === 2) {
          const subLen = readVarint(inner, innerKey.next);
          if (!subLen) break;
          const size = Number(subLen.value);
          if (!Number.isSafeInteger(size) || size < 0 || subLen.next + size > inner.length) break;
          md5Bytes = inner.subarray(subLen.next, subLen.next + size);
          innerOffset = subLen.next + size;
          continue;
        }
        const next = skipWireValue(inner, innerKey.next, wireType);
        if (next === null) break;
        innerOffset = next;
      }
      if (isPic && md5Bytes && isAsciiHex32(md5Bytes)) return true;
      outerOffset = length.next + len;
      continue;
    }
    const next = skipWireValue(bytes, key.next, outerWire);
    if (next === null) break;
    outerOffset = next;
  }
  return false;
}

function hasLiveC2cPicReserveMd5(elems: readonly Record<string, unknown>[]): boolean {
  for (const elem of elems) {
    if (!elem || typeof elem !== 'object') continue;
    const common = elem.commonElem as
      | { serviceType?: unknown; businessType?: unknown; pbElem?: unknown }
      | undefined;
    if (
      common?.serviceType !== 48 ||
      common.businessType !== 10 ||
      !(common.pbElem instanceof Uint8Array) ||
      !common.pbElem.byteLength
    )
      continue;
    const extBiz = firstLenField(common.pbElem, 2);
    const pic = extBiz ? firstLenField(extBiz, 1) : null;
    const reserve = pic ? firstLenField(pic, 11) : null;
    const md5 = reserve ? firstLenField(reserve, 31) : null;
    if (md5 && isAsciiHex32(md5)) return true;
  }
  return false;
}

function columnBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (
    value &&
    typeof value === 'object' &&
    'data' in value &&
    typeof (value as { data: unknown }).data === 'string'
  ) {
    return decodeHexBytes((value as { data: string }).data);
  }
  return null;
}

export type MessageBotType = 1 | 2 | 'conflict';

function parseBotInfo(bytes: Uint8Array, previous?: MessageBotType) {
  let result = previous;
  let raw: number | undefined;
  let offset = 0;
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset);
    if (!key) return undefined;
    const tag = Number(key.value >> 3n);
    const wireType = Number(key.value & 7n);
    if (tag === 29101 && wireType === 0) {
      const value = readVarint(bytes, key.next);
      if (!value) return undefined;
      raw = Number(value.value);
      if (value.value === 1n || value.value === 2n) {
        const type = value.value === 1n ? 1 : 2;
        result = result === undefined || result === type ? type : 'conflict';
      }
      offset = value.next;
      continue;
    }
    const next = skipWireValue(bytes, key.next, wireType);
    if (next === null) return undefined;
    offset = next;
  }
  return { result, raw };
}

/**
 * 解析并合并 `40801` 列中全部重复出现的 outer tag `40801` 分项。
 *
 * `group_msg_table` 常见第 1 项为群名牌/等级元数据（`41502=2`）、第 2 项为装扮与会员属性
 * （`41502=0`），机器人消息另带 `41502=22, 52346={29101=1}` 分项；不能在首项命中后中断。
 */
export function parse40801MergedFields(bytes: Uint8Array): Merged40801Fields {
  const tags = new Set<number>();
  const protoVersions = new Set<number>();
  let botType: MessageBotType | undefined;
  let hasBotExt = false;
  let rawBotType: number | undefined;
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
          hasBotExt = true;
          const parsed = parseBotInfo(inner.subarray(subLen.next, subLen.next + size), botType);
          if (parsed) {
            botType = parsed.result;
            rawBotType = parsed.raw ?? rawBotType;
          }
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

  return {
    tags,
    protoVersions,
    entryCount,
    hasBotExt,
    ...(botType === 'conflict'
      ? { botConflict: true as const }
      : { botType, rawBotType: botType ?? rawBotType }),
  };
}

/** 分析轻量页不推断设备。先筛选 52346 的 wire key，再按完整结构核实。 */
export function messageBotType(blob: unknown): MessageBotType | undefined {
  if (!(blob instanceof Uint8Array)) return undefined;
  if (!containsWireBytes(blob, BOT_MSG_EXT_WIRE_KEY)) return undefined;
  const parsed = parse40801MergedFields(blob);
  return parsed.botConflict ? 'conflict' : parsed.botType;
}

// 群纯文本的同一组属性有线上和落库两种编号。显式零也算出现。
// 这组组合仅判断平台大类，不推断系统版本、手机或平板。
function groupTextCluster(fields: {
  diyText: boolean;
  subBubble: boolean;
  club: boolean;
  subFont: boolean;
  pendant: boolean;
  font: boolean;
}): Exclude<OfflineClientClusterKind, 'bot'> | null {
  const { diyText, subBubble, club, subFont, pendant, font } = fields;
  if (diyText && subBubble) {
    if (club && subFont) return 'android-main';
    if (pendant || (font && subFont)) return 'ios-ipad';
  }
  if (!diyText && !subBubble && !club && !subFont && pendant && font) return 'desktop';
  return null;
}

const GROUP_CLUSTER_TAGS = [41511, 41512, 41521, 41528, 41531, 41532] as const;
const C2C_CLUSTER_TAGS = [41511, 41512, ...ANDROID_C2C_STRICT_TAGS, 41532] as const;
function splitTagPresence(tags: ReadonlySet<number>, candidates: readonly number[]) {
  const presentTags: number[] = [];
  const missingTags: number[] = [];
  for (const tag of candidates) {
    if (tags.has(tag)) presentTags.push(tag);
    else missingTags.push(tag);
  }
  return { presentTags, missingTags };
}

function describeUnsupportedMessageType(msgType: number | null, subType: number | null): string {
  if (msgType === 8 && subType === 0) return '合并转发（8/0）';
  if (msgType === 11 && subType === 0) return '系统或卡片消息（11/0）';
  if (msgType === 5) return `灰条或系统提示（5/${subType ?? '未知'}）`;
  if (msgType === 3) return `文件消息（3/${subType ?? '未知'}）`;
  if (msgType === 7) return `视频消息（7/${subType ?? '未知'}）`;
  if (msgType === null && subType === null) return '缺少消息类型（40011/40012）';
  return `消息类型 ${msgType ?? '未知'}/${subType ?? '未知'}`;
}

function matched(
  hint: OfflineClientClusterHint,
  tagPresence?: { presentTags: number[]; missingTags: number[] },
): OfflineClientClusterAnalysis {
  return {
    hint,
    diagnostic: {
      status: 'matched',
      reason: hint.basis,
      ...(tagPresence ? tagPresence : {}),
    },
  };
}

/**
 * 基于已提取的 `40801` BLOB 和消息类型/方向列，同时返回端簇推断结果与判断依据。
 *
 * 规则与实测口径：
 * - 先判 `52346.29101` 机器人（1=第三方机器人，2=AI 智能体）；
 * - 覆盖收到（`40013=0`）、本机发出（`40013=1`）与本账号其他端发出（`40013=2`），排除本地灰条（`3`）与转发副本（`4/5`）；
 *   其中 `40013=2` 命中簇 A 时附带 WeqBot 默认发包骨架重合提醒（展示层对已知 `sentFromWeq/localSent` 会抑制簇 A 推断）；
 * - 私聊（`c2c`）：A 需同时含 `41511, 41512` 与 `41519..41525`（不含单独 `41532`）；
 *   `2/1`、`9/33`、`2/17` 可区分三簇，`6/0` 语音的 B 缺 `41512`（可同时缺 `41511`）；
 *   `2/2` 图片、`2/4096` 表情包、`2/16` 表情、`2/3` 图文在保留 `41511+41512` 时判 C；
 *   对于缺 `41512` 的 `2/2`、`2/4096`（`40013=0/2`），实测服务端不会为桌面端补写 `40800.45424`（`extBizInfo.1.11.31`），
 *   排除 Android 特征且 `45424` 为 32 位 hex 非空时弱推断为 C；空串与缺失不反推桌面；
 * - 群聊纯文本使用 groupTextCluster，其他受支持类型只保留 Android 四项联合特征。
 *   仅靠气泡字段的出现或缺失会把同一构建分别判成苹果和桌面，挂件和字体也不能消除重叠。
 * - 合并转发（`8/0`）与 `11/0` 返回 `null`。
 */
export function analyzeOfflineClientClusterFromBlob(
  scope: OfflineClientClusterScope,
  blob: Uint8Array | null | undefined,
  msgType: number | null,
  subType: number | null,
  sendType: number | null,
  body40800?: Uint8Array | null,
  context?: PrivateTextContext,
): OfflineClientClusterAnalysis {
  if (!blob || blob.byteLength === 0) {
    return {
      hint: null,
      diagnostic: {
        status: 'no-fields',
        reason: '本地消息没有 40801 装扮扩展字段。',
      },
    };
  }
  const { tags, protoVersions, botType, botConflict, hasBotExt, rawBotType, entryCount } =
    parse40801MergedFields(blob);
  if (entryCount === 0) {
    return {
      hint: null,
      diagnostic: {
        status: 'unparsed',
        reason: '本地 40801 字段未解析出有效的装扮分项，缺少判断依据。',
      },
    };
  }

  if (botConflict)
    return {
      hint: null,
      diagnostic: {
        status: 'ambiguous',
        reason: '本地消息中有互相冲突的机器人类型，无法确认发送来源。',
      },
    };
  if (botType === 1 || botType === 2 || hasBotExt) {
    const isKnown = botType === 1 || botType === 2;
    const botSource: ConfirmedBotSourceKind =
      botType === 1 ? 'third-party' : botType === 2 ? 'ai-agent' : 'unknown-bot';
    const protoPrefix = protoVersions.has(22) ? '41502=22, ' : '';
    const basis = isKnown
      ? `40801.52346.29101=${botType}`
      : rawBotType === undefined || rawBotType === 0
        ? `40801(${protoPrefix}52346 存在但 29101=${rawBotType ?? '缺失'}，未默认归类第三方)`
        : `40801(${protoPrefix}52346.29101=${rawBotType}，未识别机器人类型)`;
    const hint: OfflineClientClusterHint = {
      kind: 'bot',
      ...(isKnown ? { botType } : {}),
      botSource,
      ...(rawBotType !== undefined ? { rawBotType } : {}),
      shortLabel: botType === 2 ? 'AI 智能体' : '机器人',
      label: botType === 1 ? '第三方机器人' : botType === 2 ? 'AI 智能体' : '未知来源机器人',
      originLabel: ORIGIN_LABEL,
      basis,
      note: isKnown
        ? '来自本地消息的机器人扩展字段。'
        : '命中本地消息 40801.52346 机器人扩展，但 botType 缺失、为 0 或未识别，保留为未知来源。',
      scope,
      sampleLabel: scope === 'c2c' ? '私聊机器人扩展字段' : '群聊机器人扩展字段',
    };
    return matched(hint);
  }

  if (sendType !== 0 && sendType !== 1 && sendType !== 2) {
    return {
      hint: null,
      diagnostic: {
        status: 'unsupported',
        reason:
          sendType === 3
            ? '本地方向标记为灰条或系统提示（40013=3），不对应具体发送端。'
            : sendType === 4 || sendType === 5
              ? `本地方向标记为转发副本（40013=${sendType}），不单独作为原发送端依据（单条转发可能透传原图字段）。`
              : `发送方向标记无效或缺失（40013=${sendType ?? '空'}），未参与本地特征推断。`,
      },
    };
  }

  const typeRule = classifyOfflineMessageType(scope, msgType, subType);
  if (!typeRule) {
    return {
      hint: null,
      diagnostic: {
        status: 'unsupported',
        reason: `当前为${describeUnsupportedMessageType(msgType, subType)}，不在本地特征规则覆盖范围内（仅覆盖纯文本、引用回复、图片、表情包、表情、图文混排与语音）。`,
      },
    };
  }

  const has41511 = tags.has(41511);
  const has41512 = tags.has(41512);
  const has41521 = tags.has(41521);
  const has41532 = tags.has(41532);
  const baseNote = scope === 'c2c' ? CLUSTER_NOTE_C2C : CLUSTER_NOTE_GROUP;
  const androidNote = sendType === 2 ? `${baseNote}${WEQBOT_CLUSTER_A_NOTE}` : baseNote;
  const sampleLabel = formatSampleLabel(scope, sendType, typeRule.label);

  if (scope === 'c2c') {
    const presentExtra = ANDROID_C2C_STRICT_TAGS.filter((tag) => tags.has(tag));
    const c2cTags = splitTagPresence(tags, C2C_CLUSTER_TAGS);
    if (has41511 && has41512 && presentExtra.length > 0) {
      const hint: OfflineClientClusterHint = {
        kind: 'android-main',
        shortLabel: 'Android',
        label: 'Android 主线特征',
        originLabel: ORIGIN_LABEL,
        basis: `含 41511, 41512, ${presentExtra.join(', ')}`,
        note: androidNote,
        scope,
        sampleLabel,
      };
      return matched(hint, c2cTags);
    }
    // 含 41532 但缺 41519..41525 的行在实测中多为非 Android 陷阱，不强行归类。
    if (has41532) {
      return {
        hint: null,
        diagnostic: {
          status: 'ambiguous',
          reason:
            '含 41532，但未同时包含 41511、41512 与会员/铭牌字段（41519..41525）；实测存在非 Android 样本，未作推断。',
          ...c2cTags,
        },
      };
    }
    if (has41511 && has41512 && presentExtra.length === 0) {
      const hint: OfflineClientClusterHint = {
        kind: 'ios-ipad',
        shortLabel: 'iOS / iPad',
        label: 'iOS / iPad 特征',
        originLabel: ORIGIN_LABEL,
        basis: '含 41511, 41512，缺 41519..41525 与 41532',
        note: baseNote,
        scope,
        sampleLabel,
      };
      return matched(hint, c2cTags);
    }
    if (typeRule.mode === 'full' && has41511 && !has41512 && presentExtra.length === 0) {
      if (msgType === 2 && subType === 1 && ambiguousPrivateText(context, body40800)) {
        return {
          hint: null,
          diagnostic: {
            status: 'ambiguous',
            reason:
              '虽仅含 41511 且缺 41512 与会员/铭牌字段，但命中了好友验证/通过、位置共享、泡泡、闪照、表情弹射、戳一戳、班级作业等系统或兼容提示，或首条验证消息（40003=40005=1），已撤回桌面端推断。',
            ...c2cTags,
          },
        };
      }
      const hint: OfflineClientClusterHint = {
        kind: 'desktop',
        shortLabel: '桌面端',
        label: '桌面端特征',
        originLabel: ORIGIN_LABEL,
        basis: '仅含 41511，缺 41512 与会员、铭牌字段',
        note: baseNote,
        scope,
        sampleLabel,
      };
      return matched(hint, c2cTags);
    }
    if (typeRule.mode === 'c2c-voice' && !has41512 && presentExtra.length === 0) {
      const hint: OfflineClientClusterHint = {
        kind: 'desktop',
        shortLabel: '桌面端',
        label: '桌面端特征',
        originLabel: ORIGIN_LABEL,
        basis: has41511
          ? '含 41511，缺 41512 与会员、铭牌字段'
          : '缺 41511, 41512 与会员、铭牌字段',
        note: baseNote,
        scope,
        sampleLabel,
      };
      return matched(hint, c2cTags);
    }
    if (
      (sendType === 0 || sendType === 2) &&
      msgType === 2 &&
      (subType === 2 || subType === 4096) &&
      presentExtra.length === 0
    ) {
      if (body40800?.byteLength && has40800PicMd532Hex(body40800)) {
        const hint: OfflineClientClusterHint = {
          kind: 'ios-ipad',
          shortLabel: 'iOS / iPad',
          label: 'iOS / iPad 特征',
          originLabel: ORIGIN_LABEL,
          forwardedImageRisk: true,
          basis: '含 40800.45424（32 位 hex），缺 41519..41525 与 41532',
          note: `${baseNote}注意：实测 Windows 桌面端转发 iOS/iPad 原图会透传该字段，仅供参考。`,
          scope,
          sampleLabel,
        };
        return matched(hint, c2cTags);
      }
      const absentRateHint =
        subType === 2 ? '约两成 iOS 新图同样无 45424' : '少数 iOS 表情包（实测 5/208）同样无 45424';
      return {
        hint: null,
        diagnostic: {
          status: 'ambiguous',
          reason: `私聊${typeRule.label}缺 41512 与 Android 特征，且 40800.45424 缺失或为空串；服务端会把桌面端与 iOS 规整到相同字段，而${absentRateHint}，故不反推桌面端。`,
          ...c2cTags,
        },
      };
    }
    if (typeRule.mode === 'partial' && !has41512 && presentExtra.length === 0) {
      const selfPicNote =
        sendType === 1 && (subType === 2 || subType === 4096)
          ? '；且本机直发（40013=1）不启用 40800.45424 推断'
          : '';
      return {
        hint: null,
        diagnostic: {
          status: 'ambiguous',
          reason: `私聊${typeRule.label}缺 41512 与会员/铭牌特征（41519..41525），桌面端与移动端字段重叠${selfPicNote}，未作推断。`,
          ...c2cTags,
        },
      };
    }
    return {
      hint: null,
      diagnostic: {
        status: 'unmatched',
        reason: '私聊消息的 40801 字段组合无法区分平台。',
        ...c2cTags,
      },
    };
  }

  const pendant = tags.has(41528);
  const font = tags.has(41531);
  const kind = groupTextCluster({
    diyText: has41511,
    subBubble: has41512,
    club: has41521,
    subFont: has41532,
    pendant,
    font,
  });
  const groupTags = splitTagPresence(tags, GROUP_CLUSTER_TAGS);
  if (!kind) {
    const allSixMissing = groupTags.presentTags.length === 0;
    const reason = allSixMissing
      ? '用于判断平台的 6 个字段均未出现。不能据此确认发送平台或装扮设置。'
      : has41511 && has41512
        ? '含 41511、41512，但 41521 与 41532 未同时出现，且缺少挂件或字体辅助字段，无法区分平台。'
        : '群消息的 40801 字段组合无法区分平台。';
    return { hint: null, diagnostic: { status: 'unmatched', reason, ...groupTags } };
  }
  if (kind !== 'android-main' && (msgType !== 2 || subType !== 1)) {
    return {
      hint: null,
      diagnostic: {
        status: 'ambiguous',
        reason: `群聊${typeRule.label}（${msgType}/${subType}）在不同平台的字段可能相同。苹果和桌面端的判断规则仅适用于群聊纯文本，未启用该推断。`,
        ...groupTags,
      },
    };
  }
  const common = { originLabel: ORIGIN_LABEL, note: baseNote, scope, sampleLabel };
  let hint: OfflineClientClusterHint;
  switch (kind) {
    case 'android-main':
      hint = {
        ...common,
        kind,
        shortLabel: 'Android',
        label: 'Android 主线特征',
        basis: '合并分项含 41511, 41512, 41521, 41532',
        note: androidNote,
      };
      break;
    case 'ios-ipad':
      hint = {
        ...common,
        kind,
        shortLabel: 'iOS / iPad',
        label: 'iOS / iPad 特征',
        basis: `含 41511, 41512 和 ${pendant ? '41528' : '41531, 41532'}，41521 与 41532 未同时出现`,
      };
      break;
    case 'desktop':
      hint = {
        ...common,
        kind,
        shortLabel: '桌面端',
        label: '桌面端特征',
        basis: '含 41528, 41531，缺 41511, 41512, 41521, 41532',
      };
      break;
  }
  return matched(hint, groupTags);
}

export function inferOfflineClientClusterFromBlob(
  scope: OfflineClientClusterScope,
  blob: Uint8Array | null | undefined,
  msgType: number | null,
  subType: number | null,
  sendType: number | null,
  body40800?: Uint8Array | null,
  context?: PrivateTextContext,
): OfflineClientClusterHint | null {
  return analyzeOfflineClientClusterFromBlob(
    scope,
    blob,
    msgType,
    subType,
    sendType,
    body40800,
    context,
  ).hint;
}

/**
 * 从实时 `MsgPush` 的 `richText.elems` 提取元素顺序并用 `generalFlags(37)` 推断参考端簇。
 *
 * 依据 2026-12-22 私聊 `msgType=166` 实测（含 `commonElem(53)` 保留 `41/55`）：
 * - 群纯文本与本地判据共用同一组合，允许群附加信息 extraInfo。
 * - 其余消息仅同时含 `generalFlags.19` 的 `41` 和 `55` 才给出 Android 参考；
 * - 簇 C（iOS / iPad，私聊）：缺 `41/55/51/52/54/56/71/72` 且含 `16` 与 `19.96`；
 * - 簇 B（桌面端，私聊）：缺 `41/55/51/52/54/56/71/72`、`16` 与 `19.96`，含 `19` 且元素为纯文本（或 `text(1)` 在 `generalFlags(37)` 之前）。
 */
export function inferLiveClientClusterFromElems(
  scope: OfflineClientClusterScope,
  elems: readonly Record<string, unknown>[] | null | undefined,
  context?: PrivateTextContext,
): LiveWireClientClusterHint {
  if (!elems?.length) return { cluster: null, elemTags: [], basis: null };
  const elemTags: number[] = [];
  let generalFlags: Record<string, unknown> | null = null;
  let onlyPlainTextElems = true;
  let onlyC2cDesktopElems = true;
  for (const elem of elems) {
    if (!elem || typeof elem !== 'object') {
      onlyPlainTextElems = false;
      onlyC2cDesktopElems = false;
      continue;
    }
    const keys = Object.keys(elem).filter((key) => hasDefinedField(elem, key));
    if (
      keys.some(
        (key) =>
          !LIVE_PLAIN_TEXT_ALLOWED_KEYS.has(key) && !(scope === 'group' && key === 'extraInfo'),
      )
    ) {
      onlyPlainTextElems = false;
    }
    if (keys.some((key) => !LIVE_C2C_DESKTOP_ALLOWED_KEYS.has(key))) {
      onlyC2cDesktopElems = false;
    }
    for (const [key, tag] of Object.entries(LIVE_ELEM_KEY_TO_TAG)) {
      if (hasDefinedField(elem, key)) {
        elemTags.push(tag);
        if (key === 'generalFlags' && !generalFlags) {
          const gf = elem.generalFlags;
          if (gf && typeof gf === 'object') generalFlags = gf as Record<string, unknown>;
        }
      }
    }
  }
  if (!generalFlags) return { cluster: null, elemTags, basis: null };
  if (systemDeviceFromAppIdKind(context?.fromAppId) !== null) {
    return { cluster: null, elemTags, basis: null };
  }
  const font =
    generalFlags.font && typeof generalFlags.font === 'object'
      ? (generalFlags.font as Record<string, unknown>)
      : null;
  const has41 = hasDefinedField(font, 'flag41');
  const has55 = hasDefinedField(font, 'flag55');
  if (scope === 'group' && onlyPlainTextElems && elemTags.includes(1)) {
    const pendant = hasDefinedField(generalFlags, 'widgetId');
    const cluster = groupTextCluster({
      diyText: hasDefinedField(generalFlags, 'bubbleDiyTextId'),
      subBubble: hasDefinedField(generalFlags, 'flag16'),
      club: has55,
      subFont: has41,
      pendant,
      font: hasDefinedField(font, 'fontId2'),
    });
    const basis =
      cluster === 'android-main'
        ? '含 1, 16, 19.41, 19.55'
        : cluster === 'ios-ipad'
          ? `含 1, 16 和 ${pendant ? '17' : '19.15, 19.41'}，19.41 与 19.55 未同时出现`
          : cluster === 'desktop'
            ? '含 17, 19.15，缺 1, 16, 19.41, 19.55'
            : null;
    const rule: LiveClientClusterRule | undefined =
      cluster === 'android-main'
        ? 'group-text-android'
        : cluster === 'ios-ipad'
          ? pendant
            ? 'group-text-ios-pendant'
            : 'group-text-ios-font'
          : cluster === 'desktop'
            ? 'group-text-desktop'
            : undefined;
    return {
      cluster,
      ...(rule ? { rule } : {}),
      elemTags,
      basis: basis ? `generalFlags ${basis}` : null,
    };
  }
  if (has41 !== has55) return { cluster: null, elemTags, basis: null };
  if (has41 && has55) {
    return {
      cluster: 'android-main',
      rule: 'gf-41-55',
      elemTags,
      basis: 'generalFlags.19 含 41, 55',
    };
  }
  if (scope !== 'c2c') return { cluster: null, elemTags, basis: null };

  const hasAndroidFontFlags =
    hasDefinedField(font, 'flag51') ||
    hasDefinedField(font, 'flag52') ||
    hasDefinedField(font, 'flag54') ||
    hasDefinedField(font, 'fontId1') ||
    hasDefinedField(font, 'flag71') ||
    hasDefinedField(font, 'flag72');
  if (hasAndroidFontFlags) return { cluster: null, elemTags, basis: null };

  const hasFlag16 = hasDefinedField(generalFlags, 'flag16');
  const hasFlag96 = hasDefinedField(font, 'flag96');
  if (hasFlag16 && hasFlag96) {
    return {
      cluster: 'ios-ipad',
      rule: 'c2c-gf-16-96',
      elemTags,
      basis: 'generalFlags 含 16 与 19.96，缺 41/51..72',
    };
  }

  const textIndex = elemTags.indexOf(1);
  const gfIndex = elemTags.indexOf(37);
  const bubbleIndex = elemTags.indexOf(9);
  const fromAppId =
    typeof context?.fromAppId === 'number' &&
    Number.isInteger(context.fromAppId) &&
    context.fromAppId > 0
      ? context.fromAppId
      : null;
  const allowsLiveC2cDesktop = fromAppId === null || fromAppId === 1001 || fromAppId === 1;
  // 经典 PCQQ（from_appid=1）实测私聊会发 1,37,9；普通 NT 桌面端（1001）气泡均在 generalFlags 之前，1,37,9 为服务端代发特征。
  const bubbleAfterGeneralFlags = fromAppId !== 1 && bubbleIndex >= 0 && bubbleIndex > gfIndex;
  if (
    allowsLiveC2cDesktop &&
    !bubbleAfterGeneralFlags &&
    !hasFlag16 &&
    !hasFlag96 &&
    font &&
    onlyC2cDesktopElems &&
    textIndex >= 0 &&
    textIndex < gfIndex
  ) {
    if (!elemTags.includes(45) && elemTags.lastIndexOf(1) === textIndex) {
      const text = elems.find((elem) => elem?.text)?.text as { str?: unknown } | undefined;
      if (
        ambiguousPrivateText({
          ...context,
          text: typeof text?.str === 'string' ? text.str : undefined,
        })
      ) {
        return { cluster: null, elemTags, basis: null };
      }
    }
    return {
      cluster: 'desktop',
      rule: 'c2c-elem-order-desktop',
      elemTags,
      basis: 'elemTags 文本先于 generalFlags，且缺 16、19.96 与 41/51..72',
    };
  }
  if (!elemTags.includes(1) && hasLiveC2cPicReserveMd5(elems)) {
    return {
      cluster: 'ios-ipad',
      rule: 'c2c-pic-md5',
      elemTags,
      basis: 'commonElem.extBizInfo.1.11.31 为 32 位 hex，缺 41/51..72（转发移动端原图可能透传）',
    };
  }
  return { cluster: null, elemTags, basis: null };
}

/** 面向消息详情原始列记录（BLOB 或 `{ data: hex }`）的完整分析封装，含端簇推断与不足原因。 */
export function analyzeOfflineClientCluster(
  table: string,
  columns: Readonly<Record<string, unknown>>,
  extraContext?: Pick<PrivateTextContext, 'friendVerifyContext'>,
): OfflineClientClusterAnalysis {
  const scope: OfflineClientClusterScope | null =
    table === 'c2c_msg_table' ? 'c2c' : table === 'group_msg_table' ? 'group' : null;
  if (!scope) {
    return {
      hint: null,
      diagnostic: {
        status: 'unsupported',
        reason: `当前消息位于 ${table} 表，不在私聊/群聊本地特征推断范围内。`,
      },
    };
  }
  const bytes = columnBytes(columns['40801']);
  const body40800 = bytes?.length && scope === 'c2c' ? columnBytes(columns['40800']) : null;
  const msgType = recordIntColumn(columns['40011']);
  const subType = recordIntColumn(columns['40012']);
  const analysis = analyzeOfflineClientClusterFromBlob(
    scope,
    bytes,
    msgType,
    subType,
    recordIntColumn(columns['40013']),
    body40800,
    {
      seq: recordIntColumn(columns['40003']),
      clientSeq: recordIntColumn(columns['40005']),
      ...(extraContext?.friendVerifyContext ? { friendVerifyContext: true } : {}),
    },
  );
  analysis.contentKind =
    msgType === 2 && subType === 1
      ? 'plain-text'
      : msgType === 2 && (subType === 2 || subType === 4096)
        ? 'picture'
        : 'other';
  analysis.messageType = classifyOfflineMessageType(scope, msgType, subType)?.label;
  return analysis;
}

/** 面向消息详情原始列记录（BLOB 或 `{ data: hex }`）的便捷封装。 */
export function inferOfflineClientCluster(
  table: string,
  columns: Readonly<Record<string, unknown>>,
): OfflineClientClusterHint | null {
  return analyzeOfflineClientCluster(table, columns).hint;
}
