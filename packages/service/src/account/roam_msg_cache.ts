/**
 * RoamMsgCacheDb — 按账号缓存「缺失消息」（漫游消息回填）的本地 SQLite。
 *
 * 布局：weq 缓存目录下新开 `roam-msg/` 文件夹，每个账号一个数据库文件
 * `<cacheBase>/roam-msg/<uin>.db`。正常消息保存渲染视图，增强来源另保留原始数据；
 * 前端再次遇到同一个缺口时先查这里，命中就直接渲染，不用重新联网。
 *
 * `gap_msg` 保留旧单 seq 主键；native/protocol 表保留同 seq 不同身份，并将
 * `send_time`/`local_sent`/`has_recall`/`sender_uid`/`sender_uin`/`msg_random`/`client_seq`
 * 抽为独立列替代 `json_extract` 索引与排序，正文按 `(kind, conv, msg_seq)` 64 条分块
 * zstd 压缩存储（保留 `protocolRaw` 支持 `PROTOCOL_DECODE_VERSION` 重解）并配小型 LRU 缓存。
 */

import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { NtHelperBinding, SqlRow, SqlValue } from '@weq/native';
import { compareMessageOrder, FaceSubType } from '@weq/codec';
import {
  fsyncDirSync,
  fsyncFileSync,
  isStorageDeferrableError,
  QqDb,
  removeSqliteFiles,
  scheduleDatabase,
  sqliteSetBytes,
  storageErrorMessage,
  withSyncFull,
  withSyncFullAsync,
  type StorageOptimizationListener,
} from '@weq/db';
import { decode, decodeMessage, PUSH_MSG_BODY } from '@weqbot/protocol';
import { mediaSourceGroup, type GapFetchedMessage } from './gap_history';
import { renderDecodedElements, renderProtocolMessageDecoration } from './msg_view';
import { nativeHistoryElements } from './native_history_projection';
import type { ProtocolHistoryObservation } from './sso_history_window';
import type { UnreadSequenceRange } from './unread_info';
import { verifiedTimelineIdentity } from '../common/roaming_timeline';
import { classifyEmptyProtocolRaw, isDeletedGroupObservationRaw } from '../common/empty_message';

const requireFromHere = createRequire(import.meta.url);
const zlib = requireFromHere('node:zlib') as typeof import('node:zlib');

const TABLE = 'gap_msg';
const NATIVE_TABLE = 'native_gap_msg';
const PROTOCOL_TABLE = 'protocol_gap_msg';
const OBSERVATION_TABLE = 'protocol_gap_observation';
const SENT_FILE_TABLE = 'protocol_sent_file';
const CHUNK_TABLE = 'msg_body_chunks';
const SCHEMA_META_TABLE = 'roam_schema_meta';
const BACKFILL_DONE_KEY = 'v2_backfill_done';
const CHUNK_SIZE = 64;
const CHUNK_LRU_LIMIT = 64;
const SOURCE_NATIVE = 1;
const SOURCE_PROTOCOL = 2;

/** 协议解码器版本：协议解码补齐新元素、封面尺寸、私聊来源群或群机器人来源时递增，驱动旧缓存按 protocolRaw 自动重解。 */
export const PROTOCOL_DECODE_VERSION = 6;
const CONFIRMED_SENT_V2 = "local_sent=1 AND (kind='group' OR nt_seq_verified=1)";
const CONFIRMED_SENT_LEGACY =
  "json_extract(payload,'$.localSent')=1 AND (kind='group' OR nt_seq_verified=1)";

export interface SentFileRecord {
  kind: 'c2c' | 'group';
  conv: string;
  fileToken: string;
  senderUid: string;
  sentAt?: number;
}

function fileTokensOf(message: GapFetchedMessage): string[] {
  const tokens: string[] = [];
  for (const element of message.elements) {
    if (element.type !== 'file') continue;
    const token = typeof element.data.fileToken === 'string' ? element.data.fileToken.trim() : '';
    if (token) tokens.push(token);
  }
  return tokens;
}

/** 兼容旧版缓存中的 `{ __bigint }` 包装，统一读回为 JSON 安全的 string。 */
function serializeJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v));
}

function parseJson<T>(text: string): T {
  return JSON.parse(text, (_key, v) => {
    if (
      v !== null &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.keys(v).length === 1 &&
      typeof (v as { __bigint?: unknown }).__bigint === 'string' &&
      /^-?\d+$/.test((v as { __bigint: string }).__bigint)
    ) {
      return (v as { __bigint: string }).__bigint;
    }
    return v;
  }) as T;
}

function compressChunkPayloads(payloads: string[]): Buffer {
  return zlib.zstdCompressSync(Buffer.from(JSON.stringify(payloads), 'utf8'));
}

function decompressChunkPayloads(blob: Uint8Array): string[] {
  return JSON.parse(zlib.zstdDecompressSync(blob).toString('utf8')) as string[];
}

function hasConflictingStoredMedia(
  stored: GapFetchedMessage['elements'],
  decoded: ReturnType<typeof decodeMessage>['elements'],
): boolean {
  for (const el of stored) {
    if (el.type !== 'video' && el.type !== 'bubbleVideo' && el.type !== 'ptt') continue;
    const token = el.data?.fileToken;
    const videoToken =
      el.type === 'video' || el.type === 'bubbleVideo' ? el.data?.videoToken : undefined;
    if (!token && !videoToken) continue;
    const matched = decoded.some(
      (item) =>
        item.kind === el.type &&
        (!token || item.fileToken === token) &&
        (!videoToken || item.videoToken === videoToken),
    );
    if (!matched) return true;
  }
  return false;
}

// 同一段媒体可以在多条消息中重复出现，不能只凭文件标识覆盖旧投影。
function matchesMediaSource(
  message: GapFetchedMessage,
  { head, sender, session }: ReturnType<typeof decodeMessage>,
): boolean {
  if (
    String(head.sequence) !== message.msgSeq ||
    String(head.timestamp) !== message.sendTime ||
    (message.senderUid && sender.uid !== message.senderUid)
  )
    return false;
  if (message.kind === 'group') return head.msgType === 82 && String(session.uin) === message.conv;
  return head.msgType !== 82 && (sender.uid === message.conv || session.uid === message.conv);
}

function parseProtocolMessage(payload: SqlRow[number]): GapFetchedMessage {
  const message = parseJson<GapFetchedMessage>(String(payload));
  if (message.localSent === true) {
    // 旧 WeQ 自发快照由已验证的发送包生成，经典表情 0 曾省略 ID。
    for (const element of message.elements) {
      if (
        element.type === 'face' &&
        element.data.subType === FaceSubType.QQ_BUILTIN_OLD &&
        element.data.faceId === undefined
      ) {
        element.data.faceId = 0;
      }
    }
  } else if (message.protocolRaw && (message.decodeVersion ?? 0) < PROTOCOL_DECODE_VERSION) {
    // 旧版本缓存按保留的 protocolRaw 用最新解码器一次性重解：恢复历史空消息、老式图片、
    // 视频封面尺寸以及私聊临时会话来源群（mediaTempGroupId），消除下游二次解码旁路。
    try {
      const raw = Buffer.from(message.protocolRaw, 'base64');
      const decoded = decodeMessage(raw);
      let envelope:
        | {
            responseHead?: { fromAppId?: number; grp?: { groupUin?: number } };
            contentHead?: { newId?: bigint };
          }
        | undefined;
      const readEnvelope = () => {
        if (!envelope) {
          envelope = decode(PUSH_MSG_BODY, raw) as {
            responseHead?: { fromAppId?: number; grp?: { groupUin?: number } };
            contentHead?: { newId?: bigint };
          };
        }
        return envelope;
      };
      const hasHeaderId = decoded.head.msgId > 0 || decoded.head.sequence > 0;
      const idMatches =
        !hasHeaderId ||
        String(decoded.head.msgId) === message.msgId ||
        Boolean(
          readEnvelope().contentHead?.newId &&
            String(readEnvelope().contentHead!.newId) === message.msgId,
        );
      const hasMedia = decoded.elements.some(
        (item) => item.kind === 'video' || item.kind === 'bubbleVideo' || item.kind === 'ptt',
      );
      if (
        idMatches &&
        (!hasMedia || matchesMediaSource(message, decoded)) &&
        !hasConflictingStoredMedia(message.elements, decoded.elements)
      ) {
        message.elements = renderDecodedElements(decoded.elements);
        if (!message.decoration) {
          const decoration = renderProtocolMessageDecoration(decoded.dress);
          if (decoration) message.decoration = decoration;
        }
        if (
          hasMedia &&
          message.kind === 'c2c' &&
          /^u_[A-Za-z0-9_-]+$/.test(message.conv) &&
          message.mediaTempGroupId === undefined
        ) {
          const group = mediaSourceGroup(decoded.head.msgType, decoded.session.tempGroupUin);
          if (group !== undefined) message.mediaTempGroupId = group;
        }
        if (
          message.kind === 'group' &&
          message.deviceSource?.fromAppId === undefined &&
          matchesMediaSource(message, decoded) &&
          String(readEnvelope().responseHead?.grp?.groupUin ?? '') === message.conv &&
          readEnvelope().responseHead?.fromAppId === 3091
        ) {
          message.deviceSource = { ...message.deviceSource, fromAppId: 3091 };
        }
        message.decodeVersion = PROTOCOL_DECODE_VERSION;
      }
    } catch {
      // 原包不完整时继续使用已有投影。
    }
  }
  if (message.elements.length === 0 && !message.emptyKind && message.protocolRaw) {
    try {
      message.emptyKind = classifyEmptyProtocolRaw(Buffer.from(message.protocolRaw, 'base64'));
    } catch {
      message.emptyKind = 'unsupported';
    }
  }
  return message;
}

/** 字符串安全转 bigint（空串 / 非数字回退 0，避免单条脏数据打挂整批写入）。 */
function toBigIntSafe(value: string | undefined, fallback = 0n): bigint {
  if (!value) return fallback;
  try {
    return BigInt(value);
  } catch {
    return fallback;
  }
}

function toSafeInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function extractProtocolMeta(message: GapFetchedMessage) {
  return {
    sendTime: toSafeInt(message.sendTime),
    localSent: message.localSent ? 1 : 0,
    hasRecall: message.recall ? 1 : 0,
    senderUid: String(message.senderUid ?? ''),
    senderUin: String(message.senderUin ?? ''),
    msgRandom: String(message.msgRandom ?? ''),
    clientSeq: message.clientSeq ?? null,
  };
}

function extractNativeMeta(message: GapFetchedMessage) {
  return {
    sendTime: toSafeInt(message.sendTime),
    hasRecall: message.recall ? 1 : 0,
    ntSeqVerified: message.ntSeqVerified ? 1 : 0,
    senderUid: String(message.senderUid ?? ''),
    senderUin: String(message.senderUin ?? ''),
    msgRandom: String(message.msgRandom ?? ''),
  };
}

/** 解析单条协议记录的覆盖冲突，保持与原 SQL `ON CONFLICT DO UPDATE` 完全一致的语义。 */
function resolveProtocolConflict(
  previous: GapFetchedMessage,
  previousVerified: number,
  incoming: GapFetchedMessage,
  incomingVerified: number,
): { message: GapFetchedMessage; ntSeqVerified: number } | null {
  if (previous.recall && typeof previous.recall === 'object') return null;
  if (
    previous.localSent === true &&
    incoming.kind === 'c2c' &&
    previousVerified === 1 &&
    incomingVerified === 0
  ) {
    return null;
  }
  const previousSent = previous.localSent === true;
  const incomingSent = incoming.localSent === true;
  const incomingSeq = toBigIntSafe(incoming.msgSeq);
  const incomingRandom = String(incoming.msgRandom ?? '');
  const previousRandom = String(previous.msgRandom ?? '');
  const incomingSender = String(incoming.senderUid ?? '');
  const previousSender = String(previous.senderUid ?? '');
  const sameSentMessage =
    (previousSent || incomingSent) &&
    incomingSeq > 0n &&
    (incoming.kind === 'group' || (previousVerified === 1 && incomingVerified === 1)) &&
    incomingRandom !== '' &&
    incomingRandom !== '0' &&
    incomingRandom === previousRandom &&
    incomingSender !== '' &&
    incomingSender === previousSender;

  if (!sameSentMessage) {
    return { message: incoming, ntSeqVerified: incomingVerified };
  }
  const keepPrevious =
    !incoming.recall &&
    previous.elements.length > 0 &&
    (incoming.elements.length === 0 ||
      (incomingSent && (!previousSent || previous.sentFromWeq === true)));
  const chosen = keepPrevious ? previous : incoming;
  const withOrigin =
    chosen.localSent === true
      ? chosen
      : { ...chosen, localSent: true as const, sentFromWeq: true as const };
  return { message: withOrigin, ntSeqVerified: incomingVerified };
}

function rowToMessage(row: SqlRow): GapFetchedMessage {
  // The SELECT below returns kind, conv first; they are read via row[0]/row[1],
  // so the destructure must skip those two columns.
  const [, , msgId, msgSeq, senderUid, senderUin, sendTime, elements, decoration, ntSeqVerified] =
    row;
  const message: GapFetchedMessage = {
    kind: String(row[0] ?? '') as GapFetchedMessage['kind'],
    conv: String(row[1] ?? ''),
    msgId: String(msgId ?? ''),
    msgSeq: String(msgSeq ?? ''),
    ...(String(row[0]) === 'c2c'
      ? { msgRandom: String(msgId ?? ''), ntSeqVerified: Number(ntSeqVerified) === 1 }
      : {}),
    senderUid: String(senderUid ?? ''),
    senderUin: String(senderUin ?? ''),
    sendTime: String(sendTime ?? ''),
    elements: parseJson<GapFetchedMessage['elements']>(String(elements ?? '[]')),
  };
  if (decoration !== null && decoration !== undefined) {
    message.decoration = parseJson<NonNullable<GapFetchedMessage['decoration']>>(
      String(decoration),
    );
  }
  return message;
}

function nativeRow(row: SqlRow): GapFetchedMessage {
  const message = JSON.parse(String(row[0])) as GapFetchedMessage;
  return {
    ...message,
    sourceFormat: 'native',
    elements: nativeHistoryElements(message.nativeRaw?.elements),
  };
}

