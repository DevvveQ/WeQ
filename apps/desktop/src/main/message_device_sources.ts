import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type { DevicesLiveSummary } from '@weq/service';
import type {
  QqClientBuildCatalog,
  QqClientPlatform,
  QqClientProduct,
} from '@weq/codec/qq-client-builds';
import {
  deviceSummaryKey,
  normalizeHostPlatform,
  normalizePositiveInt,
  normalizeSendOrigin,
  resolveDeviceSourcePresentation,
  supportsDeviceForm,
  type DeviceHostPlatform,
  type DeviceSourceForm,
  type MessageDeviceOverride,
  type MessageDeviceSourceRecord,
  type MessageDeviceSourceWire,
  type MessageSendOrigin,
  type OfflineClientClusterKind,
} from '../shared/message_device_source';

const VALID_LIVE_CLUSTERS = new Set<OfflineClientClusterKind>([
  'android-main',
  'ios-ipad',
  'desktop',
  'bot',
]);

function parseLiveCluster(value: string | null | undefined): OfflineClientClusterKind | undefined {
  return value && VALID_LIVE_CLUSTERS.has(value as OfflineClientClusterKind)
    ? (value as OfflineClientClusterKind)
    : undefined;
}

// 旧缓存的 android-main 可能只命中 41 或 55，缺少原始字段，无法重算。
const ANDROID_PAIR = 'android-41-55';
function readLiveCluster(value: string | null): OfflineClientClusterKind | undefined {
  if (value === ANDROID_PAIR) return 'android-main';
  return value === 'android-main' ? undefined : parseLiveCluster(value);
}

function parseElemTags(value: string | null | undefined): number[] | undefined {
  if (!value) return undefined;
  const tags = value
    .split(',')
    .map((part) => Number(part))
    .filter((tag) => Number.isSafeInteger(tag) && tag > 0);
  return tags.length ? tags : undefined;
}

export function toDeviceSourceWire(
  record: MessageDeviceSourceWire | MessageDeviceSourceRecord,
): MessageDeviceSourceWire {
  return {
    ...(record.fromAppId ? { fromAppId: record.fromAppId } : {}),
    ...(record.fromInstId ? { fromInstId: record.fromInstId } : {}),
    ...(record.liveCluster ? { liveCluster: record.liveCluster } : {}),
    ...(record.elemTags?.length ? { elemTags: record.elemTags } : {}),
    ...(record.clientSeq ? { clientSeq: record.clientSeq } : {}),
    ...(record.sentFromWeq ? { sentFromWeq: true as const } : {}),
    ...(record.hostPlatform ? { hostPlatform: record.hostPlatform } : {}),
    ...(record.sendOrigin ? { sendOrigin: record.sendOrigin } : {}),
  };
}

const requireHere = createRequire(import.meta.url);
const LOOKUP_CHUNK_SIZE = 400;

export function mergeDeviceSourceWire(
  existing: MessageDeviceSourceWire | undefined,
  extra: MessageDeviceSourceWire,
): MessageDeviceSourceWire | null {
  if (!existing) return extra;
  let merged: MessageDeviceSourceWire | null = null;
  for (const [key, value] of Object.entries(extra) as Array<
    [keyof MessageDeviceSourceWire, unknown]
  >) {
    if (value === undefined || existing[key] !== undefined) continue;
    if (!merged) merged = { ...existing };
    (merged as Record<string, unknown>)[key] = value;
  }
  return merged;
}

const PENDING_WEQ_SEND_LIMIT = 512;
const PENDING_WEQ_SEND_ACTIVE_TTL_MS = 60_000;
const PENDING_WEQ_SEND_CONFIRMED_TTL_MS = 30_000;

interface PendingWeqSendMeta {
  hostPlatform?: DeviceHostPlatform;
  sendOrigin?: MessageSendOrigin;
  expiresAt: number;
}

/**
 * 追踪本机 WeQ 正在发出的消息（按 `kind:conv:msgRandom` 精确匹配），
 * 防止服务端回推 `MsgPush` 先于 `retainSent` 落库时短暂缺少宿主系统与发送来源。
 */
export class PendingWeqSendTracker {
  private readonly entries = new Map<string, PendingWeqSendMeta>();

  private key(
    kind: 'group' | 'c2c',
    conv: string,
    msgRandom: string | number | undefined,
  ): string | null {
    if (!conv) return null;
    const text =
      typeof msgRandom === 'number'
        ? Number.isSafeInteger(msgRandom) && msgRandom > 0
          ? String(msgRandom)
          : ''
        : (msgRandom?.trim() ?? '');
    if (!text || text === '0' || !/^\d{1,20}$/.test(text)) return null;
    return `${kind}:${conv}:${text}`;
  }

