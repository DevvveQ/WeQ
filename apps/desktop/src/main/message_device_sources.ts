import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { QqClientPlatform, QqClientProduct } from '@weq/codec/qq-client-builds';
import {
  normalizePositiveInt,
  type MessageDeviceOverride,
  type MessageDeviceSourceRecord,
  type MessageDeviceSourceWire,
} from '../shared/message_device_source';

const requireHere = createRequire(import.meta.url);
const MAX_SOURCE_ROWS = 50_000;
const PRUNE_EVERY_WRITES = 500;
const LOOKUP_CHUNK_SIZE = 400;

export interface LiveDeviceSourceInput {
  kind: 'group' | 'c2c';
  conv: string;
  msgSeq: string;
  msgRandom?: string;
  fromAppId?: number;
  fromInstId?: number;
  capturedAt: number;
}

/**
 * 完整模式代理实时捕获的消息发送端来源索引与用户手动标注表。
 *
 * 按需打开 SQLite：从未写入来源或标注时不创建文件、查询直接返回空，保持零启动和零空转开销。
 */
export class MessageDeviceSourceStore {
  private db?: DatabaseSync;
  private writesSincePrune = 0;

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
        CREATE TABLE IF NOT EXISTS message_device_sources (
          kind TEXT NOT NULL,
          conv TEXT NOT NULL,
          msg_seq TEXT NOT NULL,
          msg_random TEXT NOT NULL DEFAULT '',
          from_app_id INTEGER,
          from_inst_id INTEGER,
          captured_at INTEGER NOT NULL,
          PRIMARY KEY (kind, conv, msg_seq)
        );
        CREATE INDEX IF NOT EXISTS idx_device_sources_captured_at
          ON message_device_sources(captured_at);
        CREATE TABLE IF NOT EXISTS client_build_overrides (
          sub_app_id TEXT PRIMARY KEY,
          platform TEXT NOT NULL,
          product TEXT,
          label TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );`);
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  recordBatch(entries: readonly LiveDeviceSourceInput[]): number {
    const valid = entries.flatMap((entry) => {
      const fromAppId = normalizePositiveInt(entry.fromAppId) ?? null;
      const fromInstId = normalizePositiveInt(entry.fromInstId) ?? null;
      if (
        !entry.conv ||
        !entry.msgSeq ||
        !/^\d{1,20}$/.test(entry.msgSeq) ||
        entry.msgSeq === '0' ||
        (fromAppId === null && fromInstId === null)
      )
        return [];
      return [
        {
          kind: entry.kind,
          conv: entry.conv,
          msgSeq: entry.msgSeq,
          msgRandom: entry.msgRandom && entry.msgRandom !== '0' ? entry.msgRandom : '',
          fromAppId,
          fromInstId,
          capturedAt:
            Number.isSafeInteger(entry.capturedAt) && entry.capturedAt > 0
              ? entry.capturedAt
              : Date.now(),
        },
      ];
    });
    if (!valid.length) return 0;

    const db = this.open();
    const insert = db.prepare(
      `INSERT INTO message_device_sources (
        kind, conv, msg_seq, msg_random, from_app_id, from_inst_id, captured_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kind, conv, msg_seq) DO UPDATE SET
        msg_random = CASE WHEN excluded.msg_random != '' THEN excluded.msg_random ELSE message_device_sources.msg_random END,
        from_app_id = COALESCE(excluded.from_app_id, message_device_sources.from_app_id),
        from_inst_id = COALESCE(excluded.from_inst_id, message_device_sources.from_inst_id),
        captured_at = excluded.captured_at`,
    );
    db.exec('BEGIN');
    try {
      for (const row of valid) {
        insert.run(
          row.kind,
          row.conv,
          row.msgSeq,
          row.msgRandom,
          row.fromAppId,
          row.fromInstId,
          row.capturedAt,
        );
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    this.writesSincePrune += valid.length;
    if (this.writesSincePrune >= PRUNE_EVERY_WRITES) {
      this.writesSincePrune = 0;
      const countRow = db.prepare('SELECT COUNT(*) AS count FROM message_device_sources').get() as
        | { count: number }
        | undefined;
      const excess = (countRow?.count ?? 0) - MAX_SOURCE_ROWS;
      if (excess > 0) {
        db.prepare(
          `DELETE FROM message_device_sources WHERE rowid IN (
            SELECT rowid FROM message_device_sources ORDER BY captured_at ASC LIMIT ?
          )`,
        ).run(excess);
      }
    }
    return valid.length;
  }

  lookupBatch(
    kind: 'group' | 'c2c',
    conv: string,
    seqs: readonly string[],
  ): Map<string, MessageDeviceSourceWire> {
    const out = new Map<string, MessageDeviceSourceWire>();
    if (!this.hasStore() || !conv || !seqs.length) return out;
    const unique = [...new Set(seqs.filter((seq) => seq && seq !== '0'))];
    if (!unique.length) return out;

    const db = this.open();
    for (let offset = 0; offset < unique.length; offset += LOOKUP_CHUNK_SIZE) {
      const chunk = unique.slice(offset, offset + LOOKUP_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT msg_seq, from_app_id, from_inst_id
           FROM message_device_sources
           WHERE kind = ? AND conv = ? AND msg_seq IN (${placeholders})`,
        )
        .all(kind, conv, ...chunk) as Array<{
        msg_seq: string;
        from_app_id: number | null;
        from_inst_id: number | null;
      }>;
      for (const row of rows) {
        const source: MessageDeviceSourceWire = {};
        if (row.from_app_id && row.from_app_id > 0) source.fromAppId = row.from_app_id;
        if (row.from_inst_id && row.from_inst_id > 0) source.fromInstId = row.from_inst_id;
        if (source.fromAppId || source.fromInstId) out.set(row.msg_seq, source);
      }
    }
    return out;
  }

  getForMessage(
    kind: 'group' | 'c2c',
    conv: string,
    msgSeq: string,
  ): MessageDeviceSourceRecord | null {
    if (!this.hasStore() || !conv || !msgSeq || msgSeq === '0') return null;
    const row = this.open()
      .prepare(
        `SELECT from_app_id, from_inst_id, captured_at
         FROM message_device_sources
         WHERE kind = ? AND conv = ? AND msg_seq = ?`,
      )
      .get(kind, conv, msgSeq) as
      | { from_app_id: number | null; from_inst_id: number | null; captured_at: number }
      | undefined;
    if (!row) return null;
    const result: MessageDeviceSourceRecord = { capturedAt: row.captured_at };
    if (row.from_app_id && row.from_app_id > 0) result.fromAppId = row.from_app_id;
    if (row.from_inst_id && row.from_inst_id > 0) result.fromInstId = row.from_inst_id;
    return result.fromAppId || result.fromInstId ? result : null;
  }

  listOverrides(): Record<string, MessageDeviceOverride> {
    if (!this.hasStore()) return {};
    const rows = this.open()
      .prepare(
        `SELECT sub_app_id, platform, product, label, updated_at
         FROM client_build_overrides`,
      )
      .all() as Array<{
      sub_app_id: string;
      platform: QqClientPlatform | 'unknown';
      product: QqClientProduct | null;
      label: string;
      updated_at: number;
    }>;
    const out: Record<string, MessageDeviceOverride> = {};
    for (const row of rows) {
      out[row.sub_app_id] = {
        subAppId: row.sub_app_id,
        platform: row.platform,
        ...(row.product ? { product: row.product } : {}),
        label: row.label,
        updatedAt: row.updated_at,
      };
    }
    return out;
  }

  setOverride(input: {
    subAppId: string;
    platform: QqClientPlatform | 'unknown';
    product?: QqClientProduct;
    label: string;
    updatedAt?: number;
  }): MessageDeviceOverride {
    const subAppId = String(normalizePositiveInt(input.subAppId) ?? '');
    if (!subAppId) throw new Error('无效的客户端构建号');
    const label = input.label.trim().slice(0, 80);
    const updatedAt = input.updatedAt ?? Date.now();
    this.open()
      .prepare(
        `INSERT INTO client_build_overrides (sub_app_id, platform, product, label, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(sub_app_id) DO UPDATE SET
           platform = excluded.platform,
           product = excluded.product,
           label = excluded.label,
           updated_at = excluded.updated_at`,
      )
      .run(subAppId, input.platform, input.product ?? null, label, updatedAt);
    return {
      subAppId,
      platform: input.platform,
      ...(input.product ? { product: input.product } : {}),
      label,
      updatedAt,
    };
  }

  deleteOverride(subAppId: string): boolean {
    if (!this.hasStore()) return false;
    const id = String(normalizePositiveInt(subAppId) ?? '');
    if (!id) return false;
    const result = this.open()
      .prepare('DELETE FROM client_build_overrides WHERE sub_app_id = ?')
      .run(id);
    return Number(result.changes) > 0;
  }

  dispose(): void {
    this.db?.close();
    this.db = undefined;
  }
}