function combineCache(
  legacy: GapFetchedMessage[],
  native: GapFetchedMessage[],
  protocol: GapFetchedMessage[] = [],
): GapFetchedMessage[] {
  const key = (row: GapFetchedMessage) =>
    `${row.msgSeq}:${row.msgRandom || row.msgId}:${row.senderUid}:${row.sendTime}`;
  const protectedRows = protocol.filter((row) => row.localSent && row.recall);
  const protectedKeys = new Set(protectedRows.map(key));
  legacy = legacy.filter((row) => !protectedKeys.has(key(row)));
  native = native.filter((row) => !protectedKeys.has(key(row)));
  protocol = protocol.filter((row) => !protectedKeys.has(key(row)));
  const nativeExact = new Set(
    native.filter((row) => row.msgRandom && row.msgRandom !== '0').map(key),
  );
  const nativeIds = new Set(native.map((row) => `${row.msgSeq}:${row.msgId}`));
  const enriched = [
    ...protocol.filter(
      (row) => !nativeIds.has(`${row.msgSeq}:${row.msgId}`) && !nativeExact.has(key(row)),
    ),
    ...native,
  ];
  const identity = (row: GapFetchedMessage) => verifiedTimelineIdentity(row.kind, row);
  const sentKeys = new Set(protocol.filter((row) => row.localSent).map(identity));
  const remoteKeys = new Set(
    [...legacy, ...enriched]
      .filter((row) => !row.localSent)
      .map(identity)
      .filter(Boolean),
  );
  const exact = new Set(
    enriched.filter((row) => !row.localSent && row.msgRandom && row.msgRandom !== '0').map(key),
  );
  return [
    ...protectedRows,
    ...legacy.filter((row) => !exact.has(key(row))),
    ...enriched.filter((row) => !row.localSent || !remoteKeys.has(identity(row))),
  ].map((row): GapFetchedMessage => {
    const sentKey = identity(row);
    return !row.localSent && !row.sentFromWeq && sentKey !== null && sentKeys.has(sentKey)
      ? { ...row, sentFromWeq: true }
      : row;
  });
}

export class RoamMsgCacheDb {
  readonly dbPath: string;
  readonly legacyDbPath?: string;
  private readonly nt: Pick<NtHelperBinding, 'executeSql' | 'executeSqlWrite' | 'closeDb'>;
  private schemaReady = false;
  private schemaPending: Promise<void> | undefined;
  private readonly chunkCache = new Map<number, string[]>();
  /**
   * 写串行化：导出「消息补全」会 5-10 路并发拉窗，每个窗口都 store 一批并
   * `closeDb` 释放写连接——并发写同一库文件会让 closeDb 与在途写竞争。这里把
   * store 排成一条 promise 链，写永远逐个进行。
   */
  private storeQueue: Promise<void> = Promise.resolve();

  constructor(
    nt: Pick<NtHelperBinding, 'executeSql' | 'executeSqlWrite' | 'closeDb'>,
    dbPath: string,
    private readonly hiddenIds: (kind: 'c2c' | 'group', conv: string) => string[] = () => [],
    private readonly onStorageOptimization?: StorageOptimizationListener,
  ) {
    this.nt = nt;
    this.dbPath = dbPath;
    this.legacyDbPath = dbPath.endsWith('.v2.db') ? `${dbPath.slice(0, -6)}.db` : undefined;
  }

  private getCachedChunk(chunkId: number): string[] | undefined {
    const cached = this.chunkCache.get(chunkId);
    if (!cached) return undefined;
    this.chunkCache.delete(chunkId);
    this.chunkCache.set(chunkId, cached);
    return cached;
  }

  private putCachedChunk(chunkId: number, payloads: string[]): string[] {
    this.chunkCache.delete(chunkId);
    this.chunkCache.set(chunkId, payloads);
    if (this.chunkCache.size > CHUNK_LRU_LIMIT) {
      const oldest = this.chunkCache.keys().next().value;
      if (oldest !== undefined) this.chunkCache.delete(oldest);
    }
    return payloads;
  }

  private async resolvePayloads(
    entries: Array<{ payload: SqlValue; chunkId: SqlValue; chunkIdx: SqlValue }>,
    reader?: (sql: string, values: SqlValue[]) => Promise<SqlRow[]>,
  ): Promise<string[]> {
    const missingChunkIds = new Set<number>();
    for (const entry of entries) {
      if (entry.chunkId != null) {
        const cid = Number(entry.chunkId);
        if (!this.getCachedChunk(cid)) missingChunkIds.add(cid);
      }
    }
    if (missingChunkIds.size > 0) {
      const ids = [...missingChunkIds];
      const exec =
        reader ??
        ((sql: string, values: SqlValue[]) => this.nt.executeSql(this.dbPath, sql, values));
      for (let i = 0; i < ids.length; i += 64) {
        const batch = ids.slice(i, i + 64);
        const rows = await exec(
          `SELECT id, zstd_blob FROM ${CHUNK_TABLE} WHERE id IN (${batch.map(() => '?').join(',')})`,
          batch,
        );
        for (const [id, blob] of rows) {
          if (blob instanceof Uint8Array) {
            this.putCachedChunk(Number(id), decompressChunkPayloads(blob));
          }
        }
      }
    }
    return entries.map((entry) => {
      if (entry.chunkId != null) {
        const chunk = this.getCachedChunk(Number(entry.chunkId));
        const idx = Number(entry.chunkIdx ?? 0);
        if (chunk && idx >= 0 && idx < chunk.length) return chunk[idx]!;
      }
      return String(entry.payload ?? '');
    });
  }

  /** 每个会话最近一次已确认发送，用于 QQ 尚未同步时的会话摘要。 */
  async latestSent(): Promise<GapFetchedMessage[]> {
    await this.ensureSchema();
    const rows = await this.nt.executeSql(
      this.dbPath,
      `SELECT payload, chunk_id, chunk_idx FROM ${PROTOCOL_TABLE} WHERE ${CONFIRMED_SENT_V2}
       AND (kind,conv,msg_seq) IN (
         SELECT kind,conv,MAX(msg_seq) FROM ${PROTOCOL_TABLE} WHERE ${CONFIRMED_SENT_V2} GROUP BY kind,conv
       )`,
      null,
    );
    const payloads = await this.resolvePayloads(
      rows.map((row) => ({ payload: row[0]!, chunkId: row[1]!, chunkIdx: row[2]! })),
    );
    const latest = new Map<string, GapFetchedMessage>();
    for (const payload of payloads) {
      const message = parseProtocolMessage(payload);
      const key = `${message.kind}:${message.conv}`;
      const previous = latest.get(key);
      if (!previous || compareMessageOrder(message, previous) > 0) latest.set(key, message);
    }
    return [...latest.values()];
  }

  /** 只按发送索引读取未读区间内已确认的自发序号。 */
  async unreadSentSequences(
    selfUid: string,
    ranges: UnreadSequenceRange[],
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (
      !selfUid ||
      !ranges.length ||
      (!existsSync(this.dbPath) && !(this.legacyDbPath && existsSync(this.legacyDbPath)))
    )
      return result;
    await this.ensureSchema();
    for (let offset = 0; offset < ranges.length; offset += 128) {
      const batch = ranges.slice(offset, offset + 128);
      const rows = await scheduleDatabase(
        this.dbPath,
        () =>
          this.nt.executeSql(
            this.dbPath,
            `WITH targets(peer, chat_kind, target_conv, after_seq, through_seq) AS
          (VALUES ${batch.map(() => '(?,?,?,?,?)').join(',')})
         SELECT DISTINCT t.peer, s.msg_seq FROM targets t
         CROSS JOIN ${PROTOCOL_TABLE} s INDEXED BY protocol_sent_preview
         WHERE s.kind=t.chat_kind AND s.conv=t.target_conv
           AND s.msg_seq>t.after_seq AND s.msg_seq<=t.through_seq
           AND ${CONFIRMED_SENT_V2} AND s.sender_uid=?`,
            [
              ...batch.flatMap(({ peer, kind, conv, after, through }) => [
                peer,
                kind,
                conv,
                after,
                through,
              ]),
              selfUid,
            ],
          ),
        this.nt,
      );
      for (const [peer, seq] of rows) {
        const key = String(peer);
        const sequences = result.get(key) ?? [];
        sequences.push(String(seq));
        result.set(key, sequences);
      }
    }
    return result;
  }

  /** 独立读取发送快照，不能被同身份的空漫游观察遮住。 */
  async sentMessages(
    kind?: 'c2c' | 'group',
    conv?: string,
    seq?: number,
    recalledOnly = false,
  ): Promise<GapFetchedMessage[]> {
    await this.ensureSchema();
    const rows = await this.nt.executeSql(
      this.dbPath,
      `SELECT payload, chunk_id, chunk_idx FROM ${PROTOCOL_TABLE} WHERE ${CONFIRMED_SENT_V2}
       ${recalledOnly ? 'AND has_recall=1' : ''}
       ${kind ? 'AND kind=?' : ''} ${conv ? 'AND conv=?' : ''} ${seq !== undefined ? 'AND msg_seq=?' : ''}`,
      [...(kind ? [kind] : []), ...(conv ? [conv] : []), ...(seq !== undefined ? [seq] : [])],
    );
    const payloads = await this.resolvePayloads(
      rows.map((row) => ({ payload: row[0]!, chunkId: row[1]!, chunkIdx: row[2]! })),
    );
    return payloads.map((payload) => parseProtocolMessage(payload));
  }

  async matchingMessage(
    kind: 'c2c' | 'group',
    conv: string,
    seq: number,
    project: (message: GapFetchedMessage) => GapFetchedMessage | undefined,
  ): Promise<GapFetchedMessage[]> {
    return this.query(
      kind,
      conv,
      seq,
      seq,
      kind === 'c2c',
      2000,
      true,
      false,
      undefined,
      false,
      undefined,
      project,
    );
  }