  private prune(now: number): void {
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(k);
    }
    while (this.entries.size >= PENDING_WEQ_SEND_LIMIT) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  begin(
    kind: 'group' | 'c2c',
    conv: string,
    random: number | undefined,
    meta: { hostPlatform?: DeviceHostPlatform; sendOrigin?: MessageSendOrigin },
    now = Date.now(),
  ): {
    refresh: (at?: number) => void;
    finish: (confirmedRandom?: number, doneAt?: number) => void;
  } {
    const initialKey = this.key(kind, conv, random);
    let activeEntry: PendingWeqSendMeta | undefined;
    if (initialKey) {
      this.prune(now);
      activeEntry = { ...meta, expiresAt: now + PENDING_WEQ_SEND_ACTIVE_TTL_MS };
      this.entries.delete(initialKey);
      this.entries.set(initialKey, activeEntry);
    }
    return {
      refresh: (at = Date.now()) => {
        if (!initialKey || !activeEntry) return;
        if (this.entries.get(initialKey) !== activeEntry) return;
        activeEntry.expiresAt = at + PENDING_WEQ_SEND_ACTIVE_TTL_MS;
        this.entries.delete(initialKey);
        this.entries.set(initialKey, activeEntry);
      },
      finish: (confirmedRandom, doneAt = Date.now()) => {
        const confirmedKey = this.key(kind, conv, confirmedRandom);
        if (!confirmedKey) {
          if (initialKey && activeEntry && this.entries.get(initialKey) === activeEntry) {
            this.entries.delete(initialKey);
          }
          return;
        }
        if (initialKey && activeEntry && this.entries.get(initialKey) === activeEntry) {
          this.entries.delete(initialKey);
        }
        this.prune(doneAt);
        const confirmedEntry: PendingWeqSendMeta = {
          ...meta,
          expiresAt: doneAt + PENDING_WEQ_SEND_CONFIRMED_TTL_MS,
        };
        this.entries.delete(confirmedKey);
        this.entries.set(confirmedKey, confirmedEntry);
      },
    };
  }

  match(
    kind: 'group' | 'c2c',
    conv: string,
    msgRandom: string | number | undefined,
    now = Date.now(),
  ): Pick<MessageDeviceSourceWire, 'sentFromWeq' | 'hostPlatform' | 'sendOrigin'> | null {
    if (!this.entries.size) return null;
    const key = this.key(kind, conv, msgRandom);
    if (!key) return null;
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return null;
    }
    return {
      sentFromWeq: true,
      ...(entry.hostPlatform ? { hostPlatform: entry.hostPlatform } : {}),
      ...(entry.sendOrigin ? { sendOrigin: entry.sendOrigin } : {}),
    };
  }

  enrich(sources: readonly LiveDeviceSourceInput[], now = Date.now()): LiveDeviceSourceInput[] {
    if (!this.entries.size || !sources.length) return sources as LiveDeviceSourceInput[];
    let changed = false;
    const result = sources.map((source) => {
      if (!source.isSelf || source.sentFromWeq) return source;
      const matched = this.match(source.kind, source.conv, source.msgRandom, now);
      if (!matched) return source;
      changed = true;
      return {
        ...source,
        sentFromWeq: true,
        ...(matched.hostPlatform && !source.hostPlatform
          ? { hostPlatform: matched.hostPlatform }
          : {}),
        ...(matched.sendOrigin && !source.sendOrigin ? { sendOrigin: matched.sendOrigin } : {}),
      };
    });
    return changed ? result : (sources as LiveDeviceSourceInput[]);
  }
}

export interface LiveDeviceSourceInput {
  senderUid?: string;
  kind: 'group' | 'c2c';
  conv: string;
  msgSeq: string;
  msgRandom?: string;
  fromAppId?: number;
  fromInstId?: number;
  liveCluster?: OfflineClientClusterKind;
  elemTags?: number[];
  clientSeq?: number;
  /** 标记本账号自己发出（含他端与 WeQ 回推）；汇总年度报告时避免把 WeqBot 簇 A 计入好友/真实端分布。 */
  isSelf?: boolean;
  /** 标记本机 WeQ 确认发送的消息（抑制簇 A 并在详情注明发送方式）。 */
  sentFromWeq?: boolean;
  /** 本机 WeQ 发送时的宿主系统（供无 `from_inst_id` 的私聊显示与归属宿主统计）。 */
  hostPlatform?: DeviceHostPlatform;
  /** 本机 WeQ 发起发送的入口来源（仅留档与详情排障）。 */
  sendOrigin?: MessageSendOrigin;
  capturedAt: number;
}

export interface LiveDeviceSourceCountRow {
  fromAppId: number | null;
  fromInstId: number | null;
  liveCluster: OfflineClientClusterKind | null;
  hostPlatform: DeviceHostPlatform | null;
  isSelf: boolean;
  sentFromWeq: boolean;
  count: number;
}

export interface DeviceCaptureCoverage {
  hasRecords: boolean;
  earliestAt: number | null;
  latestAt: number | null;
  prevAt: number | null;
  nextAt: number | null;
}

const MAX_SQLITE_INT64 = (1n << 63n) - 1n;
const FLAG_IS_SELF = 1;
const FLAG_SENT_FROM_WEQ = 2;

function parsePositiveInt64(value: string | null | undefined): bigint | null {
  if (!value) return null;
  const text = value.trim();
  if (!/^\d{1,20}$/.test(text)) return null;
  try {
    const parsed = BigInt(text);
    return parsed > 0n && parsed <= MAX_SQLITE_INT64 ? parsed : null;
  } catch {
    return null;
  }
}

export function canQueryDeviceSource(seq: string | undefined): seq is string {
  return parsePositiveInt64(seq) !== null;
}

function parseOptionalRandomInt64(value: string | null | undefined): bigint | null {
  if (!value) return null;
  const text = value.trim();
  if (!text || text === '0') return null;
  return parsePositiveInt64(text);
}

class SqliteDict {
  private strToId = new Map<string, number>();
  private idToStr = new Map<number, string>();
  private readonly getIdStmt;
  private readonly putStmt;
  private readonly getValStmt;

