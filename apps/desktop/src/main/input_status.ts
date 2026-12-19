import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { INPUT_STATUS_MS, type QqLiveBusinessEvent } from '../shared/qq_live_business';

const requireHere = createRequire(import.meta.url);
type Options = { record: boolean; system: boolean };
type NotificationMode = 'off' | 'contacts' | 'all';
type InputEvent = Extract<QqLiveBusinessEvent, { kind: 'input-status' }>;
const pageSize = 50;

/** 连续输入/短暂停顿的合并间隔（毫秒）：既用于静默续期，也用于合并本地输入历史记录。 */
export const INPUT_STATUS_ACTIVE_GAP_MS = 30_000;
/** 同一联系人输入状态通知的最小冷却期（毫秒），避免短时间内反复弹窗。 */
export const INPUT_STATUS_NOTIFY_COOLDOWN_MS = 90_000;
/** 收到对方私聊新消息后的输入通知静默期（毫秒），避免与消息通知交替刷屏。 */
export const INPUT_STATUS_AFTER_MESSAGE_COOLDOWN_MS = 30_000;

interface PeerState {
  lastSeenAt: number;
  lastEventAt: number;
  lastNotifiedAt: number;
  lastRecordSeenAt: number;
  lastMessageAt: number;
}

const PRUNE_AFTER_MS = Math.max(
  INPUT_STATUS_ACTIVE_GAP_MS,
  INPUT_STATUS_NOTIFY_COOLDOWN_MS,
  INPUT_STATUS_AFTER_MESSAGE_COOLDOWN_MS,
);

export class InputStatusStore {
  private db?: DatabaseSync;
  private readonly peers = new Map<string, PeerState>();
  private mode?: NotificationMode;

  constructor(private readonly path: string) {}

  private open() {
    if (this.db) return this.db;
    mkdirSync(dirname(this.path), { recursive: true });
    const { DatabaseSync } = requireHere('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS notification_mode(id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS settings(uid TEXT PRIMARY KEY, record INTEGER NOT NULL, system INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY, uid TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS history_peer ON history(uid,id);`);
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

  notificationMode(): NotificationMode {
    if (this.mode) return this.mode;
    const value = this.open().prepare('SELECT mode FROM notification_mode WHERE id=1').get()?.mode;
    this.mode = value === 'off' || value === 'all' ? value : 'contacts';
    return this.mode;
  }

  setNotificationMode(mode: NotificationMode) {
    this.open().prepare('INSERT OR REPLACE INTO notification_mode VALUES(1,?)').run(mode);
    this.mode = mode;
    return mode;
  }

  contactSettings(uid: string): Options {
    const row = this.open().prepare('SELECT record,system FROM settings WHERE uid=?').get(uid);
    return { record: !!row?.record, system: !!row?.system };
  }

  settings(uid: string): Options {
    const options = this.contactSettings(uid);
    const mode = this.notificationMode();
    if (mode !== 'contacts') options.system = mode === 'all';
    return options;
  }

  set(uid: string, key: keyof Options, value: boolean) {
    const next = { ...this.contactSettings(uid), [key]: value };
    if (next.record || next.system) {
      this.open()
        .prepare('INSERT OR REPLACE INTO settings VALUES(?,?,?)')
        .run(uid, +next.record, +next.system);
    } else {
      this.open().prepare('DELETE FROM settings WHERE uid=?').run(uid);
    }
    return next;
  }

  /**
   * 对方发出私聊消息后，本轮输入已转化为消息：
   * 重置活跃输入与记录段落，并进入发消息后的短静默期，避免连发消息时交替弹窗。
   */
  observeIncomingMessage(uid: string, now: number): void {
    if (!uid) return;
    const state = this.peerState(uid);
    state.lastMessageAt = Math.max(state.lastMessageAt, now);
    state.lastSeenAt = Number.NEGATIVE_INFINITY;
    state.lastEventAt = Number.NEGATIVE_INFINITY;
    state.lastRecordSeenAt = Number.NEGATIVE_INFINITY;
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

  observe(event: InputEvent, now: number) {
    if (event.stopped) {
      const state = this.peers.get(event.uid);
      if (state && event.expiresAt >= state.lastEventAt) {
        state.lastEventAt = event.expiresAt;
        state.lastSeenAt = Number.NEGATIVE_INFINITY;
        state.lastRecordSeenAt = Number.NEGATIVE_INFINITY;
      }
      this.prune(now);
      return;
    }
    if (event.speaking || event.expiresAt <= now) return;
    const { uid } = event;
    this.prune(now);
    const state = this.peerState(uid);
    const continuousTyping = now - state.lastSeenAt < INPUT_STATUS_ACTIVE_GAP_MS;
    const withinNotifyCooldown = now - state.lastNotifiedAt < INPUT_STATUS_NOTIFY_COOLDOWN_MS;
    const withinPostMessageCooldown =
      now - state.lastMessageAt < INPUT_STATUS_AFTER_MESSAGE_COOLDOWN_MS;
    state.lastSeenAt = now;
    state.lastEventAt = Math.max(state.lastEventAt, event.expiresAt - INPUT_STATUS_MS);

    if (!continuousTyping && !withinNotifyCooldown && !withinPostMessageCooldown) {
      state.lastNotifiedAt = now;
      event.notify = true;
    }

    const continuousRecord = now - state.lastRecordSeenAt < INPUT_STATUS_ACTIVE_GAP_MS;
    state.lastRecordSeenAt = now;
    if (continuousRecord) return;
    const hasStore = this.db !== undefined || existsSync(this.path);
    if (!hasStore) return;
    if (this.contactSettings(uid).record) {
      this.open().prepare('INSERT INTO history(uid,at) VALUES(?,?)').run(uid, now);
      event.recorded = true;
    }
  }

  list(uid: string, before = Number.MAX_SAFE_INTEGER) {
    const rows = this.open()
      .prepare('SELECT id,at FROM history WHERE uid=? AND id<? ORDER BY id DESC LIMIT ?')
      .all(uid, before, pageSize + 1);
    const items = rows
      .slice(0, pageSize)
      .map((row) => ({ id: Number(row.id), at: Number(row.at) }));
    return { items, next: rows.length > pageSize ? items.at(-1)?.id : undefined };
  }

  dispose() {
    this.peers.clear();
    this.db?.close();
    this.db = undefined;
    this.mode = undefined;
  }
}