  /** 读一段缓存，输出始终按 seq 升序；descending 决定限额前选最新还是最旧的行。 */
  async query(
    kind: 'c2c' | 'group',
    conv: string,
    startSeq: number,
    endSeq: number,
    verifiedOnly = false,
    limit = 2000,
    descending = true,
    includeHidden = false,
    cursor?: { msgSeq: number; sendTime: number; msgId: string },
    metadataOnly = false,
    timeRange?: { start: number; end: number },
    project?: (message: GapFetchedMessage) => GapFetchedMessage | undefined,
  ): Promise<GapFetchedMessage[]> {
    if (startSeq > endSeq) return [];
    let queryDbPath = this.dbPath;
    let hasV2Columns = this.schemaReady;
    if (metadataOnly) {
      if (!existsSync(this.dbPath)) {
        if (this.legacyDbPath && existsSync(this.legacyDbPath)) {
          queryDbPath = this.legacyDbPath;
          hasV2Columns = false;
        } else {
          return [];
        }
      }
      if (!hasV2Columns) {
        const qqCheck = new QqDb(this.nt as NtHelperBinding, { dbPath: queryDbPath });
        const metaExists = await qqCheck.query(
          `SELECT 1 FROM sqlite_master WHERE type='table' AND name='${SCHEMA_META_TABLE}'`,
          [],
        );
        if (metaExists.length > 0) {
          const done = await qqCheck.query(`SELECT value FROM ${SCHEMA_META_TABLE} WHERE key=?`, [
            BACKFILL_DONE_KEY,
          ]);
          hasV2Columns = String(done[0]?.[0] ?? '') === '1';
        }
      }
    } else {
      await this.ensureSchema();
      hasV2Columns = true;
    }

    const hidden = JSON.stringify(
      includeHidden
        ? []
        : this.hiddenIds(kind, conv).map((id) =>
            id.replace(/^roaming:(?:(?:native|protocol):)?/, ''),
          ),
    );
    const size = Math.max(1, Math.min(2000, limit));
    if (cursor && !/^-?\d+$/.test(cursor.msgId)) throw new Error('缓存历史消息游标 ID 无效');
    const cursorId = cursor ? BigInt(cursor.msgId).toString() : '';
    if (cursorId && BigInt(cursorId) < -0x8000000000000000n)
      throw new Error('缓存负数 ID 超出 int64');
    const params: SqlValue[] = [
      kind,
      conv,
      BigInt(startSeq),
      BigInt(endSeq),
      hidden,
      ...(timeRange ? [BigInt(timeRange.start), BigInt(timeRange.end)] : []),
      ...(cursor
        ? [
            cursor.msgSeq,
            cursor.sendTime,
            cursorId.startsWith('-') ? 0 : 1,
            cursorId.startsWith('-') ? BigInt(cursorId) : 0,
            cursorId.length,
            cursorId,
          ]
        : []),
      size,
    ];
    const direction = descending ? 'DESC' : 'ASC';
    const timeFilter = (column: string) =>
      timeRange ? `AND CAST(${column} AS INTEGER)>=? AND CAST(${column} AS INTEGER)<?` : '';
    const sign = "CASE WHEN substr(msg_id,1,1)='-' THEN 0 ELSE 1 END";
    const negative = "CASE WHEN substr(msg_id,1,1)='-' THEN CAST(msg_id AS INTEGER) ELSE 0 END";
    const keyset = (time: string) =>
      cursor
        ? `AND (msg_seq,CAST(${time} AS INTEGER),${sign},${negative},length(msg_id),msg_id) ${descending ? '<' : '>'} (?,?,?,?,?,?)`
        : '';
    const order = (time: string) =>
      `ORDER BY msg_seq ${direction},CAST(${time} AS INTEGER) ${direction},${sign} ${direction},${negative} ${direction},length(msg_id) ${direction},msg_id ${direction}`;

    const read = metadataOnly
      ? (sql: string, values: SqlValue[]) =>
          new QqDb(this.nt as NtHelperBinding, { dbPath: queryDbPath }).query(sql, values)
      : (sql: string, values: SqlValue[]) =>
          scheduleDatabase(
            this.dbPath,
            () => this.nt.executeSql(this.dbPath, sql, values),
            this.nt,
          );

    if (!hasV2Columns) {
      // 只读路径面对尚未迁移的旧库：沿用旧列投影，不触发任何写操作。
      return this.queryLegacyMetadataOnly(
        kind,
        conv,
        verifiedOnly,
        size,
        descending,
        params,
        timeFilter,
        keyset,
        order,
        read,
      );
    }

    const nativeOverride = timeRange
      ? `AND ((local_sent=1 AND has_recall=1) OR NOT EXISTS (
         SELECT 1 FROM ${NATIVE_TABLE} n WHERE n.kind=${PROTOCOL_TABLE}.kind AND n.conv=${PROTOCOL_TABLE}.conv
         AND n.msg_seq=${PROTOCOL_TABLE}.msg_seq AND n.msg_id=${PROTOCOL_TABLE}.msg_id AND n.accepted=1))`
      : '';
    const sentOrigin = (table: string, random: string, sender: string) => `EXISTS (
      SELECT 1 FROM ${PROTOCOL_TABLE} AS sent INDEXED BY protocol_sent_preview
      WHERE sent.kind=${table}.kind AND sent.conv=${table}.conv AND sent.msg_seq=${table}.msg_seq
        AND ${CONFIRMED_SENT_V2} AND ${random} NOT IN ('','0') AND ${sender} <> ''
        AND sent.msg_random=${random} AND sent.sender_uid=${sender}
    )`;

    if (metadataOnly) {
      const rows = await read(
        `SELECT 0, 0, kind, conv, msg_id, msg_seq, sender_uid, sender_uin, send_time, '[]', NULL, nt_seq_verified, NULL, NULL, NULL, NULL
         FROM (SELECT kind, conv, msg_id, msg_seq, sender_uid, sender_uin, send_time, nt_seq_verified
           FROM ${TABLE}
           WHERE kind = ? AND conv = ? AND msg_seq BETWEEN ? AND ?
             ${verifiedOnly ? 'AND nt_seq_verified = 1' : ''}
             AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))
           ${timeFilter('send_time')}
           ${keyset('send_time')}
           ${order('send_time')} LIMIT ?)
         UNION ALL
         SELECT 1, 0, kind, conv, msg_id, msg_seq, sender_uid, sender_uin, send_time, msg_random, NULL, nt_seq_verified, has_recall, payload, chunk_id, chunk_idx
         FROM (SELECT kind, conv, msg_id, msg_seq, sender_uid, sender_uin, send_time, msg_random, nt_seq_verified, has_recall,
             CASE WHEN has_recall=1 THEN payload ELSE '' END AS payload,
             CASE WHEN has_recall=1 THEN chunk_id ELSE NULL END AS chunk_id,
             CASE WHEN has_recall=1 THEN chunk_idx ELSE NULL END AS chunk_idx
           FROM ${NATIVE_TABLE}
           WHERE kind = ? AND conv = ? AND accepted = 1 AND msg_seq BETWEEN ? AND ?
             AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))
           ${timeFilter('send_time')}
           ${keyset('send_time')}
           ${order('send_time')} LIMIT ?)
         UNION ALL
         SELECT 2, local_sent, kind, conv, msg_id, msg_seq, sender_uid, sender_uin, send_time, msg_random, NULL, nt_seq_verified, has_recall, payload, chunk_id, chunk_idx
         FROM (SELECT local_sent, kind, conv, msg_id, msg_seq, sender_uid, sender_uin, send_time, msg_random, nt_seq_verified, has_recall,
             CASE WHEN has_recall=1 THEN payload ELSE '' END AS payload,
             CASE WHEN has_recall=1 THEN chunk_id ELSE NULL END AS chunk_id,
             CASE WHEN has_recall=1 THEN chunk_idx ELSE NULL END AS chunk_idx
           FROM ${PROTOCOL_TABLE}
           WHERE kind = ? AND conv = ? AND msg_seq BETWEEN ? AND ?
             AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))
           ${timeFilter('send_time')}
           ${nativeOverride}
           ${verifiedOnly ? 'AND nt_seq_verified = 1' : ''}
           ${keyset('send_time')}
           ${order('send_time')} LIMIT ?)`,
        [...params, ...params, ...params],
      );
      const legacy = rows
        .filter((row) => Number(row[0]) === 0)
        .map((row) => rowToMessage(row.slice(2, 12)));
      const recalledEntries: Array<{
        rowIdx: number;
        payload: SqlValue;
        chunkId: SqlValue;
        chunkIdx: SqlValue;
      }> = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        if (Number(row[0]) !== 0 && Number(row[12]) === 1) {
          recalledEntries.push({
            rowIdx: i,
            payload: row[13]!,
            chunkId: row[14]!,
            chunkIdx: row[15]!,
          });
        }
      }
      const recallMap = new Map<number, GapFetchedMessage['recall']>();
      if (recalledEntries.length > 0) {
        const payloads = await this.resolvePayloads(recalledEntries, read);
        for (let i = 0; i < recalledEntries.length; i++) {
          const parsed = parseJson<GapFetchedMessage>(payloads[i]!);
          if (parsed.recall) recallMap.set(recalledEntries[i]!.rowIdx, parsed.recall);
        }
      }
      const buildMeta = (
        row: SqlRow,
        idx: number,
        format: 'native' | 'protocol',
      ): GapFetchedMessage => ({
        kind: String(row[2]) as 'c2c' | 'group',
        conv: String(row[3]),
        msgId: String(row[4]),
        msgSeq: String(row[5]),
        senderUid: String(row[6] ?? ''),
        senderUin: String(row[7] ?? ''),
        sendTime: String(row[8] ?? '0'),
        ...(String(row[9] ?? '') ? { msgRandom: String(row[9]) } : {}),
        ...(format === 'protocol' && Number(row[1]) === 1 ? { localSent: true as const } : {}),
        ntSeqVerified: Number(row[11]) === 1,
        ...(recallMap.has(idx) ? { recall: recallMap.get(idx) } : {}),
        sourceFormat: format,
        elements: [],
      });
      const native: GapFetchedMessage[] = [];
      const protocol: GapFetchedMessage[] = [];
      for (let i = 0; i < rows.length; i++) {
        const src = Number(rows[i]![0]);
        if (src === 1) native.push(buildMeta(rows[i]!, i, 'native'));
        else if (src === 2) protocol.push(buildMeta(rows[i]!, i, 'protocol'));
      }
      const messages = combineCache(legacy, native, protocol)
        .sort((a, b) => {
          const cmp = compareMessageOrder(a, b);
          return descending ? -cmp : cmp;
        })
        .slice(0, size);
      return descending ? messages.reverse() : messages;
    }

    const legacySent = `kind='c2c' AND nt_seq_verified=1 AND ${sentOrigin('page', 'page.msg_id', 'page.sender_uid')}`;
    const nativeSent = `(kind='group' OR nt_seq_verified=1) AND ${sentOrigin(NATIVE_TABLE, `${NATIVE_TABLE}.msg_random`, `${NATIVE_TABLE}.sender_uid`)}`;
    const protoSent = `local_sent<>1 AND (kind='group' OR nt_seq_verified=1) AND ${sentOrigin(PROTOCOL_TABLE, `${PROTOCOL_TABLE}.msg_random`, `${PROTOCOL_TABLE}.sender_uid`)}`;

    const rows = await read(
      `SELECT 0, ${legacySent}, page.*, NULL, NULL FROM (SELECT kind, conv, msg_id, msg_seq, sender_uid, sender_uin, send_time, elements, decoration, nt_seq_verified
         FROM ${TABLE}
        WHERE kind = ? AND conv = ? AND msg_seq BETWEEN ? AND ?
          ${verifiedOnly ? 'AND nt_seq_verified = 1' : ''}
          AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))
        ${timeFilter('send_time')}
        ${keyset('send_time')}
        ${order('send_time')} LIMIT ?) AS page
       UNION ALL
       SELECT 1, sent_flag, payload, chunk_id, chunk_idx, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL FROM (
         SELECT ${nativeSent} AS sent_flag, payload, chunk_id, chunk_idx
         FROM ${NATIVE_TABLE}
         WHERE kind = ? AND conv = ? AND accepted = 1 AND msg_seq BETWEEN ? AND ?
           AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))
         ${timeFilter('send_time')}
         ${keyset('send_time')}
         ${order('send_time')} LIMIT ?)
       UNION ALL
       SELECT 2, sent_flag, payload, chunk_id, chunk_idx, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL FROM (
         SELECT ${protoSent} AS sent_flag, payload, chunk_id, chunk_idx
         FROM ${PROTOCOL_TABLE}
         WHERE kind = ? AND conv = ? AND msg_seq BETWEEN ? AND ?
           AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))
         ${timeFilter('send_time')}
         ${nativeOverride}
         ${verifiedOnly ? 'AND nt_seq_verified = 1' : ''}
         ${keyset('send_time')}
         ${order('send_time')} LIMIT ?)`,
      [...params, ...params, ...params],
    );

    const legacy = rows
      .filter((row) => Number(row[0]) === 0)
      .map((row) => ({
        ...rowToMessage(row.slice(2, 12)),
        ...(row[1] ? { sentFromWeq: true as const } : {}),
      }));
    const nativeEntries = rows.filter((row) => Number(row[0]) === 1);
    const protocolEntries = rows.filter((row) => Number(row[0]) === 2);

    const allPayloads = await this.resolvePayloads(
      [...nativeEntries, ...protocolEntries].map((row) => ({
        payload: row[2]!,
        chunkId: row[3]!,
        chunkIdx: row[4]!,
      })),
      read,
    );

    const native = nativeEntries.map((row, i) => {
      const msg = nativeRow([allPayloads[i]!]);
      return row[1] && !msg.localSent ? { ...msg, sentFromWeq: true as const } : msg;
    });
    const protocol = protocolEntries.map((row, i) => {
      const msg = parseProtocolMessage(allPayloads[nativeEntries.length + i]!);
      return row[1] && !msg.localSent ? { ...msg, sentFromWeq: true as const } : msg;
    });

