/**
 * Protobuf wire-level 预筛常量与无解码快判工具（单源定义，供 `@weq/codec` / `@weq/db` / `@weq/service` 共用）。
 *
 * 所有字节序列均由 protobuf varint 键 `(tag << 3) | wireType` 推导，
 * 避免在 SQL `instr(..., x'...')` 或服务层散落手写魔数与误用单字节匹配（如 `bytes.includes(4)`）。
 */

/** `40801` 装扮列内机器人扩展子块 tag `52346`（wireType=2）：`(52346 << 3) | 2 = 0x663D2`。 */
export const BOT_MSG_EXT_WIRE_KEY = [0xd2, 0xc7, 0x19] as const;
/** 供 SQLite `instr("40801", x'...')` 预筛使用的十六进制字面量。 */
export const BOT_MSG_EXT_WIRE_KEY_HEX = 'D2C719';

/** `profile_info_v6.21000` 资料扩展内机器人标记子块 tag `29100`（wireType=2）：`(29100 << 3) | 2 = 0x38D62`。 */
export const BOT_PROFILE_MARK_WIRE_KEY = [0xe2, 0x9a, 0x0e] as const;
/** 供 SQLite `instr("21000", x'...')` 预筛使用的十六进制字面量。 */
export const BOT_PROFILE_MARK_WIRE_KEY_HEX = 'E29A0E';

/** `ElementWire.subType`（tag `45003`, wireType=0）= `GrayTipSubType.GROUP_TIP (4)` 完整线格式字节。 */
export const GRAY_TIP_GROUP_SUBTYPE_WIRE_BYTES = [0xd8, 0xfc, 0x15, 0x04] as const;

/** `ElementWire.groupTipType`（tag `48501`, wireType=0）= `TipGroupElementType.KMEMBERADD (1)` 完整线格式字节。 */
export const GROUP_TIP_MEMBER_ADD_WIRE_BYTES = [0xa8, 0xd7, 0x17, 0x01] as const;

const UTF8_JOIN_BYTES = [0xe5, 0x8a, 0xa0, 0xe5, 0x85, 0xa5] as const; // UTF-8('加入')
const XML_ENTITY_PREFIX_BYTES = [0x26, 0x23] as const; // '&#'
const JSON_UNICODE_ESCAPE_BYTES = [0x5c, 0x75] as const; // '\u'

/** 零分配检查字节数组是否包含指定连续子序列。 */
export function containsWireBytes(blob: Uint8Array, needle: readonly number[]): boolean {
  const needleLen = needle.length;
  if (needleLen === 0) return true;
  if (blob.length < needleLen) return false;
  const first = needle[0]!;
  const maxStart = blob.length - needleLen;
  for (let i = blob.indexOf(first); i >= 0 && i <= maxStart; i = blob.indexOf(first, i + 1)) {
    let matched = true;
    for (let j = 1; j < needleLen; j++) {
      if (blob[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

export interface GroupInvitationGrayTipPrescanOptions {
  /**
   * 是否同时放行结构化 `GrayTipSubType.GROUP_TIP`（`45003=4` + `48501=1` `KMEMBERADD`）入群通知灰条。
   * 默认 `true`（总览扫描需要覆盖无中文「加入」文案的结构化入群通知；窄时间窗仅查 XML/JSON 邀请时可传 `false`）。
   */
  includeStructuredGroupTip?: boolean;
}

/**
 * 面向 `group_msg_table.40800` 原始 protobuf 的群邀请 / 入群灰条精确线格式预判。
 *
 * 替代过去误用的 `bytes.includes(GrayTipSubType.GROUP_TIP)`（单字节 `0x04` 会命中绝大多数无关灰条）：
 * - XML / JSON 灰条：匹配 UTF-8 `'加入'`、XML 实体 `'&#'` 或 JSON 转义 `'\\u'`；
 * - 结构化 `GROUP_TIP`：仅当完整 4 字节线格式 `45003=4` (`d8 fc 15 04`) 与 `48501=1` (`a8 d7 17 01`)
 *   同时存在时放行，精确排除禁言 (`8`)、踢人 (`3`)、改群名 (`5`) 等非入群灰条。
 */
export function mayContainGroupInvitationGrayTip(
  body: Uint8Array | null | undefined,
  options?: GroupInvitationGrayTipPrescanOptions,
): boolean {
  if (!(body instanceof Uint8Array) || body.length === 0) return false;
  if (
    containsWireBytes(body, UTF8_JOIN_BYTES) ||
    containsWireBytes(body, XML_ENTITY_PREFIX_BYTES) ||
    containsWireBytes(body, JSON_UNICODE_ESCAPE_BYTES)
  ) {
    return true;
  }
  if (options?.includeStructuredGroupTip !== false) {
    return (
      containsWireBytes(body, GRAY_TIP_GROUP_SUBTYPE_WIRE_BYTES) &&
      containsWireBytes(body, GROUP_TIP_MEMBER_ADD_WIRE_BYTES)
    );
  }
  return false;
}
