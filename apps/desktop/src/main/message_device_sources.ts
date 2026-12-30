import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import {
  isStorageDeferrableError,
  sqliteSetBytes,
  storageErrorMessage,
  withSyncFull,
  type StorageOptimizationListener,
} from '@weq/db';
import type { DevicesLiveSummary } from '@weq/service';
import type {
  QqClientBuildCatalog,
  QqClientPlatform,
  QqClientProduct,
} from '@weq/codec/qq-client-builds';
import {
  LIVE_CLIENT_CLUSTER_RULES,
  deviceSummaryKey,
  normalizeHostPlatform,
  normalizePositiveInt,
  normalizeSendOrigin,
  resolveDeviceSourcePresentation,
  supportsDeviceForm,
  systemDeviceFromAppIdKind,
  type DeviceHostPlatform,
  type DeviceSourceForm,
  type LiveClientClusterRule,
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
const VALID_LIVE_RULES = new Set<LiveClientClusterRule>(LIVE_CLIENT_CLUSTER_RULES);

function parseLiveCluster(value: string | null | undefined): OfflineClientClusterKind | undefined {
  return value && VALID_LIVE_CLUSTERS.has(value as OfflineClientClusterKind)
    ? (value as OfflineClientClusterKind)
    : undefined;
}

function parseLiveRule(value: string | null | undefined): LiveClientClusterRule | undefined {
  return value && VALID_LIVE_RULES.has(value as LiveClientClusterRule)
    ? (value as LiveClientClusterRule)
    : undefined;
}

// 旧缓存的 android-main 可能只命中 41 或 55，缺少原始字段，无法重算；新记录在字典值后附 `:rule` 留存命中规则。
const ANDROID_PAIR = 'android-41-55';
function encodeLiveClusterEntry(
  cluster: OfflineClientClusterKind | null,
  rule: LiveClientClusterRule | null,
): string | null {
  if (!cluster) return null;
  const base = cluster === 'android-main' ? ANDROID_PAIR : cluster;
  return rule ? `${base}:${rule}` : base;
}

function decodeLiveClusterEntry(
  value: string | null | undefined,
): { liveCluster: OfflineClientClusterKind; liveRule?: LiveClientClusterRule } | undefined {
  if (!value) return undefined;
  const sep = value.indexOf(':');
  const base = sep >= 0 ? value.slice(0, sep) : value;
  const rawRule = sep >= 0 ? value.slice(sep + 1) : undefined;
  const liveCluster =
    base === ANDROID_PAIR
      ? 'android-main'
      : base === 'android-main'
        ? undefined
        : parseLiveCluster(base);
  if (!liveCluster) return undefined;
  const liveRule = parseLiveRule(rawRule);
  return liveRule ? { liveCluster, liveRule } : { liveCluster };
}

function readLiveCluster(value: string | null): OfflineClientClusterKind | undefined {
  return decodeLiveClusterEntry(value)?.liveCluster;
}

function mergeLiveClusterId(
  dicts: DeviceSourceDicts,
  existingId: number | null,
  incomingId: number | null,
): number | null {
  if (incomingId === null) return existingId;
  if (existingId === null || existingId === incomingId) return incomingId;
  const existing = decodeLiveClusterEntry(dicts.cluster.getStr(existingId));
  if (!existing) return incomingId;
  const incoming = decodeLiveClusterEntry(dicts.cluster.getStr(incomingId));
  if (!incoming) return existingId;
  if (existing.liveCluster === incoming.liveCluster && existing.liveRule && !incoming.liveRule) {
    return existingId;
  }
  return incomingId;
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
    ...(record.liveRule ? { liveRule: record.liveRule } : {}),
    ...(record.elemTags?.length ? { elemTags: record.elemTags } : {}),
    ...(record.clientSeq ? { clientSeq: record.clientSeq } : {}),
    ...(record.sentFromWeq ? { sentFromWeq: true as const } : {}),
    ...(record.hostPlatform ? { hostPlatform: record.hostPlatform } : {}),
    ...(record.sendOrigin ? { sendOrigin: record.sendOrigin } : {}),
  };
}

const requireHere = createRequire(import.meta.url);
const zlib = requireHere('node:zlib') as typeof import('node:zlib');
const LOOKUP_CHUNK_SIZE = 400;
const DEFAULT_COLD_ARCHIVE_AFTER_MS = 14 * 86_400_000;
const DEFAULT_MIN_ARCHIVE_CHUNK_ROWS = 64;
const COLD_CHUNK_SIZE = 256;
const CHUNK_LRU_LIMIT = 32;
const ARCHIVE_WRITE_INTERVAL = 1024;
const LEGACY_MIGRATION_BATCH = 2000;

export interface MessageDeviceSourceStoreOptions {
  /** 超过该毫秒数的不可变来源记录归档至冷 zstd 块（默认 14 天）。 */
  coldArchiveAfterMs?: number;
  /** 单会话冷记录至少累计多少行才打包成冷块（默认 64）。 */
  minArchiveChunkRows?: number;
  onStorageOptimization?: StorageOptimizationListener;
}

type ColdDeviceTuple = [
  msgSeq: string,
  msgRandom: string | null,
  fromAppId: number | null,
  fromInstId: number | null,
  clusterId: number | null,
  tagsId: number | null,
  clientSeq: number | null,
  flags: number,
  hostId: number | null,
  originId: number | null,
  capturedAt: number,
  senderId: number | null,
];

type ColdSummaryTuple = [
  fromAppId: number | null,
  fromInstId: number | null,
  clusterId: number | null,
  hostId: number | null,
  flags: number,
  count: number,
];

function compressColdDeviceTuples(rows: ColdDeviceTuple[]): Buffer {
  return zlib.zstdCompressSync(Buffer.from(JSON.stringify(rows), 'utf8'));
}

function decompressColdDeviceTuples(blob: Uint8Array): ColdDeviceTuple[] {
  return JSON.parse(zlib.zstdDecompressSync(blob).toString('utf8')) as ColdDeviceTuple[];
}

function summarizeColdDeviceTuples(rows: readonly ColdDeviceTuple[]): ColdSummaryTuple[] {
  const counts = new Map<string, ColdSummaryTuple>();
  for (const r of rows) {
    const key = `${r[2] ?? ''}|${r[3] ?? ''}|${r[4] ?? ''}|${r[8] ?? ''}|${r[7]}`;
    const existing = counts.get(key);
    if (existing) existing[5]++;
    else counts.set(key, [r[2], r[3], r[4], r[8], r[7], 1]);
  }
  return [...counts.values()];
}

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
  liveRule?: LiveClientClusterRule;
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

export interface MessageDeviceSourceIdentity {
  /** 消息列 `40002`（msgRandom）。双方均为正整数时精确核验，不相等即判共享 seq 串号。 */
  msgRandom?: string | number | bigint | null;
  /** 私聊消息列 `40005`（clientSeq）。显式提供时（含 0）参与核验，阻断本地借号行串用同 seq 正文。 */
  clientSeq?: string | number | bigint | null;
  /** 消息列 `40013`（sendType：0=收到，1=本机，2=他端，3=本地灰条/系统提示，4/5=本人转发）。 */
  sendType?: string | number | bigint | null;
  /** 明确标注消息是否本账号发出（未提供 sendType 时用于与 `FLAG_IS_SELF` 交叉核验）。 */
  isSelf?: boolean;
  /** 消息列 `40011`（msgType，如 19=通话）。 */
  msgType?: string | number | bigint | null;
}