  constructor(db: DatabaseSync, table: string) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${table}(id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL)`,
    );
    this.getIdStmt = db.prepare(`SELECT id FROM ${table} WHERE val=?`);
    this.putStmt = db.prepare(`INSERT INTO ${table}(val) VALUES(?)`);
    this.getValStmt = db.prepare(`SELECT val FROM ${table} WHERE id=?`);
  }

  lookup(value: string): number | undefined {
    const cached = this.strToId.get(value);
    if (cached !== undefined) return cached;
    const row = this.getIdStmt.get(value) as { id: number } | undefined;
    if (!row) return undefined;
    const id = Number(row.id);
    this.strToId.set(value, id);
    this.idToStr.set(id, value);
    return id;
  }

  intern(value: string): number {
    const existing = this.lookup(value);
    if (existing !== undefined) return existing;
    const id = Number(this.putStmt.run(value).lastInsertRowid);
    this.strToId.set(value, id);
    this.idToStr.set(id, value);
    return id;
  }

  internOpt(value: string | null | undefined): number | null {
    return value ? this.intern(value) : null;
  }

  getStr(id: number | null | undefined): string | null {
    if (id === null || id === undefined) return null;
    const num = Number(id);
    const cached = this.idToStr.get(num);
    if (cached !== undefined) return cached;
    const row = this.getValStmt.get(num) as { val: string } | undefined;
    if (!row) return null;
    this.idToStr.set(num, row.val);
    this.strToId.set(row.val, num);
    return row.val;
  }

  clear(): void {
    this.strToId.clear();
    this.idToStr.clear();
  }
}

type DeviceSourceDicts = {
  conv: SqliteDict;
  sender: SqliteDict;
  tags: SqliteDict;
  cluster: SqliteDict;
  host: SqliteDict;
  origin: SqliteDict;
};

const SUMMARIZE_BY_WINDOW_WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { path, startSec, endSec } = workerData;
let db;
try {
  db = new DatabaseSync(path, { readOnly: true });
  db.exec('PRAGMA busy_timeout=3000; PRAGMA query_only=ON;');
  const hasV2 = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_device_sources_v2'").get(),
  );
  if (!hasV2) {
    parentPort.postMessage({ legacy: true });
  } else {
    const conditions = [];
    const params = [];
    if (startSec > 0) {
      conditions.push('captured_at >= ?');
      params.push(startSec * 1000);
    }
    if (endSec > 0) {
      conditions.push('captured_at < ?');
      params.push(endSec * 1000);
    }
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const clusters = new Map(
      db.prepare('SELECT id, val FROM dict_cluster').all().map((r) => [Number(r.id), r.val]),
    );
    const hosts = new Map(
      db.prepare('SELECT id, val FROM dict_host').all().map((r) => [Number(r.id), r.val]),
    );
    const rows = db
      .prepare(
        'SELECT from_app_id, from_inst_id, cluster_id, host_id, flags, COUNT(*) AS count ' +
          'FROM message_device_sources_v2 ' +
          where +
          ' GROUP BY from_app_id, from_inst_id, cluster_id, host_id, flags',
      )
      .all(...params);
    parentPort.postMessage({
      rows: rows.map((row) => ({
        fromAppId: row.from_app_id,
        fromInstId: row.from_inst_id,
        clusterVal: row.cluster_id == null ? null : (clusters.get(Number(row.cluster_id)) ?? null),
        hostVal: row.host_id == null ? null : (hosts.get(Number(row.host_id)) ?? null),
        flags: Number(row.flags ?? 0),
        count: Number(row.count ?? 0),
      })),
    });
  }
} catch (error) {
  parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
} finally {
  try {
    if (db) db.close();
  } catch {}
}
`;

type RawWindowWorkerRow = {
  fromAppId: number | null;
  fromInstId: number | null;
  clusterVal: string | null;
  hostVal: string | null;
  flags: number;
  count: number;
};

type WindowWorkerReply = { legacy: true } | { error: string } | { rows: RawWindowWorkerRow[] };

/**
 * 完整模式代理实时捕获的消息发送端来源索引（按账号隔离，暂不设行数上限）。
 *
 * 按需打开 SQLite：从未写入来源时不创建文件、查询直接返回空，保持零启动和零空转开销。
 * 表结构采用整数化 + 低基数字典表 + WITHOUT ROWID + INCREMENTAL 回收，避免重度群聊下体积快速膨胀。
 */
export class MessageDeviceSourceStore {
  private db?: DatabaseSync;
  private dicts?: DeviceSourceDicts;

  constructor(private readonly path: string) {}

  private hasStore(): boolean {
    return this.db !== undefined || existsSync(this.path);
  }

  private clearDicts(): void {
    if (!this.dicts) return;
    for (const dict of Object.values(this.dicts)) dict.clear();
  }

