import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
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

/**
 * 完整模式代理实时捕获的消息发送端来源索引（按账号隔离，暂不设行数上限）。
 *
 * 按需打开 SQLite：从未写入来源时不创建文件、查询直接返回空，保持零启动和零空转开销。
 */
export class MessageDeviceSourceStore {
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
        CREATE TABLE IF NOT EXISTS message_device_sources (
          kind TEXT NOT NULL,
          conv TEXT NOT NULL,
          msg_seq TEXT NOT NULL,
          msg_random TEXT NOT NULL DEFAULT '',
          from_app_id INTEGER,
          from_inst_id INTEGER,
          live_cluster TEXT,
          elem_tags TEXT,
          client_seq INTEGER,
          is_self INTEGER NOT NULL DEFAULT 0,
          sent_from_weq INTEGER NOT NULL DEFAULT 0,
          host_platform TEXT,
          send_origin TEXT,
          captured_at INTEGER NOT NULL,
          PRIMARY KEY (kind, conv, msg_seq)
        );
        CREATE INDEX IF NOT EXISTS idx_device_sources_captured_at
          ON message_device_sources(captured_at);`);
      // 旧库按需幂等补列，保留既有实时构建号记录。
      const columns = new Set(
        (
          db.prepare('PRAGMA table_info(message_device_sources)').all() as Array<{ name: string }>
        ).map((col) => col.name),
      );
      if (!columns.has('live_cluster')) {
        db.exec('ALTER TABLE message_device_sources ADD COLUMN live_cluster TEXT');
      }
      if (!columns.has('elem_tags')) {
        db.exec('ALTER TABLE message_device_sources ADD COLUMN elem_tags TEXT');
      }
      if (!columns.has('client_seq')) {
        db.exec('ALTER TABLE message_device_sources ADD COLUMN client_seq INTEGER');
      }
      if (!columns.has('is_self')) {
        db.exec('ALTER TABLE message_device_sources ADD COLUMN is_self INTEGER NOT NULL DEFAULT 0');
      }
      if (!columns.has('sent_from_weq')) {
        db.exec(
          'ALTER TABLE message_device_sources ADD COLUMN sent_from_weq INTEGER NOT NULL DEFAULT 0',
        );
      }
      if (!columns.has('host_platform')) {
        db.exec('ALTER TABLE message_device_sources ADD COLUMN host_platform TEXT');
      }
      if (!columns.has('send_origin')) {
        db.exec('ALTER TABLE message_device_sources ADD COLUMN send_origin TEXT');
      }
      if (!columns.has('sender_uid')) {
        db.exec('ALTER TABLE message_device_sources ADD COLUMN sender_uid TEXT');
      }
      db.exec(`CREATE INDEX IF NOT EXISTS idx_group_device_sender
        ON message_device_sources(sender_uid, captured_at DESC) WHERE sender_uid IS NOT NULL`);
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
        !entry.msgSeq ||
        !/^\d{1,20}$/.test(entry.msgSeq) ||
        entry.msgSeq === '0' ||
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
          kind: entry.kind,
          senderUid: entry.kind === 'group' && !isSelf ? entry.senderUid || null : null,
          conv: entry.conv,
          msgSeq: entry.msgSeq,
          msgRandom: entry.msgRandom && entry.msgRandom !== '0' ? entry.msgRandom : '',
          fromAppId,
          fromInstId,
          liveCluster,
          elemTags: elemTags || null,
          clientSeq,
          isSelf,
          sentFromWeq,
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
    const insert = db.prepare(
      `INSERT INTO message_device_sources (
        kind, conv, msg_seq, msg_random, from_app_id, from_inst_id, live_cluster, elem_tags, client_seq, is_self, sent_from_weq, host_platform, send_origin, captured_at, sender_uid
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kind, conv, msg_seq) DO UPDATE SET
        sender_uid = COALESCE(excluded.sender_uid, message_device_sources.sender_uid),
        msg_random = CASE WHEN excluded.msg_random != '' THEN excluded.msg_random ELSE message_device_sources.msg_random END,
        from_app_id = COALESCE(excluded.from_app_id, message_device_sources.from_app_id),
        from_inst_id = COALESCE(excluded.from_inst_id, message_device_sources.from_inst_id),
        live_cluster = COALESCE(excluded.live_cluster, message_device_sources.live_cluster),
        elem_tags = COALESCE(excluded.elem_tags, message_device_sources.elem_tags),
        client_seq = COALESCE(excluded.client_seq, message_device_sources.client_seq),
        is_self = MAX(message_device_sources.is_self, excluded.is_self),
        sent_from_weq = MAX(message_device_sources.sent_from_weq, excluded.sent_from_weq),
        host_platform = COALESCE(excluded.host_platform, message_device_sources.host_platform),
        send_origin = COALESCE(excluded.send_origin, message_device_sources.send_origin),
        captured_at = MIN(message_device_sources.captured_at, excluded.captured_at)`,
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
          row.liveCluster === 'android-main' ? ANDROID_PAIR : row.liveCluster,
          row.elemTags,
          row.clientSeq,
          row.isSelf,
          row.sentFromWeq,
          row.hostPlatform,
          row.sendOrigin,
          row.capturedAt,
          row.senderUid,
        );
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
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
    const rows = this.open()
      .prepare(`
      SELECT conv, msg_seq, captured_at, from_app_id, from_inst_id, live_cluster
      FROM message_device_sources
      WHERE sender_uid=? AND kind='group' AND is_self=0 AND sent_from_weq=0
      ORDER BY captured_at DESC LIMIT 2048`)
      .all(uid);
    return rows.map((row) => ({
      conv: String(row.conv),
      seq: String(row.msg_seq),
      time: Math.floor(Number(row.captured_at) / 1000),
      source: {
        fromAppId: normalizePositiveInt(row.from_app_id),
        fromInstId: normalizePositiveInt(row.from_inst_id),
        liveCluster: readLiveCluster(row.live_cluster as string | null),
      },
    }));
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
          `SELECT msg_seq, from_app_id, from_inst_id, live_cluster, elem_tags, client_seq, sent_from_weq, host_platform, send_origin
           FROM message_device_sources
           WHERE kind = ? AND conv = ? AND msg_seq IN (${placeholders})`,
        )
        .all(kind, conv, ...chunk) as Array<{
        msg_seq: string;
        from_app_id: number | null;
        from_inst_id: number | null;
        live_cluster: string | null;
        elem_tags: string | null;
        client_seq: number | null;
        sent_from_weq: number;
        host_platform: string | null;
        send_origin: string | null;
      }>;
      for (const row of rows) {
        const source: MessageDeviceSourceWire = {};
        if (row.from_app_id && row.from_app_id > 0) source.fromAppId = row.from_app_id;
        if (row.from_inst_id && row.from_inst_id > 0) source.fromInstId = row.from_inst_id;
        const liveCluster = readLiveCluster(row.live_cluster);
        if (liveCluster) source.liveCluster = liveCluster;
        const elemTags = parseElemTags(row.elem_tags);
        if (elemTags) source.elemTags = elemTags;
        if (row.client_seq && row.client_seq > 0) source.clientSeq = row.client_seq;
        if (row.sent_from_weq) source.sentFromWeq = true;
        const hostPlatform = normalizeHostPlatform(row.host_platform);
        if (hostPlatform) source.hostPlatform = hostPlatform;
        const sendOrigin = normalizeSendOrigin(row.send_origin);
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
    if (!this.hasStore() || !conv || !msgSeq || msgSeq === '0') return null;
    const row = this.open()
      .prepare(
        `SELECT from_app_id, from_inst_id, live_cluster, elem_tags, client_seq, sent_from_weq, host_platform, send_origin, captured_at
         FROM message_device_sources
         WHERE kind = ? AND conv = ? AND msg_seq = ?`,
      )
      .get(kind, conv, msgSeq) as
      | {
          from_app_id: number | null;
          from_inst_id: number | null;
          live_cluster: string | null;
          elem_tags: string | null;
          client_seq: number | null;
          sent_from_weq: number;
          host_platform: string | null;
          send_origin: string | null;
          captured_at: number;
        }
      | undefined;
    if (!row) return null;
    const result: MessageDeviceSourceRecord = { capturedAt: row.captured_at };
    if (row.from_app_id && row.from_app_id > 0) result.fromAppId = row.from_app_id;
    if (row.from_inst_id && row.from_inst_id > 0) result.fromInstId = row.from_inst_id;
    const liveCluster = readLiveCluster(row.live_cluster);
    if (liveCluster) result.liveCluster = liveCluster;
    const elemTags = parseElemTags(row.elem_tags);
    if (elemTags) result.elemTags = elemTags;
    if (row.client_seq && row.client_seq > 0) result.clientSeq = row.client_seq;
    if (row.sent_from_weq) result.sentFromWeq = true;
    const hostPlatform = normalizeHostPlatform(row.host_platform);
    if (hostPlatform) result.hostPlatform = hostPlatform;
    const sendOrigin = normalizeSendOrigin(row.send_origin);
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
    const rows = this.open()
      .prepare(
        `SELECT from_app_id, from_inst_id, live_cluster, host_platform, is_self, sent_from_weq, COUNT(*) AS count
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
    return rows.map((row) => ({
      fromAppId: row.from_app_id && row.from_app_id > 0 ? row.from_app_id : null,
      fromInstId: row.from_inst_id && row.from_inst_id > 0 ? row.from_inst_id : null,
      liveCluster: readLiveCluster(row.live_cluster) ?? null,
      hostPlatform: normalizeHostPlatform(row.host_platform) ?? null,
      isSelf: Boolean(row.is_self),
      sentFromWeq: Boolean(row.sent_from_weq),
      count: Number(row.count ?? 0),
    }));
  }

  dispose(): void {
    this.db?.close();
    this.db = undefined;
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

/** 将账号实时来源计数与本机共享标注汇总为年度报告「实时记录的发送端」结构。 */
export function summarizeLiveDevicesForReport(
  store: Pick<MessageDeviceSourceStore, 'summarizeByWindow'>,
  catalog: QqClientBuildCatalog,
  overrides: Readonly<Record<string, MessageDeviceOverride>>,
  startSec: number,
  endSec: number,
): DevicesLiveSummary | null {
  const rows = store.summarizeByWindow(startSec, endSec);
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
