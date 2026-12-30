/**
 * 群邀请关系独立 SQLite 增量索引库（参照 `person_history_store.ts` 范式）。
 *
 * 按 `(schemaVersion, uin, configId, msgDbPath + groupNotifyDb 文件身份)` 落盘到
 * `<cacheRoot>/group-invitations/<hash>.sqlite`（测试或无缓存根时用 `:memory:`），
 * 持久化标准化 `join_events`（带成员 / 邀请人 / 时间索引）及每群 `scan_cursors`
 * （分别维护灰条游标/高水位与入群通知游标/高水位），支持毫秒级单成员与全群总览查询。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { InvitationMember } from './group_invitation_search';
import { JOIN_MERGE_WINDOW_SECONDS } from './group_invitations';
import type {
  GroupInvitationActorRef,
  GroupJoinRecordMethod,
  GroupJoinRecordSource,
  ParsedJoinEvent,
} from './group_invitations';

const requireFromHere = createRequire(import.meta.url);

export const GROUP_INVITATION_INDEX_SCHEMA_VERSION = 1;

export interface GroupInvitationIndexIdentity {
  uin: string;
  configId?: string;
  msgDbPath: string;
  groupNotifyDbPath?: string;
  cacheRoot?: string | null;
}

export type GroupNotifyCursorTable = 'group_notify_list' | 'doubt_group_notify_list';

export interface GroupInvitationScanCursor {
  groupCode: string;
  /** 向历史翻页的灰条游标（旧方向断点）。 */
  grayCursorTime?: number;
  grayCursorRowId?: string;
  /** 已扫描到的最新灰条高水位，用于增量续扫新增记录。 */
  grayHighTime?: number;
  grayHighRowId?: string;
  /** 历史灰条全量扫描是否已完成。 */
  grayComplete: boolean;
  /** `group_msg_table` 是否可用。 */
  grayTableAvailable: boolean;
  /** 旧库无索引列时是否仅拿到部分灰条。 */
  grayPartial: boolean;
  /** 向历史翻页的入群通知游标（旧方向断点）。 */
  notifyCursorTable?: GroupNotifyCursorTable;
  notifyCursorRowId?: string;
  /** 主表 / 过滤表已扫描到的最大 rowid 高水位，用于增量续扫。 */
  notifyHighNormalRowId?: string;
  notifyHighDoubtRowId?: string;
  /** 入群通知全量扫描是否已完成。 */
  notifyComplete: boolean;
  updatedAt: number;
}

function fileIdentity(filePath?: string): [string, number, number, number] | [string, null] | null {
  if (!filePath) return null;
  try {
    const stat = statSync(filePath);
    return [filePath, stat.dev, stat.ino, stat.birthtimeMs];
  } catch {
    return [filePath, null];
  }
}

/**
 * 依据 `(schemaVersion, uin, configId, msgDbPath + groupNotifyDb 文件身份)` 生成独立 SQLite 缓存路径。
 * 当底层 QQ 数据库被替换/重建或 schema 升级时自动切换新缓存文件，避免复用过时索引。
 */
export function resolveGroupInvitationIndexPath(identity: GroupInvitationIndexIdentity): string {
  if (!identity.cacheRoot) return ':memory:';
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        `group-invitations-v${GROUP_INVITATION_INDEX_SCHEMA_VERSION}`,
        identity.uin,
        identity.configId ?? '',
        fileIdentity(identity.msgDbPath),
        fileIdentity(identity.groupNotifyDbPath),
      ]),
    )
    .digest('hex');
  return join(identity.cacheRoot, 'group-invitations', `${digest}.sqlite`);
}

function actorIdentityPart(ref?: GroupInvitationActorRef): string {
  if (!ref) return '';
  if (ref.uid) return ref.uid;
  if (ref.uin) return `uin:${ref.uin}`;
  return ref.name ? `name:${ref.name}` : '';
}

/** 稳定的事件幂等键：同条消息多人邀请各有独立键；重复扫描同一线索幂等覆盖。 */
export function groupJoinEventKey(groupCode: string, event: ParsedJoinEvent): string {
  return [
    groupCode,
    event.source,
    event.msgId ?? '',
    event.msgSeq ?? '',
    String(event.joinedAt),
    actorIdentityPart(event.member),
    event.method,
    actorIdentityPart(event.inviter),
    actorIdentityPart(event.approver),
  ].join('|');
}

