/**
 * ForwardMsgService — fetch the merged-forward / quote-reply cache (40900) for
 * one message, by storage kind and msgId.
 *
 * Returns the repeated `MsgCacheRecord[]` from tag 40900 — each record a
 * full cached message snapshot, possibly nesting its own 40900 list (deep
 * forwards), with local sender names filled in. Callers serialize at the
 * IPC/JSON boundary (bigint + bytes).
 *
 * When the 40900 cache is empty (gap messages pulled by seq never live in the
 * local DB), `fetchRemote` falls back to the protocol's SsoRecvLongMsg
 * (`fetchForwardRaw`) to pull the merged-forward chain from QQ servers by
 * resId. An online QQ is required, enforced by resolvePid.
 */

import type { AccountSession } from '@weq/account';
import {
  isPlaceholderForwardPeer,
  isPlaceholderForwardSender,
  recordDisplayName,
  sanitizeForwardRecords,
  type ForwardSenderSanitization,
  type MsgCacheRecord,
} from '@weq/codec';
import type { ForwardCacheKind, UserProfile } from '@weq/db';
import type { NtHelperBinding } from '@weq/native';
import { decodeMessageBody, fetchForwardRaw, type RawMessageBody } from '@weqbot/protocol';
import {
  renderDecodedElements,
  renderProtocolMessageDecoration,
  type RenderElement,
} from './msg_view';
import { mediaElementFromRenderElement, type MediaElement } from './media_url';
import { findMatchingMediaElement } from '../common/media_match';
import { sourceVersionHash } from './collection_capture';

/** 40900 缓存记录经离线脱敏清洗后的扩展形态。 */
export type SanitizedMsgCacheRecord = MsgCacheRecord & {
  senderSanitization?: ForwardSenderSanitization;
  senderAvatarKey?: string;
  subMsgs?: SanitizedMsgCacheRecord[];
};

/**
 * 计算本地 40900 转发记录的稳定内容身份哈希。
 * 刻意排除可被 `sanitizeForwardRecords` / `resolveSenders` 改写的 `senderUid` /
 * `senderUin` / `sendNick`，确保 ForwardWindow 与离线导出 `liftForwardRecords`
 * 对同一条记录始终算出完全一致的 `recordIdentity`。
 */
export function forwardCacheIdentity(row: MsgCacheRecord, depth = 0): string {
  return `cache:${sourceVersionHash({
    id: row.msgId,
    msgSeq: row.msgSeq,
    clientSeq: row.flag40005,
    time: row.sendTime,
    elements: row.elements,
    children:
      depth < 16 ? row.subMsgs?.map((child) => forwardCacheIdentity(child, depth + 1)) : undefined,
  })}`;
}

/** One forwarded record pulled from QQ servers, in the renderer's wire shape. */
export interface FetchedForwardRecord {
  msgId: string;
  recordIdentity?: string;
  msgSeq?: string;
  clientSeq?: string;
  msgType?: number;
  senderUid?: string;
  senderUin?: string;
  sendTime?: string;
  sendNick?: string;
  sendMemberName?: string;
  targetUin?: string;
  peerUid?: string;
  peerName?: string;
  senderInfo?: {
    avatar?: {
      encryptedUin?: string;
      avatarUrl?: string;
    };
  };
  senderSanitization?: ForwardSenderSanitization;
  senderAvatarKey?: string;
  elements: RenderElement[];
  /** 在线 `SsoRecvLongMsg` 同包 piggyback 的内层嵌套转发消息（与本地 40900 `subMsgs` 对齐）。 */
  subMsgs?: FetchedForwardRecord[];
  decoration?: ReturnType<typeof renderProtocolMessageDecoration>;
}

export class ForwardMsgService {
  private readonly fetchedMedia = new Map<string, Map<string, MediaElement[]>>();
  private readonly snapshots = new Map<string, FetchedForwardRecord[]>();

  constructor(
    private readonly session: AccountSession,
    private readonly nt: Pick<NtHelperBinding, 'sendPacket'>,
    private readonly resolvePid: () => number,
  ) {}

  /** Forward/reply cache for a c2c message. */
  async getC2cForward(msgId: bigint): Promise<SanitizedMsgCacheRecord[]> {
    return this.getLocal('c2c', msgId);
  }

  /** Forward/reply cache for a group message. */
  async getGroupForward(msgId: bigint): Promise<SanitizedMsgCacheRecord[]> {
    return this.getLocal('group', msgId);
  }

  async getLocal(kind: ForwardCacheKind, msgId: bigint): Promise<SanitizedMsgCacheRecord[]> {
    const records = await this.session.forwardMsgs.listForward(kind, msgId);
    return this.resolveSenders(records as SanitizedMsgCacheRecord[]);
  }