    const resolve = (messages: GapFetchedMessage[]) =>
      project ? messages.map(project).filter((row) => row !== undefined) : messages;
    const messages = combineCache(resolve(legacy), resolve(native), resolve(protocol))
      .sort((a, b) => {
        const cmp = compareMessageOrder(a, b);
        return descending ? -cmp : cmp;
      })
      .slice(0, size);
    const ordered = descending ? messages.reverse() : messages;
    return this.markSentFiles(kind, conv, ordered);
  }

  private async queryLegacyMetadataOnly(
    _kind: 'c2c' | 'group',
    _conv: string,
    verifiedOnly: boolean,
    size: number,
    descending: boolean,
    params: SqlValue[],
    timeFilter: (col: string) => string,
    keyset: (col: string) => string,
    order: (col: string) => string,
    read: (sql: string, values: SqlValue[]) => Promise<SqlRow[]>,
  ): Promise<GapFetchedMessage[]> {
    const projection = (format: 'native' | 'protocol') =>
      `json_object('kind',kind,'conv',conv,'msgId',msg_id,'msgSeq',CAST(msg_seq AS TEXT),'sendTime',json_extract(payload,'$.sendTime'),'msgRandom',json_extract(payload,'$.msgRandom'),'senderUid',json_extract(payload,'$.senderUid'),'senderUin',json_extract(payload,'$.senderUin'),'localSent',json_extract(payload,'$.localSent'),'ntSeqVerified',json_extract(payload,'$.ntSeqVerified'),'recall',json_extract(payload,'$.recall'),'sourceFormat','${format}','elements',json('[]'))`;
    const rows = await read(
      `SELECT 0, 0, page.* FROM (SELECT kind, conv, msg_id, msg_seq, sender_uid, sender_uin, send_time, '[]' AS elements, NULL AS decoration, nt_seq_verified
         FROM ${TABLE}
        WHERE kind = ? AND conv = ? AND msg_seq BETWEEN ? AND ?
          ${verifiedOnly ? 'AND nt_seq_verified = 1' : ''}
          AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))
        ${timeFilter('send_time')} ${keyset('send_time')} ${order('send_time')} LIMIT ?) AS page
       UNION ALL
       SELECT 1, payload, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL FROM (
         SELECT ${projection('native')} AS payload FROM ${NATIVE_TABLE}
         WHERE kind = ? AND conv = ? AND accepted = 1 AND msg_seq BETWEEN ? AND ?
           AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))
         ${timeFilter("json_extract(payload,'$.sendTime')")}
         ${keyset("json_extract(payload,'$.sendTime')")}
         ${order("json_extract(payload,'$.sendTime')")} LIMIT ?)
       UNION ALL
       SELECT 2, payload, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL FROM (
         SELECT ${projection('protocol')} AS payload FROM ${PROTOCOL_TABLE}
         WHERE kind = ? AND conv = ? AND msg_seq BETWEEN ? AND ?
           AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))
         ${timeFilter("json_extract(payload,'$.sendTime')")}
         ${verifiedOnly ? 'AND nt_seq_verified=1' : ''}
         ${keyset("json_extract(payload,'$.sendTime')")}
         ${order("json_extract(payload,'$.sendTime')")} LIMIT ?)`,
      [...params, ...params, ...params],
    );
    const legacy = rows
      .filter((row) => Number(row[0]) === 0)
      .map((row) => rowToMessage(row.slice(2)));
    const native = rows.filter((row) => Number(row[0]) === 1).map((row) => nativeRow([row[1]!]));
    const protocol = rows
      .filter((row) => Number(row[0]) === 2)
      .map((row) => parseProtocolMessage(row[1]!));
    for (const message of [...native, ...protocol]) {
      message.ntSeqVerified = Number(message.ntSeqVerified) === 1;
      if (Number(message.localSent) === 1) message.localSent = true;
    }
    const messages = combineCache(legacy, native, protocol)
      .sort((a, b) => {
        const cmp = compareMessageOrder(a, b);
        return descending ? -cmp : cmp;
      })
      .slice(0, size);
    return descending ? messages.reverse() : messages;
  }

  /**
   * 查询群聊 `protocol_gap_observation` 中已确认的 `[已删除]` 占位空槽，
   * 仅用于时间线占位与「显示无正文消息」开关，不进入导出或统计。
   */
  async queryDeletedGroupSlots(
    conv: string,
    startSeq: number,
    endSeq: number,
    limit = 500,
    descending = false,
  ): Promise<GapFetchedMessage[]> {
    if (!existsSync(this.dbPath) && !(this.legacyDbPath && existsSync(this.legacyDbPath))) {
      return [];
    }
    await this.ensureSchema();
    const direction = descending ? 'DESC' : 'ASC';
    const rows = await scheduleDatabase(
      this.dbPath,
      () =>
        this.nt.executeSql(
          this.dbPath,
          `SELECT msg_seq, protocol_raw, raw_zstd FROM ${OBSERVATION_TABLE}
           WHERE kind = 'group' AND conv = ? AND reason = 'missing_message_identity'
             AND msg_seq BETWEEN ? AND ?
           ORDER BY msg_seq ${direction} LIMIT ?`,
          [conv, BigInt(startSeq), BigInt(endSeq), BigInt(Math.max(1, Math.min(2000, limit)))],
        ),
      this.nt,
    );
    const seen = new Set<string>();
    const slots: GapFetchedMessage[] = [];
    for (const row of rows) {
      const seq = String(row[0] ?? '');
      if (!seq || seq === '0' || seen.has(seq)) continue;
      let rawB64 = String(row[1] ?? '');
      if (!rawB64 && row[2] instanceof Uint8Array) {
        try {
          rawB64 = zlib.zstdDecompressSync(row[2]).toString('utf8');
        } catch {
          continue;
        }
      }
      if (!rawB64) continue;
      try {
        if (!isDeletedGroupObservationRaw(Buffer.from(rawB64, 'base64'))) continue;
      } catch {
        continue;
      }
      seen.add(seq);
      slots.push({
        kind: 'group',
        conv,
        msgId: `deleted-slot:${seq}`,
        msgSeq: seq,
        senderUid: '',
        senderUin: '0',
        sendTime: '0',
        elements: [],
        sourceFormat: 'protocol',
        emptyKind: 'deleted',
      });
    }
    return descending ? slots.reverse() : slots;
  }

  /** 只查日历当前范围内的会话，按现有索引判断有无缓存。 */
  async calendarConversations(kind: 'c2c' | 'group', convs: readonly string[]): Promise<string[]> {
    if (!convs.length) return [];
    const targetDbPath = existsSync(this.dbPath)
      ? this.dbPath
      : this.legacyDbPath && existsSync(this.legacyDbPath)
        ? this.legacyDbPath
        : undefined;
    if (!targetDbPath) return [];
    const qq = new QqDb(this.nt as NtHelperBinding, { dbPath: targetDbPath });
    const matches: string[] = [];
    // 每批独立进入后台读取队列，避免会话范围大时占满一个读取时间片。
    const batchSize = 128;
    for (let offset = 0; offset < convs.length; offset += batchSize) {
      const rows = await qq.query(
        `SELECT candidate.value FROM json_each(?) AS candidate
         WHERE EXISTS (SELECT 1 FROM ${TABLE} WHERE kind=? AND conv=candidate.value)
            OR EXISTS (SELECT 1 FROM ${NATIVE_TABLE} WHERE kind=? AND conv=candidate.value AND accepted=1)
            OR EXISTS (SELECT 1 FROM ${PROTOCOL_TABLE} WHERE kind=? AND conv=candidate.value)`,
        [JSON.stringify(convs.slice(offset, offset + batchSize)), kind, kind, kind],
      );
      for (const [conv] of rows) matches.push(String(conv));
    }
    return matches;
  }

  /** 枚举漫游缓存中指定发送者出现过的群号（本地只读，不联网）。 */
  async calendarSenderGroups(uid?: string, uin?: string): Promise<string[]> {
    const trimmedUid = uid?.trim() || '';
    const trimmedUin = uin?.trim() || '';
    const validUin = /^[1-9]\d{0,19}$/.test(trimmedUin) ? trimmedUin : '';
    if (
      (!trimmedUid && !validUin) ||
      (!existsSync(this.dbPath) && !(this.legacyDbPath && existsSync(this.legacyDbPath)))
    ) {
      return [];
    }
    await this.ensureSchema();
    const match = (uidExpr: string, uinExpr: string): { sql: string; params: SqlValue[] } => {
      if (trimmedUid && validUin)
        return { sql: `(${uidExpr}=? OR ${uinExpr}=?)`, params: [trimmedUid, validUin] };
      if (trimmedUid) return { sql: `${uidExpr}=?`, params: [trimmedUid] };
      return { sql: `${uinExpr}=?`, params: [validUin] };
    };
    const colMatch = match('sender_uid', 'sender_uin');
    const qq = new QqDb(this.nt as NtHelperBinding, { dbPath: this.dbPath });
    const rows = await qq.query(
      `SELECT conv FROM ${TABLE} WHERE kind='group' AND ${colMatch.sql}
       UNION SELECT conv FROM ${NATIVE_TABLE} WHERE kind='group' AND accepted=1 AND ${colMatch.sql}
       UNION SELECT conv FROM ${PROTOCOL_TABLE} WHERE kind='group' AND ${colMatch.sql}`,
      [...colMatch.params, ...colMatch.params, ...colMatch.params],
    );
    return rows.map((row) => String(row[0] ?? '')).filter(Boolean);
  }

  /** 只读身份和时间列，隐藏记录与未确认的私聊不进入分析对象目录。 */
  async listConversations(): Promise<
    Array<{ kind: 'c2c' | 'group'; conv: string; lastMessageTime: number }>
  > {
    await this.ensureSchema();
    const rows = await this.nt.executeSql(
      this.dbPath,
      `SELECT kind,conv FROM ${TABLE} WHERE kind='group' OR nt_seq_verified=1
       UNION SELECT kind,conv FROM ${NATIVE_TABLE} WHERE accepted=1 AND (kind='group' OR nt_seq_verified=1)
       UNION SELECT kind,conv FROM ${PROTOCOL_TABLE} WHERE kind='group' OR nt_seq_verified=1`,
      null,
    );
    const result = [];
    for (const row of rows) {
      const kind = String(row[0]) as 'c2c' | 'group';
      const conv = String(row[1]);
      const hidden = JSON.stringify(
        this.hiddenIds(kind, conv).map((id) =>
          id.replace(/^roaming:(?:(?:native|protocol):)?/, ''),
        ),
      );
      const latest = await this.nt.executeSql(
        this.dbPath,
        `SELECT MAX(send_time) FROM (
           SELECT msg_seq,msg_id,send_time FROM ${TABLE} WHERE kind=? AND conv=? ${kind === 'c2c' ? 'AND nt_seq_verified=1' : ''}
           UNION ALL SELECT msg_seq,msg_id,send_time FROM ${NATIVE_TABLE}
             WHERE kind=? AND conv=? AND accepted=1 ${kind === 'c2c' ? 'AND nt_seq_verified=1' : ''}
           UNION ALL SELECT msg_seq,msg_id,send_time FROM ${PROTOCOL_TABLE}
             WHERE kind=? AND conv=? ${kind === 'c2c' ? 'AND nt_seq_verified=1' : ''}
         ) WHERE msg_seq>0 AND (msg_seq || ':' || msg_id) NOT IN (SELECT value FROM json_each(?))`,
        [kind, conv, kind, conv, kind, conv, hidden],
      );
      if (latest[0]?.[0] != null)
        result.push({ kind, conv, lastMessageTime: Number(latest[0][0]) || 0 });
    }
    return result;
  }

  /** 全量读取正常消息，包含同序号的不同原生消息身份。 */
  async allForExport(
    kind: 'c2c' | 'group',
    conv: string,
    keys?: readonly (readonly [string, string])[],
  ): Promise<GapFetchedMessage[]> {
    if (keys?.length === 0) return [];
    await this.ensureSchema();
    const onlyKeys = keys
      ? "AND (msg_seq, msg_id) IN (SELECT CAST(json_extract(value,'$[0]') AS INTEGER), json_extract(value,'$[1]') FROM json_each(?))"
      : '';
    const keyParams = keys ? [JSON.stringify(keys)] : [];
    const legacy: GapFetchedMessage[] = [],
      native: GapFetchedMessage[] = [];
    let seq = 0n;
    for (;;) {
      const rows = await this.nt.executeSql(
        this.dbPath,
        `SELECT kind,conv,msg_id,msg_seq,sender_uid,sender_uin,send_time,elements,decoration,nt_seq_verified
         FROM ${TABLE} WHERE kind = ? AND conv = ? AND msg_seq > ? ${kind === 'c2c' ? 'AND nt_seq_verified = 1' : ''} ${onlyKeys}
         ORDER BY msg_seq LIMIT 1000`,
        [kind, conv, seq, ...keyParams],
      );
      if (!rows.length) break;
      const page = rows.map(rowToMessage);
      legacy.push(...page);
      seq = BigInt(page.at(-1)!.msgSeq);
    }
    seq = 0n;
    let id = '';
    for (;;) {
      const rows = await this.nt.executeSql(
        this.dbPath,
        `SELECT payload, chunk_id, chunk_idx FROM ${NATIVE_TABLE} WHERE kind = ? AND conv = ? AND accepted = 1
         AND (msg_seq > ? OR (msg_seq = ? AND msg_id > ?)) ${onlyKeys} ORDER BY msg_seq,msg_id LIMIT 250`,
        [kind, conv, seq, seq, id, ...keyParams],
      );
      if (!rows.length) break;
      const payloads = await this.resolvePayloads(
        rows.map((row) => ({ payload: row[0]!, chunkId: row[1]!, chunkIdx: row[2]! })),
      );
      const page = payloads.map((payload) => nativeRow([payload]));
      for (const row of page) {
        const { nativeRaw: _raw, ...view } = row;
        native.push(view);
      }
      seq = BigInt(page.at(-1)!.msgSeq);
      id = page.at(-1)!.msgId;
    }
    const protocol: GapFetchedMessage[] = [];
    seq = 0n;
    id = '';
    for (;;) {
      const rows = await this.nt.executeSql(
        this.dbPath,
        `SELECT payload, chunk_id, chunk_idx FROM ${PROTOCOL_TABLE} WHERE kind=? AND conv=?
         ${kind === 'c2c' ? 'AND nt_seq_verified=1' : ''}
         AND (msg_seq>? OR (msg_seq=? AND msg_id>?)) ${onlyKeys} ORDER BY msg_seq,msg_id LIMIT 250`,
        [kind, conv, seq, seq, id, ...keyParams],
      );
      if (!rows.length) break;
      const payloads = await this.resolvePayloads(
        rows.map((row) => ({ payload: row[0]!, chunkId: row[1]!, chunkIdx: row[2]! })),
      );
      const page = payloads.map((payload) => parseProtocolMessage(payload));
      for (const { protocolRaw: _raw, ...view } of page) protocol.push(view);
      seq = BigInt(page.at(-1)!.msgSeq);
      id = page.at(-1)!.msgId;
    }
    return this.markSentFiles(kind, conv, combineCache(legacy, native, protocol));
  }

  /** 按 msgId 找一条已缓存的缺失消息（媒体补全 / 文件下载回查用）。 */
  async findByMsgId(
    msgId: string,
    { recalledOnly = false }: { recalledOnly?: boolean } = {},
  ): Promise<GapFetchedMessage | null> {
    if (!msgId) return null;
    await this.ensureSchema();
    // 保持协议条目优先；单次查询经 LEFT JOIN 带回压缩块，保持 1 次 SQL 往返与索引命中。
    const [cached] = await this.nt.executeSql(
      this.dbPath,
      `WITH preferred AS MATERIALIZED (
         SELECT 1 AS protocol, payload, chunk_id, chunk_idx, has_recall FROM (
           SELECT payload, chunk_id, chunk_idx, has_recall FROM ${PROTOCOL_TABLE} WHERE msg_id=? ORDER BY rowid LIMIT 1
         ) UNION ALL
         SELECT 0, payload, chunk_id, chunk_idx, has_recall FROM (
           SELECT payload, chunk_id, chunk_idx, has_recall FROM ${NATIVE_TABLE} WHERE msg_id=? AND accepted=1 ORDER BY rowid LIMIT 1
         ) LIMIT 1
       ) SELECT p.protocol, p.payload, p.chunk_id, p.chunk_idx, c.zstd_blob
       FROM preferred p LEFT JOIN ${CHUNK_TABLE} c ON c.id = p.chunk_id
       ${recalledOnly ? 'WHERE p.has_recall = 1' : ''}`,
      [msgId, msgId],
    );
    if (cached) {
      let payloadText = String(cached[1] ?? '');
      if (cached[2] != null) {
        const cid = Number(cached[2]);
        const idx = Number(cached[3] ?? 0);
        let chunk = this.getCachedChunk(cid);
        if (!chunk && cached[4] instanceof Uint8Array) {
          chunk = this.putCachedChunk(cid, decompressChunkPayloads(cached[4]));
        }
        if (chunk && idx >= 0 && idx < chunk.length) payloadText = chunk[idx]!;
      }
      const message = Number(cached[0])
        ? parseProtocolMessage(payloadText)
        : nativeRow([payloadText]);
      return (await this.markSentFiles(message.kind, message.conv, [message]))[0] ?? message;
    }
    if (recalledOnly) return null; // 旧格式 gap_msg 无撤回元数据。
    const rows = await this.nt.executeSql(
      this.dbPath,
      `SELECT kind, conv, msg_id, msg_seq, sender_uid, sender_uin, send_time, elements, decoration, nt_seq_verified
         FROM ${TABLE}
        WHERE msg_id = ? LIMIT 1`,
      [msgId],
    );
    if (rows.length === 0) return null;
    const message = rowToMessage(rows[0]!);
    return (await this.markSentFiles(message.kind, message.conv, [message]))[0] ?? message;
  }

  async resolveReplySeq(
    conv: string,
    clientSeq: string,
    senderUin?: string,
    sendTime?: string,
    senderUid?: string,
  ): Promise<string | null> {
    await this.ensureSchema();
    const rows = await this.nt.executeSql(
      this.dbPath,
      `SELECT msg_seq, MAX(CASE WHEN send_time=? THEN 1 ELSE 0 END) AS exact_time
       FROM ${PROTOCOL_TABLE} WHERE kind='c2c' AND conv=? AND nt_seq_verified=1 AND msg_seq>0
       AND client_seq=?
       AND (? IS NULL OR sender_uid=?)
       AND (? IS NULL OR sender_uin=?)
       GROUP BY msg_seq ORDER BY exact_time DESC LIMIT 2`,
      [
        sendTime != null ? toSafeInt(sendTime) : null,
        conv,
        clientSeq,
        senderUid ?? null,
        senderUid ?? null,
        senderUid ? null : (senderUin ?? null),
        senderUid ? null : (senderUin ?? null),
      ],
    );
    const [first, second] = rows;
    return first && (!second || Number(first[1]) > Number(second[1])) ? String(first[0]) : null;
  }

  /** 把拉取到的消息全部写入缓存（幂等：同一 seq 覆盖为最新）。 */
  async store(messages: GapFetchedMessage[]): Promise<void> {
    const protocol = messages.filter((message) => message.sourceFormat === 'protocol');
    if (protocol.length) await this.storeProtocol(protocol);
    const native = messages.filter((message) => message.sourceFormat === 'native');
    if (native.length) await this.storeNative(native, true);
    messages = messages.filter((message) => !message.sourceFormat);
    if (messages.length === 0) return;
    await this.ensureSchema();
    const run = async (): Promise<void> => {
      const fetchedAt = BigInt(Date.now());
      const rowSql: string[] = [];
      const params: SqlValue[] = [];
      for (const message of messages) {
        rowSql.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        params.push(
          message.kind,
          message.conv,
          toBigIntSafe(message.msgSeq),
          message.msgId,
          message.senderUid,
          message.senderUin,
          toBigIntSafe(message.sendTime),
          serializeJson(message.elements),
          message.decoration ? serializeJson(message.decoration) : null,
          fetchedAt,
          message.ntSeqVerified ? 1 : 0,
        );
      }
      await this.nt.executeSqlWrite(
        this.dbPath,
        `INSERT OR REPLACE INTO ${TABLE}
           (kind, conv, msg_seq, msg_id, sender_uid, sender_uin, send_time, elements, decoration, fetched_at, nt_seq_verified)
         VALUES ${rowSql.join(', ')}`,
        params,
      );
      try {
        this.nt.closeDb(this.dbPath);
      } catch {
        /* ignore */
      }
    };
    const next = this.storeQueue.then(run, run);
    this.storeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    await next;
  }

  async storeNative(messages: GapFetchedMessage[], accepted: boolean): Promise<void> {
    if (!messages.length) return;
    await this.ensureSchema();
    const run = async () => {
      const touched = new Set<string>();
      try {
        for (let i = 0; i < messages.length; i += 80) {
          const batch = messages.slice(i, i + 80);
          const params: SqlValue[] = [];
          for (const message of batch) {
            if (!message.nativeRaw || message.sourceFormat !== 'native')
              throw Error('原生缓存缺少原始消息。');
            const { elements: _elements, ...payload } = message;
            const meta = extractNativeMeta(message);
            touched.add(`${message.kind}\0${message.conv}`);
            params.push(
              message.kind,
              message.conv,
              BigInt(message.msgSeq),
              message.msgId,
              accepted ? 1 : 0,
              JSON.stringify(payload),
              meta.sendTime,
              meta.hasRecall,
              meta.ntSeqVerified,
              meta.senderUid,
              meta.senderUin,
              meta.msgRandom,
            );
          }
          await this.nt.executeSqlWrite(
            this.dbPath,
            `INSERT OR REPLACE INTO ${NATIVE_TABLE}
              (kind,conv,msg_seq,msg_id,accepted,payload,send_time,has_recall,nt_seq_verified,sender_uid,sender_uin,msg_random,chunk_id,chunk_idx)
             VALUES ${batch.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)').join(',')}`,
            params,
          );
        }
        for (const scope of touched) {
          const [kind, conv] = scope.split('\0') as ['c2c' | 'group', string];
          await this.packTableScope(NATIVE_TABLE, SOURCE_NATIVE, kind, conv, CHUNK_SIZE);
        }
      } finally {
        this.nt.closeDb(this.dbPath);
      }
    };
    const next = this.storeQueue.then(run, run);
    this.storeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    await next;
  }

  private async storeProtocol(messages: GapFetchedMessage[]): Promise<void> {
    await this.ensureSchema();
    const run = async () => {
      const touched = new Set<string>();
      try {
        // 先合并同批次内重复键，保持与串行 ON CONFLICT 语义一致。
        const keyed = new Map<string, GapFetchedMessage>();
        for (const msg of messages) {
          const k = `${msg.kind}\0${msg.conv}\0${toBigIntSafe(msg.msgSeq)}\0${msg.msgId}`;
          const prev = keyed.get(k);
          if (!prev) {
            keyed.set(k, msg);
          } else {
            const resolved = resolveProtocolConflict(
              prev,
              prev.ntSeqVerified ? 1 : 0,
              msg,
              msg.ntSeqVerified ? 1 : 0,
            );
            if (resolved) keyed.set(k, resolved.message);
          }
        }
        const deduped = [...keyed.values()];

        for (let i = 0; i < deduped.length; i += 200) {
          const batch = deduped.slice(i, i + 200);
          const existingRows = await this.nt.executeSql(
            this.dbPath,
            `WITH keys(kind, conv, msg_seq, msg_id) AS (VALUES ${batch.map(() => '(?,?,?,?)').join(',')})
             SELECT p.kind, p.conv, p.msg_seq, p.msg_id, p.nt_seq_verified, p.payload, p.chunk_id, p.chunk_idx
             FROM ${PROTOCOL_TABLE} p
             JOIN keys k ON p.kind=k.kind AND p.conv=k.conv AND p.msg_seq=k.msg_seq AND p.msg_id=k.msg_id`,
            batch.flatMap((m) => [m.kind, m.conv, toBigIntSafe(m.msgSeq), m.msgId]),
          );
          const existingMap = new Map<string, { verified: number; message: GapFetchedMessage }>();
          if (existingRows.length > 0) {
            const payloads = await this.resolvePayloads(
              existingRows.map((r) => ({ payload: r[5]!, chunkId: r[6]!, chunkIdx: r[7]! })),
            );
            for (let j = 0; j < existingRows.length; j++) {
              const r = existingRows[j]!;
              const k = `${String(r[0])}\0${String(r[1])}\0${String(r[2])}\0${String(r[3])}`;
              existingMap.set(k, {
                verified: Number(r[4]) === 1 ? 1 : 0,
                message: parseJson<GapFetchedMessage>(payloads[j]!),
              });
            }
          }

          const toWrite: Array<{ message: GapFetchedMessage; verified: number }> = [];
          for (const msg of batch) {
            const seq = toBigIntSafe(msg.msgSeq);
            const verified = msg.ntSeqVerified ? 1 : 0;
            const k = `${msg.kind}\0${msg.conv}\0${seq}\0${msg.msgId}`;
            const prev = existingMap.get(k);
            if (!prev) {
              toWrite.push({ message: msg, verified });
            } else {
              const resolved = resolveProtocolConflict(prev.message, prev.verified, msg, verified);
              if (resolved) {
                toWrite.push({ message: resolved.message, verified: resolved.ntSeqVerified });
              }
            }
          }
          if (!toWrite.length) continue;

          const params: SqlValue[] = [];
          for (const { message, verified } of toWrite) {
            const meta = extractProtocolMeta(message);
            touched.add(`${message.kind}\0${message.conv}`);
            params.push(
              message.kind,
              message.conv,
              toBigIntSafe(message.msgSeq),
              message.msgId,
              verified,
              serializeJson(message),
              meta.sendTime,
              meta.localSent,
              meta.hasRecall,
              meta.senderUid,
              meta.senderUin,
              meta.msgRandom,
              meta.clientSeq,
            );
          }
          await this.nt.executeSqlWrite(
            this.dbPath,
            `INSERT OR REPLACE INTO ${PROTOCOL_TABLE}
              (kind,conv,msg_seq,msg_id,nt_seq_verified,payload,send_time,local_sent,has_recall,sender_uid,sender_uin,msg_random,client_seq,chunk_id,chunk_idx)
             VALUES ${toWrite.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)').join(',')}`,
            params,
          );
        }
        for (const scope of touched) {
          const [kind, conv] = scope.split('\0') as ['c2c' | 'group', string];
          await this.packTableScope(PROTOCOL_TABLE, SOURCE_PROTOCOL, kind, conv, CHUNK_SIZE);
        }
      } finally {
        this.nt.closeDb(this.dbPath);
      }
    };
    const next = this.storeQueue.then(run, run);
    this.storeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    await next;
  }

  async storeProtocolObservations(rows: ProtocolHistoryObservation[]): Promise<void> {
    if (!rows.length) return;
    await this.ensureSchema();
    const run = async () => {
      try {
        const params: SqlValue[] = [];
        for (const row of rows)
          params.push(
            row.kind,
            row.conv,
            BigInt(row.msgSeq),
            createHash('sha256').update(Buffer.from(row.protocolRaw, 'base64')).digest('hex'),
            row.reason,
            row.protocolRaw,
          );
        await this.nt.executeSqlWrite(
          this.dbPath,
          `INSERT OR IGNORE INTO ${OBSERVATION_TABLE}(kind,conv,msg_seq,raw_hash,reason,protocol_raw)
           VALUES ${rows.map(() => '(?,?,?,?,?,?)').join(',')}`,
          params,
        );
      } finally {
        this.nt.closeDb(this.dbPath);
      }
    };
    const next = this.storeQueue.then(run, run);
    this.storeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    await next;
  }

  async recordSentFile(entry: SentFileRecord): Promise<void> {
    const fileToken = entry.fileToken.trim();
    if (!entry.conv || !fileToken) return;
    await this.ensureSchema();
    const run = async () => {
      try {
        await this.nt.executeSqlWrite(
          this.dbPath,
          `INSERT OR REPLACE INTO ${SENT_FILE_TABLE}(kind,conv,file_token,sender_uid,sent_at)
           VALUES (?,?,?,?,?)`,
          [
            entry.kind,
            entry.conv,
            fileToken,
            entry.senderUid,
            entry.sentAt ?? Math.floor(Date.now() / 1000),
          ],
        );
      } finally {
        this.nt.closeDb(this.dbPath);
      }
    };
    const next = this.storeQueue.then(run, run);
    this.storeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    await next;
  }

  private async markSentFiles(
    kind: 'c2c' | 'group',
    conv: string,
    messages: GapFetchedMessage[],
  ): Promise<GapFetchedMessage[]> {
    const tokens = new Set<string>();
    for (const message of messages) {
      if (message.localSent || message.sentFromWeq) continue;
      for (const token of fileTokensOf(message)) tokens.add(token);
    }
    if (tokens.size === 0) return messages;
    const rows = await scheduleDatabase(
      this.dbPath,
      () =>
        this.nt.executeSql(
          this.dbPath,
          `SELECT file_token, sender_uid FROM ${SENT_FILE_TABLE}
           WHERE kind=? AND conv=? AND file_token IN (SELECT value FROM json_each(?))`,
          [kind, conv, JSON.stringify([...tokens])],
        ),
      this.nt,
    );
    if (rows.length === 0) return messages;
    const sentByToken = new Map(rows.map((row) => [String(row[0] ?? ''), String(row[1] ?? '')]));
    return messages.map((message) => {
      if (message.localSent || message.sentFromWeq) return message;
      const matched = fileTokensOf(message).some((token) => {
        const senderUid = sentByToken.get(token);
        return senderUid !== undefined && (!senderUid || senderUid === message.senderUid);
      });
      return matched ? { ...message, sentFromWeq: true } : message;
    });
  }

  /** 将指定会话中未打包的正文按 `(kind, conv, msg_seq)` 每 64 条打成 zstd 块（两阶段崩溃安全）。 */
  private async packTableScope(
    table: typeof PROTOCOL_TABLE | typeof NATIVE_TABLE,
    sourceCode: number,
    kind: string,
    conv: string,
    minRows: number,
  ): Promise<number> {
    let packed = 0;
    const threshold = Math.max(1, minRows);
    for (;;) {
      const rows = await this.nt.executeSql(
        this.dbPath,
        table === PROTOCOL_TABLE
          ? `SELECT msg_seq, msg_id, payload FROM ${PROTOCOL_TABLE}
             WHERE kind=? AND conv=? AND chunk_id IS NULL AND payload <> ''
             ORDER BY msg_seq ASC, msg_id ASC LIMIT ${CHUNK_SIZE}`
          : `SELECT msg_seq, msg_id, accepted, payload FROM ${NATIVE_TABLE}
             WHERE kind=? AND conv=? AND chunk_id IS NULL AND payload <> ''
             ORDER BY msg_seq ASC, msg_id ASC, accepted ASC LIMIT ${CHUNK_SIZE}`,
        [kind, conv],
      );
      if (rows.length < threshold) break;
      const payloads: string[] = [];
      let minSeq = toBigIntSafe(String(rows[0]![0]));
      let maxSeq = minSeq;
      for (const row of rows) {
        const seq = toBigIntSafe(String(row[0]));
        if (seq < minSeq) minSeq = seq;
        if (seq > maxSeq) maxSeq = seq;
        payloads.push(String(table === PROTOCOL_TABLE ? row[2] : row[3]));
      }
      const nextIdRow = await this.nt.executeSql(
        this.dbPath,
        `SELECT COALESCE(MAX(id), 0) + 1 FROM ${CHUNK_TABLE}`,
        null,
      );
      const chunkId = Number(nextIdRow[0]?.[0] ?? 1);
      const blob = compressChunkPayloads(payloads);
      // 阶段 1：先落块；若此处崩溃，原表行仍保留完整 payload，孤立块后续自动回收。
      await this.nt.executeSqlWrite(
        this.dbPath,
        `INSERT INTO ${CHUNK_TABLE}(id, source, kind, conv, min_seq, max_seq, row_count, zstd_blob)
         VALUES (?,?,?,?,?,?,?,?)`,
        [chunkId, sourceCode, kind, conv, minSeq, maxSeq, payloads.length, blob],
      );
      // 阶段 2：单条原子 UPDATE 将 64 行切至 chunk 指针并清空 inline payload。
      if (table === PROTOCOL_TABLE) {
        await this.nt.executeSqlWrite(
          this.dbPath,
          `WITH mapping(msg_seq, msg_id, idx) AS (VALUES ${rows.map(() => '(?,?,?)').join(',')})
           UPDATE ${PROTOCOL_TABLE}
           SET chunk_id=?,
               chunk_idx=(SELECT idx FROM mapping WHERE mapping.msg_seq=${PROTOCOL_TABLE}.msg_seq AND mapping.msg_id=${PROTOCOL_TABLE}.msg_id),
               payload=''
           WHERE kind=? AND conv=?
             AND (msg_seq, msg_id) IN (SELECT msg_seq, msg_id FROM mapping)`,
          [
            ...rows.flatMap((r, idx) => [toBigIntSafe(String(r[0])), String(r[1]), idx]),
            chunkId,
            kind,
            conv,
          ],
        );
      } else {
        await this.nt.executeSqlWrite(
          this.dbPath,
          `WITH mapping(msg_seq, msg_id, accepted, idx) AS (VALUES ${rows.map(() => '(?,?,?,?)').join(',')})
           UPDATE ${NATIVE_TABLE}
           SET chunk_id=?,
               chunk_idx=(SELECT idx FROM mapping WHERE mapping.msg_seq=${NATIVE_TABLE}.msg_seq AND mapping.msg_id=${NATIVE_TABLE}.msg_id AND mapping.accepted=${NATIVE_TABLE}.accepted),
               payload=''
           WHERE kind=? AND conv=?
             AND (msg_seq, msg_id, accepted) IN (SELECT msg_seq, msg_id, accepted FROM mapping)`,
          [
            ...rows.flatMap((r, idx) => [
              toBigIntSafe(String(r[0])),
              String(r[1]),
              Number(r[2]),
              idx,
            ]),
            chunkId,
            kind,
            conv,
          ],
        );
      }
      this.putCachedChunk(chunkId, payloads);
      packed += payloads.length;
      if (rows.length < CHUNK_SIZE) break;
    }
    return packed;
  }

  /** 打包所有会话中符合条件的行、清理孤立块并回收 SQLite 空闲页。 */
  async compact(minChunkRows = CHUNK_SIZE): Promise<number> {
    await this.ensureSchema();
    const run = async (): Promise<number> => {
      let total = 0;
      try {
        for (const [table, sourceCode] of [
          [PROTOCOL_TABLE, SOURCE_PROTOCOL],
          [NATIVE_TABLE, SOURCE_NATIVE],
        ] as const) {
          const scopes = await this.nt.executeSql(
            this.dbPath,
            `SELECT kind, conv FROM ${table}
             WHERE chunk_id IS NULL AND payload <> ''
             GROUP BY kind, conv
             HAVING COUNT(*) >= ?`,
            [Math.max(1, minChunkRows)],
          );
          for (const [kind, conv] of scopes) {
            total += await this.packTableScope(
              table,
              sourceCode,
              String(kind),
              String(conv),
              minChunkRows,
            );
          }
        }
        // 清理崩溃残留或被单行覆盖淘汰的孤立块。
        await this.nt.executeSqlWrite(
          this.dbPath,
          `DELETE FROM ${CHUNK_TABLE}
           WHERE id NOT IN (SELECT chunk_id FROM ${PROTOCOL_TABLE} WHERE chunk_id IS NOT NULL)
             AND id NOT IN (SELECT chunk_id FROM ${NATIVE_TABLE} WHERE chunk_id IS NOT NULL)`,
          null,
        );
      } finally {
        this.nt.closeDb(this.dbPath);
      }
      await this.reclaimDiskSpace(total > 0);
      return total;
    };
    const next = this.storeQueue.then(run, run);
    this.storeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** 关闭 native 句柄后经内置 node:sqlite 启用 auto_vacuum=INCREMENTAL 并回收死页。 */
  private async reclaimDiskSpace(forceReclaim: boolean, emitStandalone = false): Promise<void> {
    try {
      const modeRow = await this.nt.executeSql(this.dbPath, 'PRAGMA auto_vacuum', null);
      const currentMode = Number(modeRow[0]?.[0] ?? 0);
      if (currentMode === 2 && !forceReclaim) return;
      if (currentMode === 2 && forceReclaim) {
        try {
          await withSyncFullAsync(
            (sql) => this.nt.executeSqlWrite(this.dbPath, sql, null),
            () => this.nt.executeSqlWrite(this.dbPath, 'PRAGMA incremental_vacuum', null),
          );
          return;
        } catch {
          /* 回落至独立连接回收 */
        }
      }
    } catch {
      /* ignore */
    }
    try {
      this.nt.closeDb(this.dbPath);
    } catch {
      /* ignore */
    }
    let startedStandalone = false;
    const beforeBytes = emitStandalone ? sqliteSetBytes(this.dbPath) : undefined;
    try {
      const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
      const db = new DatabaseSync(this.dbPath);
      try {
        db.exec('PRAGMA busy_timeout = 3000;');
        const mode = Number(
          (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
        );
        if (mode !== 2) {
          if (emitStandalone) {
            startedStandalone = true;
            this.onStorageOptimization?.({
              type: 'start',
              beforeBytes,
              stage: 'reclaiming',
              stageLabel: '正在回收死页…',
            });
          }
          withSyncFull(db, () => {
            db.exec('PRAGMA auto_vacuum = INCREMENTAL; VACUUM;');
          });
        } else if (forceReclaim) {
          withSyncFull(db, () => {
            db.exec(
              'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE);',
            );
          });
        }
      } finally {
        db.close();
      }
      if (startedStandalone) {
        const afterBytes = sqliteSetBytes(this.dbPath);
        this.onStorageOptimization?.({
          type: 'complete',
          beforeBytes,
          afterBytes,
          reclaimedBytes:
            beforeBytes !== undefined ? Math.max(0, beforeBytes - afterBytes) : undefined,
        });
      }
    } catch (error) {
      if (startedStandalone) {
        const reason = storageErrorMessage(error);
        if (isStorageDeferrableError(error)) {
          this.onStorageOptimization?.({ type: 'deferred', reason, beforeBytes });
        } else {
          this.onStorageOptimization?.({ type: 'failed', reason });
        }
      }
      /* 并发读锁或磁盘空间紧张时留待下次打开/压缩重试 */
    }
  }

  /** 关闭缓存的 native 连接（账号切换 / 退出时调用）。 */
  close(): void {
    this.chunkCache.clear();
    try {
      this.nt.closeDb(this.dbPath);
    } catch {
      /* ignore */
    }
  }

  private async ensureSchema(): Promise<void> {
    if (this.schemaReady) return;
    this.schemaPending ??= this.createSchema().catch((error: unknown) => {
      this.schemaPending = undefined;
      throw error;
    });
    await this.schemaPending;
  }

  private async ensureColumns(table: string, defs: ReadonlyArray<[name: string, ddl: string]>) {
    const existing = new Set(
      (
        await this.nt.executeSql(
          this.dbPath,
          `SELECT name FROM pragma_table_info('${table}')`,
          null,
        )
      ).map((r) => String(r[0])),
    );
    const added: string[] = [];
    for (const [name, ddl] of defs) {
      if (existing.has(name)) continue;
      try {
        await this.nt.executeSqlWrite(
          this.dbPath,
          `ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`,
          null,
        );
        added.push(name);
      } catch (error) {
        const recheck = await this.nt.executeSql(
          this.dbPath,
          `SELECT name FROM pragma_table_info('${table}') WHERE name = ?`,
          [name],
        );
        if (!recheck.length) throw error;
      }
    }
    return added;
  }

  /**
   * 从旧版 `cache/roam-msg/<uin>.db` 只读无损迁移至 `<uin>.v2.db`：
   * 写入 `<uin>.v2.db.tmp`（独立列 + 64 条 zstd 块 + `auto_vacuum=INCREMENTAL`）→
   * `wal_checkpoint(TRUNCATE)` + `quick_check(1)` + `fsyncFile` → 原子 rename + `fsyncDir` →
   * 重开核对各表行数 → 自动删除旧 `<uin>.db`（及 `-wal`/`-shm`）。
   */
  private migrateLegacyFileToV2(legacyPath: string): void {
    const tmpPath = `${this.dbPath}.tmp`;
    removeSqliteFiles(tmpPath);
    mkdirSync(dirname(this.dbPath), { recursive: true });
    const beforeBytes = sqliteSetBytes(legacyPath);
    this.onStorageOptimization?.({
      type: 'start',
      beforeBytes,
      stage: 'migrating',
      stageLabel: '正在压缩漫游消息缓存…',
    });

    const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
    let legacyDb: DatabaseSync | undefined;
    let tmpDb: DatabaseSync | undefined;
    const hasTable = (conn: DatabaseSync, name: string) =>
      Boolean(conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    const columnsOf = (conn: DatabaseSync, table: string) =>
      new Set(
        (conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) =>
          String(c.name),
        ),
      );

    let expectedGap = 0;
    let expectedNative = 0;
    let expectedProto = 0;
    let expectedObs = 0;
    let expectedSentFile = 0;

    try {
      try {
        this.nt.closeDb(legacyPath);
      } catch {
        /* ignore */
      }
      const openLegacyRo = () => {
        const handle = new DatabaseSync(legacyPath, { readOnly: true });
        try {
          handle.exec('PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;');
          handle.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
          return handle;
        } catch (err) {
          try {
            handle.close();
          } catch {
            /* ignore */
          }
          throw err;
        }
      };
      try {
        legacyDb = openLegacyRo();
      } catch (err) {
        const errcode = (err as { errcode?: unknown } | null)?.errcode;
        const msg = err instanceof Error ? err.message : String(err);
        if (errcode !== 264 && !/SQLITE_READONLY_RECOVERY/i.test(msg)) throw err;
        const rw = new DatabaseSync(legacyPath);
        try {
          rw.exec('PRAGMA busy_timeout = 3000;');
          rw.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
        } finally {
          try {
            rw.close();
          } catch {
            /* ignore */
          }
        }
        legacyDb = openLegacyRo();
      }

      tmpDb = new DatabaseSync(tmpPath);
      tmpDb.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA auto_vacuum = INCREMENTAL;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE ${TABLE} (
          kind TEXT NOT NULL,
          conv TEXT NOT NULL,
          msg_seq INTEGER NOT NULL,
          msg_id TEXT NOT NULL,
          sender_uid TEXT NOT NULL,
          sender_uin TEXT NOT NULL,
          send_time INTEGER NOT NULL,
          elements TEXT NOT NULL,
          decoration TEXT,
          fetched_at INTEGER NOT NULL,
          nt_seq_verified INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (kind, conv, msg_seq)
        );
        CREATE TABLE ${NATIVE_TABLE} (
          kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
          msg_id TEXT NOT NULL, accepted INTEGER NOT NULL, payload TEXT NOT NULL,
          send_time INTEGER NOT NULL DEFAULT 0,
          has_recall INTEGER NOT NULL DEFAULT 0,
          nt_seq_verified INTEGER NOT NULL DEFAULT 0,
          sender_uid TEXT NOT NULL DEFAULT '',
          sender_uin TEXT NOT NULL DEFAULT '',
          msg_random TEXT NOT NULL DEFAULT '',
          chunk_id INTEGER,
          chunk_idx INTEGER,
          PRIMARY KEY(kind,conv,msg_seq,msg_id,accepted)
        );
        CREATE TABLE ${PROTOCOL_TABLE}(
          kind TEXT NOT NULL, conv TEXT NOT NULL,
          msg_seq INTEGER NOT NULL, msg_id TEXT NOT NULL,
          nt_seq_verified INTEGER NOT NULL, payload TEXT NOT NULL,
          send_time INTEGER NOT NULL DEFAULT 0,
          local_sent INTEGER NOT NULL DEFAULT 0,
          has_recall INTEGER NOT NULL DEFAULT 0,
          sender_uid TEXT NOT NULL DEFAULT '',
          sender_uin TEXT NOT NULL DEFAULT '',
          msg_random TEXT NOT NULL DEFAULT '',
          client_seq TEXT,
          chunk_id INTEGER,
          chunk_idx INTEGER,
          PRIMARY KEY(kind,conv,msg_seq,msg_id)
        );
        CREATE TABLE ${OBSERVATION_TABLE}(
          kind TEXT NOT NULL, conv TEXT NOT NULL,
          msg_seq INTEGER NOT NULL, raw_hash TEXT NOT NULL,
          reason TEXT NOT NULL, protocol_raw TEXT NOT NULL,
          raw_zstd BLOB,
          PRIMARY KEY(kind,conv,msg_seq,raw_hash)
        );
        CREATE TABLE ${SENT_FILE_TABLE}(
          kind TEXT NOT NULL, conv TEXT NOT NULL,
          file_token TEXT NOT NULL, sender_uid TEXT NOT NULL, sent_at INTEGER NOT NULL,
          PRIMARY KEY(kind,conv,file_token)
        );
        CREATE TABLE ${CHUNK_TABLE}(
          id INTEGER PRIMARY KEY,
          source INTEGER NOT NULL,
          kind TEXT NOT NULL,
          conv TEXT NOT NULL,
          min_seq INTEGER NOT NULL,
          max_seq INTEGER NOT NULL,
          row_count INTEGER NOT NULL,
          zstd_blob BLOB NOT NULL
        );
        CREATE TABLE ${SCHEMA_META_TABLE}(
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        ) WITHOUT ROWID;
      `);

      tmpDb.exec('BEGIN IMMEDIATE');
      try {
        // 1) gap_msg
        if (hasTable(legacyDb, TABLE)) {
          const cols = columnsOf(legacyDb, TABLE);
          const hasVer = cols.has('nt_seq_verified');
          const insGap = tmpDb.prepare(
            `INSERT INTO ${TABLE}(kind,conv,msg_seq,msg_id,sender_uid,sender_uin,send_time,elements,decoration,fetched_at,nt_seq_verified)
             VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          );
          const stmt = legacyDb.prepare(
            `SELECT kind,conv,msg_seq,msg_id,sender_uid,sender_uin,send_time,elements,decoration,fetched_at,${hasVer ? 'nt_seq_verified' : '0 AS nt_seq_verified'} FROM ${TABLE}`,
          );
          stmt.setReadBigInts(true);
          for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
            insGap.run(
              String(row.kind),
              String(row.conv),
              row.msg_seq as bigint,
              String(row.msg_id),
              String(row.sender_uid),
              String(row.sender_uin),
              row.send_time as bigint,
              String(row.elements),
              row.decoration == null ? null : String(row.decoration),
              row.fetched_at as bigint,
              Number(row.nt_seq_verified ?? 0),
            );
            expectedGap++;
          }
        }

        // 2) protocol_sent_file
        if (hasTable(legacyDb, SENT_FILE_TABLE)) {
          const insSent = tmpDb.prepare(
            `INSERT INTO ${SENT_FILE_TABLE}(kind,conv,file_token,sender_uid,sent_at) VALUES (?,?,?,?,?)`,
          );
          for (const row of legacyDb
            .prepare(`SELECT kind,conv,file_token,sender_uid,sent_at FROM ${SENT_FILE_TABLE}`)
            .iterate() as Iterable<Record<string, unknown>>) {
            insSent.run(
              String(row.kind),
              String(row.conv),
              String(row.file_token),
              String(row.sender_uid),
              Number(row.sent_at),
            );
            expectedSentFile++;
          }
        }

        // 3) protocol_gap_observation
        if (hasTable(legacyDb, OBSERVATION_TABLE)) {
          const cols = columnsOf(legacyDb, OBSERVATION_TABLE);
          const hasZstd = cols.has('raw_zstd');
          const insObs = tmpDb.prepare(
            `INSERT INTO ${OBSERVATION_TABLE}(kind,conv,msg_seq,raw_hash,reason,protocol_raw,raw_zstd) VALUES (?,?,?,?,?,?,?)`,
          );
          const stmt = legacyDb.prepare(
            `SELECT kind,conv,msg_seq,raw_hash,reason,protocol_raw,${hasZstd ? 'raw_zstd' : 'NULL AS raw_zstd'} FROM ${OBSERVATION_TABLE}`,
          );
          stmt.setReadBigInts(true);
          for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
            const rawText = String(row.protocol_raw ?? '');
            const existingBlob =
              row.raw_zstd instanceof Uint8Array ? Buffer.from(row.raw_zstd) : null;
            let finalRaw = rawText;
            let finalBlob = existingBlob;
            if (!finalBlob && rawText.length > 0) {
              try {
                finalBlob = zlib.zstdCompressSync(Buffer.from(rawText, 'utf8'));
                finalRaw = '';
              } catch {
                finalBlob = null;
              }
            }
            insObs.run(
              String(row.kind),
              String(row.conv),
              row.msg_seq as bigint,
              String(row.raw_hash),
              String(row.reason),
              finalRaw,
              finalBlob,
            );
            expectedObs++;
          }
        }

        // 4) msg_body_chunks（若旧库已含过渡分块则原样保留）
        let nextChunkId = 1;
        if (hasTable(legacyDb, CHUNK_TABLE)) {
          const insChunk = tmpDb.prepare(
            `INSERT INTO ${CHUNK_TABLE}(id,source,kind,conv,min_seq,max_seq,row_count,zstd_blob) VALUES (?,?,?,?,?,?,?,?)`,
          );
          const stmt = legacyDb.prepare(
            `SELECT id,source,kind,conv,min_seq,max_seq,row_count,zstd_blob FROM ${CHUNK_TABLE}`,
          );
          stmt.setReadBigInts(true);
          for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
            const cid = Number(row.id);
            if (cid >= nextChunkId) nextChunkId = cid + 1;
            insChunk.run(
              cid,
              Number(row.source),
              String(row.kind),
              String(row.conv),
              row.min_seq as bigint,
              row.max_seq as bigint,
              Number(row.row_count),
              Buffer.from(row.zstd_blob as Uint8Array),
            );
          }
        }

        // 5) protocol_gap_msg（提取独立列）
        if (hasTable(legacyDb, PROTOCOL_TABLE)) {
          const cols = columnsOf(legacyDb, PROTOCOL_TABLE);
          const hasChunk = cols.has('chunk_id');
          const hasSendTime = cols.has('send_time');
          const insProto = tmpDb.prepare(
            `INSERT INTO ${PROTOCOL_TABLE}(
              kind,conv,msg_seq,msg_id,nt_seq_verified,payload,
              send_time,local_sent,has_recall,sender_uid,sender_uin,msg_random,client_seq,
              chunk_id,chunk_idx
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          );
          const stmt = legacyDb.prepare(
            `SELECT kind,conv,msg_seq,msg_id,nt_seq_verified,payload,
                    ${hasSendTime ? 'send_time,local_sent,has_recall,sender_uid,sender_uin,msg_random,client_seq' : "0 AS send_time,0 AS local_sent,0 AS has_recall,'' AS sender_uid,'' AS sender_uin,'' AS msg_random,NULL AS client_seq"},
                    ${hasChunk ? 'chunk_id,chunk_idx' : 'NULL AS chunk_id,NULL AS chunk_idx'}
             FROM ${PROTOCOL_TABLE}`,
          );
          stmt.setReadBigInts(true);
          for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
            const payload = String(row.payload ?? '');
            const chunkId = row.chunk_id == null ? null : Number(row.chunk_id);
            const chunkIdx = row.chunk_idx == null ? null : Number(row.chunk_idx);
            let meta = {
              sendTime: Number(row.send_time ?? 0),
              localSent: Number(row.local_sent ?? 0),
              hasRecall: Number(row.has_recall ?? 0),
              senderUid: String(row.sender_uid ?? ''),
              senderUin: String(row.sender_uin ?? ''),
              msgRandom: String(row.msg_random ?? ''),
              clientSeq: row.client_seq == null ? null : String(row.client_seq),
            };
            if (payload) {
              try {
                meta = extractProtocolMeta(parseJson<GapFetchedMessage>(payload));
              } catch {
                /* 保留回退列 */
              }
            }
            insProto.run(
              String(row.kind),
              String(row.conv),
              row.msg_seq as bigint,
              String(row.msg_id),
              Number(row.nt_seq_verified ?? 0),
              payload,
              meta.sendTime,
              meta.localSent,
              meta.hasRecall,
              meta.senderUid,
              meta.senderUin,
              meta.msgRandom,
              meta.clientSeq,
              chunkId,
              chunkIdx,
            );
            expectedProto++;
          }
        }

        // 6) native_gap_msg（提取独立列）
        if (hasTable(legacyDb, NATIVE_TABLE)) {
          const cols = columnsOf(legacyDb, NATIVE_TABLE);
          const hasChunk = cols.has('chunk_id');
          const hasSendTime = cols.has('send_time');
          const insNative = tmpDb.prepare(
            `INSERT INTO ${NATIVE_TABLE}(
              kind,conv,msg_seq,msg_id,accepted,payload,
              send_time,has_recall,nt_seq_verified,sender_uid,sender_uin,msg_random,
              chunk_id,chunk_idx
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          );
          const stmt = legacyDb.prepare(
            `SELECT kind,conv,msg_seq,msg_id,accepted,payload,
                    ${hasSendTime ? 'send_time,has_recall,nt_seq_verified,sender_uid,sender_uin,msg_random' : "0 AS send_time,0 AS has_recall,0 AS nt_seq_verified,'' AS sender_uid,'' AS sender_uin,'' AS msg_random"},
                    ${hasChunk ? 'chunk_id,chunk_idx' : 'NULL AS chunk_id,NULL AS chunk_idx'}
             FROM ${NATIVE_TABLE}`,
          );
          stmt.setReadBigInts(true);
          for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
            const payload = String(row.payload ?? '');
            const chunkId = row.chunk_id == null ? null : Number(row.chunk_id);
            const chunkIdx = row.chunk_idx == null ? null : Number(row.chunk_idx);
            let meta = {
              sendTime: Number(row.send_time ?? 0),
              hasRecall: Number(row.has_recall ?? 0),
              ntSeqVerified: Number(row.nt_seq_verified ?? 0),
              senderUid: String(row.sender_uid ?? ''),
              senderUin: String(row.sender_uin ?? ''),
              msgRandom: String(row.msg_random ?? ''),
            };
            if (payload) {
              try {
                meta = extractNativeMeta(parseJson<GapFetchedMessage>(payload));
              } catch {
                /* 保留回退列 */
              }
            }
            insNative.run(
              String(row.kind),
              String(row.conv),
              row.msg_seq as bigint,
              String(row.msg_id),
              Number(row.accepted ?? 0),
              payload,
              meta.sendTime,
              meta.hasRecall,
              meta.ntSeqVerified,
              meta.senderUid,
              meta.senderUin,
              meta.msgRandom,
              chunkId,
              chunkIdx,
            );
            expectedNative++;
          }
        }

        // 7) 打包已有 ≥ 64 行的会话正文为 zstd 分块
        const insChunk = tmpDb.prepare(
          `INSERT INTO ${CHUNK_TABLE}(id,source,kind,conv,min_seq,max_seq,row_count,zstd_blob) VALUES (?,?,?,?,?,?,?,?)`,
        );
        const packScopes: Array<{
          table: typeof PROTOCOL_TABLE | typeof NATIVE_TABLE;
          sourceCode: number;
          kind: string;
          conv: string;
        }> = [];
        for (const [table, sourceCode] of [
          [PROTOCOL_TABLE, SOURCE_PROTOCOL],
          [NATIVE_TABLE, SOURCE_NATIVE],
        ] as const) {
          const scopes = tmpDb
            .prepare(
              `SELECT kind, conv FROM ${table}
               WHERE chunk_id IS NULL AND payload <> ''
               GROUP BY kind, conv
               HAVING COUNT(*) >= ${CHUNK_SIZE}`,
            )
            .all() as Array<{ kind: string; conv: string }>;
          for (const s of scopes) {
            packScopes.push({ table, sourceCode, kind: String(s.kind), conv: String(s.conv) });
          }
        }
        const updProtoChunk = tmpDb.prepare(
          `UPDATE ${PROTOCOL_TABLE} SET chunk_id=?, chunk_idx=?, payload='' WHERE kind=? AND conv=? AND msg_seq=? AND msg_id=?`,
        );
        const updNativeChunk = tmpDb.prepare(
          `UPDATE ${NATIVE_TABLE} SET chunk_id=?, chunk_idx=?, payload='' WHERE kind=? AND conv=? AND msg_seq=? AND msg_id=? AND accepted=?`,
        );
        for (let scopeIdx = 0; scopeIdx < packScopes.length; scopeIdx++) {
          const scope = packScopes[scopeIdx]!;
          const selectStmt = tmpDb.prepare(
            scope.table === PROTOCOL_TABLE
              ? `SELECT msg_seq, msg_id, payload FROM ${PROTOCOL_TABLE}
                 WHERE kind=? AND conv=? AND chunk_id IS NULL AND payload <> ''
                 ORDER BY msg_seq ASC, msg_id ASC LIMIT ${CHUNK_SIZE}`
              : `SELECT msg_seq, msg_id, accepted, payload FROM ${NATIVE_TABLE}
                 WHERE kind=? AND conv=? AND chunk_id IS NULL AND payload <> ''
                 ORDER BY msg_seq ASC, msg_id ASC, accepted ASC LIMIT ${CHUNK_SIZE}`,
          );
          selectStmt.setReadBigInts(true);
          for (;;) {
            const batch = selectStmt.all(scope.kind, scope.conv) as Array<Record<string, unknown>>;
            if (batch.length < CHUNK_SIZE) break;
            const cid = nextChunkId++;
            const payloads = batch.map((r) => String(r.payload));
            let minSeq = batch[0]!.msg_seq as bigint;
            let maxSeq = minSeq;
            for (const r of batch) {
              const seq = r.msg_seq as bigint;
              if (seq < minSeq) minSeq = seq;
              if (seq > maxSeq) maxSeq = seq;
            }
            insChunk.run(
              cid,
              scope.sourceCode,
              scope.kind,
              scope.conv,
              minSeq,
              maxSeq,
              payloads.length,
              compressChunkPayloads(payloads),
            );
            for (let idx = 0; idx < batch.length; idx++) {
              const r = batch[idx]!;
              if (scope.table === PROTOCOL_TABLE) {
                updProtoChunk.run(
                  cid,
                  idx,
                  scope.kind,
                  scope.conv,
                  r.msg_seq as bigint,
                  String(r.msg_id),
                );
              } else {
                updNativeChunk.run(
                  cid,
                  idx,
                  scope.kind,
                  scope.conv,
                  r.msg_seq as bigint,
                  String(r.msg_id),
                  Number(r.accepted),
                );
              }
            }
          }
          this.onStorageOptimization?.({
            type: 'progress',
            doneUnits: scopeIdx + 1,
            totalUnits: packScopes.length,
            stage: 'migrating',
          });
        }

        // 8) 创建 V2 索引与完成标记
        tmpDb.exec(`
          CREATE INDEX native_gap_seq ON ${NATIVE_TABLE}(kind,conv,accepted,msg_seq);
          CREATE INDEX protocol_sent_preview ON ${PROTOCOL_TABLE}(kind,conv,msg_seq) WHERE ${CONFIRMED_SENT_V2};
          CREATE INDEX protocol_gap_id ON ${PROTOCOL_TABLE}(msg_id);
          CREATE INDEX native_gap_accepted_id ON ${NATIVE_TABLE}(msg_id) WHERE accepted=1;
          CREATE INDEX msg_body_chunks_scope ON ${CHUNK_TABLE}(source,kind,conv,min_seq);
        `);
        tmpDb
          .prepare(`INSERT OR REPLACE INTO ${SCHEMA_META_TABLE}(key, value) VALUES (?, '1')`)
          .run(BACKFILL_DONE_KEY);
        tmpDb.exec('COMMIT');
      } catch (error) {
        try {
          tmpDb.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
        throw error;
      }

      const cp = tmpDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
        | { busy?: number }
        | undefined;
      if (Number(cp?.busy ?? 0) !== 0) {
        throw new Error('漫游缓存 V2 临时库检查点受阻');
      }
      const quick = tmpDb.prepare('PRAGMA quick_check(1)').get() as
        | Record<string, unknown>
        | undefined;
      if (String(Object.values(quick ?? {})[0] ?? '').toLowerCase() !== 'ok') {
        throw new Error('漫游缓存 V2 迁移产物完整性校验失败');
      }
      tmpDb.close();
      tmpDb = undefined;
      legacyDb.close();
      legacyDb = undefined;

      this.onStorageOptimization?.({
        type: 'progress',
        stage: 'swapping',
        stageLabel: '正在校验并安全替换旧库…',
      });

      const parentDir = dirname(this.dbPath);
      fsyncFileSync(tmpPath);
      renameSync(tmpPath, this.dbPath);
      try {
        unlinkSync(`${tmpPath}-wal`);
      } catch {
        /* ignore */
      }
      try {
        unlinkSync(`${tmpPath}-shm`);
      } catch {
        /* ignore */
      }
      fsyncDirSync(parentDir);

      // 切换后重开核验完整性与各表精确行数
      let verified: DatabaseSync | undefined;
      try {
        verified = new DatabaseSync(this.dbPath, { readOnly: true });
        verified.exec('PRAGMA busy_timeout = 1000; PRAGMA query_only = ON;');
        const recheck = verified.prepare('PRAGMA quick_check(1)').get() as
          | Record<string, unknown>
          | undefined;
        if (String(Object.values(recheck ?? {})[0] ?? '').toLowerCase() !== 'ok') {
          throw new Error('漫游缓存 V2 切换后完整性校验失败');
        }
        const countOf = (t: string) =>
          Number((verified!.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
        if (
          countOf(TABLE) !== expectedGap ||
          countOf(NATIVE_TABLE) !== expectedNative ||
          countOf(PROTOCOL_TABLE) !== expectedProto ||
          countOf(OBSERVATION_TABLE) !== expectedObs ||
          countOf(SENT_FILE_TABLE) !== expectedSentFile
        ) {
          throw new Error('漫游缓存 V2 迁移记录数核对不一致');
        }
      } catch (verifyError) {
        try {
          verified?.close();
        } catch {
          /* ignore */
        }
        removeSqliteFiles(this.dbPath);
        try {
          fsyncDirSync(parentDir);
        } catch {
          /* ignore */
        }
        throw verifyError;
      } finally {
        try {
          verified?.close();
        } catch {
          /* ignore */
        }
      }

      // 校验通过后先关闭 nt 可能仍持有的旧文件句柄（避免 Windows unlink 失败），再删除旧 V1 文件
      try {
        this.nt.closeDb(legacyPath);
      } catch {
        /* ignore */
      }
      removeSqliteFiles(legacyPath);
      try {
        fsyncDirSync(parentDir);
      } catch {
        /* ignore */
      }

      const afterBytes = sqliteSetBytes(this.dbPath);
      this.onStorageOptimization?.({
        type: 'complete',
        beforeBytes,
        afterBytes,
        reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
      });
    } catch (error) {
      try {
        tmpDb?.close();
      } catch {
        /* ignore */
      }
      try {
        legacyDb?.close();
      } catch {
        /* ignore */
      }
      removeSqliteFiles(tmpPath);
      const reason = storageErrorMessage(error);
      if (isStorageDeferrableError(error)) {
        this.onStorageOptimization?.({ type: 'deferred', reason, beforeBytes });
      } else {
        this.onStorageOptimization?.({ type: 'failed', reason });
      }
      throw error;
    }
  }

  private async createSchema(): Promise<void> {
    const tmpPath = `${this.dbPath}.tmp`;
    if (existsSync(tmpPath) || existsSync(`${tmpPath}-wal`) || existsSync(`${tmpPath}-shm`)) {
      removeSqliteFiles(tmpPath);
    }
    if (
      !existsSync(this.dbPath) &&
      this.legacyDbPath &&
      existsSync(this.legacyDbPath) &&
      sqliteSetBytes(this.legacyDbPath) > 0
    ) {
      this.migrateLegacyFileToV2(this.legacyDbPath);
      this.schemaReady = true;
      return;
    }
    const existedBefore = existsSync(this.dbPath) && sqliteSetBytes(this.dbPath) > 0;
    if (!existsSync(this.dbPath)) {
      mkdirSync(dirname(this.dbPath), { recursive: true });
      writeFileSync(this.dbPath, '');
    }
    if (!existedBefore) {
      try {
        await this.nt.executeSqlWrite(this.dbPath, 'PRAGMA auto_vacuum = INCREMENTAL', null);
      } catch {
        /* 仅优化新库初始页模式，失败时沿用后续兜底 */
      }
    }
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE TABLE IF NOT EXISTS ${TABLE} (
        kind TEXT NOT NULL,
        conv TEXT NOT NULL,
        msg_seq INTEGER NOT NULL,
        msg_id TEXT NOT NULL,
        sender_uid TEXT NOT NULL,
        sender_uin TEXT NOT NULL,
        send_time INTEGER NOT NULL,
        elements TEXT NOT NULL,
        decoration TEXT,
        fetched_at INTEGER NOT NULL,
        nt_seq_verified INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (kind, conv, msg_seq)
      )`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE TABLE IF NOT EXISTS ${NATIVE_TABLE} (
        kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
        msg_id TEXT NOT NULL, accepted INTEGER NOT NULL, payload TEXT NOT NULL,
        send_time INTEGER NOT NULL DEFAULT 0,
        has_recall INTEGER NOT NULL DEFAULT 0,
        nt_seq_verified INTEGER NOT NULL DEFAULT 0,
        sender_uid TEXT NOT NULL DEFAULT '',
        sender_uin TEXT NOT NULL DEFAULT '',
        msg_random TEXT NOT NULL DEFAULT '',
        chunk_id INTEGER,
        chunk_idx INTEGER,
        PRIMARY KEY(kind,conv,msg_seq,msg_id,accepted)
      )`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE INDEX IF NOT EXISTS native_gap_seq ON ${NATIVE_TABLE}(kind,conv,accepted,msg_seq)`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE TABLE IF NOT EXISTS ${PROTOCOL_TABLE}(
        kind TEXT NOT NULL, conv TEXT NOT NULL,
        msg_seq INTEGER NOT NULL, msg_id TEXT NOT NULL,
        nt_seq_verified INTEGER NOT NULL, payload TEXT NOT NULL,
        send_time INTEGER NOT NULL DEFAULT 0,
        local_sent INTEGER NOT NULL DEFAULT 0,
        has_recall INTEGER NOT NULL DEFAULT 0,
        sender_uid TEXT NOT NULL DEFAULT '',
        sender_uin TEXT NOT NULL DEFAULT '',
        msg_random TEXT NOT NULL DEFAULT '',
        client_seq TEXT,
        chunk_id INTEGER,
        chunk_idx INTEGER,
        PRIMARY KEY(kind,conv,msg_seq,msg_id)
      )`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE TABLE IF NOT EXISTS ${OBSERVATION_TABLE}(
        kind TEXT NOT NULL, conv TEXT NOT NULL,
        msg_seq INTEGER NOT NULL, raw_hash TEXT NOT NULL,
        reason TEXT NOT NULL, protocol_raw TEXT NOT NULL,
        raw_zstd BLOB,
        PRIMARY KEY(kind,conv,msg_seq,raw_hash)
      )`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE TABLE IF NOT EXISTS ${SENT_FILE_TABLE}(kind TEXT NOT NULL,conv TEXT NOT NULL,
       file_token TEXT NOT NULL,sender_uid TEXT NOT NULL,sent_at INTEGER NOT NULL,
       PRIMARY KEY(kind,conv,file_token))`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE TABLE IF NOT EXISTS ${CHUNK_TABLE}(
        id INTEGER PRIMARY KEY,
        source INTEGER NOT NULL,
        kind TEXT NOT NULL,
        conv TEXT NOT NULL,
        min_seq INTEGER NOT NULL,
        max_seq INTEGER NOT NULL,
        row_count INTEGER NOT NULL,
        zstd_blob BLOB NOT NULL
      )`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE INDEX IF NOT EXISTS msg_body_chunks_scope ON ${CHUNK_TABLE}(source,kind,conv,min_seq)`,
      null,
    );
    await this.nt.executeSqlWrite(
      this.dbPath,
      `CREATE TABLE IF NOT EXISTS ${SCHEMA_META_TABLE}(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) WITHOUT ROWID`,
      null,
    );

    await this.ensureColumns(TABLE, [['nt_seq_verified', 'INTEGER NOT NULL DEFAULT 0']]);
    const protoAdded = await this.ensureColumns(PROTOCOL_TABLE, [
      ['send_time', 'INTEGER NOT NULL DEFAULT 0'],
      ['local_sent', 'INTEGER NOT NULL DEFAULT 0'],
      ['has_recall', 'INTEGER NOT NULL DEFAULT 0'],
      ['sender_uid', "TEXT NOT NULL DEFAULT ''"],
      ['sender_uin', "TEXT NOT NULL DEFAULT ''"],
      ['msg_random', "TEXT NOT NULL DEFAULT ''"],
      ['client_seq', 'TEXT'],
      ['chunk_id', 'INTEGER'],
      ['chunk_idx', 'INTEGER'],
    ]);
    const nativeAdded = await this.ensureColumns(NATIVE_TABLE, [
      ['send_time', 'INTEGER NOT NULL DEFAULT 0'],
      ['has_recall', 'INTEGER NOT NULL DEFAULT 0'],
      ['nt_seq_verified', 'INTEGER NOT NULL DEFAULT 0'],
      ['sender_uid', "TEXT NOT NULL DEFAULT ''"],
      ['sender_uin', "TEXT NOT NULL DEFAULT ''"],
      ['msg_random', "TEXT NOT NULL DEFAULT ''"],
      ['chunk_id', 'INTEGER'],
      ['chunk_idx', 'INTEGER'],
    ]);
    const obsAdded = await this.ensureColumns(OBSERVATION_TABLE, [['raw_zstd', 'BLOB']]);

    const metaDoneRow = await this.nt.executeSql(
      this.dbPath,
      `SELECT value FROM ${SCHEMA_META_TABLE} WHERE key=?`,
      [BACKFILL_DONE_KEY],
    );
    const backfillAlreadyDone = String(metaDoneRow[0]?.[0] ?? '') === '1';

    const hasProtoInline =
      !backfillAlreadyDone || protoAdded.length > 0
        ? (
            await this.nt.executeSql(
              this.dbPath,
              `SELECT 1 FROM ${PROTOCOL_TABLE} WHERE payload <> '' LIMIT 1`,
              null,
            )
          ).length > 0
        : false;
    const hasNativeInline =
      !backfillAlreadyDone || nativeAdded.length > 0
        ? (
            await this.nt.executeSql(
              this.dbPath,
              `SELECT 1 FROM ${NATIVE_TABLE} WHERE payload <> '' LIMIT 1`,
              null,
            )
          ).length > 0
        : false;
    const idxSql = await this.nt.executeSql(
      this.dbPath,
      "SELECT sql FROM sqlite_master WHERE type='index' AND name='protocol_sent_preview'",
      null,
    );
    const hasLegacySentIndex =
      idxSql.length > 0 && String(idxSql[0]?.[0] ?? '').includes('json_extract');

    const hasLegacyMigrationWork =
      existedBefore &&
      (hasProtoInline || hasNativeInline || hasLegacySentIndex || obsAdded.length > 0);
    const beforeBytes = hasLegacyMigrationWork ? sqliteSetBytes(this.dbPath) : undefined;
    let migratedAny = false;
    if (hasLegacyMigrationWork) {
      this.onStorageOptimization?.({
        type: 'start',
        beforeBytes,
        stage: 'migrating',
        stageLabel: '正在压缩漫游消息缓存…',
      });
    }

    try {
      await (hasLegacyMigrationWork
        ? withSyncFullAsync(
            (sql) => this.nt.executeSqlWrite(this.dbPath, sql, null),
            async () => {
              // 以显式完成标记判定是否需要回填，避免 ALTER TABLE 与 UPDATE 之间中断漏掉 sendTime=0 的行。
              if (hasProtoInline) {
                await this.nt.executeSqlWrite(
                  this.dbPath,
                  `UPDATE ${PROTOCOL_TABLE}
                   SET send_time = COALESCE(CAST(json_extract(payload,'$.sendTime') AS INTEGER), 0),
                       local_sent = CASE WHEN json_extract(payload,'$.localSent')=1 THEN 1 ELSE 0 END,
                       has_recall = CASE WHEN json_type(payload,'$.recall')='object' THEN 1 ELSE 0 END,
                       sender_uid = COALESCE(CAST(json_extract(payload,'$.senderUid') AS TEXT), ''),
                       sender_uin = COALESCE(CAST(json_extract(payload,'$.senderUin') AS TEXT), ''),
                       msg_random = COALESCE(CAST(json_extract(payload,'$.msgRandom') AS TEXT), ''),
                       client_seq = CAST(json_extract(payload,'$.clientSeq') AS TEXT)
                   WHERE payload <> ''`,
                  null,
                );
                migratedAny = true;
              }
              if (hasNativeInline) {
                await this.nt.executeSqlWrite(
                  this.dbPath,
                  `UPDATE ${NATIVE_TABLE}
                   SET send_time = COALESCE(CAST(json_extract(payload,'$.sendTime') AS INTEGER), 0),
                       has_recall = CASE WHEN json_type(payload,'$.recall')='object' THEN 1 ELSE 0 END,
                       nt_seq_verified = CASE WHEN json_extract(payload,'$.ntSeqVerified')=1 THEN 1 ELSE 0 END,
                       sender_uid = COALESCE(CAST(json_extract(payload,'$.senderUid') AS TEXT), ''),
                       sender_uin = COALESCE(CAST(json_extract(payload,'$.senderUin') AS TEXT), ''),
                       msg_random = COALESCE(CAST(json_extract(payload,'$.msgRandom') AS TEXT), '')
                   WHERE payload <> ''`,
                  null,
                );
                migratedAny = true;
              }
              if (hasLegacySentIndex) {
                await this.nt.executeSqlWrite(
                  this.dbPath,
                  'DROP INDEX IF EXISTS protocol_sent_preview',
                  null,
                );
                migratedAny = true;
              }
            },
          )
        : Promise.resolve());

      await this.nt.executeSqlWrite(
        this.dbPath,
        `CREATE INDEX IF NOT EXISTS protocol_sent_preview ON ${PROTOCOL_TABLE}(kind,conv,msg_seq)
         WHERE ${CONFIRMED_SENT_V2}`,
        null,
      );
      await this.nt.executeSqlWrite(
        this.dbPath,
        `CREATE INDEX IF NOT EXISTS protocol_gap_id ON ${PROTOCOL_TABLE}(msg_id)`,
        null,
      );
      await this.nt.executeSqlWrite(
        this.dbPath,
        `CREATE INDEX IF NOT EXISTS native_gap_accepted_id ON ${NATIVE_TABLE}(msg_id) WHERE accepted=1`,
        null,
      );
      if (!backfillAlreadyDone) {
        await this.nt.executeSqlWrite(
          this.dbPath,
          `INSERT OR REPLACE INTO ${SCHEMA_META_TABLE}(key, value) VALUES (?, '1')`,
          [BACKFILL_DONE_KEY],
        );
      }

      // 存量库打包：把已有 ≥ 64 行的会话分块压成 zstd。
      if (migratedAny || obsAdded.length > 0) {
        let packFailure: { deferrable: boolean; reason: string } | undefined;
        try {
          await withSyncFullAsync(
            (sql) => this.nt.executeSqlWrite(this.dbPath, sql, null),
            async () => {
              const workItems: Array<{
                table: typeof PROTOCOL_TABLE | typeof NATIVE_TABLE;
                sourceCode: number;
                kind: string;
                conv: string;
              }> = [];
              for (const [table, sourceCode] of [
                [PROTOCOL_TABLE, SOURCE_PROTOCOL],
                [NATIVE_TABLE, SOURCE_NATIVE],
              ] as const) {
                const scopes = await this.nt.executeSql(
                  this.dbPath,
                  `SELECT kind, conv FROM ${table}
                   WHERE chunk_id IS NULL AND payload <> ''
                   GROUP BY kind, conv
                   HAVING COUNT(*) >= ${CHUNK_SIZE}`,
                  null,
                );
                for (const [kind, conv] of scopes) {
                  workItems.push({ table, sourceCode, kind: String(kind), conv: String(conv) });
                }
              }
              for (let i = 0; i < workItems.length; i++) {
                const item = workItems[i]!;
                await this.packTableScope(
                  item.table,
                  item.sourceCode,
                  item.kind,
                  item.conv,
                  CHUNK_SIZE,
                );
                if (hasLegacyMigrationWork) {
                  this.onStorageOptimization?.({
                    type: 'progress',
                    doneUnits: i + 1,
                    totalUnits: workItems.length,
                    stage: 'migrating',
                  });
                }
              }
            },
          );
        } catch (error) {
          packFailure = {
            deferrable: isStorageDeferrableError(error),
            reason: storageErrorMessage(error),
          };
          /* 迁移打包遇磁盘满、写锁或异常时保持双读可用，下次打开续迁 */
        }
        if (hasLegacyMigrationWork) {
          if (packFailure) {
            this.onStorageOptimization?.(
              packFailure.deferrable
                ? { type: 'deferred', reason: packFailure.reason, beforeBytes }
                : { type: 'failed', reason: packFailure.reason },
            );
          } else {
            this.onStorageOptimization?.({
              type: 'progress',
              stage: 'reclaiming',
              stageLabel: '正在回收死页…',
            });
          }
        }
        if (!packFailure) {
          await this.reclaimDiskSpace(true);
          if (hasLegacyMigrationWork) {
            const afterBytes = sqliteSetBytes(this.dbPath);
            this.onStorageOptimization?.({
              type: 'complete',
              beforeBytes,
              afterBytes,
              reclaimedBytes:
                beforeBytes !== undefined ? Math.max(0, beforeBytes - afterBytes) : undefined,
            });
          }
        }
      } else {
        await this.reclaimDiskSpace(false, existedBefore);
      }
    } catch (error) {
      if (hasLegacyMigrationWork) {
        const reason = storageErrorMessage(error);
        if (isStorageDeferrableError(error)) {
          this.onStorageOptimization?.({ type: 'deferred', reason, beforeBytes });
        } else {
          this.onStorageOptimization?.({ type: 'failed', reason });
        }
      }
      throw error;
    }
    // 兼容历史索引检测语句
    void CONFIRMED_SENT_LEGACY;
    this.schemaReady = true;
  }
}
