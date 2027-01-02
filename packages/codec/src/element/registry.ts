/**
 * Element codec dispatch — thin adapter between wire and Element.
 *
 * Since element interface field names match the wire schema field names
 * exactly, decode/encode reduce to:
 *   decode: lookup kind from wire.elementType → spread wire fields + add kind
 *   encode: drop kind → spread element fields + reconstruct elementType
 *
 * Unknown elementType values wrap the raw wire in an UnknownElement so the
 * bytes survive a round-trip.
 */

import type { ProtoDecodeStructType, ProtoEncodeStructType } from '../core';
import type { ElementWire, PreviewElementWire } from '../proto/msg/element';
import { ElementType, GrayTipSubType, type Element, type UnknownElement } from './types';

type KnownKind = Exclude<Element['kind'], 'unknown'>;

const KIND_TO_TYPE: Record<KnownKind, ElementType> = {
  text: ElementType.TEXT,
  at: ElementType.TEXT,
  pic: ElementType.PIC,
  file: ElementType.FILE,
  ptt: ElementType.PTT,
  video: ElementType.VIDEO,
  bubbleVideo: ElementType.BUBBLE_VIDEO,
  face: ElementType.FACE,
  reply: ElementType.REPLY,
  grayTipRevoke: ElementType.GRAY_TIP,
  grayTipPoke: ElementType.GRAY_TIP,
  grayTipGroup: ElementType.GRAY_TIP,
  grayTipXml: ElementType.GRAY_TIP,
  grayTipFileRecv: ElementType.GRAY_TIP,
  grayTipTempSession: ElementType.GRAY_TIP,
  wallet: ElementType.WALLET,
  ark: ElementType.ARK,
  mface: ElementType.MFACE,
  markdown: ElementType.MARKDOWN,
  multiMsg: ElementType.MULTI_MSG,
  structLongMsg: ElementType.STRUCT_LONG_MSG,
  inlineKeyboard: ElementType.INLINE_KEYBOARD,
  call: ElementType.CALL,
  onlineFile: ElementType.ONLINE_FILE,
  onlineFolder: ElementType.ONLINE_FOLDER,
  emojiBounce: ElementType.EMOJI_BOUNCE,
  qqDynamic: ElementType.QQ_DYNAMIC,
  shareLocation: ElementType.SHARE_LOCATION,
  recommendedMsg: ElementType.RECOMMENDED_MSG,
  actionBar: ElementType.ACTION_BAR,
};

const TYPE_TO_KIND: Partial<Record<ElementType, KnownKind>> = {
  [ElementType.TEXT]: 'text',
  [ElementType.PIC]: 'pic',
  [ElementType.FILE]: 'file',
  [ElementType.PTT]: 'ptt',
  [ElementType.VIDEO]: 'video',
  [ElementType.BUBBLE_VIDEO]: 'bubbleVideo',
  [ElementType.FACE]: 'face',
  [ElementType.REPLY]: 'reply',
  [ElementType.WALLET]: 'wallet',
  [ElementType.ARK]: 'ark',
  [ElementType.MFACE]: 'mface',
  [ElementType.MARKDOWN]: 'markdown',
  [ElementType.MULTI_MSG]: 'multiMsg',
  [ElementType.STRUCT_LONG_MSG]: 'structLongMsg',
  [ElementType.INLINE_KEYBOARD]: 'inlineKeyboard',
  [ElementType.CALL]: 'call',
  [ElementType.ONLINE_FILE]: 'onlineFile',
  [ElementType.ONLINE_FOLDER]: 'onlineFolder',
  [ElementType.EMOJI_BOUNCE]: 'emojiBounce',
  [ElementType.QQ_DYNAMIC]: 'qqDynamic',
  [ElementType.SHARE_LOCATION]: 'shareLocation',
  [ElementType.RECOMMENDED_MSG]: 'recommendedMsg',
  [ElementType.ACTION_BAR]: 'actionBar',
};

/** 40012 的闪照位适用于图片类消息，旧式 offpic 地址本身也见于普通图片。 */
export function withFlashPhotoFlag<T extends { elementType?: number }>(
  elements: T[],
  msgType?: number,
  subMsgType?: number,
): T[] {
  if (msgType !== 2 || !((subMsgType ?? 0) & 0x2000)) return elements;
  return elements.map((wire) =>
    wire?.elementType === ElementType.PIC ? { ...wire, isFlash: true } : wire,
  );
}