  /** 不指定会话表时按 msgId 跨表查找本地 40900 转发缓存（用于外链卡片展开等离线优先场景）。 */
  async getLocalByMsgId(
    msgId: bigint,
  ): Promise<{ kind: ForwardCacheKind; records: SanitizedMsgCacheRecord[] } | null> {
    for (const kind of ['group', 'c2c', 'aiAssistant'] as const) {
      let records: MsgCacheRecord[];
      try {
        records = await this.session.forwardMsgs.listForward(kind, msgId);
      } catch {
        // 旧版 nt_msg.db 可能缺少 ai_assistant_msg_table 等新表，单表异常不阻断继续探测或在线回退。
        continue;
      }
      if (records.length > 0) {
        return {
          kind,
          records: await this.resolveSenders(records as SanitizedMsgCacheRecord[]),
        };
      }
    }
    return null;
  }

  /**
   * Fetch a merged-forward chain by resId from QQ servers when the local 40900
   * cache is empty. resolvePid throws when QQ is offline; callers (IPC layer)
   * additionally guard against "completely offline mode". The self long uid
   * comes from the session (resolved at open — the uid directory never has the
   * owner's row, see `AccountSession.selfUid`).
   */
  async fetchRemote(resId: string): Promise<FetchedForwardRecord[]> {
    const selfUid = this.session.selfUid;
    if (!selfUid) {
      throw new Error('self uid unavailable, cannot fetch merged forward');
    }
    const pid = this.resolvePid();
    const res = await fetchForwardRaw(this.nt, pid, { selfUid, resId });
    if (res.error) {
      throw new Error(`fetch merged forward failed: ${res.error}`);
    }
    const result = res.decodedResponse.result as { resId?: string } | undefined;
    if (result?.resId && result.resId !== resId) throw new Error('聊天记录资源与请求不一致');
    const actionsByCommand = indexPiggybackActions(res.actions);
    const rawRecords = res.messages.map((raw) => ({
      ...toFetchedForwardRecord(raw, actionsByCommand, new Set(['MultiMsg']), 0),
      recordIdentity: `remote:${sourceVersionHash(raw)}`,
    }));
    const records = await this.resolveSenders(rawRecords);
    this.snapshots.delete(resId);
    if (records.length && res.inflated && res.inflated.length <= 1024 * 1024) {
      this.snapshots.set(resId, structuredClone(records));
      if (this.snapshots.size > 4) this.snapshots.delete(this.snapshots.keys().next().value!);
    }
    const media = new Map<string, MediaElement[]>();
    const collectMedia = (rows: readonly FetchedForwardRecord[]) => {
      for (const row of rows) {
        let list = media.get(row.msgId);
        for (const element of row.elements) {
          if (
            element.type !== 'file' &&
            element.type !== 'video' &&
            element.type !== 'bubbleVideo' &&
            element.type !== 'ptt'
          )
            continue;
          if (!list) {
            list = [];
            media.set(row.msgId, list);
          }
          list.push(mediaElementFromRenderElement(element));
        }
        if (row.subMsgs?.length) collectMedia(row.subMsgs);
      }
    };
    collectMedia(records);
    this.fetchedMedia.delete(resId);
    this.fetchedMedia.set(resId, media);
    if (this.fetchedMedia.size > 8)
      this.fetchedMedia.delete(this.fetchedMedia.keys().next().value!);
    return records;
  }

  async fetchForExport(resId: string): Promise<FetchedForwardRecord[]> {
    const snapshot = this.snapshots.get(resId);
    return snapshot ? structuredClone(snapshot) : this.fetchRemote(resId);
  }

  /** 仅读取已在内存中的在线转发快照（100% 离线，绝不触发网络请求）。 */
  getCachedSnapshot(resId: string): FetchedForwardRecord[] | undefined {
    const snapshot = this.snapshots.get(resId);
    return snapshot ? structuredClone(snapshot) : undefined;
  }

  /** 读取刚打开的在线转发中的媒体引用，不拿子消息 ID 去查普通会话。 */
  getFetchedMedia(
    resId: string,
    msgId: string,
    kind: string,
    token: string,
    videoPart?: 'original' | 'cover',
  ): MediaElement | undefined {
    if (!token || (kind !== 'video' && kind !== 'file' && kind !== 'ptt')) return undefined;
    const list = this.fetchedMedia.get(resId)?.get(msgId);
    if (!list?.length) return undefined;
    return findMatchingMediaElement(list, kind, token, videoPart);
  }

