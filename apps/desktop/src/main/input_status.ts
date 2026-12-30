import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  INPUT_STATUS_ACTIVE_GAP_MS,
  type InputStatusBadgeStateWire,
  type InputStatusEventWire,
} from '../shared/input_status';
import { INPUT_STATUS_MS, type QqLiveBusinessEvent } from '../shared/qq_live_business';

export { INPUT_STATUS_ACTIVE_GAP_MS };

const requireHere = createRequire(import.meta.url);
type InputEvent = Extract<QqLiveBusinessEvent, { kind: 'input-status' }>;

/** 同一联系人输入状态通知的最小冷却期（毫秒），避免短时间内反复弹窗。 */
export const INPUT_STATUS_NOTIFY_COOLDOWN_MS = 90_000;
/** 收到对方私聊新消息后的输入通知静默期（毫秒），避免与消息通知交替刷屏。 */
export const INPUT_STATUS_AFTER_MESSAGE_COOLDOWN_MS = 30_000;

const MAX_AFTER_MSG_RANDOMS = 16;
/** 停止推送使用服务端整秒，相对本地毫秒允许最多 1 秒截断与 500 毫秒抖动。 */
const STOP_DELAY_GRACE_MS = 1_500;

export interface IncomingMessageAnchor {
  sendTimeMs?: number;
  msgRandom?: string;
}

function normalizeMsgRandom(raw?: string): string | undefined {
  if (!raw || raw === '0') return undefined;
  return raw;
}

function parseAfterMsgRandoms(raw: string | null | undefined): string[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item && item !== '0');
  return items.length ? items : undefined;
}

interface PeerState {
  lastSeenAt: number;
  lastEventAt: number;
  lastNotifiedAt: number;
  lastRecordSeenAt: number;
  lastMessageAt: number;
  lastMessageTimeMs?: number;
  lastMessageRandoms?: string[];
  activeRecordId?: number;
  activeRecordStart?: number;
  activeRecordEnd?: number;
  activeRecordCount?: number;
  activeRecordAfterMsgAt?: number;
  activeRecordAfterMsgRandoms?: string[];
}

const PRUNE_AFTER_MS = Math.max(
  INPUT_STATUS_ACTIVE_GAP_MS,
  INPUT_STATUS_NOTIFY_COOLDOWN_MS,
  INPUT_STATUS_AFTER_MESSAGE_COOLDOWN_MS,
);

function clearActiveSegment(state: PeerState): void {
  state.lastSeenAt = Number.NEGATIVE_INFINITY;
  state.lastRecordSeenAt = Number.NEGATIVE_INFINITY;
  state.activeRecordId = undefined;
  state.activeRecordStart = undefined;
  state.activeRecordEnd = undefined;
  state.activeRecordCount = undefined;
  state.activeRecordAfterMsgAt = undefined;
  state.activeRecordAfterMsgRandoms = undefined;
}

export class InputStatusStore {
  private db?: DatabaseSync;

  private readonly peers = new Map<string, PeerState>();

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
      db.exec(`PRAGMA busy_timeout=250;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA journal_size_limit=1048576;
        CREATE TABLE IF NOT EXISTS history(
          id INTEGER PRIMARY KEY,
          uid TEXT NOT NULL,
          at INTEGER NOT NULL,
          ended_at INTEGER,
          sample_count INTEGER NOT NULL DEFAULT 1,
          has_stopped INTEGER NOT NULL DEFAULT 0,
          after_msg_at INTEGER,
          after_msg_random TEXT
        );
        CREATE TABLE IF NOT EXISTS badge_state(
          uid TEXT PRIMARY KEY,
          unseen_at INTEGER NOT NULL DEFAULT 0,
          seen_at INTEGER NOT NULL DEFAULT 0
        );`);
      const columns = new Set(
        (db.prepare('PRAGMA table_info(history)').all() as Array<{ name?: string }>).map((row) =>
          String(row.name ?? ''),
        ),
      );
      if (!columns.has('ended_at')) db.exec('ALTER TABLE history ADD COLUMN ended_at INTEGER');
      if (!columns.has('sample_count')) {
        db.exec('ALTER TABLE history ADD COLUMN sample_count INTEGER NOT NULL DEFAULT 1');
      }
      if (!columns.has('has_stopped')) {
        db.exec('ALTER TABLE history ADD COLUMN has_stopped INTEGER NOT NULL DEFAULT 0');
      }
      if (!columns.has('after_msg_at')) {
        db.exec('ALTER TABLE history ADD COLUMN after_msg_at INTEGER');
      }
      if (!columns.has('after_msg_random')) {
        db.exec('ALTER TABLE history ADD COLUMN after_msg_random TEXT');
      }
      db.exec(`CREATE INDEX IF NOT EXISTS history_peer ON history(uid,id);
        CREATE INDEX IF NOT EXISTS history_peer_at ON history(uid,at,id);`);
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private peerState(uid: string): PeerState {
    let state = this.peers.get(uid);
    if (!state) {
      state = {
        lastSeenAt: Number.NEGATIVE_INFINITY,
        lastEventAt: Number.NEGATIVE_INFINITY,
        lastNotifiedAt: Number.NEGATIVE_INFINITY,
        lastRecordSeenAt: Number.NEGATIVE_INFINITY,
        lastMessageAt: Number.NEGATIVE_INFINITY,
      };
      this.peers.set(uid, state);
    }
    return state;
  }

