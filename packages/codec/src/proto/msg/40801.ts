/**
 * 40801 — per-message decoration record (气泡/字体/挂件等装扮数据).
 *
 * 群消息可含多个 40801 分项。41511/12 是气泡属性，41519..25 涉及会员和铭牌。
 * 这些字段的缺省习惯随版本和消息类型改变，不标明设备系统。
 * 41521/22 的原生名为 kBigClubFlag/Level，Java 生成类的名称不同。
 * 41525 对应铭牌，41531 才包含字体。下方保留历史字段名以兼容原值透传。
 */

import { ProtoField, ScalarType } from '../../core';

/** Bot metadata inside tag 52346 (paired with `from_appid = 3091` on live MsgPush). */
export const MsgDressBotInfoWire = {
  /** 1 = 第三方机器人，2 = AI 智能体（Adelie AI 机器人，含官方小Q），与 `profile/21000.ts` 同号同义。 */
  botType: ProtoField(29101, ScalarType.INT32, { optional: true }),
};

/** The inner dress-info message (child of the tag-40801 wrapper). */
export const MsgDressWire = {
  flag41501: ProtoField(41501, ScalarType.UINT64, { optional: true }),
  protoVersion: ProtoField(41502, ScalarType.UINT32, { optional: true }),

  /** Bubble skin itemId (e.g. 2072805 "橘子汽水"). */
  bubbleId: ProtoField(41510, ScalarType.UINT32, { optional: true }),
  /** 气泡自定义文字 ID。 */
  flag41511: ProtoField(41511, ScalarType.UINT32, { optional: true }),
  /** 子气泡 ID（历史字段名）。 */
  bubbleRevision: ProtoField(41512, ScalarType.UINT32, { optional: true }),
  flag41513: ProtoField(41513, ScalarType.BOOL, { optional: true }),
  flag41514: ProtoField(41514, ScalarType.UINT32, { optional: true }),
  flag41516: ProtoField(41516, ScalarType.UINT32, { optional: true }),
  flag41517: ProtoField(41517, ScalarType.BOOL, { optional: true }),
  flag41518: ProtoField(41518, ScalarType.UINT32, { optional: true }),

  flag41519: ProtoField(41519, ScalarType.UINT32, { optional: true }),
  flag41520: ProtoField(41520, ScalarType.UINT32, { optional: true }),
  flag41521: ProtoField(41521, ScalarType.UINT32, { optional: true }),
  flag41522: ProtoField(41522, ScalarType.UINT32, { optional: true }),
  flag41523: ProtoField(41523, ScalarType.BOOL, { optional: true }),
  flag41524: ProtoField(41524, ScalarType.UINT32, { optional: true }),

  /** Nameplate id on Android (`kNamePlateId`); legacy slot kept for compatibility. */
  fontId: ProtoField(41525, ScalarType.UINT32, { optional: true }),

  /** 挂件 (widget) itemId. */
  widgetId: ProtoField(41528, ScalarType.UINT32, { optional: true }),
  flag41529: ProtoField(41529, ScalarType.BOOL, { optional: true }),
  flag41530: ProtoField(41530, ScalarType.UINT32, { optional: true }),
  /** Packed font itemId, encoded as ((stored & 0xFF) << 8) | ((stored >> 8) & 0xFF). */
  flag41531: ProtoField(41531, ScalarType.UINT32, { optional: true }),
  flag41532: ProtoField(41532, ScalarType.BOOL, { optional: true }),
  flag41533: ProtoField(41533, ScalarType.BOOL, { optional: true }),
  flag41534: ProtoField(41534, ScalarType.BOOL, { optional: true }),
  flag41535: ProtoField(41535, ScalarType.UINT32, { optional: true }),
  /** 机器人消息扩展（常见于 `41502=22` 分项内；含 `botType=29101`）。 */
  botInfo: ProtoField(52346, () => MsgDressBotInfoWire, { optional: true }),
};

/** Column 40801 wrapper — outermost tag is 40801, payload is MsgDressWire. */
export const MsgDressBody = {
  dress: ProtoField(40801, () => MsgDressWire, { optional: true }),
};