export interface StoredDeviceSourceEntry {
  source: MessageDeviceSourceWire;
  msgRandom?: string;
  isSelf?: boolean;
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

function parseNonNegSafeInt(value: string | number | bigint | null | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'bigint') {
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^\d{1,15}$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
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

/**
 * 核验按 `(kind, conv, msgSeq)` 命中的实时设备来源记录是否确实属于目标消息行，
 * 防止本地借用同 `msgSeq` 落库的通话（40011=19, 40005=0）与灰条（40013=3）串用同序号正文的设备来源。
 */
export function matchesDeviceSourceIdentity(
  kind: 'group' | 'c2c',
  stored: StoredDeviceSourceEntry,
  identity?: MessageDeviceSourceIdentity | null,
): boolean {
  if (!identity) return true;
  const sendType = parseNonNegSafeInt(identity.sendType);
  if (sendType === 3) return false;
  const msgType = parseNonNegSafeInt(identity.msgType);
  const rowClientSeq = parseNonNegSafeInt(identity.clientSeq);
  if (kind === 'c2c' && msgType === 19 && rowClientSeq === 0) return false;
  const rowIsSelf =
    typeof identity.isSelf === 'boolean'
      ? identity.isSelf
      : sendType === 0
        ? false
        : sendType === 1 || sendType === 2 || sendType === 4 || sendType === 5
          ? true
          : undefined;
  const storedIsSelf = Boolean(stored.isSelf || stored.source.sentFromWeq);
  if (storedIsSelf && rowIsSelf === false) return false;
  const storedRandom = parseOptionalRandomInt64(stored.msgRandom);
  const rowRandom = parseOptionalRandomInt64(
    identity.msgRandom == null ? null : String(identity.msgRandom),
  );
  if (storedRandom !== null && rowRandom !== null && storedRandom !== rowRandom) return false;
  const storedClientSeq = normalizePositiveInt(stored.source.clientSeq);
  if (
    kind === 'c2c' &&
    storedClientSeq !== undefined &&
    rowClientSeq !== null &&
    rowClientSeq !== storedClientSeq
  ) {
    return false;
  }
  return true;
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
const { zstdDecompressSync } = require('node:zlib');
const { path, startSec, endSec } = workerData;
let db;
try {
  db = new DatabaseSync(path, { readOnly: true });
  db.exec('PRAGMA busy_timeout=3000; PRAGMA query_only=ON;');
  const hasV2 = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_device_sources_v2'").get(),
  );
  const hasLegacy = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_device_sources'").get(),
  );
  if (!hasV2 || hasLegacy) {
    parentPort.postMessage({ legacy: true });
  } else {
    const startMs = startSec > 0 ? startSec * 1000 : null;
    const endMs = endSec > 0 ? endSec * 1000 : null;
    const conditions = [];
    const params = [];
    if (startMs !== null) {
      conditions.push('captured_at >= ?');
      params.push(startMs);
    }
    if (endMs !== null) {
      conditions.push('captured_at < ?');
      params.push(endMs);
    }
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const clusters = new Map(
      db.prepare('SELECT id, val FROM dict_cluster').all().map((r) => [Number(r.id), r.val]),
    );
    const hosts = new Map(
      db.prepare('SELECT id, val FROM dict_host').all().map((r) => [Number(r.id), r.val]),
    );
    const totals = new Map();
    const addCount = (fromAppId, fromInstId, clusterId, hostId, flags, count) => {
      const k = (fromAppId ?? '') + '|' + (fromInstId ?? '') + '|' + (clusterId ?? '') + '|' + (hostId ?? '') + '|' + flags;
      const cur = totals.get(k);
      if (cur) cur.count += count;
      else totals.set(k, { fromAppId, fromInstId, clusterId, hostId, flags, count });
    };
    const rows = db
      .prepare(
        'SELECT from_app_id, from_inst_id, cluster_id, host_id, flags, COUNT(*) AS count ' +
          'FROM message_device_sources_v2 ' +
          where +
          ' GROUP BY from_app_id, from_inst_id, cluster_id, host_id, flags',
      )
      .all(...params);
    for (const row of rows) {
      addCount(row.from_app_id, row.from_inst_id, row.cluster_id, row.host_id, Number(row.flags ?? 0), Number(row.count ?? 0));
    }
    const hasCold = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='device_source_cold_chunks'").get(),
    );
    if (hasCold) {
      const coldConds = [];
      const coldParams = [];
      if (startMs !== null) {
        coldConds.push('max_captured_at >= ?');
        coldParams.push(startMs);
      }
      if (endMs !== null) {
        coldConds.push('min_captured_at < ?');
        coldParams.push(endMs);
      }
      const coldWhere = coldConds.length ? 'WHERE ' + coldConds.join(' AND ') : '';
      const chunks = db
        .prepare('SELECT min_captured_at, max_captured_at, summary_json, zstd_blob FROM device_source_cold_chunks ' + coldWhere)
        .all(...coldParams);
      for (const chunk of chunks) {
        const minAt = Number(chunk.min_captured_at);
        const maxAt = Number(chunk.max_captured_at);
        const inside = (startMs === null || minAt >= startMs) && (endMs === null || maxAt < endMs);
        if (inside && chunk.summary_json) {
          for (const entry of JSON.parse(chunk.summary_json)) {
            addCount(entry[0], entry[1], entry[2], entry[3], Number(entry[4] ?? 0), Number(entry[5] ?? 0));
          }
        } else {
          const tuples = JSON.parse(zstdDecompressSync(chunk.zstd_blob).toString('utf8'));
          for (const t of tuples) {
            const at = Number(t[10]);
            if (startMs !== null && at < startMs) continue;
            if (endMs !== null && at >= endMs) continue;
            addCount(t[2], t[3], t[4], t[8], Number(t[7] ?? 0), 1);
          }
        }
      }
    }
    parentPort.postMessage({
      rows: [...totals.values()].map((row) => ({
        fromAppId: row.fromAppId,
        fromInstId: row.fromInstId,
        clusterVal: row.clusterId == null ? null : (clusters.get(Number(row.clusterId)) ?? null),
        hostVal: row.hostId == null ? null : (hosts.get(Number(row.hostId)) ?? null),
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

function isTransientSqliteError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /locked|busy|disk.*full|SQLITE_BUSY|SQLITE_LOCKED|SQLITE_FULL|readonly/i.test(text);
}

/**
 * 完整模式代理实时捕获的消息发送端来源索引（按账号隔离，暂不设行数上限）。
 *
 * 按需打开 SQLite：从未写入来源时不创建文件、查询直接返回空，保持零启动和零空转开销。
 * 表结构采用整数化 + 低基数字典表 + WITHOUT ROWID + INCREMENTAL 回收，避免重度群聊下体积快速膨胀；
 * 若迁移旧库时遇写锁或低磁盘，保持只读双读降级而不阻断查询，并在后续解锁时自动完成续迁。
 */
export class MessageDeviceSourceStore {
  private db?: DatabaseSync;
  private dicts?: DeviceSourceDicts;
  private schemaReady = false;
  private hasV2Table = false;
  private hasLegacyTable = false;
  private deferredReported = false;
  private legacyCols?: Set<string>;
  private hasColdChunks = false;
  private writesSinceArchive = 0;
  private readonly coldArchiveAfterMs: number;
  private readonly minArchiveChunkRows: number;
  private readonly onStorageOptimization?: StorageOptimizationListener;
  private readonly chunkCache = new Map<number, ColdDeviceTuple[]>();

  constructor(
    private readonly path: string,
    options?: MessageDeviceSourceStoreOptions,
  ) {
    this.coldArchiveAfterMs = options?.coldArchiveAfterMs ?? DEFAULT_COLD_ARCHIVE_AFTER_MS;
    this.minArchiveChunkRows = options?.minArchiveChunkRows ?? DEFAULT_MIN_ARCHIVE_CHUNK_ROWS;
    this.onStorageOptimization = options?.onStorageOptimization;
  }

  private hasStore(): boolean {
    return this.db !== undefined || existsSync(this.path);
  }

  private clearDicts(): void {
    this.chunkCache.clear();
    if (!this.dicts) return;
    for (const dict of Object.values(this.dicts)) dict.clear();
  }

  private getColdChunkRows(chunkId: number, blob: Uint8Array): ColdDeviceTuple[] {
    const cached = this.chunkCache.get(chunkId);
    if (cached) {
      this.chunkCache.delete(chunkId);
      this.chunkCache.set(chunkId, cached);
      return cached;
    }
    const decoded = decompressColdDeviceTuples(blob);
    this.chunkCache.set(chunkId, decoded);
    if (this.chunkCache.size > CHUNK_LRU_LIMIT) {
      const oldest = this.chunkCache.keys().next().value;
      if (oldest !== undefined) this.chunkCache.delete(oldest);
    }
    return decoded;
  }

  private tableExists(db: DatabaseSync, name: string): boolean {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
    );
  }

  private legacySelectExpr(db: DatabaseSync): { columns: Set<string>; expr: string } {
    const columns =
      this.legacyCols ??
      new Set(
        (
          db.prepare('PRAGMA table_info(message_device_sources)').all() as Array<{ name: string }>
        ).map((col) => col.name),
      );
    this.legacyCols = columns;
    const expr = [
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
    return { columns, expr };
  }

  private decodeLegacyWire(row: {
    from_app_id: number | null;
    from_inst_id: number | null;
    live_cluster: string | null;
    elem_tags: string | null;
    client_seq: number | null;
    sent_from_weq: number;
    host_platform: string | null;
    send_origin: string | null;
  }): MessageDeviceSourceWire | null {
    const source: MessageDeviceSourceWire = {};
    if (row.from_app_id && row.from_app_id > 0) source.fromAppId = Number(row.from_app_id);
    if (row.from_inst_id && row.from_inst_id > 0) source.fromInstId = Number(row.from_inst_id);
    const liveEntry =
      systemDeviceFromAppIdKind(source.fromAppId) === null
        ? decodeLiveClusterEntry(row.live_cluster)
        : undefined;
    if (liveEntry) {
      source.liveCluster = liveEntry.liveCluster;
      if (liveEntry.liveRule) source.liveRule = liveEntry.liveRule;
    }
    const elemTags = parseElemTags(row.elem_tags);
    if (elemTags) source.elemTags = elemTags;
    if (row.client_seq && row.client_seq > 0) source.clientSeq = Number(row.client_seq);
    if (row.sent_from_weq) source.sentFromWeq = true;
    const hostPlatform = normalizeHostPlatform(row.host_platform);
    if (hostPlatform) source.hostPlatform = hostPlatform;
    const sendOrigin = normalizeSendOrigin(row.send_origin);
    if (sendOrigin) source.sendOrigin = sendOrigin;
    return source.fromAppId ||
      source.fromInstId ||
      source.liveCluster ||
      source.elemTags ||
      source.sentFromWeq ||
      source.hostPlatform ||
      source.sendOrigin
      ? source
      : null;
  }

  private initSchemaAndMigrate(db: DatabaseSync, busyTimeoutMs = 3000): void {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs};
      PRAGMA auto_vacuum=INCREMENTAL;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA journal_size_limit=4194304;
      PRAGMA foreign_keys=ON;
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
        ON message_device_sources_v2(sender_id, captured_at DESC) WHERE sender_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS device_source_cold_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind INTEGER NOT NULL,
        conv_id INTEGER NOT NULL,
        min_seq INTEGER NOT NULL,
        max_seq INTEGER NOT NULL,
        min_captured_at INTEGER NOT NULL,
        max_captured_at INTEGER NOT NULL,
        row_count INTEGER NOT NULL,
        summary_json TEXT NOT NULL,
        zstd_blob BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_device_cold_conv_seq
        ON device_source_cold_chunks(kind, conv_id, min_seq, max_seq);
      CREATE INDEX IF NOT EXISTS idx_device_cold_time
        ON device_source_cold_chunks(min_captured_at, max_captured_at);
      CREATE TABLE IF NOT EXISTS device_source_cold_senders (
        sender_id INTEGER NOT NULL,
        max_captured_at INTEGER NOT NULL,
        chunk_id INTEGER NOT NULL REFERENCES device_source_cold_chunks(id) ON DELETE CASCADE,
        PRIMARY KEY (sender_id, max_captured_at, chunk_id)
      ) WITHOUT ROWID;`);
    const dicts: DeviceSourceDicts = {
      conv: new SqliteDict(db, 'dict_conv'),
      sender: new SqliteDict(db, 'dict_sender'),
      tags: new SqliteDict(db, 'dict_tags'),
      cluster: new SqliteDict(db, 'dict_cluster'),
      host: new SqliteDict(db, 'dict_host'),
      origin: new SqliteDict(db, 'dict_origin'),
    };
    this.dicts = dicts;
    this.hasV2Table = true;
    const hasLegacy = this.tableExists(db, 'message_device_sources');
    this.hasLegacyTable = hasLegacy;
    const beforeBytes = hasLegacy ? sqliteSetBytes(this.path) : undefined;
    let legacyStarted = false;
    if (hasLegacy) {
      const totalRows = Number(
        (
          db.prepare('SELECT COUNT(*) AS n FROM message_device_sources').get() as
            | { n: number }
            | undefined
        )?.n ?? 0,
      );
      const totalBatches = Math.max(1, Math.ceil(totalRows / LEGACY_MIGRATION_BATCH));
      const ensureLegacyStarted = () => {
        if (legacyStarted) return;
        legacyStarted = true;
        this.onStorageOptimization?.({
          type: 'start',
          beforeBytes,
          totalUnits: totalBatches,
          stage: 'migrating',
          stageLabel: '正在压缩消息设备来源库…',
        });
      };
      if (!this.deferredReported) ensureLegacyStarted();
      const { expr: sel } = this.legacySelectExpr(db);
      const selectBatch = db.prepare(
        `SELECT ${sel} FROM message_device_sources ORDER BY kind, conv, msg_seq LIMIT ?`,
      );
      const deleteLegacy = db.prepare(
        'DELETE FROM message_device_sources WHERE kind = ? AND conv = ? AND msg_seq = ?',
      );
      const insertV2 = db.prepare(`INSERT OR IGNORE INTO message_device_sources_v2 (
        kind, conv_id, msg_seq, msg_random, from_app_id, from_inst_id, cluster_id, tags_id,
        client_seq, flags, host_id, origin_id, captured_at, sender_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      let doneBatches = 0;
      try {
        withSyncFull(db, () => {
          for (;;) {
            db.exec('BEGIN IMMEDIATE');
            try {
              const batch = selectBatch.all(LEGACY_MIGRATION_BATCH) as Array<{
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
              }>;
              if (!batch.length) {
                db.exec('DROP TABLE message_device_sources;');
                db.exec('COMMIT');
                ensureLegacyStarted();
                this.hasLegacyTable = false;
                this.legacyCols = undefined;
                this.deferredReported = false;
                break;
              }
              for (const row of batch) {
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
                deleteLegacy.run(row.kind, row.conv, row.msg_seq);
              }
              db.exec('COMMIT');
              ensureLegacyStarted();
              doneBatches++;
              this.onStorageOptimization?.({
                type: 'progress',
                doneUnits: Math.min(doneBatches, totalBatches),
                totalUnits: totalBatches,
                stage: 'migrating',
              });
            } catch (error) {
              try {
                db.exec('ROLLBACK');
              } catch {
                /* ignore */
              }
              this.clearDicts();
              throw error;
            }
          }
        });
      } catch (error) {
        const reason = storageErrorMessage(error);
        if (isStorageDeferrableError(error)) {
          if (legacyStarted || !this.deferredReported) {
            this.deferredReported = true;
            this.onStorageOptimization?.({ type: 'deferred', reason, beforeBytes });
          }
        } else {
          this.onStorageOptimization?.({ type: 'failed', reason });
        }
        throw error;
      }
    }
    const mode = Number(
      (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
    );
    if (mode !== 2) {
      const standalone = !hasLegacy;
      const vacBeforeBytes = standalone ? sqliteSetBytes(this.path) : beforeBytes;
      let startedStandalone = false;
      if (standalone) {
        if (!this.deferredReported) {
          startedStandalone = true;
          this.onStorageOptimization?.({
            type: 'start',
            beforeBytes: vacBeforeBytes,
            stage: 'reclaiming',
            stageLabel: '正在回收死页…',
          });
        }
      } else {
        this.onStorageOptimization?.({
          type: 'progress',
          stage: 'reclaiming',
          stageLabel: '正在回收死页…',
        });
      }
      try {
        withSyncFull(db, () => {
          db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM;');
        });
        if (standalone) {
          if (!startedStandalone) {
            this.onStorageOptimization?.({
              type: 'start',
              beforeBytes: vacBeforeBytes,
              stage: 'reclaiming',
              stageLabel: '正在回收死页…',
            });
          }
          this.deferredReported = false;
          const afterBytes = sqliteSetBytes(this.path);
          this.onStorageOptimization?.({
            type: 'complete',
            beforeBytes: vacBeforeBytes,
            afterBytes,
            reclaimedBytes:
              vacBeforeBytes !== undefined ? Math.max(0, vacBeforeBytes - afterBytes) : undefined,
          });
        }
      } catch (error) {
        if (startedStandalone) {
          const reason = storageErrorMessage(error);
          if (isStorageDeferrableError(error)) {
            this.deferredReported = true;
            this.onStorageOptimization?.({ type: 'deferred', reason, beforeBytes: vacBeforeBytes });
          } else {
            this.onStorageOptimization?.({ type: 'failed', reason });
          }
        }
        /* 下次打开时重试 */
      }
    } else if (hasLegacy) {
      this.onStorageOptimization?.({
        type: 'progress',
        stage: 'reclaiming',
        stageLabel: '正在回收死页…',
      });
      try {
        withSyncFull(db, () => {
          db.exec(
            'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE);',
          );
        });
      } catch {
        /* 下次回收时重试 */
      }
    }
    if (hasLegacy) {
      const afterBytes = sqliteSetBytes(this.path);
      this.onStorageOptimization?.({
        type: 'complete',
        beforeBytes,
        afterBytes,
        reclaimedBytes:
          beforeBytes !== undefined ? Math.max(0, beforeBytes - afterBytes) : undefined,
      });
    }
    this.hasColdChunks = Boolean(
      db.prepare('SELECT 1 FROM device_source_cold_chunks LIMIT 1').get(),
    );
    this.schemaReady = true;
  }

  private open(requireWritable = false): DatabaseSync {
    if (this.db) {
      if (!this.schemaReady) {
        try {
          // 降级只读态下探测重试采用短超时，避免每次读取都阻塞数秒；解锁后仍可立即完成迁移。
          this.initSchemaAndMigrate(this.db, requireWritable ? 3000 : 25);
        } catch (error) {
          if (requireWritable || !isTransientSqliteError(error)) throw error;
        }
      }
      return this.db;
    }
    mkdirSync(dirname(this.path), { recursive: true });
    const { DatabaseSync } = requireHere('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(this.path);
    try {
      try {
        this.initSchemaAndMigrate(db);
      } catch (error) {
        if (requireWritable || !isTransientSqliteError(error)) throw error;
        // 写锁竞争或低磁盘导致迁移暂缓：探测现存表进入安全双读降级，不阻断业务读取。
        this.hasV2Table = this.tableExists(db, 'message_device_sources_v2');
        this.hasLegacyTable = this.tableExists(db, 'message_device_sources');
        if (this.hasLegacyTable && !this.deferredReported) {
          this.deferredReported = true;
          this.onStorageOptimization?.({
            type: 'deferred',
            reason: storageErrorMessage(error),
            beforeBytes: sqliteSetBytes(this.path),
          });
        }
        this.hasColdChunks =
          this.tableExists(db, 'device_source_cold_chunks') &&
          Boolean(db.prepare('SELECT 1 FROM device_source_cold_chunks LIMIT 1').get());
        if (
          this.hasV2Table &&
          this.tableExists(db, 'dict_conv') &&
          this.tableExists(db, 'dict_sender') &&
          this.tableExists(db, 'dict_tags') &&
          this.tableExists(db, 'dict_cluster') &&
          this.tableExists(db, 'dict_host') &&
          this.tableExists(db, 'dict_origin')
        ) {
          this.dicts = {
            conv: new SqliteDict(db, 'dict_conv'),
            sender: new SqliteDict(db, 'dict_sender'),
            tags: new SqliteDict(db, 'dict_tags'),
            cluster: new SqliteDict(db, 'dict_cluster'),
            host: new SqliteDict(db, 'dict_host'),
            origin: new SqliteDict(db, 'dict_origin'),
          };
        } else {
          this.dicts = undefined;
        }
        if (!this.hasV2Table && !this.hasLegacyTable) throw error;
      }
      this.db = db;
      if (this.schemaReady) {
        try {
          this.archiveCold();
        } catch {
          /* 冷归档失败不影响正常读写 */
        }
      }
      return db;
    } catch (error) {
      this.dicts = undefined;
      this.schemaReady = false;
      db.close();
      throw error;
    }
  }

  /** 将超过 `coldArchiveAfterMs` 的不可变来源记录按 `(kind, conv_id)` 256 行分块 zstd 归档。 */
  archiveCold(nowMs = Date.now(), minRows = this.minArchiveChunkRows): number {
    if (!this.hasStore()) return 0;
    const db = this.open(true);
    const cutoff = nowMs - this.coldArchiveAfterMs;
    const threshold = Math.max(1, minRows);
    const eligible = db
      .prepare(`
        SELECT kind, conv_id, COUNT(*) AS cnt
        FROM message_device_sources_v2
        WHERE captured_at < ?
        GROUP BY kind, conv_id
        HAVING COUNT(*) >= ?
      `)
      .all(cutoff, threshold) as Array<{ kind: number; conv_id: number; cnt: number }>;
    if (!eligible.length) return 0;

    const selectChunk = db.prepare(`
      SELECT CAST(msg_seq AS TEXT) AS msg_seq,
             CASE WHEN msg_random IS NULL THEN NULL ELSE CAST(msg_random AS TEXT) END AS msg_random,
             from_app_id, from_inst_id, cluster_id, tags_id, client_seq, flags,
             host_id, origin_id, captured_at, sender_id
      FROM message_device_sources_v2
      WHERE kind = ? AND conv_id = ? AND captured_at < ?
      ORDER BY msg_seq ASC
      LIMIT ?
    `);
    const insertChunk = db.prepare(`
      INSERT INTO device_source_cold_chunks (
        kind, conv_id, min_seq, max_seq, min_captured_at, max_captured_at,
        row_count, summary_json, zstd_blob
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertSenderLink = db.prepare(`
      INSERT OR REPLACE INTO device_source_cold_senders (sender_id, max_captured_at, chunk_id)
      VALUES (?, ?, ?)
    `);

    let archived = 0;
    for (const { kind, conv_id } of eligible) {
      for (;;) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const rows = selectChunk.all(kind, conv_id, cutoff, COLD_CHUNK_SIZE) as Array<{
            msg_seq: string;
            msg_random: string | null;
            from_app_id: number | null;
            from_inst_id: number | null;
            cluster_id: number | null;
            tags_id: number | null;
            client_seq: number | null;
            flags: number;
            host_id: number | null;
            origin_id: number | null;
            captured_at: number;
            sender_id: number | null;
          }>;
          if (rows.length < threshold) {
            db.exec('COMMIT');
            break;
          }
          let minSeq = MAX_SQLITE_INT64;
          let maxSeq = 0n;
          let minCapturedAt = Number.MAX_SAFE_INTEGER;
          let maxCapturedAt = 0;
          const tuples: ColdDeviceTuple[] = [];
          const seqs: bigint[] = [];
          const senderMaxAt = new Map<number, number>();
          for (const r of rows) {
            const seq = BigInt(r.msg_seq);
            const at = Number(r.captured_at);
            if (seq < minSeq) minSeq = seq;
            if (seq > maxSeq) maxSeq = seq;
            if (at < minCapturedAt) minCapturedAt = at;
            if (at > maxCapturedAt) maxCapturedAt = at;
            seqs.push(seq);
            if (kind === 1 && Number(r.flags) === 0 && r.sender_id !== null) {
              const sid = Number(r.sender_id);
              const prev = senderMaxAt.get(sid);
              if (prev === undefined || at > prev) senderMaxAt.set(sid, at);
            }
            tuples.push([
              r.msg_seq,
              r.msg_random,
              r.from_app_id === null ? null : Number(r.from_app_id),
              r.from_inst_id === null ? null : Number(r.from_inst_id),
              r.cluster_id === null ? null : Number(r.cluster_id),
              r.tags_id === null ? null : Number(r.tags_id),
              r.client_seq === null ? null : Number(r.client_seq),
              Number(r.flags),
              r.host_id === null ? null : Number(r.host_id),
              r.origin_id === null ? null : Number(r.origin_id),
              at,
              r.sender_id === null ? null : Number(r.sender_id),
            ]);
          }
          const summary = JSON.stringify(summarizeColdDeviceTuples(tuples));
          const blob = compressColdDeviceTuples(tuples);
          const chunkId = Number(
            insertChunk.run(
              kind,
              conv_id,
              minSeq,
              maxSeq,
              minCapturedAt,
              maxCapturedAt,
              tuples.length,
              summary,
              blob,
            ).lastInsertRowid,
          );
          for (const [sid, at] of senderMaxAt) insertSenderLink.run(sid, at, chunkId);
          const placeholders = seqs.map(() => '?').join(',');
          db.prepare(
            `DELETE FROM message_device_sources_v2 WHERE kind = ? AND conv_id = ? AND msg_seq IN (${placeholders})`,
          ).run(kind, conv_id, ...seqs);
          db.exec('COMMIT');
          archived += tuples.length;
          this.hasColdChunks = true;
          if (rows.length < COLD_CHUNK_SIZE) break;
        } catch (error) {
          try {
            db.exec('ROLLBACK');
          } catch {
            /* ignore */
          }
          throw error;
        }
      }
    }
    if (archived > 0) {
      try {
        withSyncFull(db, () => {
          db.exec(
            'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE);',
          );
        });
      } catch {
        /* ignore */
      }
    }
    return archived;
  }

  /** 若晚到写入命中已归档的冷块行，将其从冷块提回热表合并，保证零重复计数。 */
  private extractFromColdIfPresent(
    db: DatabaseSync,
    kind: number,
    convId: number,
    msgSeq: bigint,
  ): ColdDeviceTuple | null {
    if (!this.hasColdChunks) return null;
    const chunks = db
      .prepare(`
        SELECT id, zstd_blob FROM device_source_cold_chunks
        WHERE kind = ? AND conv_id = ? AND min_seq <= ? AND max_seq >= ?
      `)
      .all(kind, convId, msgSeq, msgSeq) as Array<{ id: number; zstd_blob: Uint8Array }>;
    const seqText = msgSeq.toString();
    for (const chunk of chunks) {
      const chunkId = Number(chunk.id);
      const tuples = this.getColdChunkRows(chunkId, chunk.zstd_blob);
      const idx = tuples.findIndex((t) => t[0] === seqText);
      if (idx === -1) continue;
      const extracted = tuples[idx]!;
      const remaining = tuples.filter((_, i) => i !== idx);
      this.chunkCache.delete(chunkId);
      if (!remaining.length) {
        db.prepare('DELETE FROM device_source_cold_chunks WHERE id = ?').run(chunkId);
      } else {
        let minSeq = MAX_SQLITE_INT64;
        let maxSeq = 0n;
        let minAt = Number.MAX_SAFE_INTEGER;
        let maxAt = 0;
        const senderMax = new Map<number, number>();
        for (const t of remaining) {
          const s = BigInt(t[0]);
          if (s < minSeq) minSeq = s;
          if (s > maxSeq) maxSeq = s;
          if (t[10] < minAt) minAt = t[10];
          if (t[10] > maxAt) maxAt = t[10];
          if (kind === 1 && t[7] === 0 && t[11] !== null) {
            const prev = senderMax.get(t[11]);
            if (prev === undefined || t[10] > prev) senderMax.set(t[11], t[10]);
          }
        }
        db.prepare(`
          UPDATE device_source_cold_chunks
          SET min_seq = ?, max_seq = ?, min_captured_at = ?, max_captured_at = ?,
              row_count = ?, summary_json = ?, zstd_blob = ?
          WHERE id = ?
        `).run(
          minSeq,
          maxSeq,
          minAt,
          maxAt,
          remaining.length,
          JSON.stringify(summarizeColdDeviceTuples(remaining)),
          compressColdDeviceTuples(remaining),
          chunkId,
        );
        db.prepare('DELETE FROM device_source_cold_senders WHERE chunk_id = ?').run(chunkId);
        const linkStmt = db.prepare(
          'INSERT OR REPLACE INTO device_source_cold_senders (sender_id, max_captured_at, chunk_id) VALUES (?, ?, ?)',
        );
        for (const [sid, at] of senderMax) linkStmt.run(sid, at, chunkId);
      }
      return extracted;
    }
    return null;
  }

  recordBatch(entries: readonly LiveDeviceSourceInput[]): number {
    const valid = entries.flatMap((entry) => {
      const msgSeq = parsePositiveInt64(entry.msgSeq);
      const fromAppId = normalizePositiveInt(entry.fromAppId) ?? null;
      const fromInstId = normalizePositiveInt(entry.fromInstId) ?? null;
      const liveCluster = parseLiveCluster(entry.liveCluster) ?? null;
      const liveRule = liveCluster ? (parseLiveRule(entry.liveRule) ?? null) : null;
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
          liveCluster: encodeLiveClusterEntry(liveCluster, liveRule),
          hasLiveRule: liveRule !== null,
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

    const db = this.open(true);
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
    const lookupHotCluster = db.prepare(
      'SELECT cluster_id FROM message_device_sources_v2 WHERE kind = ? AND conv_id = ? AND msg_seq = ?',
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of valid) {
        const convId = dicts.conv.intern(row.conv);
        const cold = this.extractFromColdIfPresent(db, row.kind, convId, row.msgSeq);
        const clusterId = dicts.cluster.internOpt(row.liveCluster);
        const tagsId = dicts.tags.internOpt(row.elemTags);
        const hostId = dicts.host.internOpt(row.hostPlatform);
        const originId = dicts.origin.internOpt(row.sendOrigin);
        const senderId = dicts.sender.internOpt(row.senderUid);
        if (cold) {
          insert.run(
            row.kind,
            convId,
            row.msgSeq,
            row.msgRandom ?? (cold[1] ? BigInt(cold[1]) : null),
            row.fromAppId ?? cold[2],
            row.fromInstId ?? cold[3],
            mergeLiveClusterId(dicts, cold[4], clusterId),
            tagsId ?? cold[5],
            row.clientSeq ?? cold[6],
            row.flags | cold[7],
            hostId ?? cold[8],
            originId ?? cold[9],
            Math.min(row.capturedAt, cold[10]),
            senderId ?? cold[11],
          );
        } else {
          let effectiveClusterId = clusterId;
          if (clusterId !== null && !row.hasLiveRule) {
            const existing = lookupHotCluster.get(row.kind, convId, row.msgSeq) as
              | { cluster_id: number | null }
              | undefined;
            if (existing?.cluster_id != null) {
              effectiveClusterId = mergeLiveClusterId(dicts, existing.cluster_id, clusterId);
            }
          }
          insert.run(
            row.kind,
            convId,
            row.msgSeq,
            row.msgRandom,
            row.fromAppId,
            row.fromInstId,
            effectiveClusterId,
            tagsId,
            row.clientSeq,
            row.flags,
            hostId,
            originId,
            row.capturedAt,
            senderId,
          );
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      this.clearDicts();
      throw error;
    }
    this.writesSinceArchive += valid.length;
    if (this.writesSinceArchive >= ARCHIVE_WRITE_INTERVAL) {
      this.writesSinceArchive = 0;
      try {
        this.archiveCold();
      } catch {
        /* ignore */
      }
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
    const dicts = this.dicts;
    const collected: Array<{
      conv: string;
      seq: string;
      capturedAt: number;
      source: MessageDeviceSourceWire;
    }> = [];
    if (this.hasV2Table && dicts) {
      const senderId = dicts.sender.lookup(uid);
      if (senderId !== undefined) {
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
        for (const row of rows) {
          const conv = dicts.conv.getStr(row.conv_id);
          if (!conv) continue;
          const appId = normalizePositiveInt(row.from_app_id);
          collected.push({
            conv,
            seq: String(row.msg_seq),
            capturedAt: Number(row.captured_at),
            source: {
              fromAppId: appId,
              fromInstId: normalizePositiveInt(row.from_inst_id),
              liveCluster:
                systemDeviceFromAppIdKind(appId) === null
                  ? readLiveCluster(dicts.cluster.getStr(row.cluster_id))
                  : undefined,
            },
          });
        }
        if (this.hasColdChunks) {
          const coldChunks = db
            .prepare(`
              SELECT c.id, c.conv_id, c.zstd_blob
              FROM device_source_cold_senders s
              JOIN device_source_cold_chunks c ON c.id = s.chunk_id
              WHERE s.sender_id = ?
              ORDER BY s.max_captured_at DESC
            `)
            .all(senderId) as Array<{ id: number; conv_id: number; zstd_blob: Uint8Array }>;
          for (const chunk of coldChunks) {
            const conv = dicts.conv.getStr(Number(chunk.conv_id));
            if (!conv) continue;
            for (const t of this.getColdChunkRows(Number(chunk.id), chunk.zstd_blob)) {
              if (t[11] !== senderId || t[7] !== 0) continue;
              const appId = normalizePositiveInt(t[2]);
              collected.push({
                conv,
                seq: t[0],
                capturedAt: t[10],
                source: {
                  fromAppId: appId,
                  fromInstId: normalizePositiveInt(t[3]),
                  liveCluster:
                    systemDeviceFromAppIdKind(appId) === null
                      ? readLiveCluster(dicts.cluster.getStr(t[4]))
                      : undefined,
                },
              });
            }
          }
        }
      }
    }
    if (this.hasLegacyTable) {
      const { columns, expr } = this.legacySelectExpr(db);
      if (columns.has('sender_uid')) {
        const legacyRows = db
          .prepare(`
            SELECT ${expr} FROM message_device_sources
            WHERE sender_uid = ? AND kind = 'group'
              ${columns.has('is_self') ? 'AND is_self = 0' : ''}
              ${columns.has('sent_from_weq') ? 'AND sent_from_weq = 0' : ''}
            ORDER BY captured_at DESC LIMIT 2048
          `)
          .all(uid) as Array<{
          conv: string;
          msg_seq: string;
          captured_at: number;
          from_app_id: number | null;
          from_inst_id: number | null;
          live_cluster: string | null;
        }>;
        for (const row of legacyRows) {
          const appId = normalizePositiveInt(row.from_app_id);
          collected.push({
            conv: String(row.conv),
            seq: String(row.msg_seq),
            capturedAt: Number(row.captured_at),
            source: {
              fromAppId: appId,
              fromInstId: normalizePositiveInt(row.from_inst_id),
              liveCluster:
                systemDeviceFromAppIdKind(appId) === null
                  ? readLiveCluster(row.live_cluster)
                  : undefined,
            },
          });
        }
      }
    }
    if (collected.length > 1) collected.sort((a, b) => b.capturedAt - a.capturedAt);
    return collected.slice(0, 2048).map(({ conv, seq, capturedAt, source }) => ({
      conv,
      seq,
      time: Math.floor(capturedAt / 1000),
      source,
    }));
  }

  private decodeSourceWire(
    dicts: DeviceSourceDicts,
    fromAppId: number | null,
    fromInstId: number | null,
    clusterId: number | null,
    tagsId: number | null,
    clientSeq: number | null,
    flags: number,
    hostId: number | null,
    originId: number | null,
  ): MessageDeviceSourceWire | null {
    const source: MessageDeviceSourceWire = {};
    if (fromAppId && fromAppId > 0) source.fromAppId = fromAppId;
    if (fromInstId && fromInstId > 0) source.fromInstId = fromInstId;
    const liveEntry =
      systemDeviceFromAppIdKind(source.fromAppId) === null
        ? decodeLiveClusterEntry(dicts.cluster.getStr(clusterId))
        : undefined;
    if (liveEntry) {
      source.liveCluster = liveEntry.liveCluster;
      if (liveEntry.liveRule) source.liveRule = liveEntry.liveRule;
    }
    const elemTags = parseElemTags(dicts.tags.getStr(tagsId));
    if (elemTags) source.elemTags = elemTags;
    if (clientSeq && clientSeq > 0) source.clientSeq = clientSeq;
    if ((flags & FLAG_SENT_FROM_WEQ) !== 0) source.sentFromWeq = true;
    const hostPlatform = normalizeHostPlatform(dicts.host.getStr(hostId));
    if (hostPlatform) source.hostPlatform = hostPlatform;
    const sendOrigin = normalizeSendOrigin(dicts.origin.getStr(originId));
    if (sendOrigin) source.sendOrigin = sendOrigin;
    return source.fromAppId ||
      source.fromInstId ||
      source.liveCluster ||
      source.elemTags ||
      source.sentFromWeq ||
      source.hostPlatform ||
      source.sendOrigin
      ? source
      : null;
  }

  lookupBatchEntries(
    kind: 'group' | 'c2c',
    conv: string,
    seqs: readonly string[],
  ): Map<string, StoredDeviceSourceEntry> {
    const out = new Map<string, StoredDeviceSourceEntry>();
    if (!this.hasStore() || !conv || !seqs.length) return out;
    const unique = [
      ...new Set(
        seqs.map((seq) => parsePositiveInt64(seq)).filter((seq): seq is bigint => seq !== null),
      ),
    ];
    if (!unique.length) return out;

    const db = this.open();
    const dicts = this.dicts;
    const convId = this.hasV2Table && dicts ? dicts.conv.lookup(conv) : undefined;
    const kindCode = kind === 'group' ? 1 : 0;
    if (convId !== undefined && dicts) {
      for (let offset = 0; offset < unique.length; offset += LOOKUP_CHUNK_SIZE) {
        const chunk = unique.slice(offset, offset + LOOKUP_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = db
          .prepare(
            `SELECT CAST(msg_seq AS TEXT) AS msg_seq,
                    CASE WHEN msg_random IS NULL THEN NULL ELSE CAST(msg_random AS TEXT) END AS msg_random,
                    from_app_id, from_inst_id, cluster_id, tags_id,
                    client_seq, flags, host_id, origin_id
             FROM message_device_sources_v2
             WHERE kind = ? AND conv_id = ? AND msg_seq IN (${placeholders})`,
          )
          .all(kindCode, convId, ...chunk) as Array<{
          msg_seq: string;
          msg_random: string | null;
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
          const source = this.decodeSourceWire(
            dicts,
            row.from_app_id,
            row.from_inst_id,
            row.cluster_id,
            row.tags_id,
            row.client_seq,
            row.flags,
            row.host_id,
            row.origin_id,
          );
          if (!source) continue;
          const isSelf = (row.flags & (FLAG_IS_SELF | FLAG_SENT_FROM_WEQ)) !== 0;
          out.set(row.msg_seq, {
            source,
            ...(row.msg_random ? { msgRandom: row.msg_random } : {}),
            ...(isSelf ? { isSelf: true } : {}),
          });
        }
      }
      if (this.hasColdChunks && out.size < unique.length) {
        const missing = unique.filter((s) => !out.has(s.toString()));
        if (missing.length) {
          let minMissing = missing[0]!;
          let maxMissing = missing[0]!;
          const missingSet = new Set<string>();
          for (const s of missing) {
            if (s < minMissing) minMissing = s;
            if (s > maxMissing) maxMissing = s;
            missingSet.add(s.toString());
          }
          const coldChunks = db
            .prepare(`
              SELECT id, zstd_blob FROM device_source_cold_chunks
              WHERE kind = ? AND conv_id = ? AND max_seq >= ? AND min_seq <= ?
            `)
            .all(kindCode, convId, minMissing, maxMissing) as Array<{
            id: number;
            zstd_blob: Uint8Array;
          }>;
          for (const chunk of coldChunks) {
            for (const t of this.getColdChunkRows(Number(chunk.id), chunk.zstd_blob)) {
              if (!missingSet.has(t[0])) continue;
              const source = this.decodeSourceWire(
                dicts,
                t[2],
                t[3],
                t[4],
                t[5],
                t[6],
                t[7],
                t[8],
                t[9],
              );
              if (!source) continue;
              const isSelf = (t[7] & (FLAG_IS_SELF | FLAG_SENT_FROM_WEQ)) !== 0;
              out.set(t[0], {
                source,
                ...(t[1] ? { msgRandom: t[1] } : {}),
                ...(isSelf ? { isSelf: true } : {}),
              });
            }
          }
        }
      }
    }
    if (this.hasLegacyTable && out.size < unique.length) {
      const { expr } = this.legacySelectExpr(db);
      const missingText = unique.map((s) => s.toString()).filter((s) => !out.has(s));
      for (let offset = 0; offset < missingText.length; offset += LOOKUP_CHUNK_SIZE) {
        const chunk = missingText.slice(offset, offset + LOOKUP_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const legacyRows = db
          .prepare(
            `SELECT ${expr} FROM message_device_sources
             WHERE kind = ? AND conv = ? AND msg_seq IN (${placeholders})`,
          )
          .all(kind, conv, ...chunk) as Array<{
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
        }>;
        for (const row of legacyRows) {
          const source = this.decodeLegacyWire(row);
          if (!source) continue;
          const random = row.msg_random?.trim() || undefined;
          const isSelf = Boolean(row.is_self || row.sent_from_weq);
          out.set(String(row.msg_seq), {
            source,
            ...(random && random !== '0' ? { msgRandom: random } : {}),
            ...(isSelf ? { isSelf: true } : {}),
          });
        }
      }
    }
    return out;
  }

  lookupBatch(
    kind: 'group' | 'c2c',
    conv: string,
    seqs: readonly string[],
  ): Map<string, MessageDeviceSourceWire> {
    const out = new Map<string, MessageDeviceSourceWire>();
    for (const [seq, entry] of this.lookupBatchEntries(kind, conv, seqs)) {
      out.set(seq, entry.source);
    }
    return out;
  }

  getForMessage(
    kind: 'group' | 'c2c',
    conv: string,
    msgSeq: string,
    identity?: MessageDeviceSourceIdentity,
  ): MessageDeviceSourceRecord | null {
    const seq = parsePositiveInt64(msgSeq);
    if (!this.hasStore() || !conv || seq === null) return null;
    const db = this.open();
    const dicts = this.dicts;
    const convId = this.hasV2Table && dicts ? dicts.conv.lookup(conv) : undefined;
    const kindCode = kind === 'group' ? 1 : 0;
    if (convId !== undefined && dicts) {
      const row = db
        .prepare(
          `SELECT CASE WHEN msg_random IS NULL THEN NULL ELSE CAST(msg_random AS TEXT) END AS msg_random,
                  from_app_id, from_inst_id, cluster_id, tags_id, client_seq, flags, host_id, origin_id, captured_at
           FROM message_device_sources_v2
           WHERE kind = ? AND conv_id = ? AND msg_seq = ?`,
        )
        .get(kindCode, convId, seq) as
        | {
            msg_random: string | null;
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
      if (row) {
        const wire = this.decodeSourceWire(
          dicts,
          row.from_app_id,
          row.from_inst_id,
          row.cluster_id,
          row.tags_id,
          row.client_seq,
          row.flags,
          row.host_id,
          row.origin_id,
        );
        if (!wire) return null;
        const entry: StoredDeviceSourceEntry = {
          source: wire,
          ...(row.msg_random ? { msgRandom: row.msg_random } : {}),
          ...((row.flags & (FLAG_IS_SELF | FLAG_SENT_FROM_WEQ)) !== 0 ? { isSelf: true } : {}),
        };
        return matchesDeviceSourceIdentity(kind, entry, identity)
          ? { ...wire, capturedAt: row.captured_at }
          : null;
      }
      if (this.hasColdChunks) {
        const seqText = seq.toString();
        const chunks = db
          .prepare(`
            SELECT id, zstd_blob FROM device_source_cold_chunks
            WHERE kind = ? AND conv_id = ? AND min_seq <= ? AND max_seq >= ?
          `)
          .all(kindCode, convId, seq, seq) as Array<{ id: number; zstd_blob: Uint8Array }>;
        for (const chunk of chunks) {
          for (const t of this.getColdChunkRows(Number(chunk.id), chunk.zstd_blob)) {
            if (t[0] !== seqText) continue;
            const wire = this.decodeSourceWire(
              dicts,
              t[2],
              t[3],
              t[4],
              t[5],
              t[6],
              t[7],
              t[8],
              t[9],
            );
            if (!wire) return null;
            const entry: StoredDeviceSourceEntry = {
              source: wire,
              ...(t[1] ? { msgRandom: t[1] } : {}),
              ...((t[7] & (FLAG_IS_SELF | FLAG_SENT_FROM_WEQ)) !== 0 ? { isSelf: true } : {}),
            };
            return matchesDeviceSourceIdentity(kind, entry, identity)
              ? { ...wire, capturedAt: t[10] }
              : null;
          }
        }
      }
    }
    if (this.hasLegacyTable) {
      const { expr } = this.legacySelectExpr(db);
      const legacy = db
        .prepare(
          `SELECT ${expr} FROM message_device_sources WHERE kind = ? AND conv = ? AND msg_seq = ?`,
        )
        .get(kind, conv, seq.toString()) as
        | {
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
          }
        | undefined;
      if (legacy) {
        const wire = this.decodeLegacyWire(legacy);
        if (!wire) return null;
        const random = legacy.msg_random?.trim() || undefined;
        const entry: StoredDeviceSourceEntry = {
          source: wire,
          ...(random && random !== '0' ? { msgRandom: random } : {}),
          ...(legacy.is_self || legacy.sent_from_weq ? { isSelf: true } : {}),
        };
        return matchesDeviceSourceIdentity(kind, entry, identity)
          ? { ...wire, capturedAt: Number(legacy.captured_at) }
          : null;
      }
    }
    return null;
  }

  /** 当前账号跨会话的来源记录边界。时间可沿用消息时间，不能用于推断在线状态。 */
  getCaptureCoverage(targetTimeMs?: number | null): DeviceCaptureCoverage {
    if (!this.hasStore()) {
      return { hasRecords: false, earliestAt: null, latestAt: null, prevAt: null, nextAt: null };
    }
    const db = this.open();
    let earliestAt: number | null = null;
    let latestAt: number | null = null;
    if (this.hasV2Table) {
      const bounds = db
        .prepare(
          `SELECT
             (SELECT MIN(captured_at) FROM message_device_sources_v2) AS earliest_at,
             (SELECT MAX(captured_at) FROM message_device_sources_v2) AS latest_at`,
        )
        .get() as { earliest_at: number | null; latest_at: number | null } | undefined;
      earliestAt = bounds?.earliest_at ?? null;
      latestAt = bounds?.latest_at ?? null;
    }
    if (this.hasLegacyTable) {
      const legacyBounds = db
        .prepare(
          `SELECT MIN(captured_at) AS earliest_at, MAX(captured_at) AS latest_at
           FROM message_device_sources`,
        )
        .get() as { earliest_at: number | null; latest_at: number | null } | undefined;
      if (legacyBounds?.earliest_at != null) {
        earliestAt =
          earliestAt === null
            ? legacyBounds.earliest_at
            : Math.min(earliestAt, legacyBounds.earliest_at);
      }
      if (legacyBounds?.latest_at != null) {
        latestAt =
          latestAt === null ? legacyBounds.latest_at : Math.max(latestAt, legacyBounds.latest_at);
      }
    }
    if (this.hasColdChunks) {
      const coldBounds = db
        .prepare(
          `SELECT MIN(min_captured_at) AS earliest_at, MAX(max_captured_at) AS latest_at
           FROM device_source_cold_chunks`,
        )
        .get() as { earliest_at: number | null; latest_at: number | null } | undefined;
      if (coldBounds?.earliest_at != null) {
        earliestAt =
          earliestAt === null
            ? coldBounds.earliest_at
            : Math.min(earliestAt, coldBounds.earliest_at);
      }
      if (coldBounds?.latest_at != null) {
        latestAt =
          latestAt === null ? coldBounds.latest_at : Math.max(latestAt, coldBounds.latest_at);
      }
    }
    if (earliestAt === null || latestAt === null) {
      return { hasRecords: false, earliestAt: null, latestAt: null, prevAt: null, nextAt: null };
    }
    if (typeof targetTimeMs !== 'number' || !Number.isFinite(targetTimeMs) || targetTimeMs <= 0) {
      return { hasRecords: true, earliestAt, latestAt, prevAt: null, nextAt: null };
    }
    const target = Math.floor(targetTimeMs);
    let prevAt: number | null = null;
    let nextAt: number | null = null;
    if (this.hasV2Table) {
      const prev = db
        .prepare(
          `SELECT captured_at FROM message_device_sources_v2
           WHERE captured_at <= ? ORDER BY captured_at DESC LIMIT 1`,
        )
        .get(target) as { captured_at: number } | undefined;
      const next = db
        .prepare(
          `SELECT captured_at FROM message_device_sources_v2
           WHERE captured_at >= ? ORDER BY captured_at ASC LIMIT 1`,
        )
        .get(target) as { captured_at: number } | undefined;
      prevAt = prev?.captured_at ?? null;
      nextAt = next?.captured_at ?? null;
    }
    if (this.hasLegacyTable) {
      const prevL = db
        .prepare(
          `SELECT captured_at FROM message_device_sources
           WHERE captured_at <= ? ORDER BY captured_at DESC LIMIT 1`,
        )
        .get(target) as { captured_at: number } | undefined;
      if (prevL && (prevAt === null || prevL.captured_at > prevAt)) prevAt = prevL.captured_at;
      const nextL = db
        .prepare(
          `SELECT captured_at FROM message_device_sources
           WHERE captured_at >= ? ORDER BY captured_at ASC LIMIT 1`,
        )
        .get(target) as { captured_at: number } | undefined;
      if (nextL && (nextAt === null || nextL.captured_at < nextAt)) nextAt = nextL.captured_at;
    }
    if (this.hasColdChunks) {
      const prevPure = db
        .prepare(
          'SELECT max_captured_at FROM device_source_cold_chunks WHERE max_captured_at <= ? ORDER BY max_captured_at DESC LIMIT 1',
        )
        .get(target) as { max_captured_at: number } | undefined;
      if (prevPure && (prevAt === null || prevPure.max_captured_at > prevAt)) {
        prevAt = prevPure.max_captured_at;
      }
      const nextPure = db
        .prepare(
          'SELECT min_captured_at FROM device_source_cold_chunks WHERE min_captured_at >= ? ORDER BY min_captured_at ASC LIMIT 1',
        )
        .get(target) as { min_captured_at: number } | undefined;
      if (nextPure && (nextAt === null || nextPure.min_captured_at < nextAt)) {
        nextAt = nextPure.min_captured_at;
      }
      const straddling = db
        .prepare(
          'SELECT id, zstd_blob FROM device_source_cold_chunks WHERE min_captured_at <= ? AND max_captured_at >= ?',
        )
        .all(target, target) as Array<{ id: number; zstd_blob: Uint8Array }>;
      for (const chunk of straddling) {
        for (const t of this.getColdChunkRows(Number(chunk.id), chunk.zstd_blob)) {
          const at = t[10];
          if (at <= target && (prevAt === null || at > prevAt)) prevAt = at;
          if (at >= target && (nextAt === null || at < nextAt)) nextAt = at;
        }
      }
    }
    return {
      hasRecords: true,
      earliestAt,
      latestAt,
      prevAt,
      nextAt,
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
    const totals = new Map<string, LiveDeviceSourceCountRow>();
    for (const row of reply.rows) {
      const fromAppId = row.fromAppId && row.fromAppId > 0 ? row.fromAppId : null;
      const fromInstId = row.fromInstId && row.fromInstId > 0 ? row.fromInstId : null;
      const liveCluster = readLiveCluster(row.clusterVal) ?? null;
      const hostPlatform = normalizeHostPlatform(row.hostVal) ?? null;
      const isSelf = (row.flags & FLAG_IS_SELF) !== 0;
      const sentFromWeq = (row.flags & FLAG_SENT_FROM_WEQ) !== 0;
      const count = Number(row.count ?? 0);
      const key = `${fromAppId ?? ''}|${fromInstId ?? ''}|${liveCluster ?? ''}|${hostPlatform ?? ''}|${Number(isSelf)}|${Number(sentFromWeq)}`;
      const existing = totals.get(key);
      if (existing) existing.count += count;
      else
        totals.set(key, {
          fromAppId,
          fromInstId,
          liveCluster,
          hostPlatform,
          isSelf,
          sentFromWeq,
          count,
        });
    }
    return [...totals.values()];
  }

  /** 按捕获时间窗（unix 秒，0 表示不限）分组统计实时来源分布，供年度报告复用。 */
  summarizeByWindow(startSec: number, endSec: number): LiveDeviceSourceCountRow[] {
    if (!this.hasStore()) return [];
    const startMs = startSec > 0 ? startSec * 1000 : null;
    const endMs = endSec > 0 ? endSec * 1000 : null;
    const conditions: string[] = [];
    const params: number[] = [];
    if (startMs !== null) {
      conditions.push('captured_at >= ?');
      params.push(startMs);
    }
    if (endMs !== null) {
      conditions.push('captured_at < ?');
      params.push(endMs);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const db = this.open();
    const dicts = this.dicts;
    const totals = new Map<string, LiveDeviceSourceCountRow>();
    const addResolvedCount = (
      fromAppId: number | null,
      fromInstId: number | null,
      liveCluster: OfflineClientClusterKind | null,
      hostPlatform: DeviceHostPlatform | null,
      isSelf: boolean,
      sentFromWeq: boolean,
      count: number,
    ) => {
      const normApp = fromAppId && fromAppId > 0 ? fromAppId : null;
      const normInst = fromInstId && fromInstId > 0 ? fromInstId : null;
      const key = `${normApp ?? ''}|${normInst ?? ''}|${liveCluster ?? ''}|${hostPlatform ?? ''}|${Number(isSelf)}|${Number(sentFromWeq)}`;
      const existing = totals.get(key);
      if (existing) existing.count += count;
      else
        totals.set(key, {
          fromAppId: normApp,
          fromInstId: normInst,
          liveCluster,
          hostPlatform,
          isSelf,
          sentFromWeq,
          count,
        });
    };
    const addDictCount = (
      fromAppId: number | null,
      fromInstId: number | null,
      clusterId: number | null,
      hostId: number | null,
      flags: number,
      count: number,
    ) => {
      addResolvedCount(
        fromAppId,
        fromInstId,
        dicts ? (readLiveCluster(dicts.cluster.getStr(clusterId)) ?? null) : null,
        dicts ? (normalizeHostPlatform(dicts.host.getStr(hostId)) ?? null) : null,
        (flags & FLAG_IS_SELF) !== 0,
        (flags & FLAG_SENT_FROM_WEQ) !== 0,
        count,
      );
    };
    if (this.hasV2Table && dicts) {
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
      for (const row of rows) {
        addDictCount(
          row.from_app_id,
          row.from_inst_id,
          row.cluster_id,
          row.host_id,
          Number(row.flags ?? 0),
          Number(row.count ?? 0),
        );
      }
      if (this.hasColdChunks) {
        const coldConds: string[] = [];
        const coldParams: number[] = [];
        if (startMs !== null) {
          coldConds.push('max_captured_at >= ?');
          coldParams.push(startMs);
        }
        if (endMs !== null) {
          coldConds.push('min_captured_at < ?');
          coldParams.push(endMs);
        }
        const coldWhere = coldConds.length ? `WHERE ${coldConds.join(' AND ')}` : '';
        const chunks = db
          .prepare(
            `SELECT id, min_captured_at, max_captured_at, summary_json, zstd_blob
             FROM device_source_cold_chunks ${coldWhere}`,
          )
          .all(...coldParams) as Array<{
          id: number;
          min_captured_at: number;
          max_captured_at: number;
          summary_json: string;
          zstd_blob: Uint8Array;
        }>;
        for (const chunk of chunks) {
          const minAt = Number(chunk.min_captured_at);
          const maxAt = Number(chunk.max_captured_at);
          const inside =
            (startMs === null || minAt >= startMs) && (endMs === null || maxAt < endMs);
          if (inside && chunk.summary_json) {
            for (const entry of JSON.parse(chunk.summary_json) as ColdSummaryTuple[]) {
              addDictCount(entry[0], entry[1], entry[2], entry[3], entry[4], entry[5]);
            }
          } else {
            for (const t of this.getColdChunkRows(Number(chunk.id), chunk.zstd_blob)) {
              if (startMs !== null && t[10] < startMs) continue;
              if (endMs !== null && t[10] >= endMs) continue;
              addDictCount(t[2], t[3], t[4], t[8], t[7], 1);
            }
          }
        }
      }
    }
    if (this.hasLegacyTable) {
      const { columns } = this.legacySelectExpr(db);
      const colApp = columns.has('from_app_id') ? 'from_app_id' : 'NULL';
      const colInst = columns.has('from_inst_id') ? 'from_inst_id' : 'NULL';
      const colCluster = columns.has('live_cluster') ? 'live_cluster' : 'NULL';
      const colHost = columns.has('host_platform') ? 'host_platform' : 'NULL';
      const colSelf = columns.has('is_self') ? 'is_self' : '0';
      const colWeq = columns.has('sent_from_weq') ? 'sent_from_weq' : '0';
      const legacyRows = db
        .prepare(
          `SELECT ${colApp} AS from_app_id, ${colInst} AS from_inst_id,
                  ${colCluster} AS live_cluster, ${colHost} AS host_platform,
                  ${colSelf} AS is_self, ${colWeq} AS sent_from_weq, COUNT(*) AS count
           FROM message_device_sources
           ${where}
           GROUP BY from_app_id, from_inst_id, live_cluster, host_platform, is_self, sent_from_weq`,
        )
        .all(...params) as Array<{
        from_app_id: number | null;
        from_inst_id: number | null;
        live_cluster: string | null;
        host_platform: string | null;
        is_self: number;
        sent_from_weq: number;
        count: number;
      }>;
      for (const row of legacyRows) {
        addResolvedCount(
          row.from_app_id,
          row.from_inst_id,
          readLiveCluster(row.live_cluster) ?? null,
          normalizeHostPlatform(row.host_platform) ?? null,
          Boolean(row.is_self),
          Boolean(row.sent_from_weq),
          Number(row.count ?? 0),
        );
      }
    }
    return [...totals.values()];
  }

  dispose(): void {
    this.db?.close();
    this.db = undefined;
    this.dicts = undefined;
    this.schemaReady = false;
    this.hasV2Table = false;
    this.hasLegacyTable = false;
    this.legacyCols = undefined;
    this.chunkCache.clear();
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