  private prune(now: number): void {
    if (this.peers.size < 64) return;
    for (const [uid, state] of this.peers) {
      const latest = Math.max(
        state.lastSeenAt,
        state.lastEventAt,
        state.lastNotifiedAt,
        state.lastRecordSeenAt,
        state.lastMessageAt,
      );
      if (now - latest >= PRUNE_AFTER_MS) this.peers.delete(uid);
    }
  }

  /**
   * 对方发出私聊消息后，本轮输入已转化为消息：
   * 重置活跃输入与记录段落，清除未读输入红点，并进入发消息后的短静默期。
   */
  observeIncomingMessage(uid: string, now: number, anchor?: IncomingMessageAnchor): void {
    if (!uid) return;
    const state = this.peerState(uid);
    state.lastMessageAt = Math.max(state.lastMessageAt, now);
    if (
      anchor?.sendTimeMs !== undefined &&
      Number.isFinite(anchor.sendTimeMs) &&
      anchor.sendTimeMs > 0
    ) {
      const sendTimeMs = Math.floor(anchor.sendTimeMs);
      const random = normalizeMsgRandom(anchor.msgRandom);
      if (state.lastMessageTimeMs === undefined || sendTimeMs > state.lastMessageTimeMs) {
        state.lastMessageTimeMs = sendTimeMs;
        state.lastMessageRandoms = random ? [random] : [];
      } else if (sendTimeMs === state.lastMessageTimeMs && random) {
        const list = state.lastMessageRandoms ?? [];
        if (!list.includes(random)) {
          list.push(random);
          if (list.length > MAX_AFTER_MSG_RANDOMS) list.shift();
          state.lastMessageRandoms = list;
        }
      }
    }
    state.lastEventAt = Number.NEGATIVE_INFINITY;
    clearActiveSegment(state);
    if (this.hasStore()) {
      this.open()
        .prepare(
          'UPDATE badge_state SET unseen_at = 0, seen_at = MAX(seen_at, ?) WHERE uid = ? AND unseen_at > 0 AND unseen_at <= ?',
        )
        .run(now, uid, now);
    }
    this.prune(now);
  }

  /** 手动关闭横幅或前台阅读抑制时同步延长冷却，避免短时间内再次弹出。 */
  suppress(uid: string, now: number): void {
    if (!uid) return;
    const state = this.peerState(uid);
    state.lastNotifiedAt = Math.max(state.lastNotifiedAt, now);
    state.lastSeenAt = Math.max(state.lastSeenAt, now);
    this.prune(now);
  }

  /** 标记指定私聊的输入状态红点已查看或已被新消息覆盖。 */
  markSeen(uid: string, at: number): void {
    if (!uid || !Number.isFinite(at) || at <= 0 || !this.hasStore()) return;
    this.open()
      .prepare(
        `INSERT INTO badge_state(uid, unseen_at, seen_at) VALUES(?, 0, ?)
         ON CONFLICT(uid) DO UPDATE SET
           unseen_at = CASE WHEN unseen_at <= excluded.seen_at THEN 0 ELSE unseen_at END,
           seen_at = MAX(seen_at, excluded.seen_at)`,
      )
      .run(uid, at);
  }