  private open(): DatabaseSync {
    if (this.db) return this.db;
    mkdirSync(dirname(this.path), { recursive: true });
    const { DatabaseSync } = requireHere('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`PRAGMA auto_vacuum=INCREMENTAL;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA journal_size_limit=4194304;
        CREATE TABLE IF NOT EXISTS message_device_sources_v2 (
          kind INTEGER NOT NULL,
          conv_id INTEGER NOT NULL,
          msg_seq INTEGER NOT NULL,
          msg_random INTEGER,
          from_app_id INTEGER,
          from_inst_id INTEGER,
          cluster_id INTEGER,
          tags_id INTEGER,
          client_seq INTEGER,
          flags INTEGER NOT NULL DEFAULT 0,
          host_id INTEGER,
          origin_id INTEGER,
          captured_at INTEGER NOT NULL,
          sender_id INTEGER,
          PRIMARY KEY (kind, conv_id, msg_seq)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_device_sources_v2_captured_at
          ON message_device_sources_v2(captured_at);
        CREATE INDEX IF NOT EXISTS idx_group_device_v2_sender
          ON message_device_sources_v2(sender_id, captured_at DESC) WHERE sender_id IS NOT NULL;`);
      const dicts: DeviceSourceDicts = {
        conv: new SqliteDict(db, 'dict_conv'),
        sender: new SqliteDict(db, 'dict_sender'),
        tags: new SqliteDict(db, 'dict_tags'),
        cluster: new SqliteDict(db, 'dict_cluster'),
        host: new SqliteDict(db, 'dict_host'),
        origin: new SqliteDict(db, 'dict_origin'),
      };
      this.dicts = dicts;
      // 一次性迁移旧文本宽表（兼容开发/预演版存量库），迁移后原子删除旧表并回收空洞。
      const hasLegacy = Boolean(
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_device_sources'",
          )
          .get(),
      );
      if (hasLegacy) {
        const columns = new Set(
          (
            db.prepare('PRAGMA table_info(message_device_sources)').all() as Array<{ name: string }>
          ).map((col) => col.name),
        );
        const sel = [
          'kind',
          'conv',
          'msg_seq',
          columns.has('msg_random') ? 'msg_random' : "'' AS msg_random",
          columns.has('from_app_id') ? 'from_app_id' : 'NULL AS from_app_id',
          columns.has('from_inst_id') ? 'from_inst_id' : 'NULL AS from_inst_id',
          columns.has('live_cluster') ? 'live_cluster' : 'NULL AS live_cluster',
          columns.has('elem_tags') ? 'elem_tags' : 'NULL AS elem_tags',
          columns.has('client_seq') ? 'client_seq' : 'NULL AS client_seq',
          columns.has('is_self') ? 'is_self' : '0 AS is_self',
          columns.has('sent_from_weq') ? 'sent_from_weq' : '0 AS sent_from_weq',
          columns.has('host_platform') ? 'host_platform' : 'NULL AS host_platform',
          columns.has('send_origin') ? 'send_origin' : 'NULL AS send_origin',
          'captured_at',
          columns.has('sender_uid') ? 'sender_uid' : 'NULL AS sender_uid',
        ].join(', ');
        const insertV2 = db.prepare(`INSERT OR IGNORE INTO message_device_sources_v2 (
          kind, conv_id, msg_seq, msg_random, from_app_id, from_inst_id, cluster_id, tags_id,
          client_seq, flags, host_id, origin_id, captured_at, sender_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const row of db
            .prepare(`SELECT ${sel} FROM message_device_sources`)
            .iterate() as Iterable<{
            kind: string;
            conv: string;
            msg_seq: string;
            msg_random: string | null;
            from_app_id: number | null;
            from_inst_id: number | null;
            live_cluster: string | null;
            elem_tags: string | null;
            client_seq: number | null;
            is_self: number;
            sent_from_weq: number;
            host_platform: string | null;
            send_origin: string | null;
            captured_at: number;
            sender_uid: string | null;
          }>) {
            const msgSeq = parsePositiveInt64(String(row.msg_seq));
            if (!row.conv || msgSeq === null) {
              throw new Error(`旧消息来源表包含无法无损迁移的 msg_seq: ${String(row.msg_seq)}`);
            }
            const rawRandom = row.msg_random?.trim() ?? '';
            const msgRandom = parseOptionalRandomInt64(rawRandom);
            if (rawRandom && rawRandom !== '0' && msgRandom === null) {
              throw new Error(`旧消息来源表包含无法无损迁移的 msg_random: ${rawRandom}`);
            }
            const flags =
              (row.is_self ? FLAG_IS_SELF : 0) | (row.sent_from_weq ? FLAG_SENT_FROM_WEQ : 0);
            insertV2.run(
              row.kind === 'group' ? 1 : 0,
              dicts.conv.intern(row.conv),
              msgSeq,
              msgRandom,
              normalizePositiveInt(row.from_app_id) ?? null,
              normalizePositiveInt(row.from_inst_id) ?? null,
              dicts.cluster.internOpt(row.live_cluster),
              dicts.tags.internOpt(row.elem_tags),
              normalizePositiveInt(row.client_seq) ?? null,
              flags,
              dicts.host.internOpt(row.host_platform),
              dicts.origin.internOpt(row.send_origin),
              Number(row.captured_at),
              dicts.sender.internOpt(row.sender_uid),
            );
          }
          db.exec('DROP TABLE message_device_sources;');
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          this.clearDicts();
          throw error;
        }
      }
      // 迁移已提交后再幂等转换 auto_vacuum / 回收空洞；遇并发读锁留待下次 open 重试，不把成功迁移报失败。
      const mode = Number(
        (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
      );
      if (mode !== 2) {
        try {
          db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM;');
        } catch {
          /* 下次打开时重试 */
        }
      } else if (hasLegacy) {
        try {
          db.exec('PRAGMA incremental_vacuum;');
        } catch {
          /* 下次回收时重试 */
        }
      }
      this.db = db;
      return db;
    } catch (error) {
      this.dicts = undefined;
      db.close();
      throw error;
    }
  }

