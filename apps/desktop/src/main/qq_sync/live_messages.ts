import type { Element } from '@weq/codec';
import { toGapMessage, type GapFetchedMessage } from '@weq/service/gap-history';
import {
  createMsgPushRegistry,
  decodeMessageBodies,
  decodePushEnvelope,
  type PushEvent,
} from '@weqbot/protocol';
import { clientReadTargets } from '@weqbot/protocol/qq-sync';
import {
  INPUT_STATUS_MS,
  QQ_INPUT_STATUS,
  type QqLiveBusinessEvent,
  type QqLivePeer,
} from '../../shared/qq_live_business';
import {
  inferLiveClientClusterFromElems,
  normalizePositiveInt,
} from '../../shared/message_device_source';
import type { LiveDeviceSourceInput } from '../message_device_sources';

const LIVE_WINDOW_MS = 30_000;
const LIMIT = 512;
const pushRegistry = createMsgPushRegistry();
const uidPattern = /^u_[A-Za-z0-9_-]+$/;
const CHAT_PUSH_TYPES = new Set([82, 141, 166, 9, 208, 529]);
const PRIVATE_CONTROL_COMMANDS = new Set([1, 73, 75, 129, 131, 133, 135, 192]);
const LIVE_ELEMENT_FIELDS = new Set([
  'text',
  'bubble',
  'generalFlags',
  'replyElement',
  'extraInfo',
  'face',
  'marketFace',
  'videoFile',
  'commonElem',
  'transElem',
  'richMsg',
  'lightApp',
  'wallet',
]);

function businessEvent(
  event: PushEvent | null,
  selfUid: string,
  now: number,
): QqLiveBusinessEvent | undefined {
  if (!event) return;
  switch (event.kind) {
    case 'friend-request':
      if (
        event.fromUid !== selfUid &&
        uidPattern.test(event.fromUid) &&
        (!event.targetUid || event.targetUid === selfUid)
      )
        return { kind: event.kind, uid: event.fromUid };
      return;
    case 'friend-add':
      if (
        event.uid !== selfUid &&
        uidPattern.test(event.uid) &&
        (!event.toUid || event.toUid === selfUid)
      )
        return {
          kind: event.kind,
          uid: event.uid,
          ...(event.nickname ? { nickname: event.nickname } : {}),
        };
      return;
    case 'input-status': {
      if (event.toUid !== selfUid || event.fromUid === selfUid || !uidPattern.test(event.fromUid))
        return;
      if (
        event.eventType !== QQ_INPUT_STATUS.typing &&
        event.eventType !== QQ_INPUT_STATUS.stopped &&
        event.eventType !== QQ_INPUT_STATUS.speaking
      )
        return;
      const at = event.time * 1000;
      if (at && (at > now + 5000 || now - at >= INPUT_STATUS_MS)) return;
      return {
        kind: event.kind,
        uid: event.fromUid,
        speaking: event.eventType === QQ_INPUT_STATUS.speaking,
        ...(event.eventType === QQ_INPUT_STATUS.stopped
          ? { stopped: true, expiresAt: Math.min(at || now, now) }
          : { expiresAt: Math.min(at || now, now) + INPUT_STATUS_MS }),
      };
    }
    case 'group-request':
    case 'group-mute':
    case 'group-essence': {
      if (!Number.isSafeInteger(event.groupUin) || event.groupUin <= 0) return;
      const groupCode = String(event.groupUin);
      if (event.kind === 'group-request') return { kind: event.kind, groupCode };
      const at = event.time * 1000 || now;
      if (at > now + 5000 || now - at > LIVE_WINDOW_MS) return;
      if (event.kind === 'group-mute') {
        if (event.targetUid && !uidPattern.test(event.targetUid)) return;
        return { kind: event.kind, groupCode, uid: event.targetUid, duration: event.duration, at };
      }
      if (!Number.isInteger(event.sequence) || event.sequence <= 0 || event.sequence > 0xffffffff)
        return;
      return {
        kind: event.kind,
        groupCode,
        sequence: String(event.sequence),
        active: event.set,
        at,
      };
    }
  }
}

