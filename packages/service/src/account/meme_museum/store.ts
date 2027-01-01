/**
 * 表情包博物馆独立派生 SQLite 增量索引库（参照 `group_invitation_store.ts` 与 `annual_report/cache.ts` 范式）。
 *
 * 按 `(schemaVersion, uin, configId, msgDbPath 文件身份)` 落盘到
 * `<cacheRoot>/meme-museum/<sha256>.sqlite`（测试或无缓存根时用 `:memory:`），
 * 严格与 `nt_msg.db` 物理隔离，绝不写入 `nt_msg.db`，兼容静态备份与活库。
 *
 * 核心能力：
 * - 幂等增量入库（按 `(meme_key, msg_uid)` 去重，支持随时暂停/断点续扫/增量更新）；
 * - 普通图片首次出现先以 `is_explicit = 0, msg_count = 1` 轻登记，跨消息复用到 `>= 2` 自动晋升入馆，
 *   所有对外查询严格过滤 `is_explicit = 1 OR msg_count >= 2`（自动滤除单次生活照/截图）；
 * - 追踪首发起源（时间/人/群/消息定位）、跨群扩散链、使用人数与双榜（头号供货商 / 头号偷图二传）。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { buildArchiveCode } from './extractor';
import type {
  ExtractedMemeOccurrence,
  MemeFilterCategory,
  MemeItemDetail,
  MemeItemSummary,
  MemeKind,
  MemeLeaderboardsResult,
  MemeMuseumStats,
  MemeRankEntry,
  MemeScanCursorState,
  MemeSortBy,
  MemeSpreadNode,
  MemeSubtype,
  MemeTopSender,
} from './types';

const requireFromHere = createRequire(import.meta.url);

export const MEME_MUSEUM_SCHEMA_VERSION = 1;

export interface MemeMuseumStoreIdentity {
  uin: string;
  configId?: string;
  msgDbPath: string;
  cacheRoot?: string | null;
}

export interface MemeMuseumNameResolver {
  senderName(uid: string, uin: string): string;
  convName(convType: 'group' | 'c2c', convId: string): string;
}

const DEFAULT_RESOLVER: MemeMuseumNameResolver = {
  senderName: (uid, uin) => uin || uid || '未知群友',
  convName: (convType, convId) => (convType === 'group' ? `群 ${convId}` : convId || '私聊'),
};

function fileIdentity(filePath?: string): [string, number, number] | [string, null] | null {
  if (!filePath) return null;
  try {
    const stat = statSync(filePath);
    // 仅绑定 path + dev + ino，不绑 mtime/size，保证活库在收新消息时继续复用同一索引库做增量续扫。
    return [filePath, stat.dev, stat.ino];
  } catch {
    return [filePath, null];
  }
}

export function resolveMemeMuseumStorePath(identity: MemeMuseumStoreIdentity): string {
  if (!identity.cacheRoot) return ':memory:';
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        `meme-museum-v${MEME_MUSEUM_SCHEMA_VERSION}`,
        identity.uin,
        identity.configId ?? '',
        fileIdentity(identity.msgDbPath),
      ]),
    )
    .digest('hex');
  return join(identity.cacheRoot, 'meme-museum', `${digest}.sqlite`);
}

function canonicalSenderKey(uid: string, uin: string): string {
  const cleanUid = uid.trim();
  if (cleanUid && !/^\d+$/.test(cleanUid)) return cleanUid;
  const cleanUin = uin.trim();
  if (cleanUin && cleanUin !== '0') return `uin:${cleanUin}`;
  return cleanUid ? `uid:${cleanUid}` : '';
}

function isEarlierPosition(aTime: number, aSeq: string, bTime: number, bSeq: string): boolean {
  if (aTime !== bTime) return aTime < bTime;
  if (!aSeq || !bSeq) return false;
  try {
    return BigInt(aSeq) < BigInt(bSeq);
  } catch {
    return aSeq.localeCompare(bSeq) < 0;
  }
}

function rowToSummary(
  row: Record<string, unknown>,
  resolver: MemeMuseumNameResolver = DEFAULT_RESOLVER,
): MemeItemSummary {
  const memeKey = String(row.meme_key);
  const firstTime = Number(row.first_time ?? 0);
  const firstConvType = String(row.first_conv_type) === 'c2c' ? 'c2c' : 'group';
  const firstConvId = String(row.first_conv_id ?? '');
  const firstSenderUid = String(row.first_sender_uid ?? '');
  const firstSenderUin = String(row.first_sender_uin ?? '');
  return {
    memeKey,
    archiveCode: buildArchiveCode(memeKey, firstTime),
    kind: String(row.kind) as MemeKind,
    subtype: String(row.subtype) as MemeSubtype,
    isExplicit: Number(row.is_explicit) === 1,
    md5: String(row.md5 ?? ''),
    fileName: String(row.file_name ?? ''),
    fileToken: String(row.file_token ?? ''),
    originalUrl: String(row.original_url ?? ''),
    packId: Number(row.pack_id ?? 0),
    marketHash: String(row.market_hash ?? ''),
    faceId: Number(row.face_id ?? 0),
    label: String(row.label ?? ''),
    width: Number(row.width ?? 0),
    height: Number(row.height ?? 0),
    isAnimated: Number(row.is_animated) === 1,
    picSubType: Number(row.pic_sub_type ?? 0),
    msgCount: Number(row.msg_count ?? 0),
    uniqueSenders: Number(row.unique_senders ?? 0),
    spreadConvCount: Number(row.spread_conv_count ?? 0),
    spreadGroupCount: Number(row.spread_group_count ?? 0),
    firstTime,
    firstConvType,
    firstConvId,
    firstConvName: resolver.convName(firstConvType, firstConvId),
    firstSenderUid,
    firstSenderUin,
    firstSenderName: resolver.senderName(firstSenderUid, firstSenderUin),
    firstMsgId: String(row.first_msg_id ?? ''),
    firstMsgSeq: String(row.first_msg_seq ?? ''),
    lastTime: Number(row.last_time ?? 0),
    lastFileName: String(row.last_file_name ?? ''),
    lastFileToken: String(row.last_file_token ?? ''),
    lastOriginalUrl: String(row.last_original_url ?? ''),
    lastSendTimeMs: Number(row.last_send_time_ms ?? 0),
  };
}

export interface MemeStoreListOptions {
  filter?: MemeFilterCategory;
  sort?: MemeSortBy;
  search?: string;
  /** 由服务层解析出的匹配关键词的群号或用户 uid/uin，便于按昵称/群名检索。 */
  matchedConvIds?: readonly string[];
  matchedSenderIds?: readonly string[];
  limit?: number;
  offset?: number;
  resolver?: MemeMuseumNameResolver;
}