  recordBatch(entries: readonly LiveDeviceSourceInput[]): number {
    const valid = entries.flatMap((entry) => {
      const msgSeq = parsePositiveInt64(entry.msgSeq);
      const fromAppId = normalizePositiveInt(entry.fromAppId) ?? null;
      const fromInstId = normalizePositiveInt(entry.fromInstId) ?? null;
      const liveCluster = parseLiveCluster(entry.liveCluster) ?? null;
      const elemTags = entry.elemTags?.length
        ? entry.elemTags.filter((tag) => Number.isSafeInteger(tag) && tag > 0).join(',')
        : null;
      const clientSeq = normalizePositiveInt(entry.clientSeq) ?? null;
      const sentFromWeq = entry.sentFromWeq ? 1 : 0;
      const hostPlatform = normalizeHostPlatform(entry.hostPlatform) ?? null;
      const sendOrigin = normalizeSendOrigin(entry.sendOrigin) ?? null;
      const isSelf = entry.isSelf || entry.sentFromWeq ? 1 : 0;
      if (
        !entry.conv ||
        msgSeq === null ||
        (fromAppId === null &&
          fromInstId === null &&
          liveCluster === null &&
          elemTags === null &&
          sentFromWeq === 0 &&
          hostPlatform === null &&
          sendOrigin === null)
      )
        return [];
      return [
        {
          kind: entry.kind === 'group' ? 1 : 0,
          senderUid: entry.kind === 'group' && !isSelf ? entry.senderUid || null : null,
          conv: entry.conv,
          msgSeq,
          msgRandom: parseOptionalRandomInt64(entry.msgRandom),
          fromAppId,
          fromInstId,
          liveCluster: liveCluster === 'android-main' ? ANDROID_PAIR : liveCluster,
          elemTags: elemTags || null,
          clientSeq,
          flags: (isSelf ? FLAG_IS_SELF : 0) | (sentFromWeq ? FLAG_SENT_FROM_WEQ : 0),
          hostPlatform,
          sendOrigin,
          capturedAt:
            Number.isSafeInteger(entry.capturedAt) && entry.capturedAt > 0
              ? entry.capturedAt
              : Date.now(),
        },
      ];
    });
    if (!valid.length) return 0;

    const db = this.open();
    const dicts = this.dicts!;
    const insert = db.prepare(
      `INSERT INTO message_device_sources_v2 (
        kind, conv_id, msg_seq, msg_random, from_app_id, from_inst_id, cluster_id, tags_id,
        client_seq, flags, host_id, origin_id, captured_at, sender_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kind, conv_id, msg_seq) DO UPDATE SET
        sender_id = COALESCE(excluded.sender_id, message_device_sources_v2.sender_id),
        msg_random = COALESCE(excluded.msg_random, message_device_sources_v2.msg_random),
        from_app_id = COALESCE(excluded.from_app_id, message_device_sources_v2.from_app_id),
        from_inst_id = COALESCE(excluded.from_inst_id, message_device_sources_v2.from_inst_id),
        cluster_id = COALESCE(excluded.cluster_id, message_device_sources_v2.cluster_id),
        tags_id = COALESCE(excluded.tags_id, message_device_sources_v2.tags_id),
        client_seq = COALESCE(excluded.client_seq, message_device_sources_v2.client_seq),
        flags = message_device_sources_v2.flags | excluded.flags,
        host_id = COALESCE(excluded.host_id, message_device_sources_v2.host_id),
        origin_id = COALESCE(excluded.origin_id, message_device_sources_v2.origin_id),
        captured_at = MIN(message_device_sources_v2.captured_at, excluded.captured_at)`,
    );
    db.exec('BEGIN');
    try {
      for (const row of valid) {
        insert.run(
          row.kind,
          dicts.conv.intern(row.conv),
          row.msgSeq,
          row.msgRandom,
          row.fromAppId,
          row.fromInstId,
          dicts.cluster.internOpt(row.liveCluster),
          dicts.tags.internOpt(row.elemTags),
          row.clientSeq,
          row.flags,
          dicts.host.internOpt(row.hostPlatform),
          dicts.origin.internOpt(row.sendOrigin),
          row.capturedAt,
          dicts.sender.internOpt(row.senderUid),
        );
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      this.clearDicts();
      throw error;
    }
    return valid.length;
  }

  recentGroupSources(uid: string): Array<{
    conv: string;
    seq: string;
    time: number;
    source: MessageDeviceSourceWire;
  }> {
    if (!this.hasStore()) return [];
    const db = this.open();
    const dicts = this.dicts!;
    const senderId = dicts.sender.lookup(uid);
    if (senderId === undefined) return [];
    const rows = db
      .prepare(`
      SELECT conv_id, CAST(msg_seq AS TEXT) AS msg_seq, captured_at, from_app_id, from_inst_id, cluster_id
      FROM message_device_sources_v2
      WHERE sender_id=? AND kind=1 AND flags=0
      ORDER BY captured_at DESC LIMIT 2048`)
      .all(senderId) as Array<{
      conv_id: number;
      msg_seq: string;
      captured_at: number;
      from_app_id: number | null;
      from_inst_id: number | null;
      cluster_id: number | null;
    }>;
    return rows.flatMap((row) => {
      const conv = dicts.conv.getStr(row.conv_id);
      if (!conv) return [];
      return [
        {
          conv,
          seq: String(row.msg_seq),
          time: Math.floor(Number(row.captured_at) / 1000),
          source: {
            fromAppId: normalizePositiveInt(row.from_app_id),
            fromInstId: normalizePositiveInt(row.from_inst_id),
            liveCluster: readLiveCluster(dicts.cluster.getStr(row.cluster_id)),
          },
        },
      ];
    });
  }

  lookupBatch(
    kind: 'group' | 'c2c',
    conv: string,
    seqs: readonly string[],
  ): Map<string, MessageDeviceSourceWire> {
    const out = new Map<string, MessageDeviceSourceWire>();
    if (!this.hasStore() || !conv || !seqs.length) return out;
    const unique = [
      ...new Set(
        seqs.map((seq) => parsePositiveInt64(seq)).filter((seq): seq is bigint => seq !== null),
      ),
    ];
    if (!unique.length) return out;

    const db = this.open();
    const dicts = this.dicts!;
    const convId = dicts.conv.lookup(conv);
    if (convId === undefined) return out;
    const kindCode = kind === 'group' ? 1 : 0;
    for (let offset = 0; offset < unique.length; offset += LOOKUP_CHUNK_SIZE) {
      const chunk = unique.slice(offset, offset + LOOKUP_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT CAST(msg_seq AS TEXT) AS msg_seq, from_app_id, from_inst_id, cluster_id, tags_id,
                  client_seq, flags, host_id, origin_id
           FROM message_device_sources_v2
           WHERE kind = ? AND conv_id = ? AND msg_seq IN (${placeholders})`,
        )
        .all(kindCode, convId, ...chunk) as Array<{
        msg_seq: string;
        from_app_id: number | null;
        from_inst_id: number | null;
        cluster_id: number | null;
        tags_id: number | null;
        client_seq: number | null;
        flags: number;
        host_id: number | null;
        origin_id: number | null;
      }>;
      for (const row of rows) {
        const source: MessageDeviceSourceWire = {};
        if (row.from_app_id && row.from_app_id > 0) source.fromAppId = row.from_app_id;
        if (row.from_inst_id && row.from_inst_id > 0) source.fromInstId = row.from_inst_id;
        const liveCluster = readLiveCluster(dicts.cluster.getStr(row.cluster_id));
        if (liveCluster) source.liveCluster = liveCluster;
        const elemTags = parseElemTags(dicts.tags.getStr(row.tags_id));
        if (elemTags) source.elemTags = elemTags;
        if (row.client_seq && row.client_seq > 0) source.clientSeq = row.client_seq;
        if ((row.flags & FLAG_SENT_FROM_WEQ) !== 0) source.sentFromWeq = true;
        const hostPlatform = normalizeHostPlatform(dicts.host.getStr(row.host_id));
        if (hostPlatform) source.hostPlatform = hostPlatform;
        const sendOrigin = normalizeSendOrigin(dicts.origin.getStr(row.origin_id));
        if (sendOrigin) source.sendOrigin = sendOrigin;
        if (
          source.fromAppId ||
          source.fromInstId ||
          source.liveCluster ||
          source.elemTags ||
          source.sentFromWeq ||
          source.hostPlatform ||
          source.sendOrigin
        ) {
          out.set(row.msg_seq, source);
        }
      }
    }
    return out;
  }

  getForMessage(
    kind: 'group' | 'c2c',
    conv: string,
    msgSeq: string,
  ): MessageDeviceSourceRecord | null {
    const seq = parsePositiveInt64(msgSeq);
    if (!this.hasStore() || !conv || seq === null) return null;
    const db = this.open();
    const dicts = this.dicts!;
    const convId = dicts.conv.lookup(conv);
    if (convId === undefined) return null;
    const row = db
      .prepare(
        `SELECT from_app_id, from_inst_id, cluster_id, tags_id, client_seq, flags, host_id, origin_id, captured_at
         FROM message_device_sources_v2
         WHERE kind = ? AND conv_id = ? AND msg_seq = ?`,
      )
      .get(kind === 'group' ? 1 : 0, convId, seq) as
      | {
          from_app_id: number | null;
          from_inst_id: number | null;
          cluster_id: number | null;
          tags_id: number | null;
          client_seq: number | null;
          flags: number;
          host_id: number | null;
          origin_id: number | null;
          captured_at: number;
        }
      | undefined;
    if (!row) return null;
    const result: MessageDeviceSourceRecord = { capturedAt: row.captured_at };
    if (row.from_app_id && row.from_app_id > 0) result.fromAppId = row.from_app_id;
    if (row.from_inst_id && row.from_inst_id > 0) result.fromInstId = row.from_inst_id;
    const liveCluster = readLiveCluster(dicts.cluster.getStr(row.cluster_id));
    if (liveCluster) result.liveCluster = liveCluster;
    const elemTags = parseElemTags(dicts.tags.getStr(row.tags_id));
    if (elemTags) result.elemTags = elemTags;
    if (row.client_seq && row.client_seq > 0) result.clientSeq = row.client_seq;
    if ((row.flags & FLAG_SENT_FROM_WEQ) !== 0) result.sentFromWeq = true;
    const hostPlatform = normalizeHostPlatform(dicts.host.getStr(row.host_id));
    if (hostPlatform) result.hostPlatform = hostPlatform;
    const sendOrigin = normalizeSendOrigin(dicts.origin.getStr(row.origin_id));
    if (sendOrigin) result.sendOrigin = sendOrigin;
    return result.fromAppId ||
      result.fromInstId ||
      result.liveCluster ||
      result.elemTags ||
      result.sentFromWeq ||
      result.hostPlatform ||
      result.sendOrigin
      ? result
      : null;
  }

  /** 当前账号跨会话的来源记录边界。时间可沿用消息时间，不能用于推断在线状态。 */
  getCaptureCoverage(targetTimeMs?: number | null): DeviceCaptureCoverage {
    if (!this.hasStore()) {
      return { hasRecords: false, earliestAt: null, latestAt: null, prevAt: null, nextAt: null };
    }
    const db = this.open();
    const bounds = db
      .prepare(
        `SELECT
           (SELECT MIN(captured_at) FROM message_device_sources_v2) AS earliest_at,
           (SELECT MAX(captured_at) FROM message_device_sources_v2) AS latest_at`,
      )
      .get() as { earliest_at: number | null; latest_at: number | null } | undefined;
    const earliestAt = bounds?.earliest_at ?? null;
    const latestAt = bounds?.latest_at ?? null;
    if (earliestAt === null || latestAt === null) {
      return { hasRecords: false, earliestAt: null, latestAt: null, prevAt: null, nextAt: null };
    }
    if (typeof targetTimeMs !== 'number' || !Number.isFinite(targetTimeMs) || targetTimeMs <= 0) {
      return { hasRecords: true, earliestAt, latestAt, prevAt: null, nextAt: null };
    }
    const target = Math.floor(targetTimeMs);
    const prev = db
      .prepare(
        `SELECT captured_at
         FROM message_device_sources_v2
         WHERE captured_at <= ?
         ORDER BY captured_at DESC
         LIMIT 1`,
      )
      .get(target) as { captured_at: number } | undefined;
    const next = db
      .prepare(
        `SELECT captured_at
         FROM message_device_sources_v2
         WHERE captured_at >= ?
         ORDER BY captured_at ASC
         LIMIT 1`,
      )
      .get(target) as { captured_at: number } | undefined;
    return {
      hasRecords: true,
      earliestAt,
      latestAt,
      prevAt: prev?.captured_at ?? null,
      nextAt: next?.captured_at ?? null,
    };
  }

  /** 按捕获时间窗（unix 秒，0 表示不限）在只读 Worker 线程异步汇总实时来源分布，避免阻塞主线程。 */
  async summarizeByWindowAsync(
    startSec: number,
    endSec: number,
  ): Promise<LiveDeviceSourceCountRow[]> {
    if (!this.hasStore()) return [];
    const reply = await new Promise<WindowWorkerReply>((resolve) => {
      let settled = false;
      const done = (value: WindowWorkerReply) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      let worker: Worker;
      try {
        worker = new Worker(SUMMARIZE_BY_WINDOW_WORKER_CODE, {
          eval: true,
          execArgv: [],
          workerData: { path: this.path, startSec, endSec },
        });
      } catch (error) {
        done({ error: error instanceof Error ? error.message : String(error) });
        return;
      }
      worker.on('message', (msg: WindowWorkerReply) => done(msg));
      worker.on('error', (error) => done({ error: error.message }));
      worker.on('exit', (code) => {
        if (!settled) done({ error: `device-source worker exited with code ${code}` });
      });
    });
    if ('legacy' in reply || 'error' in reply) {
      return this.summarizeByWindow(startSec, endSec);
    }
    return reply.rows.map((row) => ({
      fromAppId: row.fromAppId && row.fromAppId > 0 ? row.fromAppId : null,
      fromInstId: row.fromInstId && row.fromInstId > 0 ? row.fromInstId : null,
      liveCluster: readLiveCluster(row.clusterVal) ?? null,
      hostPlatform: normalizeHostPlatform(row.hostVal) ?? null,
      isSelf: (row.flags & FLAG_IS_SELF) !== 0,
      sentFromWeq: (row.flags & FLAG_SENT_FROM_WEQ) !== 0,
      count: Number(row.count ?? 0),
    }));
  }

  /** 按捕获时间窗（unix 秒，0 表示不限）分组统计实时来源分布，供年度报告复用。 */
  summarizeByWindow(startSec: number, endSec: number): LiveDeviceSourceCountRow[] {
    if (!this.hasStore()) return [];
    const conditions: string[] = [];
    const params: number[] = [];
    if (startSec > 0) {
      conditions.push('captured_at >= ?');
      params.push(startSec * 1000);
    }
    if (endSec > 0) {
      conditions.push('captured_at < ?');
      params.push(endSec * 1000);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const db = this.open();
    const dicts = this.dicts!;
    const rows = db
      .prepare(
        `SELECT from_app_id, from_inst_id, cluster_id, host_id, flags, COUNT(*) AS count
         FROM message_device_sources_v2
         ${where}
         GROUP BY from_app_id, from_inst_id, cluster_id, host_id, flags`,
      )
      .all(...params) as Array<{
      from_app_id: number | null;
      from_inst_id: number | null;
      cluster_id: number | null;
      host_id: number | null;
      flags: number;
      count: number;
    }>;
    return rows.map((row) => ({
      fromAppId: row.from_app_id && row.from_app_id > 0 ? row.from_app_id : null,
      fromInstId: row.from_inst_id && row.from_inst_id > 0 ? row.from_inst_id : null,
      liveCluster: readLiveCluster(dicts.cluster.getStr(row.cluster_id)) ?? null,
      hostPlatform: normalizeHostPlatform(dicts.host.getStr(row.host_id)) ?? null,
      isSelf: (row.flags & FLAG_IS_SELF) !== 0,
      sentFromWeq: (row.flags & FLAG_SENT_FROM_WEQ) !== 0,
      count: Number(row.count ?? 0),
    }));
  }

  dispose(): void {
    this.db?.close();
    this.db = undefined;
    this.dicts = undefined;
  }
}

/** 本机跨账号共用的构建号手动标注表（允许覆盖已核验、推断与未知记录）。 */
export class ClientBuildOverrideStore {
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
        PRAGMA journal_size_limit=1048576;
        CREATE TABLE IF NOT EXISTS client_build_overrides (
          sub_app_id TEXT PRIMARY KEY,
          platform TEXT NOT NULL,
          product TEXT,
          form TEXT,
          label TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );`);
      const columns = new Set(
        (
          db.prepare('PRAGMA table_info(client_build_overrides)').all() as Array<{ name: string }>
        ).map((col) => col.name),
      );
      if (!columns.has('form')) {
        db.exec('ALTER TABLE client_build_overrides ADD COLUMN form TEXT');
      }
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  listOverrides(): Record<string, MessageDeviceOverride> {
    if (!this.hasStore()) return {};
    const rows = this.open()
      .prepare(
        `SELECT sub_app_id, platform, product, form, label, updated_at
         FROM client_build_overrides`,
      )
      .all() as Array<{
      sub_app_id: string;
      platform: QqClientPlatform | 'unknown';
      product: QqClientProduct | null;
      form: string | null;
      label: string;
      updated_at: number;
    }>;
    const out: Record<string, MessageDeviceOverride> = {};
    for (const row of rows) {
      const form: DeviceSourceForm | undefined =
        (row.form === 'phone' || row.form === 'pad') &&
        supportsDeviceForm(row.platform, row.product ?? undefined)
          ? row.form
          : undefined;
      out[row.sub_app_id] = {
        subAppId: row.sub_app_id,
        platform: row.platform,
        ...(row.product ? { product: row.product } : {}),
        ...(form ? { form } : {}),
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
    form?: DeviceSourceForm;
    label: string;
    updatedAt?: number;
  }): MessageDeviceOverride {
    const subAppId = String(normalizePositiveInt(input.subAppId) ?? '');
    if (!subAppId) throw new Error('无效的客户端构建号');
    const label = input.label.trim().slice(0, 80);
    const updatedAt = input.updatedAt ?? Date.now();
    const form: DeviceSourceForm | undefined =
      input.form && supportsDeviceForm(input.platform, input.product) ? input.form : undefined;
    this.open()
      .prepare(
        `INSERT INTO client_build_overrides (sub_app_id, platform, product, form, label, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(sub_app_id) DO UPDATE SET
           platform = excluded.platform,
           product = excluded.product,
           form = excluded.form,
           label = excluded.label,
           updated_at = excluded.updated_at`,
      )
      .run(subAppId, input.platform, input.product ?? null, form ?? null, label, updatedAt);
    return {
      subAppId,
      platform: input.platform,
      ...(input.product ? { product: input.product } : {}),
      ...(form ? { form } : {}),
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

const overrideStores = new Map<string, ClientBuildOverrideStore>();

/** 按应用数据根目录获取本机共享的构建号标注库，所有账号共用同一份表。 */
export function getClientBuildOverrideStore(appDataRoot: string): ClientBuildOverrideStore {
  const filePath = join(appDataRoot, 'config', 'client-build-overrides.sqlite');
  let store = overrideStores.get(filePath);
  if (!store) {
    store = new ClientBuildOverrideStore(filePath);
    overrideStores.set(filePath, store);
  }
  return store;
}

/** 将账号实时来源计数与本机共享标注汇总为年度报告「实时记录的发送端」结构（非阻塞异步路径）。 */
export async function summarizeLiveDevicesForReport(
  store: Pick<MessageDeviceSourceStore, 'summarizeByWindow'> &
    Partial<Pick<MessageDeviceSourceStore, 'summarizeByWindowAsync'>>,
  catalog: QqClientBuildCatalog,
  overrides: Readonly<Record<string, MessageDeviceOverride>>,
  startSec: number,
  endSec: number,
): Promise<DevicesLiveSummary | null> {
  const rows = store.summarizeByWindowAsync
    ? await store.summarizeByWindowAsync(startSec, endSec)
    : store.summarizeByWindow(startSec, endSec);
  if (!rows.length) return null;

  let total = 0;
  let botCount = 0;
  let officialCount = 0;
  const platformMap = new Map<string, { kind: string; label: string; count: number }>();
  const buildMap = new Map<
    string,
    {
      subAppId: string;
      label: string;
      platformLabel: string;
      count: number;
      origin: 'verified' | 'inferred' | 'override' | 'unknown';
    }
  >();

  for (const row of rows) {
    if (row.count <= 0) continue;
    const resolved = resolveDeviceSourcePresentation(
      {
        ...(row.fromAppId ? { fromAppId: row.fromAppId } : {}),
        ...(row.fromInstId ? { fromInstId: row.fromInstId } : {}),
        ...(row.liveCluster ? { liveCluster: row.liveCluster } : {}),
        ...(row.hostPlatform ? { hostPlatform: row.hostPlatform } : {}),
        ...(row.sentFromWeq ? { sentFromWeq: true as const } : {}),
      },
      catalog,
      overrides,
      null,
      // 本账号发出且无构建号时跳过簇 A，避免 WeqBot 默认骨架污染年度统计；WeQ 发送消息按 from_inst_id 或宿主系统计入对应端。
      row.isSelf || row.sentFromWeq
        ? {
            ...(row.isSelf ? { isSelf: true } : {}),
            ...(row.sentFromWeq ? { isSentFromWeq: true } : {}),
          }
        : undefined,
    );
    if (!resolved) continue;
    if (row.fromAppId === 3091) {
      botCount += row.count;
      continue;
    }
    if (row.fromAppId === 1016) {
      officialCount += row.count;
      continue;
    }

    total += row.count;
    const kind = deviceSummaryKey(resolved);
    const platformLabel = resolved.platformLabel;
    const platformEntry = platformMap.get(kind);
    if (platformEntry) platformEntry.count += row.count;
    else platformMap.set(kind, { kind, label: platformLabel, count: row.count });

    if (resolved.fromInstId) {
      const origin =
        resolved.matchKind === 'override' ||
        resolved.matchKind === 'verified' ||
        resolved.matchKind === 'inferred'
          ? resolved.matchKind
          : 'unknown';
      const buildEntry = buildMap.get(resolved.fromInstId);
      if (buildEntry) {
        buildEntry.count += row.count;
      } else {
        buildMap.set(resolved.fromInstId, {
          subAppId: resolved.fromInstId,
          label: resolved.menuLabel ?? `未知端 ${resolved.fromInstId}`,
          platformLabel,
          count: row.count,
          origin,
        });
      }
    }
  }

  if (total === 0 && botCount === 0 && officialCount === 0) return null;

  const platforms = [...platformMap.values()]
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .map((item) => ({ ...item, share: total > 0 ? item.count / total : 0 }));
  const topBuilds = [...buildMap.values()]
    .sort((a, b) => b.count - a.count || a.subAppId.localeCompare(b.subAppId))
    .slice(0, 10);

  return { total, botCount, officialCount, platforms, topBuilds };
}