function rowToEvent(row: Record<string, unknown>): ParsedJoinEvent {
  const makeRef = (
    prefix: 'member' | 'inviter' | 'approver',
  ): GroupInvitationActorRef | undefined => {
    const uid = String(row[`${prefix}_uid`] ?? '');
    const uin = String(row[`${prefix}_uin`] ?? '');
    const name = String(row[`${prefix}_name`] ?? '');
    if (!uid && !uin && !name) return undefined;
    return {
      ...(uid ? { uid } : {}),
      ...(uin ? { uin } : {}),
      ...(name ? { name } : {}),
    };
  };
  const inviter = makeRef('inviter');
  const approver = makeRef('approver');
  const msgSeq = String(row.msg_seq ?? '');
  const msgId = String(row.msg_id ?? '');
  return {
    member: makeRef('member') ?? {},
    joinedAt: Number(row.joined_at),
    method: String(row.method) as GroupJoinRecordMethod,
    source: String(row.source) as GroupJoinRecordSource,
    ...(inviter ? { inviter } : {}),
    ...(approver ? { approver } : {}),
    ...(Number(row.conflicted) === 1 ? { conflicted: true as const } : {}),
    ...(msgSeq ? { msgSeq } : {}),
    ...(msgId ? { msgId } : {}),
  };
}

function emptyCursor(groupCode: string): GroupInvitationScanCursor {
  return {
    groupCode,
    grayComplete: false,
    grayTableAvailable: true,
    grayPartial: false,
    notifyComplete: false,
    updatedAt: 0,
  };
}