  /** 列出尚未查看且未被后续消息覆盖的私聊输入红点。 */
  unseenBadges(): InputStatusBadgeStateWire[] {
    if (!this.hasStore()) return [];
    const rows = this.open()
      .prepare(
        'SELECT uid, unseen_at FROM badge_state WHERE unseen_at > 0 AND unseen_at > seen_at ORDER BY unseen_at DESC LIMIT 512',
      )
      .all() as Array<{ uid: string; unseen_at: number }>;
    return rows.map((row) => ({ uid: String(row.uid), unseenAt: Number(row.unseen_at) }));
  }

  observe(event: InputEvent, now: number, recordBadge = true): void {
    if (event.stopped) {
      const state = this.peers.get(event.uid);
      if (state && event.expiresAt >= state.lastEventAt) {
        const prevEventAt = state.lastEventAt;
        state.lastEventAt = event.expiresAt;
        if (
          state.activeRecordId !== undefined &&
          state.activeRecordStart !== undefined &&
          this.hasStore()
        ) {
          const baseLocal = state.activeRecordEnd ?? state.activeRecordStart;
          const serverDelta =
            Number.isFinite(prevEventAt) && prevEventAt > 0
              ? event.expiresAt - prevEventAt
              : Number.NaN;
          // 段首与续推均按本地毫秒记录，停止推送的 expiresAt 来自服务端整秒；
          // 正常延迟内沿用本地毫秒避免截短近 1 秒，严重延迟时退回本地基准 + 服务端跨度。
          const observedStop =
            Number.isFinite(serverDelta) && serverDelta >= 0
              ? now <= baseLocal + serverDelta + STOP_DELAY_GRACE_MS
                ? now
                : baseLocal + serverDelta
              : Math.min(event.expiresAt, now);
          const stoppedAt = Math.max(state.activeRecordStart, baseLocal, observedStop);
          const count = state.activeRecordCount ?? 1;
          this.open()
            .prepare(
              'UPDATE history SET ended_at = MAX(COALESCE(ended_at, at), ?), has_stopped = 1 WHERE id = ?',
            )
            .run(stoppedAt, state.activeRecordId);
          event.record = {
            id: state.activeRecordId,
            uid: event.uid,
            at: state.activeRecordStart,
            endedAt: stoppedAt,
            sampleCount: count,
            stopped: true,
            ...(state.activeRecordAfterMsgAt !== undefined
              ? { afterMsgAt: state.activeRecordAfterMsgAt }
              : {}),
            ...(state.activeRecordAfterMsgRandoms?.length
              ? { afterMsgRandoms: state.activeRecordAfterMsgRandoms }
              : {}),
          };
        }
        clearActiveSegment(state);
      }
      this.prune(now);
      return;
    }
    if (event.speaking || event.expiresAt <= now) return;
    const { uid } = event;
    this.prune(now);
    const state = this.peerState(uid);
    const eventAtMs = event.expiresAt - INPUT_STATUS_MS;
    if (eventAtMs > 0 && eventAtMs < state.lastEventAt) return;
    const continuousTyping = now - state.lastSeenAt < INPUT_STATUS_ACTIVE_GAP_MS;
    const withinNotifyCooldown = now - state.lastNotifiedAt < INPUT_STATUS_NOTIFY_COOLDOWN_MS;
    const withinPostMessageCooldown =
      now - state.lastMessageAt < INPUT_STATUS_AFTER_MESSAGE_COOLDOWN_MS;
    state.lastSeenAt = now;
    state.lastEventAt = Math.max(state.lastEventAt, eventAtMs);

    if (!continuousTyping && !withinNotifyCooldown && !withinPostMessageCooldown) {
      state.lastNotifiedAt = now;
      event.notify = true;
    }

    const db = this.open();
    const continuousRecord =
      now - state.lastRecordSeenAt < INPUT_STATUS_ACTIVE_GAP_MS &&
      state.activeRecordId !== undefined &&
      state.activeRecordStart !== undefined;
    state.lastRecordSeenAt = now;

    if (continuousRecord) {
      const id = state.activeRecordId!;
      const start = state.activeRecordStart!;
      const end = Math.max(state.activeRecordEnd ?? start, now);
      const count = (state.activeRecordCount ?? 1) + 1;
      db.prepare(
        'UPDATE history SET ended_at = MAX(COALESCE(ended_at, at), ?), sample_count = sample_count + 1 WHERE id = ?',
      ).run(end, id);
      state.activeRecordEnd = end;
      state.activeRecordCount = count;
      event.record = {
        id,
        uid,
        at: start,
        endedAt: end,
        sampleCount: count,
        stopped: false,
        ...(state.activeRecordAfterMsgAt !== undefined
          ? { afterMsgAt: state.activeRecordAfterMsgAt }
          : {}),
        ...(state.activeRecordAfterMsgRandoms?.length
          ? { afterMsgRandoms: state.activeRecordAfterMsgRandoms }
          : {}),
      };
    } else {
      const attachAnchor =
        state.lastMessageTimeMs !== undefined &&
        !(eventAtMs > 0 && eventAtMs < state.lastMessageTimeMs);
      const afterMsgAt = attachAnchor ? state.lastMessageTimeMs : undefined;
      const afterMsgRandoms =
        attachAnchor && state.lastMessageRandoms?.length
          ? [...state.lastMessageRandoms]
          : undefined;
      const result = db
        .prepare(
          'INSERT INTO history(uid, at, ended_at, sample_count, has_stopped, after_msg_at, after_msg_random) VALUES(?, ?, ?, 1, 0, ?, ?)',
        )
        .run(
          uid,
          now,
          now,
          afterMsgAt ?? null,
          afterMsgRandoms?.length ? afterMsgRandoms.join(',') : null,
        );
      const id = Number(result.lastInsertRowid);
      state.activeRecordId = id;
      state.activeRecordStart = now;
      state.activeRecordEnd = now;
      state.activeRecordCount = 1;
      state.activeRecordAfterMsgAt = afterMsgAt;
      state.activeRecordAfterMsgRandoms = afterMsgRandoms;
      event.recorded = true;
      event.record = {
        id,
        uid,
        at: now,
        endedAt: now,
        sampleCount: 1,
        stopped: false,
        ...(afterMsgAt !== undefined ? { afterMsgAt } : {}),
        ...(afterMsgRandoms?.length ? { afterMsgRandoms } : {}),
      };
    }

    if (recordBadge && !(eventAtMs > 0 && eventAtMs <= state.lastMessageAt)) {
      db.prepare(
        `INSERT INTO badge_state(uid, unseen_at, seen_at) VALUES(?, ?, 0)
         ON CONFLICT(uid) DO UPDATE SET unseen_at = MAX(unseen_at, excluded.unseen_at)`,
      ).run(uid, now);
    }
  }