export class MemeMuseumStore {
  private readonly db: DatabaseSync;
  private closed = false;

  private readonly getScanStateStmt: StatementSync;
  private readonly upsertScanStateStmt: StatementSync;
  private readonly insertMsgDedupStmt: StatementSync;
  private readonly getItemRawStmt: StatementSync;
  private readonly insertItemStmt: StatementSync;
  private readonly updateItemStmt: StatementSync;
  private readonly getSpreadNodeStmt: StatementSync;
  private readonly insertSpreadNodeStmt: StatementSync;
  private readonly updateSpreadNodeStmt: StatementSync;
  private readonly getSenderStatStmt: StatementSync;
  private readonly insertSenderStatStmt: StatementSync;
  private readonly updateSenderStatStmt: StatementSync;
  private readonly getStatsStmt: StatementSync;
  private readonly listSpreadNodesStmt: StatementSync;
  private readonly listTopSendersStmt: StatementSync;

  constructor(readonly dbPath: string) {
    const { DatabaseSync: SqliteDatabase } = requireFromHere(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new SqliteDatabase(dbPath);
    this.db.exec(`
      PRAGMA busy_timeout=250;
      PRAGMA auto_vacuum=INCREMENTAL;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA journal_size_limit=4194304;

      CREATE TABLE IF NOT EXISTS scan_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        group_cursor_rowid TEXT,
        group_complete INTEGER NOT NULL DEFAULT 0,
        c2c_cursor_rowid TEXT,
        c2c_complete INTEGER NOT NULL DEFAULT 0,
        scanned_batches INTEGER NOT NULL DEFAULT 0,
        scanned_messages INTEGER NOT NULL DEFAULT 0,
        matched_events INTEGER NOT NULL DEFAULT 0,
        last_send_time INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS meme_items (
        meme_key TEXT PRIMARY KEY,
        archive_code TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        subtype TEXT NOT NULL,
        is_explicit INTEGER NOT NULL DEFAULT 0,
        md5 TEXT NOT NULL DEFAULT '',
        file_name TEXT NOT NULL DEFAULT '',
        file_token TEXT NOT NULL DEFAULT '',
        original_url TEXT NOT NULL DEFAULT '',
        pack_id INTEGER NOT NULL DEFAULT 0,
        market_hash TEXT NOT NULL DEFAULT '',
        face_id INTEGER NOT NULL DEFAULT 0,
        label TEXT NOT NULL DEFAULT '',
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        is_animated INTEGER NOT NULL DEFAULT 0,
        pic_sub_type INTEGER NOT NULL DEFAULT 0,
        msg_count INTEGER NOT NULL DEFAULT 0,
        unique_senders INTEGER NOT NULL DEFAULT 0,
        spread_conv_count INTEGER NOT NULL DEFAULT 0,
        spread_group_count INTEGER NOT NULL DEFAULT 0,
        first_time INTEGER NOT NULL,
        first_conv_type TEXT NOT NULL,
        first_conv_id TEXT NOT NULL,
        first_sender_key TEXT NOT NULL DEFAULT '',
        first_sender_uid TEXT NOT NULL DEFAULT '',
        first_sender_uin TEXT NOT NULL DEFAULT '',
        first_msg_id TEXT NOT NULL DEFAULT '',
        first_msg_seq TEXT NOT NULL DEFAULT '',
        last_time INTEGER NOT NULL,
        last_file_name TEXT NOT NULL DEFAULT '',
        last_file_token TEXT NOT NULL DEFAULT '',
        last_original_url TEXT NOT NULL DEFAULT '',
        last_send_time_ms INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS idx_meme_items_hot
        ON meme_items(msg_count DESC, spread_conv_count DESC, first_time ASC);
      CREATE INDEX IF NOT EXISTS idx_meme_items_earliest
        ON meme_items(first_time ASC, msg_count DESC);
      CREATE INDEX IF NOT EXISTS idx_meme_items_spread
        ON meme_items(spread_conv_count DESC, spread_group_count DESC, msg_count DESC);
      CREATE INDEX IF NOT EXISTS idx_meme_items_first_sender
        ON meme_items(first_sender_key) WHERE first_sender_key <> '';

      CREATE TABLE IF NOT EXISTS meme_messages (
        meme_key TEXT NOT NULL,
        msg_uid TEXT NOT NULL,
        PRIMARY KEY (meme_key, msg_uid)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS meme_spread_nodes (
        meme_key TEXT NOT NULL,
        conv_type TEXT NOT NULL,
        conv_id TEXT NOT NULL,
        first_time INTEGER NOT NULL,
        sender_key TEXT NOT NULL DEFAULT '',
        sender_uid TEXT NOT NULL DEFAULT '',
        sender_uin TEXT NOT NULL DEFAULT '',
        msg_id TEXT NOT NULL DEFAULT '',
        msg_seq TEXT NOT NULL DEFAULT '',
        use_count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (meme_key, conv_type, conv_id)
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS idx_meme_spread_timeline
        ON meme_spread_nodes(meme_key, first_time ASC);
      CREATE INDEX IF NOT EXISTS idx_meme_spread_sender
        ON meme_spread_nodes(sender_key) WHERE sender_key <> '';

      CREATE TABLE IF NOT EXISTS meme_sender_stats (
        meme_key TEXT NOT NULL,
        sender_key TEXT NOT NULL,
        sender_uid TEXT NOT NULL DEFAULT '',
        sender_uin TEXT NOT NULL DEFAULT '',
        use_count INTEGER NOT NULL DEFAULT 1,
        first_time INTEGER NOT NULL,
        last_time INTEGER NOT NULL,
        PRIMARY KEY (meme_key, sender_key)
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS idx_meme_sender_stats_sender
        ON meme_sender_stats(sender_key, use_count DESC);
    `);

    this.getScanStateStmt = this.db.prepare('SELECT * FROM scan_state WHERE id = 1');
    this.upsertScanStateStmt = this.db.prepare(`
      INSERT INTO scan_state (
        id, group_cursor_rowid, group_complete, c2c_cursor_rowid, c2c_complete,
        scanned_batches, scanned_messages, matched_events, last_send_time, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        group_cursor_rowid = excluded.group_cursor_rowid,
        group_complete = excluded.group_complete,
        c2c_cursor_rowid = excluded.c2c_cursor_rowid,
        c2c_complete = excluded.c2c_complete,
        scanned_batches = excluded.scanned_batches,
        scanned_messages = excluded.scanned_messages,
        matched_events = excluded.matched_events,
        last_send_time = excluded.last_send_time,
        updated_at = excluded.updated_at
    `);
    this.insertMsgDedupStmt = this.db.prepare(
      'INSERT OR IGNORE INTO meme_messages (meme_key, msg_uid) VALUES (?, ?)',
    );
    this.getItemRawStmt = this.db.prepare('SELECT * FROM meme_items WHERE meme_key = ?');
    this.insertItemStmt = this.db.prepare(`
      INSERT INTO meme_items (
        meme_key, archive_code, kind, subtype, is_explicit, md5, file_name, file_token, original_url,
        pack_id, market_hash, face_id, label, width, height, is_animated, pic_sub_type,
        msg_count, unique_senders, spread_conv_count, spread_group_count,
        first_time, first_conv_type, first_conv_id, first_sender_key, first_sender_uid,
        first_sender_uin, first_msg_id, first_msg_seq,
        last_time, last_file_name, last_file_token, last_original_url, last_send_time_ms
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    this.updateItemStmt = this.db.prepare(`
      UPDATE meme_items SET
        archive_code = ?,
        subtype = ?,
        is_explicit = ?,
        md5 = ?,
        file_name = ?,
        file_token = ?,
        original_url = ?,
        label = ?,
        width = ?,
        height = ?,
        is_animated = ?,
        pic_sub_type = ?,
        msg_count = ?,
        unique_senders = ?,
        spread_conv_count = ?,
        spread_group_count = ?,
        first_time = ?,
        first_conv_type = ?,
        first_conv_id = ?,
        first_sender_key = ?,
        first_sender_uid = ?,
        first_sender_uin = ?,
        first_msg_id = ?,
        first_msg_seq = ?,
        last_time = ?,
        last_file_name = ?,
        last_file_token = ?,
        last_original_url = ?,
        last_send_time_ms = ?
      WHERE meme_key = ?
    `);
    this.getSpreadNodeStmt = this.db.prepare(
      'SELECT * FROM meme_spread_nodes WHERE meme_key = ? AND conv_type = ? AND conv_id = ?',
    );
    this.insertSpreadNodeStmt = this.db.prepare(`
      INSERT INTO meme_spread_nodes (
        meme_key, conv_type, conv_id, first_time, sender_key, sender_uid, sender_uin,
        msg_id, msg_seq, use_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `);
    this.updateSpreadNodeStmt = this.db.prepare(`
      UPDATE meme_spread_nodes SET
        first_time = ?,
        sender_key = ?,
        sender_uid = ?,
        sender_uin = ?,
        msg_id = ?,
        msg_seq = ?,
        use_count = ?
      WHERE meme_key = ? AND conv_type = ? AND conv_id = ?
    `);
    this.getSenderStatStmt = this.db.prepare(
      'SELECT * FROM meme_sender_stats WHERE meme_key = ? AND sender_key = ?',
    );
    this.insertSenderStatStmt = this.db.prepare(`
      INSERT INTO meme_sender_stats (
        meme_key, sender_key, sender_uid, sender_uin, use_count, first_time, last_time
      ) VALUES (?, ?, ?, ?, 1, ?, ?)
    `);
    this.updateSenderStatStmt = this.db.prepare(`
      UPDATE meme_sender_stats SET
        sender_uid = ?,
        sender_uin = ?,
        use_count = ?,
        first_time = ?,
        last_time = ?
      WHERE meme_key = ? AND sender_key = ?
    `);
    this.getStatsStmt = this.db.prepare(`
      SELECT
        SUM(CASE WHEN is_explicit = 1 OR msg_count >= 2 THEN 1 ELSE 0 END) AS qualified_count,
        SUM(CASE WHEN is_explicit = 1 THEN 1 ELSE 0 END) AS explicit_count,
        SUM(CASE WHEN is_explicit = 0 AND msg_count >= 2 THEN 1 ELSE 0 END) AS reused_meme_count,
        SUM(CASE WHEN kind = 'mface' THEN 1 ELSE 0 END) AS market_face_count,
        SUM(CASE WHEN kind = 'superface' THEN 1 ELSE 0 END) AS super_emoji_count,
        SUM(CASE WHEN (is_explicit = 1 OR msg_count >= 2) AND spread_conv_count >= 2 THEN 1 ELSE 0 END) AS cross_group_meme_count,
        SUM(CASE WHEN is_explicit = 1 OR msg_count >= 2 THEN msg_count ELSE 0 END) AS total_meme_uses,
        SUM(CASE WHEN is_explicit = 0 AND msg_count < 2 THEN 1 ELSE 0 END) AS filtered_single_photo_count
      FROM meme_items
    `);
    this.listSpreadNodesStmt = this.db.prepare(`
      SELECT * FROM meme_spread_nodes
      WHERE meme_key = ?
      ORDER BY first_time ASC, CAST(msg_seq AS INTEGER) ASC, conv_type ASC, conv_id ASC
    `);
    this.listTopSendersStmt = this.db.prepare(`
      SELECT * FROM meme_sender_stats
      WHERE meme_key = ?
      ORDER BY use_count DESC, first_time ASC
      LIMIT ?
    `);
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error('表情包博物馆索引库已关闭');
  }

  getScanState(): MemeScanCursorState {
    this.ensureOpen();
    const row = this.getScanStateStmt.get() as Record<string, unknown> | undefined;
    if (!row) {
      return {
        groupComplete: false,
        c2cComplete: false,
        scannedBatches: 0,
        scannedMessages: 0,
        matchedEvents: 0,
        lastSendTime: 0,
        updatedAt: 0,
      };
    }
    return {
      ...(row.group_cursor_rowid ? { groupCursorRowId: String(row.group_cursor_rowid) } : {}),
      groupComplete: Number(row.group_complete) === 1,
      ...(row.c2c_cursor_rowid ? { c2cCursorRowId: String(row.c2c_cursor_rowid) } : {}),
      c2cComplete: Number(row.c2c_complete) === 1,
      scannedBatches: Number(row.scanned_batches ?? 0),
      scannedMessages: Number(row.scanned_messages ?? 0),
      matchedEvents: Number(row.matched_events ?? 0),
      lastSendTime: Number(row.last_send_time ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  private writeScanStateInTx(patch: Partial<MemeScanCursorState>): MemeScanCursorState {
    const prev = this.getScanState();
    const next: MemeScanCursorState = {
      ...prev,
      ...patch,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.upsertScanStateStmt.run(
      next.groupCursorRowId ?? null,
      next.groupComplete ? 1 : 0,
      next.c2cCursorRowId ?? null,
      next.c2cComplete ? 1 : 0,
      next.scannedBatches,
      next.scannedMessages,
      next.matchedEvents,
      next.lastSendTime,
      next.updatedAt,
    );
    return next;
  }

  saveScanState(patch: Partial<MemeScanCursorState>): MemeScanCursorState {
    this.ensureOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const next = this.writeScanStateInTx(patch);
      this.db.exec('COMMIT');
      return next;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * 原子写入一批提取到的表情/梗图命中并同步推进断点游标。
   * 返回实际新增的去重消息命中数。
   */
  applyBatch(
    occurrences: readonly ExtractedMemeOccurrence[],
    cursorPatch?: Partial<MemeScanCursorState>,
  ): { applied: number; state: MemeScanCursorState } {
    this.ensureOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let applied = 0;
      for (const occ of occurrences) {
        if (!occ.memeKey || !(occ.sendTime > 0)) continue;
        const msgUid = `${occ.convType}:${occ.convId}:${occ.msgId}`;
        const dedup = this.insertMsgDedupStmt.run(occ.memeKey, msgUid);
        if (Number(dedup.changes ?? 0) === 0) continue;
        applied += 1;

        const senderKey = canonicalSenderKey(occ.senderUid, occ.senderUin);
        const sendTimeMs = occ.sendTime * 1000;

        // 1. 维护跨群扩散节点（每群/会话保留最早传入节点）
        const existingNode = this.getSpreadNodeStmt.get(occ.memeKey, occ.convType, occ.convId) as
          | Record<string, unknown>
          | undefined;
        let spreadConvDelta = 0;
        let spreadGroupDelta = 0;
        if (!existingNode) {
          this.insertSpreadNodeStmt.run(
            occ.memeKey,
            occ.convType,
            occ.convId,
            occ.sendTime,
            senderKey,
            occ.senderUid,
            occ.senderUin,
            occ.msgId,
            occ.msgSeq,
          );
          spreadConvDelta = 1;
          spreadGroupDelta = occ.convType === 'group' ? 1 : 0;
        } else {
          const prevTime = Number(existingNode.first_time ?? 0);
          const prevSeq = String(existingNode.msg_seq ?? '');
          const isEarlier = isEarlierPosition(occ.sendTime, occ.msgSeq, prevTime, prevSeq);
          this.updateSpreadNodeStmt.run(
            isEarlier ? occ.sendTime : prevTime,
            isEarlier ? senderKey : String(existingNode.sender_key ?? ''),
            isEarlier ? occ.senderUid : String(existingNode.sender_uid ?? ''),
            isEarlier ? occ.senderUin : String(existingNode.sender_uin ?? ''),
            isEarlier ? occ.msgId : String(existingNode.msg_id ?? ''),
            isEarlier ? occ.msgSeq : prevSeq,
            Number(existingNode.use_count ?? 0) + 1,
            occ.memeKey,
            occ.convType,
            occ.convId,
          );
        }

        // 2. 维护每图每发送者计数
        let uniqueSenderDelta = 0;
        if (senderKey) {
          const existingSender = this.getSenderStatStmt.get(occ.memeKey, senderKey) as
            | Record<string, unknown>
            | undefined;
          if (!existingSender) {
            this.insertSenderStatStmt.run(
              occ.memeKey,
              senderKey,
              occ.senderUid,
              occ.senderUin,
              occ.sendTime,
              occ.sendTime,
            );
            uniqueSenderDelta = 1;
          } else {
            const prevFirst = Number(existingSender.first_time ?? occ.sendTime);
            const prevLast = Number(existingSender.last_time ?? occ.sendTime);
            this.updateSenderStatStmt.run(
              String(existingSender.sender_uid ?? '') || occ.senderUid,
              String(existingSender.sender_uin ?? '') || occ.senderUin,
              Number(existingSender.use_count ?? 0) + 1,
              Math.min(prevFirst, occ.sendTime),
              Math.max(prevLast, occ.sendTime),
              occ.memeKey,
              senderKey,
            );
          }
        }

        // 3. 维护藏品主表
        const existingItem = this.getItemRawStmt.get(occ.memeKey) as
          | Record<string, unknown>
          | undefined;
        if (!existingItem) {
          this.insertItemStmt.run(
            occ.memeKey,
            buildArchiveCode(occ.memeKey, occ.sendTime),
            occ.kind,
            occ.subtype,
            occ.isExplicit ? 1 : 0,
            occ.md5,
            occ.fileName,
            occ.fileToken,
            occ.originalUrl,
            occ.packId,
            occ.marketHash,
            occ.faceId,
            occ.label,
            occ.width,
            occ.height,
            occ.isAnimated ? 1 : 0,
            occ.picSubType,
            1,
            uniqueSenderDelta,
            spreadConvDelta,
            spreadGroupDelta,
            occ.sendTime,
            occ.convType,
            occ.convId,
            senderKey,
            occ.senderUid,
            occ.senderUin,
            occ.msgId,
            occ.msgSeq,
            occ.sendTime,
            occ.fileName,
            occ.fileToken,
            occ.originalUrl,
            sendTimeMs,
          );
        } else {
          const prevExplicit = Number(existingItem.is_explicit) === 1;
          const nextExplicit = prevExplicit || occ.isExplicit;
          const prevSubtype = String(existingItem.subtype) as MemeSubtype;
          const nextSubtype =
            prevSubtype === 'normal_pic' && occ.isExplicit ? occ.subtype : prevSubtype;
          const prevFirstTime = Number(existingItem.first_time ?? occ.sendTime);
          const prevFirstSeq = String(existingItem.first_msg_seq ?? '');
          const isEarlier = isEarlierPosition(
            occ.sendTime,
            occ.msgSeq,
            prevFirstTime,
            prevFirstSeq,
          );
          const prevLastTime = Number(existingItem.last_time ?? 0);
          const isNewer = occ.sendTime >= prevLastTime;

          const nextPicSubType =
            Number(existingItem.pic_sub_type ?? 0) === 1 || occ.picSubType === 1
              ? 1
              : occ.picSubType || Number(existingItem.pic_sub_type ?? 0);

          const nextFirstTime = isEarlier ? occ.sendTime : prevFirstTime;
          this.updateItemStmt.run(
            buildArchiveCode(occ.memeKey, nextFirstTime),
            nextSubtype,
            nextExplicit ? 1 : 0,
            String(existingItem.md5 ?? '') || occ.md5,
            String(existingItem.file_name ?? '') || occ.fileName,
            String(existingItem.file_token ?? '') || occ.fileToken,
            String(existingItem.original_url ?? '') || occ.originalUrl,
            String(existingItem.label ?? '') || occ.label,
            Number(existingItem.width ?? 0) || occ.width,
            Number(existingItem.height ?? 0) || occ.height,
            Number(existingItem.is_animated) === 1 || occ.isAnimated ? 1 : 0,
            nextPicSubType,
            Number(existingItem.msg_count ?? 0) + 1,
            Number(existingItem.unique_senders ?? 0) + uniqueSenderDelta,
            Number(existingItem.spread_conv_count ?? 0) + spreadConvDelta,
            Number(existingItem.spread_group_count ?? 0) + spreadGroupDelta,
            isEarlier ? occ.sendTime : prevFirstTime,
            isEarlier ? occ.convType : String(existingItem.first_conv_type),
            isEarlier ? occ.convId : String(existingItem.first_conv_id),
            isEarlier ? senderKey : String(existingItem.first_sender_key ?? ''),
            isEarlier ? occ.senderUid : String(existingItem.first_sender_uid ?? ''),
            isEarlier ? occ.senderUin : String(existingItem.first_sender_uin ?? ''),
            isEarlier ? occ.msgId : String(existingItem.first_msg_id ?? ''),
            isEarlier ? occ.msgSeq : prevFirstSeq,
            isNewer ? occ.sendTime : prevLastTime,
            isNewer && occ.fileName ? occ.fileName : String(existingItem.last_file_name ?? ''),
            isNewer && occ.fileToken ? occ.fileToken : String(existingItem.last_file_token ?? ''),
            isNewer && occ.originalUrl
              ? occ.originalUrl
              : String(existingItem.last_original_url ?? ''),
            isNewer && occ.fileName ? sendTimeMs : Number(existingItem.last_send_time_ms ?? 0),
            occ.memeKey,
          );
        }
      }

      const state = cursorPatch ? this.writeScanStateInTx(cursorPatch) : this.getScanState();
      this.db.exec('COMMIT');
      return { applied, state };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getStats(): MemeMuseumStats {
    this.ensureOpen();
    const row = this.getStatsStmt.get() as Record<string, unknown> | undefined;
    return {
      qualifiedCount: Number(row?.qualified_count ?? 0),
      explicitCount: Number(row?.explicit_count ?? 0),
      reusedMemeCount: Number(row?.reused_meme_count ?? 0),
      marketFaceCount: Number(row?.market_face_count ?? 0),
      superEmojiCount: Number(row?.super_emoji_count ?? 0),
      crossGroupMemeCount: Number(row?.cross_group_meme_count ?? 0),
      totalMemeUses: Number(row?.total_meme_uses ?? 0),
      filteredSinglePhotoCount: Number(row?.filtered_single_photo_count ?? 0),
    };
  }

  listItems(options: MemeStoreListOptions = {}): {
    items: MemeItemSummary[];
    total: number;
    hasMore: boolean;
  } {
    this.ensureOpen();
    const filter = options.filter ?? 'all';
    const sort: MemeSortBy = options.sort ?? 'hot';
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 60)));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const resolver = options.resolver ?? DEFAULT_RESOLVER;

    const where: string[] = ['(is_explicit = 1 OR msg_count >= 2)'];
    const params: Array<string | number> = [];

    if (filter === 'explicit') {
      where.push('is_explicit = 1');
    } else if (filter === 'reused') {
      where.push('is_explicit = 0 AND msg_count >= 2');
    } else if (filter === 'market') {
      where.push(`kind = 'mface'`);
    }

    const keyword = options.search?.trim();
    if (keyword) {
      const like = `%${keyword.replace(/[%_\\]/g, '\\$&')}%`;
      const orClauses: string[] = [
        `archive_code LIKE ? ESCAPE '\\'`,
        `label LIKE ? ESCAPE '\\'`,
        `md5 LIKE ? ESCAPE '\\'`,
        `file_name LIKE ? ESCAPE '\\'`,
        `first_conv_id LIKE ? ESCAPE '\\'`,
        `first_sender_uid LIKE ? ESCAPE '\\'`,
        `first_sender_uin LIKE ? ESCAPE '\\'`,
      ];
      params.push(like, like, like, like, like, like, like);
      if (options.matchedConvIds?.length) {
        const uniq = [...new Set(options.matchedConvIds)].slice(0, 64);
        orClauses.push(`first_conv_id IN (${uniq.map(() => '?').join(',')})`);
        params.push(...uniq);
      }
      if (options.matchedSenderIds?.length) {
        const uniq = [...new Set(options.matchedSenderIds)].slice(0, 64);
        const ph = uniq.map(() => '?').join(',');
        orClauses.push(`first_sender_uid IN (${ph}) OR first_sender_uin IN (${ph})`);
        params.push(...uniq, ...uniq);
      }
      where.push(`(${orClauses.join(' OR ')})`);
    }

    const orderBy =
      sort === 'earliest'
        ? 'first_time ASC, msg_count DESC, meme_key ASC'
        : sort === 'spread'
          ? 'spread_conv_count DESC, spread_group_count DESC, msg_count DESC, first_time ASC, meme_key ASC'
          : 'msg_count DESC, spread_conv_count DESC, first_time ASC, meme_key ASC';

    const whereSql = where.join(' AND ');
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS n FROM meme_items WHERE ${whereSql}`)
      .get(...params) as { n?: number } | undefined;
    const total = Number(countRow?.n ?? 0);

    const rows = this.db
      .prepare(`SELECT * FROM meme_items WHERE ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    const items = rows.map((row) => rowToSummary(row, resolver));
    return {
      items,
      total,
      hasMore: offset + items.length < total,
    };
  }

  getItemByKey(
    memeKey: string,
    resolver: MemeMuseumNameResolver = DEFAULT_RESOLVER,
  ): MemeItemSummary | null {
    this.ensureOpen();
    const row = this.getItemRawStmt.get(memeKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (Number(row.is_explicit) !== 1 && Number(row.msg_count ?? 0) < 2) return null;
    return rowToSummary(row, resolver);
  }

  getItemsByKeys(
    memeKeys: readonly string[],
    resolver: MemeMuseumNameResolver = DEFAULT_RESOLVER,
  ): MemeItemSummary[] {
    this.ensureOpen();
    const unique = [...new Set(memeKeys.filter(Boolean))];
    if (!unique.length) return [];
    const out: MemeItemSummary[] = [];
    for (const key of unique) {
      const item = this.getItemByKey(key, resolver);
      if (item) out.push(item);
    }
    return out;
  }

  getItemDetail(
    memeKey: string,
    resolver: MemeMuseumNameResolver = DEFAULT_RESOLVER,
  ): MemeItemDetail | null {
    this.ensureOpen();
    const item = this.getItemByKey(memeKey, resolver);
    if (!item) return null;

    const spreadRows = this.listSpreadNodesStmt.all(memeKey) as Array<Record<string, unknown>>;
    const spreadChain: MemeSpreadNode[] = spreadRows.map((row, idx) => {
      const convType = String(row.conv_type) === 'c2c' ? 'c2c' : 'group';
      const convId = String(row.conv_id ?? '');
      const senderUid = String(row.sender_uid ?? '');
      const senderUin = String(row.sender_uin ?? '');
      const isOrigin =
        idx === 0 || (convType === item.firstConvType && convId === item.firstConvId);
      return {
        convType,
        convId,
        convName: resolver.convName(convType, convId),
        firstTime: Number(row.first_time ?? 0),
        senderUid,
        senderUin,
        senderName: resolver.senderName(senderUid, senderUin),
        msgId: String(row.msg_id ?? ''),
        msgSeq: String(row.msg_seq ?? ''),
        useCount: Number(row.use_count ?? 0),
        isOrigin,
      };
    });

    const senderRows = this.listTopSendersStmt.all(memeKey, 12) as Array<Record<string, unknown>>;
    const topSenders: MemeTopSender[] = senderRows.map((row) => {
      const senderUid = String(row.sender_uid ?? '');
      const senderUin = String(row.sender_uin ?? '');
      return {
        senderUid,
        senderUin,
        senderName: resolver.senderName(senderUid, senderUin),
        useCount: Number(row.use_count ?? 0),
        firstTime: Number(row.first_time ?? 0),
        lastTime: Number(row.last_time ?? 0),
      };
    });

    return { item, spreadChain, topSenders };
  }

  getLeaderboards(
    limit = 20,
    resolver: MemeMuseumNameResolver = DEFAULT_RESOLVER,
  ): MemeLeaderboardsResult {
    this.ensureOpen();
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));

    // 1. 「头号供货商榜」：首发入馆表情/梗图最多的人
    const supplierRows = this.db
      .prepare(`
        SELECT
          first_sender_key AS sender_key,
          MAX(first_sender_uid) AS sender_uid,
          MAX(first_sender_uin) AS sender_uin,
          COUNT(*) AS origin_count,
          SUM(CASE WHEN spread_conv_count >= 2 OR msg_count >= 3 THEN 1 ELSE 0 END) AS viral_origin_count,
          SUM(msg_count) AS total_downstream_uses
        FROM meme_items
        WHERE (is_explicit = 1 OR msg_count >= 2)
          AND first_sender_key <> ''
        GROUP BY first_sender_key
        ORDER BY origin_count DESC, viral_origin_count DESC, total_downstream_uses DESC, sender_key ASC
        LIMIT ?
      `)
      .all(safeLimit) as Array<Record<string, unknown>>;

    const repSupplierStmt = this.db.prepare(`
      SELECT * FROM meme_items
      WHERE (is_explicit = 1 OR msg_count >= 2)
        AND first_sender_key = ?
      ORDER BY msg_count DESC, spread_conv_count DESC, first_time ASC
      LIMIT 4
    `);

    const suppliers: MemeRankEntry[] = supplierRows.map((row, idx) => {
      const senderKey = String(row.sender_key);
      const senderUid = String(row.sender_uid ?? '');
      const senderUin = String(row.sender_uin ?? '');
      const originCount = Number(row.origin_count ?? 0);
      const viralOriginCount = Number(row.viral_origin_count ?? 0);
      const totalDownstreamUses = Number(row.total_downstream_uses ?? 0);
      const reps = (repSupplierStmt.all(senderKey) as Array<Record<string, unknown>>).map((r) =>
        rowToSummary(r, resolver),
      );
      return {
        rank: idx + 1,
        senderKey,
        senderUid,
        senderUin,
        senderName: resolver.senderName(senderUid, senderUin),
        originCount,
        viralOriginCount,
        totalDownstreamUses,
        carryCount: 0,
        reuseCount: 0,
        distinctMemesUsed: originCount,
        score: originCount,
        representativeMemes: reps,
      };
    });

    // 2. 「头号偷图 / 二传榜」：跨群搬运 + 复用他人首发表情/梗图最多的人
    const porterRows = this.db
      .prepare(`
        WITH qualified AS (
          SELECT meme_key, first_conv_type, first_conv_id, first_sender_key
          FROM meme_items
          WHERE is_explicit = 1 OR msg_count >= 2
        ),
        carries AS (
          SELECT
            n.sender_key,
            MAX(n.sender_uid) AS sender_uid,
            MAX(n.sender_uin) AS sender_uin,
            COUNT(*) AS carry_count
          FROM meme_spread_nodes n
          JOIN qualified q ON q.meme_key = n.meme_key
          WHERE n.sender_key <> ''
            AND (n.conv_type <> q.first_conv_type OR n.conv_id <> q.first_conv_id)
          GROUP BY n.sender_key
        ),
        reuses AS (
          SELECT
            s.sender_key,
            MAX(s.sender_uid) AS sender_uid,
            MAX(s.sender_uin) AS sender_uin,
            SUM(s.use_count) AS reuse_count,
            COUNT(*) AS distinct_memes_used
          FROM meme_sender_stats s
          JOIN qualified q ON q.meme_key = s.meme_key
          WHERE s.sender_key <> ''
            AND s.sender_key <> q.first_sender_key
          GROUP BY s.sender_key
        ),
        all_keys AS (
          SELECT sender_key FROM carries
          UNION
          SELECT sender_key FROM reuses
        )
        SELECT
          k.sender_key,
          COALESCE(NULLIF(r.sender_uid, ''), c.sender_uid, '') AS sender_uid,
          COALESCE(NULLIF(r.sender_uin, ''), c.sender_uin, '') AS sender_uin,
          COALESCE(c.carry_count, 0) AS carry_count,
          COALESCE(r.reuse_count, 0) AS reuse_count,
          COALESCE(r.distinct_memes_used, 0) AS distinct_memes_used,
          (COALESCE(c.carry_count, 0) * 3 + COALESCE(r.reuse_count, 0)) AS score
        FROM all_keys k
        LEFT JOIN carries c ON c.sender_key = k.sender_key
        LEFT JOIN reuses r ON r.sender_key = k.sender_key
        WHERE COALESCE(c.carry_count, 0) > 0 OR COALESCE(r.reuse_count, 0) > 0
        ORDER BY score DESC, carry_count DESC, reuse_count DESC, k.sender_key ASC
        LIMIT ?
      `)
      .all(safeLimit) as Array<Record<string, unknown>>;

    const repPorterStmt = this.db.prepare(`
      SELECT m.*
      FROM meme_sender_stats s
      JOIN meme_items m ON m.meme_key = s.meme_key
      WHERE (m.is_explicit = 1 OR m.msg_count >= 2)
        AND s.sender_key = ?
        AND (
          s.sender_key <> m.first_sender_key
          OR EXISTS (
            SELECT 1 FROM meme_spread_nodes n
            WHERE n.meme_key = m.meme_key
              AND n.sender_key = s.sender_key
              AND (n.conv_type <> m.first_conv_type OR n.conv_id <> m.first_conv_id)
          )
        )
      ORDER BY s.use_count DESC, m.spread_conv_count DESC, m.msg_count DESC
      LIMIT 4
    `);

    const porters: MemeRankEntry[] = porterRows.map((row, idx) => {
      const senderKey = String(row.sender_key);
      const senderUid = String(row.sender_uid ?? '');
      const senderUin = String(row.sender_uin ?? '');
      const carryCount = Number(row.carry_count ?? 0);
      const reuseCount = Number(row.reuse_count ?? 0);
      const distinctMemesUsed = Number(row.distinct_memes_used ?? 0);
      const score = Number(row.score ?? 0);
      const reps = (repPorterStmt.all(senderKey) as Array<Record<string, unknown>>).map((r) =>
        rowToSummary(r, resolver),
      );
      return {
        rank: idx + 1,
        senderKey,
        senderUid,
        senderUin,
        senderName: resolver.senderName(senderUid, senderUin),
        originCount: 0,
        viralOriginCount: 0,
        totalDownstreamUses: 0,
        carryCount,
        reuseCount,
        distinctMemesUsed,
        score,
        representativeMemes: reps,
      };
    });

    return { suppliers, porters };
  }

  clearAll(): void {
    this.ensureOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`
        DELETE FROM meme_messages;
        DELETE FROM meme_spread_nodes;
        DELETE FROM meme_sender_stats;
        DELETE FROM meme_items;
        DELETE FROM scan_state;
      `);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