export function decodeElement(wire: ProtoDecodeStructType<typeof ElementWire>): Element {
  const type = (wire.elementType ?? 0) as ElementType;

  if (type === ElementType.TEXT) {
    const kind = wire.atTargetUid ? 'at' : 'text';
    return { kind, ...wire } as Element;
  }

  if (type === ElementType.GRAY_TIP) {
    const subType = wire.subType ?? 0;
    const kind =
      subType === GrayTipSubType.REVOKE
        ? 'grayTipRevoke'
        : subType === GrayTipSubType.GROUP_TIP
          ? 'grayTipGroup'
          : subType === GrayTipSubType.XML_MSG
            ? 'grayTipXml'
            : subType === GrayTipSubType.JSON
              ? 'grayTipPoke'
              : subType === GrayTipSubType.FILE
                ? 'grayTipFileRecv'
                : subType === GrayTipSubType.AIO_OP
                  ? 'grayTipTempSession'
                  : null;
    if (!kind) return makeUnknown(wire, wire.elementType ?? 0);
    if (kind === 'grayTipPoke' || kind === 'grayTipXml') {
      const { actionUsers, ...rest } = wire;
      const actionInitiator = actionUsers?.[0];
      const actionTarget = wire.actionTarget ?? actionUsers?.[1];
      return {
        kind,
        ...rest,
        ...(kind === 'grayTipXml' && wire.detailedId !== undefined
          ? { detailId: wire.detailedId }
          : {}),
        ...(actionInitiator ? { actionInitiator } : {}),
        ...(actionTarget ? { actionTarget } : {}),
      } as Element;
    }
    return { kind, ...wire } as Element;
  }

  if (type === ElementType.EMOJI_BOUNCE) {
    // 新版 QQ 外层 52132 恒为 13（WeqBot 的 field1），真实表情 id 在
    // detail.flag52142；非零时覆盖外层 id，旧的 52132 仅在 detail 缺失/为 0 时兜底。
    // 次数在 52133（旧注释错当 bool，导致 10 被压成 true）。
    const detail = wire.emojiBounceDetail;
    const detailId = detail?.flag52142;
    const emojiBounceId =
      detailId !== undefined && detailId !== 0 ? detailId : (wire.emojiBounceId ?? 0);
    const emojiBounceName = wire.emojiBounceName || detail?.name || detail?.textSummary || '';
    const rawCount = wire.emojiBounceCount;
    const emojiBounceCount = rawCount === undefined ? undefined : rawCount | 0;
    const count = emojiBounceCount ?? 0;
    const existingSummary = wire.emojiBounceTextSummary || wire.emojiBouncePcText || '';
    const label = emojiBounceName ? `[${emojiBounceName}]` : '[表情]';
    const summary = existingSummary || (count > 0 ? `弹射了${count}个${label}` : '');
    return {
      ...wire,
      kind: 'emojiBounce',
      emojiBounceId,
      ...(emojiBounceCount !== undefined ? { emojiBounceCount } : {}),
      emojiBounceName,
      emojiBounceTextSummary: summary,
      emojiBouncePcText: wire.emojiBouncePcText || summary,
    } as Element;
  }

  // 推荐消息 / 操作栏：与内联键盘共用 48751/48753 的行/按钮结构，但要摊平成
  // `rows` 并把按钮动作码（48770 → 48780）提到按钮顶层。
  if (type === ElementType.RECOMMENDED_MSG || type === ElementType.ACTION_BAR) {
    const rows = (wire.keyboardRows ?? []).map((row) =>
      (row.buttons ?? []).map((button) => ({
        ...button,
        actionCode: button.actionStruct?.actionCode,
      })),
    );
    const kind = type === ElementType.RECOMMENDED_MSG ? 'recommendedMsg' : 'actionBar';
    return {
      kind,
      rows,
      ...(kind === 'recommendedMsg' ? { flagJson: wire.recommendedFlagJson } : {}),
      elementId: wire.elementId,
      isSender: wire.isSender,
      subType: wire.subType,
    } as Element;
  }

  if (type === ElementType.QQ_DYNAMIC) {
    const dynamicContents = wire.dynamicContents ?? [];
    return {
      ...wire,
      kind: 'qqDynamic',
      ...(dynamicContents.length > 0 ? { dynamicContents, dynamicDesc2: dynamicContents[0] } : {}),
    } as Element;
  }

  const kind = TYPE_TO_KIND[type];
  if (!kind) return makeUnknown(wire, wire.elementType ?? 0);
  return { kind, ...wire } as Element;
}

/**
 * A preview element (40051 column): a normal Element carrying the recent-contact
 * list's external display text (wire tag 49093). We keep `displayText` ON the
 * element rather than destructuring it out — that split was rejected as
 * unmaintainable, so the whole preview structure stays intact.
 */
export type PreviewElement = Element & { displayText?: string };

export function decodePreviewElement(
  wire: ProtoDecodeStructType<typeof PreviewElementWire>,
): PreviewElement {
  const el = decodeElement(wire) as PreviewElement;
  // Known kinds already carry displayText via the spread in decodeElement; the
  // UnknownElement branch doesn't, so re-attach it here to be safe.
  if (wire.displayText !== undefined) el.displayText = wire.displayText;
  return el;
}