  /** 按可见聊天窗口的时间范围（Unix 毫秒）查询输入状态段，命中 `(uid, at, id)` 索引。 */
  listInRange(uid: string, minTime: number, maxTime: number, limit = 500): InputStatusEventWire[] {
    if (!uid || !this.hasStore() || maxTime < minTime) return [];
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const rows = this.open()
      .prepare(
        `SELECT id, uid, at, ended_at, sample_count, has_stopped, after_msg_at, after_msg_random
         FROM history
         WHERE uid = ? AND at >= ? AND at <= ?
         ORDER BY at ASC, id ASC
         LIMIT ?`,
      )
      .all(uid, minTime, maxTime, safeLimit) as Array<{
      id: number;
      uid: string;
      at: number;
      ended_at: number | null;
      sample_count: number | null;
      has_stopped: number | null;
      after_msg_at: number | null;
      after_msg_random: string | null;
    }>;
    return rows.map((row) => {
      const at = Number(row.at);
      const afterMsgAt = row.after_msg_at == null ? undefined : Number(row.after_msg_at);
      const afterMsgRandoms = parseAfterMsgRandoms(row.after_msg_random);
      return {
        id: Number(row.id),
        uid: String(row.uid),
        at,
        endedAt: row.ended_at == null ? at : Math.max(at, Number(row.ended_at)),
        sampleCount: Math.max(1, Number(row.sample_count ?? 1)),
        stopped: Number(row.has_stopped ?? 0) === 1,
        ...(afterMsgAt !== undefined && Number.isFinite(afterMsgAt) && afterMsgAt > 0
          ? { afterMsgAt }
          : {}),
        ...(afterMsgRandoms ? { afterMsgRandoms } : {}),
      };
    });
  }

  dispose(): void {
    this.peers.clear();
    this.db?.close();
    this.db = undefined;
  }
}