  /** 转发快照常常没有昵称；先按单源脱敏清洗，再仅对可信身份补全本地资料。 */
  private async resolveSenders<T extends SanitizedMsgCacheRecord | FetchedForwardRecord>(
    records: T[],
  ): Promise<T[]> {
    const sanitized = sanitizeForwardRecords(records, {
      selfUin: this.session.context?.uin,
      selfUid: this.session.selfUid,
    });
    const senders: Array<SanitizedMsgCacheRecord | FetchedForwardRecord> = [];
    const collect = (rows: Array<SanitizedMsgCacheRecord | FetchedForwardRecord>) => {
      for (const row of rows) {
        senders.push(row);
        if ('subMsgs' in row && Array.isArray(row.subMsgs))
          collect(row.subMsgs as SanitizedMsgCacheRecord[]);
      }
    };
    collect(sanitized);

    const isUntrusted = (row: SanitizedMsgCacheRecord | FetchedForwardRecord) =>
      Boolean(row.senderSanitization) || isPlaceholderForwardSender(row.senderUid, row.senderUin);

    const uinOf = (row: SanitizedMsgCacheRecord | FetchedForwardRecord) => {
      if (isUntrusted(row)) return '';
      const value = String(row.senderUin ?? '');
      return /^[1-9]\d*$/.test(value) ? value : '';
    };
    const validUidOf = (row: SanitizedMsgCacheRecord | FetchedForwardRecord) => {
      if (isUntrusted(row)) return '';
      const uid = row.senderUid?.trim();
      return uid && /^u_[A-Za-z0-9_-]+$/.test(uid) ? uid : '';
    };
    const uidOf = (row: SanitizedMsgCacheRecord | FetchedForwardRecord) => {
      const uid = validUidOf(row);
      if (uid) return uid;
      const uin = uinOf(row);
      const mapped = (uin ? this.session.uidMap.uidByUin(BigInt(uin)) : '') || '';
      return mapped && !isPlaceholderForwardSender(mapped, uin) ? mapped : '';
    };

    const uids = [...new Set(senders.map(uidOf).filter(Boolean))];
    const byUid = new Map<string, UserProfile>();
    const byUin = new Map<string, UserProfile>();
    const remember = (profile: UserProfile) => {
      if (isPlaceholderForwardSender(profile.uid, profile.uin)) return;
      byUid.set(profile.uid, profile);
      if (profile.uin > 0n) byUin.set(String(profile.uin), profile);
    };
    for (let offset = 0; offset < uids.length; offset += 200) {
      try {
        for (const profile of await this.session.profileInfo.profilesByUids(
          uids.slice(offset, offset + 200),
        ))
          remember(profile);
      } catch {
        /* 资料缺失不阻断正文。 */
      }
    }
    const missingUins = new Set(
      senders
        .filter((row) => !byUid.has(uidOf(row)))
        .map(uinOf)
        .filter(Boolean),
    );
    for (const uin of missingUins) {
      if (byUin.has(uin)) continue;
      try {
        const profile = await this.session.profileInfo.getProfileByUin(BigInt(uin));
        if (profile) remember(profile);
      } catch {
        /* 仅 QQ 号的旧记录仍可按原昵称阅读。 */
      }
    }

    for (const row of senders) {
      const display = recordDisplayName(row);
      if (isUntrusted(row)) {
        // sendNick 为空或占位号字符串时，若 sendMemberName (40090) 有值则保留有效展示名。
        const currentNick = row.sendNick?.trim() ?? '';
        if (!currentNick || isPlaceholderForwardSender(currentNick, currentNick)) {
          if (display) row.sendNick = display;
          else delete row.sendNick;
        }
        continue;
      }
      const uid = uidOf(row);
      const uin = uinOf(row);
      const profile = byUid.get(uid) ?? byUin.get(uin);
      if (
        profile &&
        (!uid || profile.uid === uid) &&
        (!uin || profile.uin <= 0n || String(profile.uin) === uin)
      ) {
        row.senderUid = uid || profile.uid;
        row.sendNick = profile.remark?.trim() || profile.nick?.trim() || display || row.sendNick;
      } else if (!row.sendNick?.trim() && display) {
        row.sendNick = display;
      }
    }
    return sanitized;
  }
}

const MAX_REMOTE_PIGGYBACK_DEPTH = 8;

function indexPiggybackActions(
  actions: readonly Record<string, unknown>[],
): Map<string, Record<string, unknown>[]> {
  const map = new Map<string, Record<string, unknown>[]>();
  for (const action of actions) {
    const command = typeof action.actionCommand === 'string' ? action.actionCommand.trim() : '';
    if (!command || command === 'MultiMsg' || map.has(command)) continue;
    const msgBody = (action.actionData as { msgBody?: unknown } | undefined)?.msgBody;
    if (Array.isArray(msgBody) && msgBody.length > 0) {
      map.set(command, msgBody as Record<string, unknown>[]);
    }
  }
  return map;
}