export function encodeElement(el: Element): ProtoEncodeStructType<typeof ElementWire> {
  if (el.kind === 'unknown') return el.raw;
  const { kind, ...rest } = el;
  // A `reply` element nests the quoted message's `origElements`. When authored
  // in kind-tagged form (compose / insert), encode each to wire so the stored
  // bytes are real nested Elements — decodeElement keys off `elementType`, which
  // a kind-tagged object lacks. Items already in wire form (no `kind`) pass
  // through untouched, so decoded-then-re-encoded replies stay stable.
  if (kind === 'reply') {
    const nested = (rest as { origElements?: unknown }).origElements;
    if (Array.isArray(nested)) {
      (rest as { origElements?: unknown[] }).origElements = nested.map((o) =>
        o && typeof o === 'object' && 'kind' in o ? encodeElement(o as Element) : o,
      );
    }
  }
  // 推荐消息 / 操作栏：decode 时把 48751 的行摊平成 `rows` 并把动作码提到按钮
  // 顶层；编码时按同样的形状折回 48751/48753 与 48770。
  if (kind === 'recommendedMsg' || kind === 'actionBar') {
    const { rows, flagJson, ...restWithoutRows } = rest as {
      rows?: Array<Array<{ actionCode?: number } & Record<string, unknown>>>;
      flagJson?: string;
    };
    const keyboardRows = (rows ?? []).map((row) => ({
      buttons: row.map(({ actionCode, ...button }) => ({
        ...button,
        ...(actionCode !== undefined ? { actionStruct: { actionCode } } : {}),
      })),
    }));
    return {
      ...restWithoutRows,
      keyboardRows,
      ...(flagJson !== undefined ? { recommendedFlagJson: flagJson } : {}),
      elementType: KIND_TO_TYPE[kind as KnownKind],
    } as ProtoEncodeStructType<typeof ElementWire>;
  }
  if (kind === 'grayTipPoke' || kind === 'grayTipXml') {
    const { actionInitiator, actionTarget, detailId, ...restWithoutActionUsers } = rest as {
      actionInitiator?: { uid?: string; nickname?: string };
      actionTarget?: { uid?: string; nickname?: string };
      detailId?: number;
      detailedId?: number;
    } & Record<string, unknown>;
    const actionUsers = actionInitiator
      ? actionTarget
        ? [actionInitiator, actionTarget]
        : [actionInitiator]
      : undefined;
    return {
      ...restWithoutActionUsers,
      ...(kind === 'grayTipXml' &&
      detailId !== undefined &&
      restWithoutActionUsers.detailedId === undefined
        ? { detailedId: detailId }
        : {}),
      ...(actionUsers ? { actionUsers } : {}),
      ...(!actionInitiator && actionTarget ? { actionTarget } : {}),
      elementType: KIND_TO_TYPE[kind as KnownKind],
    } as ProtoEncodeStructType<typeof ElementWire>;
  }
  if (kind === 'qqDynamic') {
    const { dynamicDesc2, dynamicContents, dynamicPublisherUin, ...restWithoutDynamic } = rest as {
      dynamicDesc2?: { mainDesc?: string; subDesc?: string };
      dynamicContents?: Array<{ mainDesc?: string; subDesc?: string }>;
      dynamicPublisherUin?: Array<bigint | number | string>;
    } & Record<string, unknown>;
    const contents =
      Array.isArray(dynamicContents) && dynamicContents.length > 0
        ? dynamicContents
        : dynamicDesc2 &&
            (dynamicDesc2.mainDesc !== undefined || dynamicDesc2.subDesc !== undefined)
          ? [dynamicDesc2]
          : undefined;
    const uins = Array.isArray(dynamicPublisherUin)
      ? dynamicPublisherUin.flatMap((u) => {
          if (typeof u === 'bigint') return u >= 0n ? [u] : [];
          if (typeof u === 'number') {
            return Number.isInteger(u) && u >= 0 ? [BigInt(u)] : [];
          }
          if (typeof u === 'string') {
            const s = u.trim();
            return /^\d+$/.test(s) ? [BigInt(s)] : [];
          }
          return [];
        })
      : undefined;
    return {
      ...restWithoutDynamic,
      ...(contents ? { dynamicContents: contents } : {}),
      ...(uins ? { dynamicPublisherUin: uins } : {}),
      elementType: KIND_TO_TYPE[kind as KnownKind],
    } as ProtoEncodeStructType<typeof ElementWire>;
  }
  return {
    ...rest,
    elementType: KIND_TO_TYPE[kind as KnownKind],
  } as ProtoEncodeStructType<typeof ElementWire>;
}

function makeUnknown(
  wire: ProtoDecodeStructType<typeof ElementWire>,
  elementType: number,
): UnknownElement {
  return {
    kind: 'unknown',
    elementId: wire.elementId,
    isSender: wire.isSender,
    subType: wire.subType,
    elementType,
    raw: wire as ProtoEncodeStructType<typeof ElementWire>,
  };
}
