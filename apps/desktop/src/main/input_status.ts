import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { QqLiveBusinessEvent } from '../shared/qq_live_business';

const requireHere = createRequire(import.meta.url);
type Options = { record: boolean; system: boolean };
type NotificationMode = 'off' | 'contacts' | 'all';
type InputEvent = Extract<QqLiveBusinessEvent, { kind: 'input-status' }>;
const pageSize = 50;

export class InputStatusStore {
  private db?: DatabaseSync;
  private readonly active = new Map<string, number>();
  private enabled?: boolean;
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

  notificationMode(): NotificationMode {
    if (this.mode) return this.mode;
    const value = this.open().prepare('SELECT mode FROM notification_mode WHERE id=1').get()?.mode;
    this.mode = value === 'off' || value === 'all' ? value : 'contacts';
    return this.mode;
  }

  setNotificationMode(mode: NotificationMode) {
    this.open().prepare('INSERT OR REPLACE INTO notification_mode VALUES(1,?)').run(mode);
    this.mode = mode;
    this.enabled = undefined;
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
      if (this.notificationMode() !== 'all') this.active.delete(uid);
    }
    this.enabled = undefined;
    return next;
  }

  observe(event: InputEvent, now: number) {
    if (event.speaking || event.expiresAt <= now) return;
    this.enabled ??=
      (this.db !== undefined || existsSync(this.path)) &&
      (this.notificationMode() === 'all' ||
        !!this.open().prepare('SELECT 1 FROM settings LIMIT 1').get());
    if (!this.enabled) return;
    const { uid, expiresAt } = event;
    const previous = this.active.get(uid) ?? 0;
    if (previous > now) {
      this.active.set(uid, Math.max(previous, expiresAt));
      return;
    }
    const options = this.settings(uid);
    if (!options.record && !options.system) return;
    for (const [peer, end] of this.active) if (end <= now) this.active.delete(peer);
    this.active.set(uid, expiresAt);
    event.notify = options.system;
    if (options.record) {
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
    this.active.clear();
    this.db?.close();
    this.db = undefined;
    this.mode = undefined;
    this.enabled = undefined;
  }
}