function hasMediaText(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isLiveWireElement(
  element: Record<string, unknown>,
  siblings: readonly Record<string, unknown>[],
): boolean {
  const keys = Object.keys(element);
  if (!keys.length || keys.some((key) => !LIVE_ELEMENT_FIELDS.has(key))) return false;
  if ('videoFile' in element) {
    // 老视频和新版 commonElem 可分别携带同一段视频。协议层按摘要去重；
    // 缺摘要时仅凭相邻位置会误吞另一段视频，交给本地消息库确认。
    const video = element.videoFile as Record<string, unknown> | undefined;
    if (
      keys.length !== 1 ||
      !video ||
      !hasMediaText(video.fileName) ||
      !hasMediaText(video.fileUuid) ||
      !(Number(video.fileTime) > 0)
    )
      return false;
    if (video.fileMd5 !== undefined)
      return video.fileMd5 instanceof Uint8Array && video.fileMd5.length === 16;
    return !siblings.some(({ commonElem }) => {
      const other = commonElem as { serviceType?: number; businessType?: number } | undefined;
      return other?.serviceType === 48 && [11, 21].includes(other.businessType ?? 0);
    });
  }
  const common = element.commonElem as
    | {
        serviceType?: number;
        businessType?: number;
        pbElem?: Uint8Array;
      }
    | undefined;
  if (common?.serviceType === 48) {
    // 一个视频元素同时带其他正文时，解码器可能只取其中一类。
    if (
      (common.businessType === 11 || common.businessType === 21) &&
      keys.some((key) => !['commonElem', 'generalFlags', 'extraInfo', 'bubble'].includes(key))
    )
      return false;
    return (
      [10, 11, 12, 14, 20, 21, 22].includes(common.businessType ?? 0) && !!common.pbElem?.length
    );
  }
  if (common)
    return (
      common.serviceType === 2 ||
      ([3, 23, 33, 37, 45, 46].includes(common.serviceType ?? 0) && !!common.pbElem?.length)
    );
  const transfer = element.transElem as { elemType?: number; elemValue?: Uint8Array } | undefined;
  if (transfer) return transfer.elemType === 24 && !!transfer.elemValue?.length;
  const rich = element.richMsg as { serviceId?: number; template1?: Uint8Array } | undefined;
  return !rich || (rich.serviceId === 35 && !!rich.template1?.length);
}

/** 裸回复没有正文，只有在原消息本身足以显示时才提前投影；嵌套引用仍等落库。 */
function hasLiveReplyPreview(reply: Record<string, unknown>): boolean {
  const { origElements, origSenderUid } = reply;
  const seq = Number(reply.origMsgSeq);
  const uin = Number(reply.origSenderUin);
  if (!Number.isInteger(seq) || seq <= 0 || seq > 0xffffffff) return false;
  if (
    !(Number.isSafeInteger(uin) && uin > 0) &&
    !(typeof origSenderUid === 'string' && uidPattern.test(origSenderUid))
  )
    return false;
  return (
    Array.isArray(origElements) &&
    origElements.some((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      if (entry.kind === 'text' || entry.kind === 'at') return hasMediaText(entry.textContent);
      return (
        ['pic', 'face', 'mface', 'ptt', 'video', 'bubbleVideo', 'file'].includes(entry.kind) &&
        hasRenderableLiveElements([entry])
      );
    }) &&
    origElements.every((entry) => entry?.kind !== 'reply')
  );
}

function hasRenderableLiveElements(elements: readonly Record<string, unknown>[]): boolean {
  let replies = 0;
  return (
    elements.length > 0 &&
    elements.every((element) => {
      switch (element.kind) {
        case 'text':
        case 'at':
          return true;
        case 'reply':
          return (
            ++replies === 1 &&
            Number(element.origMsgSeq) > 0 &&
            (Number(element.origSenderUin) > 0 || Boolean(element.origSenderUid))
          );
        case 'pic':
          return (
            Boolean(element.fileToken || element.originalUrl) &&
            !String(element.fileToken ?? '').startsWith('/') &&
            ((Number(element.imgWidth) > 0 && Number(element.imgHeight) > 0) ||
              element.isFlash === true)
          );
        case 'ptt':
          return Boolean(element.fileName && element.fileToken) && Number(element.pttDuration) > 0;
        case 'face':
          return Number.isInteger(element.faceId);
        case 'mface':
          return Boolean(element.marketEmoticonId);
        case 'video':
        case 'bubbleVideo':
          return hasMediaText(element.fileName) && hasMediaText(element.fileToken);
        case 'file':
          return Boolean(element.fileName && element.fileToken);
        case 'ark':
          return Boolean(element.arkData);
        case 'multiMsg':
          return Boolean(element.resId || element.xmlContent);
        case 'wallet':
          return Boolean(element.walletDetail);
        case 'markdown':
          return Boolean(element.markdownContent || element.flashTransferInfo);
        case 'inlineKeyboard':
          return Boolean(element.keyboardRows);
        case 'emojiBounce':
          return true;
        default:
          return false;
      }
    }) &&
    (replies < elements.length || hasLiveReplyPreview(elements[0]!))
  );
}

export interface LiveReactionUpdate {
  groupCode: string;
  sequence: number;
  code: string;
  count: number;
  operatorUid: string;
  added: boolean;
  time: number;
}

export interface LivePushUpdates {
  joins?: Array<{
    groupCode: string;
    uid: string;
    at: number;
    method: 'invite' | 'approve';
    operatorUid?: string;
  }>;
  reads: Array<{ chatType: 1 | 2; uid: string; sequence: string }>;
  groups: Array<{ groupCode: string; directory: boolean }>;
  reactions: LiveReactionUpdate[];
  recalled: boolean;
  interactions: Array<{ kind: 'group' | 'c2c'; conv: string }>;
  business: QqLiveBusinessEvent[];
}

export type LiveMessage = GapFetchedMessage & { livePeer: QqLivePeer };

export function decodeLivePush(body: Uint8Array, selfUid: string, selfUin: string, now: number) {
  const { messages } = decodePushEnvelope(body);
  const rows: LiveMessage[] = [];
  const deviceSources: LiveDeviceSourceInput[] = [];
  const updates: LivePushUpdates = {
    reads: [],
    groups: [],
    reactions: [],
    recalled: false,
    interactions: [],
    business: [],
  };
  if (!selfUid) return { rows, updates, deviceSources };
  let haveReads = false;
  let routedReads = true;
  const groups = new Map<string, boolean>();
  const interactions = new Map<string, LivePushUpdates['interactions'][number]>();
  const markInteraction = (kind: 'group' | 'c2c', conv: string) => {
    if (!(kind === 'group' ? /^[1-9]\d{0,15}$/ : /^u_[A-Za-z0-9_-]+$/).test(conv)) return;
    interactions.set(`${kind}:${conv}`, { kind, conv });
  };
  for (const raw of messages) {
    const { contentHead: head, responseHead: peers } = raw;
    const temporary = head?.msgType === 141;
    const group = temporary ? undefined : peers?.grp?.groupUin;
    const age = now - (head?.timestamp ?? 0) * 1000;
    if (
      head?.msgType === 84 ||
      head?.msgType === 87 ||
      head?.msgType === 525 ||
      (head?.msgType === 528 && [35, 179, 226, 277].includes(head.subType ?? 0)) ||
      (head?.msgType === 732 && (head.subType === 12 || head.subType === 21))
    ) {
      const event = businessEvent(pushRegistry.decode(raw), selfUid, now);
      if (event) updates.business.push(event);
      continue;
    }
    if (
      (head?.msgType === 528 && head.subType === 8) ||
      (head?.msgType === 732 && head.subType === 1)
    ) {
      haveReads = true;
      routedReads &&= Boolean(
        (peers?.toUid === selfUid || String(peers?.toUin) === selfUin) &&
          (!peers?.toUid || peers.toUid === selfUid) &&
          (!peers?.toUin || String(peers.toUin) === selfUin) &&
          (head.msgType !== 528 || !peers?.fromUid || peers.fromUid === selfUid),
      );
      continue;
    }
    if (
      (head?.msgType === 528 &&
        (head.subType === 138 || head.subType === 139 || head.subType === 290)) ||
      (head?.msgType === 732 && (head.subType === 16 || head.subType === 17 || head.subType === 20))
    ) {
      const event = pushRegistry.decode(raw);
      if (
        event?.kind === 'group-reaction' &&
        Number.isSafeInteger(event.groupUin) &&
        event.groupUin > 0 &&
        Number.isSafeInteger(event.sequence) &&
        event.sequence > 0 &&
        event.sequence <= 0xffffffff
      ) {
        // QQ 的数据库状态包含总数和自己是否已回应；推送还携带操作人、表情、增删与发生时间。
        updates.reactions.push({
          groupCode: String(event.groupUin),
          sequence: event.sequence,
          code: event.code || '',
          count: event.count ?? 1,
          operatorUid: event.operatorUid || '',
          added: event.added,
          time:
            Number.isSafeInteger(event.time) && event.time > 0
              ? event.time
              : Math.floor(now / 1000),
        });
      }
      if (event?.kind === 'group-recall') {
        updates.recalled = true;
        markInteraction('group', String(event.groupUin));
      } else if (event?.kind === 'friend-recall') {
        updates.recalled = true;
        if (event.toUid === selfUid) markInteraction('c2c', event.fromUid);
        else if (event.fromUid === selfUid) markInteraction('c2c', event.toUid);
      } else if (event?.kind === 'poke' && event.toUid === selfUid && event.fromUid !== selfUid) {
        if (event.groupUin) markInteraction('group', String(event.groupUin));
        else markInteraction('c2c', event.fromUid);
      }
      continue;
    }
    if (
      head?.msgType === 33 ||
      head?.msgType === 34 ||
      head?.msgType === 44 ||
      head?.msgType === 85
    ) {
      const event = pushRegistry.decode(raw);
      if (
        (event?.kind === 'group-admin' || event?.kind === 'group-member') &&
        Number.isSafeInteger(event.groupUin) &&
        event.groupUin > 0
      ) {
        const code = String(event.groupUin);
        if (
          event.kind === 'group-member' &&
          event.action === 'join' &&
          event.joinType &&
          uidPattern.test(event.memberUid) &&
          event.time > 0 &&
          age >= -5000 &&
          age <= LIVE_WINDOW_MS
        ) {
          updates.joins ??= [];
          const operatorUid =
            event.operatorUid &&
            uidPattern.test(event.operatorUid) &&
            event.operatorUid !== event.memberUid
              ? event.operatorUid
              : undefined;
          updates.joins.push({
            groupCode: code,
            uid: event.memberUid,
            at: event.time,
            method: event.joinType,
            ...(operatorUid ? { operatorUid } : {}),
          });
        }
        const directory =
          event.kind === 'group-member' &&
          (event.action === 'self-join' ||
            event.action === 'disband' ||
            event.memberUid === selfUid);
        groups.set(code, Boolean(groups.get(code) || directory));
      }
      continue;
    }
    if (
      !head?.msgId ||
      !peers?.fromUid ||
      !uidPattern.test(peers.fromUid) ||
      !CHAT_PUSH_TYPES.has(head.msgType ?? 0) ||
      (head.msgType === 82 && !group) ||
      ((head.msgType === 141 || head.msgType === 166) &&
        PRIVATE_CONTROL_COMMANDS.has(head.c2cCmd ?? 0))
    )
      continue;
    const sent = peers.fromUid === selfUid;
    const conv = group ? String(group) : sent ? peers.toUid : peers.fromUid;
    if (!conv) continue;
    const msgSeqRaw = group ? head.sequence : head.ntMsgSeq;
    const validPrivateTarget =
      uidPattern.test(conv) &&
      (sent
        ? !peers.fromUin || String(peers.fromUin) === selfUin
        : peers.toUid === selfUid && String(peers.toUin) === selfUin);
    const validMsgRoute = group
      ? Boolean(head.sequence)
      : Boolean(head.ntMsgSeq && validPrivateTarget && conv !== selfUid);
    // 设备来源采集允许自聊、延时补推及暂不支持实时预览的富媒体消息，不再被 isLiveWireElement 提前拦截。
    const validDeviceRoute = group
      ? Boolean(head.sequence)
      : Boolean(head.ntMsgSeq && validPrivateTarget);
    const fromAppId = normalizePositiveInt(peers.fromAppId);
    const fromInstId = normalizePositiveInt(peers.fromInstId);
    const wireElems = raw.body?.richText?.elems as readonly Record<string, unknown>[] | undefined;
    const clientSeq = !group ? normalizePositiveInt(head.sequence) : undefined;
    const liveWire = inferLiveClientClusterFromElems(
      group ? 'group' : 'c2c',
      wireElems,
      group ? undefined : { seq: Number(msgSeqRaw), clientSeq },
    );
    const liveDeviceSource =
      fromAppId || fromInstId || liveWire.cluster || liveWire.elemTags.length
        ? {
            ...(fromAppId ? { fromAppId } : {}),
            ...(fromInstId ? { fromInstId } : {}),
            ...(liveWire.cluster ? { liveCluster: liveWire.cluster } : {}),
            ...(liveWire.elemTags.length ? { elemTags: liveWire.elemTags } : {}),
            ...(clientSeq ? { clientSeq } : {}),
          }
        : undefined;
    if (
      liveDeviceSource &&
      validDeviceRoute &&
      msgSeqRaw &&
      (head.msgType === 82 ||
        head.msgType === 141 ||
        head.msgType === 166 ||
        head.msgType === 208 ||
        head.msgType === 529)
    ) {
      const msgTimeMs = head.timestamp && head.timestamp > 0 ? head.timestamp * 1000 : now;
      deviceSources.push({
        ...(group && !sent && peers.fromUid ? { senderUid: peers.fromUid } : {}),
        kind: group ? 'group' : 'c2c',
        conv,
        msgSeq: String(msgSeqRaw),
        msgRandom: String(head.msgId),
        ...liveDeviceSource,
        ...(sent ? { isSelf: true } : {}),
        capturedAt: Math.min(msgTimeMs, now),
      });
    }
    if (
      !validMsgRoute ||
      age < -5000 ||
      age > LIVE_WINDOW_MS ||
      wireElems?.some((element) => !isLiveWireElement(element, wireElems))
    )
      continue;
    try {
      const event = decodeMessageBodies([raw])[0];
      if (!event || !hasRenderableLiveElements(event.message.elements)) continue;
      if (
        raw.body?.msgContent?.length &&
        !event.message.elements.some((element) => element.kind === 'file')
      )
        continue;
      const tempSourceGroupCode = temporary
        ? (peers.forward as { tempGroupUin?: number } | undefined)?.tempGroupUin
        : undefined;
      const row = toGapMessage(group ? 'group' : 'c2c', conv, event.message, tempSourceGroupCode);
      const elements = row.elements.map((element) =>
        element.type === 'ptt'
          ? { ...element, data: { ...element.data, livePending: true } }
          : element,
      );
      rows.push({
        ...row,
        livePeer: group
          ? { peerName: peers.grp?.groupName }
          : {
              peerUin: String(sent ? (peers.toUin ?? '') : (peers.fromUin ?? '')),
              peerName: sent ? undefined : event.message.sender.name,
              ...(temporary
                ? {
                    temporary: true,
                    tempSourceGroupCode: String(tempSourceGroupCode ?? ''),
                  }
                : {}),
            },
        ...(temporary ? { msgSeq: String(head.ntMsgSeq) } : {}),
        ...(liveDeviceSource ? { deviceSource: liveDeviceSource } : {}),
        elements,
        sourceFormat: 'protocol',
        livePush: true,
        // 群聊实时推送已校验普通正文的会话序号；历史漫游不沿用这个确认。
        ntSeqVerified: group ? true : row.ntSeqVerified,
        msgRandom: String(head.msgId),
      });
    } catch {
      // 不完整的富媒体仍由 QQ 落库处理，不影响同包里其他消息。
    }
  }
  updates.interactions = [...interactions.values()];
  updates.groups = [...groups].map(([groupCode, directory]) => ({ groupCode, directory }));
  if (haveReads && routedReads) {
    try {
      const reads = new Map<string, LivePushUpdates['reads'][number]>();
      for (const target of clientReadTargets(body)) {
        if (
          !Number.isSafeInteger(target.sequence) ||
          target.sequence <= 0 ||
          target.sequence > 0xffffffff
        )
          continue;
        const chatType = target.kind === 'group' ? 2 : 1;
        const uid = target.kind === 'group' ? String(target.groupUin) : target.targetUid;
        if (!(chatType === 2 ? /^[1-9]\d{0,15}$/ : /^u_[A-Za-z0-9_-]+$/).test(uid)) continue;
        const key = `${chatType}:${uid}`;
        const prior = reads.get(key);
        if (!prior || target.sequence > Number(prior.sequence))
          reads.set(key, { chatType, uid, sequence: String(target.sequence) });
      }
      updates.reads = [...reads.values()];
    } catch {
      // 新消息和群资料仍可处理，已读留给数据库。
    }
  }
  return { rows, updates, deviceSources };
}

type IdentityRow = Pick<GapFetchedMessage, 'kind' | 'conv' | 'msgSeq' | 'msgRandom' | 'senderUid'>;

function key(row: IdentityRow) {
  if (!row.msgRandom || row.msgRandom === '0' || !row.senderUid) return undefined;
  return JSON.stringify([row.kind, row.conv, row.msgSeq, row.msgRandom, row.senderUid]);
}

export class LiveMessages {
  private readonly entries = new Map<
    string,
    { at: number; row?: GapFetchedMessage; receivedLive?: true }
  >();

  private expire(now: number) {
    for (const [id, entry] of this.entries) {
      if (now - entry.at <= LIVE_WINDOW_MS && this.entries.size <= LIMIT) break;
      this.entries.delete(id);
    }
  }

  accept<T extends GapFetchedMessage>(rows: T[], now: number) {
    this.expire(now);
    const accepted = rows.filter((row) => {
      const id = key(row);
      if (!id || this.entries.has(id)) return false;
      this.entries.set(id, { at: now, row });
      return true;
    });
    this.expire(now);
    return accepted;
  }

  confirm(row: IdentityRow, now: number, storedElements: readonly Element[]) {
    const id = key(row);
    if (!id) return undefined;
    const entry = this.entries.get(id);
    const receivedLive =
      !!entry && now - entry.at <= LIVE_WINDOW_MS && Boolean(entry.row || entry.receivedLive);
    const shown = entry?.row?.elements;
    const sameText = Boolean(
      receivedLive &&
        shown &&
        shown.length === storedElements.length &&
        storedElements.every((element, index) => {
          const previous = shown[index];
          return (
            previous?.type === 'text' &&
            element.kind === 'text' &&
            previous.data.textContent === element.textContent
          );
        }),
    );
    this.entries.delete(id);
    this.entries.set(id, { at: now, ...(receivedLive ? { receivedLive: true } : {}) });
    this.expire(now);
    return { receivedLive, sameText };
  }

  forConversation(kind: GapFetchedMessage['kind'], conv: string, now: number) {
    this.expire(now);
    return [...this.entries.values()].flatMap(({ row }) =>
      row?.kind === kind && row.conv === conv ? [row] : [],
    );
  }
}