function extractNestedForwardCommands(elements: readonly RenderElement[]): string[] {
  const out: string[] = [];
  for (const el of elements) {
    if (el.type === 'multiMsg') {
      const direct = typeof el.data.sessionId === 'string' ? el.data.sessionId.trim() : '';
      if (direct) out.push(direct);
      const xml = typeof el.data.xmlContent === 'string' ? el.data.xmlContent : '';
      if (xml) {
        const match = /m_fileName\s*=\s*["']([^"']+)["']/i.exec(xml);
        if (match?.[1]?.trim()) out.push(match[1].trim());
      }
    } else if (el.type === 'ark' && typeof el.data.arkData === 'string') {
      try {
        const parsed = JSON.parse(el.data.arkData) as {
          app?: string;
          meta?: { detail?: { uniseq?: unknown } };
          extra?: unknown;
        };
        if (parsed?.app !== 'com.tencent.multimsg') continue;
        const uniseq = parsed.meta?.detail?.uniseq;
        if (typeof uniseq === 'string' && uniseq.trim()) out.push(uniseq.trim());
        if (typeof parsed.extra === 'string') {
          const extra = JSON.parse(parsed.extra) as { filename?: unknown };
          if (typeof extra?.filename === 'string' && extra.filename.trim()) {
            out.push(extra.filename.trim());
          }
        }
      } catch {
        /* 忽略非法 Ark JSON。 */
      }
    }
  }
  return out;
}

/** Lift one SsoRecvLongMsg PushMsgBody into a forward-window renderable record. */
function toFetchedForwardRecord(
  raw: Record<string, unknown>,
  actionsByCommand?: ReadonlyMap<string, Record<string, unknown>[]>,
  visitedCommands?: ReadonlySet<string>,
  depth = 0,
): FetchedForwardRecord {
  const decoded = decodeMessageBody(raw as RawMessageBody);
  const { head, sender, session, dress } = decoded;
  const decoration = renderProtocolMessageDecoration(dress);
  const forwardAvatar =
    (
      sender as {
        avatar?: { encryptedUin?: string; avatarUrl?: string };
      }
    ).avatar ??
    (raw.contentHead as { forward?: { encryptedUin?: string; avatarUrl?: string } } | undefined)
      ?.forward;
  const senderInfo =
    forwardAvatar && (forwardAvatar.encryptedUin || forwardAvatar.avatarUrl)
      ? {
          avatar: {
            ...(forwardAvatar.encryptedUin ? { encryptedUin: forwardAvatar.encryptedUin } : {}),
            ...(forwardAvatar.avatarUrl ? { avatarUrl: forwardAvatar.avatarUrl } : {}),
          },
        }
      : undefined;
  const peerIsPlaceholder = isPlaceholderForwardPeer(session.uid, session.uin);
  const targetUin = !peerIsPlaceholder && session.uin > 0 ? String(session.uin) : undefined;
  const peerUid = !peerIsPlaceholder && session.uid ? session.uid : undefined;
  const peerName = !peerIsPlaceholder && session.name ? session.name : undefined;
  const elements = renderDecodedElements(decoded.elements);
  let subMsgs: FetchedForwardRecord[] | undefined;
  if (actionsByCommand && actionsByCommand.size > 0 && depth < MAX_REMOTE_PIGGYBACK_DEPTH) {
    for (const command of extractNestedForwardCommands(elements)) {
      if (visitedCommands?.has(command)) continue;
      const nestedBodies = actionsByCommand.get(command);
      if (!nestedBodies?.length) continue;
      const nextVisited = new Set(visitedCommands);
      nextVisited.add(command);
      subMsgs = nestedBodies.map((child) => ({
        ...toFetchedForwardRecord(child, actionsByCommand, nextVisited, depth + 1),
        recordIdentity: `remote:${sourceVersionHash(child)}`,
      }));
      break;
    }
  }
  return {
    msgId: String(head.msgId),
    msgSeq: String(head.sequence),
    ...(head.clientSequence ? { clientSeq: String(head.clientSequence) } : {}),
    msgType: head.msgType,
    ...(sender.uid ? { senderUid: sender.uid } : {}),
    ...(sender.uin > 0 ? { senderUin: String(sender.uin) } : {}),
    sendTime: String(head.timestamp),
    ...(sender.name ? { sendNick: sender.name } : {}),
    ...(sender.card ? { sendMemberName: sender.card } : {}),
    ...(targetUin ? { targetUin } : {}),
    ...(peerUid ? { peerUid } : {}),
    ...(peerName ? { peerName } : {}),
    ...(senderInfo ? { senderInfo } : {}),
    elements,
    ...(subMsgs?.length ? { subMsgs } : {}),
    ...(decoration ? { decoration } : {}),
  };
}