function rowToCursor(
  groupCode: string,
  row: Record<string, unknown> | undefined,
): GroupInvitationScanCursor {
  if (!row) return emptyCursor(groupCode);
  return {
    groupCode,
    ...(row.gray_cursor_time != null ? { grayCursorTime: Number(row.gray_cursor_time) } : {}),
    ...(row.gray_cursor_row_id ? { grayCursorRowId: String(row.gray_cursor_row_id) } : {}),
    ...(row.gray_high_time != null ? { grayHighTime: Number(row.gray_high_time) } : {}),
    ...(row.gray_high_row_id ? { grayHighRowId: String(row.gray_high_row_id) } : {}),
    grayComplete: Number(row.gray_complete) === 1,
    grayTableAvailable: Number(row.gray_table_available) !== 0,
    grayPartial: Number(row.gray_partial) === 1,
    ...(row.notify_cursor_table
      ? { notifyCursorTable: String(row.notify_cursor_table) as GroupNotifyCursorTable }
      : {}),
    ...(row.notify_cursor_row_id ? { notifyCursorRowId: String(row.notify_cursor_row_id) } : {}),
    ...(row.notify_high_normal_row_id
      ? { notifyHighNormalRowId: String(row.notify_high_normal_row_id) }
      : {}),
    ...(row.notify_high_doubt_row_id
      ? { notifyHighDoubtRowId: String(row.notify_high_doubt_row_id) }
      : {}),
    notifyComplete: Number(row.notify_complete) === 1,
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export class GroupInvitationIndexStore {
  private readonly db: DatabaseSync;
  private closed = false;
  private readonly upsertEventStmt: StatementSync;
  private readonly getCursorStmt: StatementSync;
  private readonly upsertCursorStmt: StatementSync;
  private readonly queryGroupStmt: StatementSync;
  private readonly queryMemberByUidStmt: StatementSync;
  private readonly queryMemberByUidAndUinStmt: StatementSync;
  private readonly queryMemberByUinStmt: StatementSync;
  private readonly queryInviteeWindowStmt: StatementSync;
  private readonly countGroupStmt: StatementSync;
  private readonly deleteGroupEventsStmt: StatementSync;
  private readonly deleteGroupCursorStmt: StatementSync;

  constructor(readonly dbPath: string) {
    const { DatabaseSync: SqliteDatabase } = requireFromHere(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new SqliteDatabase(dbPath);
    this.db.exec(`
      PRAGMA busy_timeout=2000;
      PRAGMA auto_vacuum=INCREMENTAL;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA journal_size_limit=4194304;
      CREATE TABLE IF NOT EXISTS join_events (
        event_key TEXT PRIMARY KEY,
        group_code TEXT NOT NULL,
        source TEXT NOT NULL,
        method TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        member_uid TEXT NOT NULL DEFAULT '',
        member_uin TEXT NOT NULL DEFAULT '',
        member_name TEXT NOT NULL DEFAULT '',
        inviter_uid TEXT NOT NULL DEFAULT '',
        inviter_uin TEXT NOT NULL DEFAULT '',
        inviter_name TEXT NOT NULL DEFAULT '',
        approver_uid TEXT NOT NULL DEFAULT '',
        approver_uin TEXT NOT NULL DEFAULT '',
        approver_name TEXT NOT NULL DEFAULT '',
        msg_seq TEXT NOT NULL DEFAULT '',
        msg_id TEXT NOT NULL DEFAULT '',
        conflicted INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_join_events_member
        ON join_events(group_code, member_uid, joined_at DESC);
      CREATE INDEX IF NOT EXISTS idx_join_events_member_uin
        ON join_events(group_code, member_uin, joined_at DESC) WHERE member_uin <> '';
      CREATE INDEX IF NOT EXISTS idx_join_events_inviter
        ON join_events(group_code, inviter_uid, joined_at DESC) WHERE inviter_uid <> '';
      CREATE INDEX IF NOT EXISTS idx_join_events_inviter_uin
        ON join_events(group_code, inviter_uin, joined_at DESC) WHERE inviter_uin <> '';
      CREATE INDEX IF NOT EXISTS idx_join_events_group_time
        ON join_events(group_code, joined_at DESC);
      CREATE TABLE IF NOT EXISTS scan_cursors (
        group_code TEXT PRIMARY KEY,
        gray_cursor_time INTEGER,
        gray_cursor_row_id TEXT,
        gray_high_time INTEGER,
        gray_high_row_id TEXT,
        gray_complete INTEGER NOT NULL DEFAULT 0,
        gray_table_available INTEGER NOT NULL DEFAULT 1,
        gray_partial INTEGER NOT NULL DEFAULT 0,
        notify_cursor_table TEXT,
        notify_cursor_row_id TEXT,
        notify_high_normal_row_id TEXT,
        notify_high_doubt_row_id TEXT,
        notify_complete INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
    `);
    this.upsertEventStmt = this.db.prepare(`
      INSERT INTO join_events (
        event_key, group_code, source, method, joined_at,
        member_uid, member_uin, member_name,
        inviter_uid, inviter_uin, inviter_name,
        approver_uid, approver_uin, approver_name,
        msg_seq, msg_id, conflicted
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(event_key) DO UPDATE SET
        method=excluded.method,
        joined_at=excluded.joined_at,
        member_uid=excluded.member_uid,
        member_uin=excluded.member_uin,
        member_name=excluded.member_name,
        inviter_uid=excluded.inviter_uid,
        inviter_uin=excluded.inviter_uin,
        inviter_name=excluded.inviter_name,
        approver_uid=excluded.approver_uid,
        approver_uin=excluded.approver_uin,
        approver_name=excluded.approver_name,
        msg_seq=excluded.msg_seq,
        msg_id=excluded.msg_id,
        conflicted=excluded.conflicted
    `);
    this.getCursorStmt = this.db.prepare('SELECT * FROM scan_cursors WHERE group_code = ?');
    this.upsertCursorStmt = this.db.prepare(`
      INSERT INTO scan_cursors (
        group_code, gray_cursor_time, gray_cursor_row_id, gray_high_time, gray_high_row_id,
        gray_complete, gray_table_available, gray_partial,
        notify_cursor_table, notify_cursor_row_id,
        notify_high_normal_row_id, notify_high_doubt_row_id,
        notify_complete, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(group_code) DO UPDATE SET
        gray_cursor_time=excluded.gray_cursor_time,
        gray_cursor_row_id=excluded.gray_cursor_row_id,
        gray_high_time=excluded.gray_high_time,
        gray_high_row_id=excluded.gray_high_row_id,
        gray_complete=excluded.gray_complete,
        gray_table_available=excluded.gray_table_available,
        gray_partial=excluded.gray_partial,
        notify_cursor_table=excluded.notify_cursor_table,
        notify_cursor_row_id=excluded.notify_cursor_row_id,
        notify_high_normal_row_id=excluded.notify_high_normal_row_id,
        notify_high_doubt_row_id=excluded.notify_high_doubt_row_id,
        notify_complete=excluded.notify_complete,
        updated_at=excluded.updated_at
    `);
    this.queryGroupStmt = this.db.prepare(
      'SELECT * FROM join_events WHERE group_code = ? ORDER BY joined_at DESC, event_key ASC',
    );
    // 显式写出部分索引的非空条件，绑定参数本身不足以让 SQLite 排除空值。
    this.queryMemberByUidStmt = this.db.prepare(`
      SELECT * FROM join_events WHERE group_code = ? AND member_uid = ?
      UNION
      SELECT * FROM join_events WHERE group_code = ? AND inviter_uid <> '' AND inviter_uid = ?
      ORDER BY joined_at DESC, event_key ASC
    `);
    this.queryMemberByUidAndUinStmt = this.db.prepare(`
      SELECT * FROM join_events WHERE group_code = ? AND member_uid = ?
      UNION
      SELECT * FROM join_events WHERE group_code = ? AND inviter_uid <> '' AND inviter_uid = ?
      UNION
      SELECT * FROM join_events WHERE group_code = ? AND member_uin <> '' AND member_uin = ?
      UNION
      SELECT * FROM join_events WHERE group_code = ? AND inviter_uin <> '' AND inviter_uin = ?
      ORDER BY joined_at DESC, event_key ASC
    `);
    this.queryMemberByUinStmt = this.db.prepare(`
      SELECT * FROM join_events WHERE group_code = ? AND member_uin <> '' AND member_uin = ?
      UNION
      SELECT * FROM join_events WHERE group_code = ? AND inviter_uin <> '' AND inviter_uin = ?
      ORDER BY joined_at DESC, event_key ASC
    `);
    // 先枚举邀请窗口，再按本群受邀者和时间索引命中。近邻重进的灰条也要保留，防止串用审批。
    const nearby = (field: 'uid' | 'uin') => `
      SELECT e.* FROM json_each(:windows) w CROSS JOIN join_events e
      WHERE e.group_code = :group AND e.member_${field} <> ''
        AND e.member_${field} = json_extract(w.value, '$.${field}')
        AND e.joined_at BETWEEN json_extract(w.value, '$.start') AND json_extract(w.value, '$.end')`;
    this.queryInviteeWindowStmt = this.db.prepare(`${nearby('uid')} UNION ALL ${nearby('uin')}`);
    this.countGroupStmt = this.db.prepare(
      'SELECT COUNT(*) AS n FROM join_events WHERE group_code = ?',
    );
    this.deleteGroupEventsStmt = this.db.prepare('DELETE FROM join_events WHERE group_code = ?');
    this.deleteGroupCursorStmt = this.db.prepare('DELETE FROM scan_cursors WHERE group_code = ?');
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error('群邀请索引库已关闭');
  }

  getCursor(groupCode: string): GroupInvitationScanCursor {
    this.ensureOpen();
    const row = this.getCursorStmt.get(groupCode) as Record<string, unknown> | undefined;
    return rowToCursor(groupCode, row);
  }

  private writeCursorInTx(
    groupCode: string,
    patch: Partial<GroupInvitationScanCursor>,
  ): GroupInvitationScanCursor {
    const prev = this.getCursor(groupCode);
    const next: GroupInvitationScanCursor = {
      ...prev,
      ...patch,
      groupCode,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.upsertCursorStmt.run(
      next.groupCode,
      next.grayCursorTime ?? null,
      next.grayCursorRowId ?? null,
      next.grayHighTime ?? null,
      next.grayHighRowId ?? null,
      next.grayComplete ? 1 : 0,
      next.grayTableAvailable ? 1 : 0,
      next.grayPartial ? 1 : 0,
      next.notifyCursorTable ?? null,
      next.notifyCursorRowId ?? null,
      next.notifyHighNormalRowId ?? null,
      next.notifyHighDoubtRowId ?? null,
      next.notifyComplete ? 1 : 0,
      next.updatedAt,
    );
    return next;
  }

  saveCursor(
    groupCode: string,
    patch: Partial<GroupInvitationScanCursor>,
  ): GroupInvitationScanCursor {
    this.ensureOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const next = this.writeCursorInTx(groupCode, patch);
      this.db.exec('COMMIT');
      return next;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 原子增量写入标准化入群事件，并可同步推进该群游标/高水位。 */
  upsertEvents(
    groupCode: string,
    events: readonly ParsedJoinEvent[],
    cursorPatch?: Partial<GroupInvitationScanCursor>,
  ): number {
    this.ensureOpen();
    if (!events.length && !cursorPatch) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let written = 0;
      for (const event of events) {
        if (!Number.isSafeInteger(event.joinedAt) || event.joinedAt <= 1) continue;
        const key = groupJoinEventKey(groupCode, event);
        this.upsertEventStmt.run(
          key,
          groupCode,
          event.source,
          event.method,
          event.joinedAt,
          event.member.uid ?? '',
          event.member.uin ?? '',
          event.member.name ?? '',
          event.inviter?.uid ?? '',
          event.inviter?.uin ?? '',
          event.inviter?.name ?? '',
          event.approver?.uid ?? '',
          event.approver?.uin ?? '',
          event.approver?.name ?? '',
          event.msgSeq ?? '',
          event.msgId ?? '',
          event.conflicted ? 1 : 0,
        );
        written++;
      }
      if (cursorPatch) {
        this.writeCursorInTx(groupCode, cursorPatch);
      }
      this.db.exec('COMMIT');
      return written;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 全群总览查询：按 `(group_code, joined_at DESC)` 索引返回全部已缓存入群事件。 */
  queryGroupEvents(groupCode: string): ParsedJoinEvent[] {
    this.ensureOpen();
    const rows = this.queryGroupStmt.all(groupCode) as Array<Record<string, unknown>>;
    return rows.map(rowToEvent);
  }

  /** 单成员毫秒级查询：按成员与邀请人索引返回与目标成员相关的全部入站/出站事件。 */
  queryMemberEvents(
    groupCode: string,
    identity: { uid?: string; uin?: string },
    byId?: ReadonlyMap<string, InvitationMember | null>,
  ): ParsedJoinEvent[] {
    this.ensureOpen();
    const uid = identity.uid?.trim() || '';
    const uin = identity.uin?.trim() || '';
    if (!uid && !uin) return [];
    const rows = (
      uid && uin
        ? this.queryMemberByUidAndUinStmt.all(
            groupCode,
            uid,
            groupCode,
            uid,
            groupCode,
            uin,
            groupCode,
            uin,
          )
        : uid
          ? this.queryMemberByUidStmt.all(groupCode, uid, groupCode, uid)
          : this.queryMemberByUinStmt.all(groupCode, uin, groupCode, uin)
    ) as Array<Record<string, unknown>>;
    if (!byId) return rows.map(rowToEvent);
    // 入群审批只标申请人，不含邀请人。资料卡与群总览必须使用同一组可合并线索。
    const windows = [];
    for (const row of rows) {
      if (!(uid && row.inviter_uid === uid) && !(uin && row.inviter_uin === uin)) continue;
      const peer = byId.get(String(row.member_uid || row.member_uin));
      if (peer === null) continue;
      const at = Number(row.joined_at);
      windows.push({
        uid: row.member_uid || peer?.uid,
        uin: row.member_uin || (peer && peer.uin > 0n ? String(peer.uin) : undefined),
        start: at - JOIN_MERGE_WINDOW_SECONDS,
        end: at + JOIN_MERGE_WINDOW_SECONDS,
      });
    }
    if (!windows.length) return rows.map(rowToEvent);
    const byKey = new Map(rows.map((row) => [row.event_key, row]));
    for (const row of this.queryInviteeWindowStmt.iterate({
      ':group': groupCode,
      ':windows': JSON.stringify(windows),
    }))
      byKey.set(row.event_key, row);
    return Array.from(byKey.values(), rowToEvent);
  }

  countGroupEvents(groupCode: string): number {
    this.ensureOpen();
    const row = this.countGroupStmt.get(groupCode) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** 清空指定群的缓存事件与游标，供重新全量扫描使用。 */
  clearGroup(groupCode: string): void {
    this.ensureOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.deleteGroupEventsStmt.run(groupCode);
      this.deleteGroupCursorStmt.run(groupCode);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  clearAll(): void {
    this.ensureOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM join_events; DELETE FROM scan_cursors;');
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
