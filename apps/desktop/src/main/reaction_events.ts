import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ReactionEventWire } from '../shared/reaction_events';

const requireHere = createRequire(import.meta.url);

export interface ReactionEventInput {
  groupCode: string;
  targetSeq: string;
  emojiCode: string;
  operatorUid: string;
  added: boolean;
  eventTime: number;
  targetSenderUid?: string;
  targetSenderUin?: string;
  targetIsSelf?: boolean;
}

const MAX_SQLITE_INT64 = 9223372036854775807n;

function normalizeTargetSeq(raw: string): string | null {
  const text = raw.trim();
  if (!/^[1-9]\d*$/.test(text)) return null;
  try {
    const value = BigInt(text);
    return value > 0n && value <= MAX_SQLITE_INT64 ? text : null;
  } catch {
    return null;
  }
}

/**
 * 完整模式代理实时捕获的群消息表情回应事件库（`0x2dc/16, f13=35`）。
 *
 * 按需打开 SQLite：从未收到事件时不创建文件、查询直接返回空，保证关闭或未用时零开销。
 */
export class ReactionEventStore {
  private db?: DatabaseSync;

  constructor(private readonly path: string) {}

  private hasStore(): boolean {
    return this.db !== undefined || existsSync(this.path);
  }

  private open(): DatabaseSync {
    if (this.db) return this.db;
    mkdirSync(dirname(this.path), { recursive: true });
    const { DatabaseSync } = requireHere('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS reaction_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          group_code TEXT NOT NULL,
          target_seq INTEGER NOT NULL,
          emoji_code TEXT NOT NULL,
          operator_uid TEXT NOT NULL,
          added INTEGER NOT NULL,
          event_time INTEGER NOT NULL,
          target_sender_uid TEXT NOT NULL DEFAULT '',
          target_sender_uin TEXT NOT NULL DEFAULT '',
          target_is_self INTEGER NOT NULL DEFAULT 0
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_reaction_dedupe
          ON reaction_events(group_code, target_seq, emoji_code, operator_uid, added, event_time);
        CREATE INDEX IF NOT EXISTS idx_reaction_group_time
          ON reaction_events(group_code, event_time, id);
        CREATE INDEX IF NOT EXISTS idx_reaction_group_self_time
          ON reaction_events(group_code, target_is_self, event_time, id);
        CREATE INDEX IF NOT EXISTS idx_reaction_target_emoji
          ON reaction_events(group_code, target_seq, emoji_code, id);`);
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /** 记录一条实时表情回应；重复推送按唯一键幂等忽略并返回 null。 */
  record(input: ReactionEventInput): ReactionEventWire | null {
    const targetSeq = normalizeTargetSeq(input.targetSeq);
    if (
      !input.groupCode ||
      !targetSeq ||
      !input.emojiCode ||
      !Number.isSafeInteger(input.eventTime) ||
      input.eventTime <= 0
    ) {
      return null;
    }
    const operatorUid = input.operatorUid.trim();
    const targetSenderUid = (input.targetSenderUid ?? '').trim();
    const targetSenderUin = (input.targetSenderUin ?? '').trim();
    const targetIsSelf = Boolean(input.targetIsSelf);
    const db = this.open();
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO reaction_events (
          group_code, target_seq, emoji_code, operator_uid, added, event_time,
          target_sender_uid, target_sender_uin, target_is_self
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.groupCode,
        targetSeq,
        input.emojiCode,
        operatorUid,
        input.added ? 1 : 0,
        input.eventTime,
        targetSenderUid,
        targetSenderUin,
        targetIsSelf ? 1 : 0,
      );
    if (Number(result.changes) === 0) return null;
    return {
      id: Number(result.lastInsertRowid),
      groupCode: input.groupCode,
      targetSeq,
      emojiCode: input.emojiCode,
      operatorUid,
      added: input.added,
      eventTime: input.eventTime,
      targetSenderUid,
      targetSenderUin,
      targetIsSelf,
    };
  }

  /** 按当前聊天页时间范围查询表情回应，命中 `(group_code, [target_is_self,] event_time)` 索引。 */
  listInRange(
    groupCode: string,
    minTime: number,
    maxTime: number,
    onlySelf = false,
    limit = 500,
  ): ReactionEventWire[] {
    if (!groupCode || !this.hasStore() || maxTime < minTime) return [];
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const db = this.open();
    const sql = onlySelf
      ? `SELECT id, group_code, CAST(target_seq AS TEXT) AS target_seq, emoji_code, operator_uid, added, event_time,
                target_sender_uid, target_sender_uin, target_is_self
         FROM reaction_events
         WHERE group_code = ? AND target_is_self = 1 AND event_time >= ? AND event_time <= ?
         ORDER BY event_time ASC, id ASC
         LIMIT ?`
      : `SELECT id, group_code, CAST(target_seq AS TEXT) AS target_seq, emoji_code, operator_uid, added, event_time,
                target_sender_uid, target_sender_uin, target_is_self
         FROM reaction_events
         WHERE group_code = ? AND event_time >= ? AND event_time <= ?
         ORDER BY event_time ASC, id ASC
         LIMIT ?`;
    const rows = db.prepare(sql).all(groupCode, minTime, maxTime, safeLimit) as Array<{
      id: number;
      group_code: string;
      target_seq: string;
      emoji_code: string;
      operator_uid: string;
      added: number;
      event_time: number;
      target_sender_uid: string;
      target_sender_uin: string;
      target_is_self: number;
    }>;
    return rows.map((row) => ({
      id: Number(row.id),
      groupCode: String(row.group_code),
      targetSeq: String(row.target_seq),
      emojiCode: String(row.emoji_code),
      operatorUid: String(row.operator_uid),
      added: Number(row.added) === 1,
      eventTime: Number(row.event_time),
      targetSenderUid: String(row.target_sender_uid ?? ''),
      targetSenderUin: String(row.target_sender_uin ?? ''),
      targetIsSelf: Number(row.target_is_self) === 1,
    }));
  }

  /**
   * 查某条消息上某个表情的已知操作人最近一次「贴上」时间（Unix 秒）。
   * 仅返回实时推送记录的精确时间，不用 40002 空壳推断。
   */
  latestAddedTimes(groupCode: string, targetSeq: string, emojiCode: string): Map<string, number> {
    const out = new Map<string, number>();
    const safeSeq = normalizeTargetSeq(targetSeq);
    if (!groupCode || !safeSeq || !emojiCode || !this.hasStore()) return out;
    const rows = this.open()
      .prepare(
        `SELECT operator_uid, MAX(event_time) AS latest_time
         FROM reaction_events
         WHERE group_code = ? AND target_seq = ? AND emoji_code = ? AND added = 1 AND operator_uid != ''
         GROUP BY operator_uid`,
      )
      .all(groupCode, safeSeq, emojiCode) as Array<{
      operator_uid: string;
      latest_time: number;
    }>;
    for (const row of rows) {
      const uid = String(row.operator_uid ?? '');
      const time = Number(row.latest_time ?? 0);
      if (uid && time > 0) out.set(uid, time);
    }
    return out;
  }

  dispose(): void {
    this.db?.close();
    this.db = undefined;
  }
}
