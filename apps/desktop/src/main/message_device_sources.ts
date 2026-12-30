import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { StorageOptimizationListener } from '@weq/db';
import type { DevicesLiveSummary } from '@weq/service';
import type {
  QqClientBuildCatalog,
  QqClientPlatform,
  QqClientProduct,
} from '@weq/codec/qq-client-builds';
import {
  deviceSummaryKey,
  normalizePositiveInt,
  resolveDeviceSourcePresentation,
  supportsDeviceForm,
  type DeviceHostPlatform,
  type DeviceSourceForm,
  type MessageDeviceOverride,
  type MessageDeviceSourceRecord,
  type MessageDeviceSourceWire,
  type MessageSendOrigin,
} from '../shared/message_device_source';
import {
  ensureDesktopAuxSqliteWorkerRegistered,
  getAuxSqliteWorkerClient,
} from './aux_sqlite_client';
import {
  matchesDeviceSourceIdentityCore,
  type DeviceCaptureCoverage,
  type LiveDeviceSourceCountRow,
  type LiveDeviceSourceInput,
  type MessageDeviceSourceEngineOptions,
  type MessageDeviceSourceIdentity,
  type StoredDeviceSourceEntry,
} from './message_device_sources_engine';

export type {
  DeviceCaptureCoverage,
  LiveDeviceSourceCountRow,
  LiveDeviceSourceInput,
  MessageDeviceSourceIdentity,
  StoredDeviceSourceEntry,
};

ensureDesktopAuxSqliteWorkerRegistered();

const requireHere = createRequire(import.meta.url);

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

export interface MessageDeviceSourceStoreOptions extends MessageDeviceSourceEngineOptions {
  /** 超过该毫秒数的不可变来源记录归档至冷 zstd 块（默认 14 天）。 */
  coldArchiveAfterMs?: number;
  /** 单会话冷记录至少累计多少行才打包成冷块（默认 64）。 */
  minArchiveChunkRows?: number;
  onStorageOptimization?: StorageOptimizationListener;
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

const MAX_SQLITE_INT64 = (1n << 63n) - 1n;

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

/**
 * 核验按 `(kind, conv, msgSeq)` 命中的实时设备来源记录是否确实属于目标消息行，
 * 防止本地借用同 `msgSeq` 落库的通话（40011=19, 40005=0）与灰条（40013=3）串用同序号正文的设备来源。
 */
export function matchesDeviceSourceIdentity(
  kind: 'group' | 'c2c',
  stored: StoredDeviceSourceEntry,
  identity?: MessageDeviceSourceIdentity | null,
): boolean {
  return matchesDeviceSourceIdentityCore(kind, stored, identity);
}

/**
 * 完整模式代理实时捕获的消息发送端来源索引（按账号隔离，运行于共享辅助 SQLite Worker）。
 *
 * 按需打开 SQLite：从未写入来源时不创建文件、查询直接返回空，保持零启动和零空转开销。
 */
export class MessageDeviceSourceStore {
  private readonly path: string;
  private readonly engineOptions: MessageDeviceSourceEngineOptions;
  private readonly onStorageOptimization?: StorageOptimizationListener;
  private readonly handleKey: string;
  private opened = false;

  constructor(path: string, options?: MessageDeviceSourceStoreOptions) {
    this.path = path;
    this.engineOptions = {
      ...(options?.coldArchiveAfterMs !== undefined
        ? { coldArchiveAfterMs: options.coldArchiveAfterMs }
        : {}),
      ...(options?.minArchiveChunkRows !== undefined
        ? { minArchiveChunkRows: options.minArchiveChunkRows }
        : {}),
    };
    this.onStorageOptimization = options?.onStorageOptimization;
    this.handleKey = `deviceSources:${resolve(path)}`;
  }

  private hasStore(): boolean {
    return this.opened || existsSync(this.path);
  }

  private ensureTracked(): void {
    if (this.opened) return;
    this.opened = true;
    getAuxSqliteWorkerClient().trackHandle(this.handleKey);
  }

  private call<T>(op: string, payload: Record<string, unknown>): Promise<T> {
    this.ensureTracked();
    return getAuxSqliteWorkerClient().call<T>(
      op,
      { path: this.path, options: this.engineOptions, ...payload },
      { onEvent: this.onStorageOptimization },
    );
  }

  /** 将超过 `coldArchiveAfterMs` 的不可变来源记录按 `(kind, conv_id)` 256 行分块 zstd 归档。 */
  async archiveCold(nowMs?: number, minRows?: number): Promise<number> {
    if (!this.hasStore()) return 0;
    return this.call<number>('deviceSources:archiveCold', { nowMs, minRows });
  }

  async recordBatch(entries: readonly LiveDeviceSourceInput[]): Promise<number> {
    if (!entries.length) return 0;
    return this.call<number>('deviceSources:recordBatch', { entries });
  }

  async recentGroupSources(uid: string): Promise<
    Array<{
      conv: string;
      seq: string;
      time: number;
      source: MessageDeviceSourceWire;
    }>
  > {
    if (!this.hasStore()) return [];
    return this.call('deviceSources:recentGroupSources', { uid });
  }

  async lookupBatchEntries(
    kind: 'group' | 'c2c',
    conv: string,
    seqs: readonly string[],
  ): Promise<Map<string, StoredDeviceSourceEntry>> {
    if (!this.hasStore() || !conv || !seqs.length) return new Map();
    const pairs = await this.call<Array<[string, StoredDeviceSourceEntry]>>(
      'deviceSources:lookupBatchEntries',
      { kind, conv, seqs: [...seqs] },
    );
    return new Map(pairs);
  }

  async lookupBatch(
    kind: 'group' | 'c2c',
    conv: string,
    seqs: readonly string[],
  ): Promise<Map<string, MessageDeviceSourceWire>> {
    const out = new Map<string, MessageDeviceSourceWire>();
    for (const [seq, entry] of await this.lookupBatchEntries(kind, conv, seqs)) {
      out.set(seq, entry.source);
    }
    return out;
  }

  async getForMessage(
    kind: 'group' | 'c2c',
    conv: string,
    msgSeq: string,
    identity?: MessageDeviceSourceIdentity,
  ): Promise<MessageDeviceSourceRecord | null> {
    if (!this.hasStore() || !conv || parsePositiveInt64(msgSeq) === null) return null;
    return this.call<MessageDeviceSourceRecord | null>('deviceSources:getForMessage', {
      kind,
      conv,
      msgSeq,
      identity,
    });
  }

  /** 当前账号跨会话的来源记录边界。时间可沿用消息时间，不能用于推断在线状态。 */
  async getCaptureCoverage(targetTimeMs?: number | null): Promise<DeviceCaptureCoverage> {
    if (!this.hasStore()) {
      return { hasRecords: false, earliestAt: null, latestAt: null, prevAt: null, nextAt: null };
    }
    return this.call<DeviceCaptureCoverage>('deviceSources:getCaptureCoverage', { targetTimeMs });
  }

  /** 按捕获时间窗（unix 秒，0 表示不限）在共享辅助 SQLite Worker 线程异步汇总实时来源分布。 */
  async summarizeByWindowAsync(
    startSec: number,
    endSec: number,
  ): Promise<LiveDeviceSourceCountRow[]> {
    return this.summarizeByWindow(startSec, endSec);
  }

  /** 按捕获时间窗（unix 秒，0 表示不限）分组统计实时来源分布，供年度报告复用。 */
  async summarizeByWindow(startSec: number, endSec: number): Promise<LiveDeviceSourceCountRow[]> {
    if (!this.hasStore()) return [];
    return this.call<LiveDeviceSourceCountRow[]>('deviceSources:summarizeByWindow', {
      startSec,
      endSec,
    });
  }

  /** 查询当前工作线程连接的 `PRAGMA synchronous` 模式（用于持久化/恢复核验）。 */
  async syncMode(): Promise<number | null> {
    if (!this.opened) return null;
    return getAuxSqliteWorkerClient().call<number | null>('deviceSources:syncMode', {
      path: this.path,
    });
  }

  async dispose(): Promise<void> {
    if (!this.opened) return;
    this.opened = false;
    const client = getAuxSqliteWorkerClient();
    client.untrackHandle(this.handleKey);
    await client.call('deviceSources:dispose', { path: this.path }).catch(() => undefined);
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
      db.exec(`PRAGMA busy_timeout=250;
        PRAGMA journal_mode=WAL;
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

export type LiveDevicesReportStore = {
  summarizeByWindow(
    startSec: number,
    endSec: number,
  ): LiveDeviceSourceCountRow[] | Promise<LiveDeviceSourceCountRow[]>;
  summarizeByWindowAsync?: (
    startSec: number,
    endSec: number,
  ) => Promise<LiveDeviceSourceCountRow[]>;
};

/** 将账号实时来源计数与本机共享标注汇总为年度报告「实时记录的发送端」结构（非阻塞异步路径）。 */
export async function summarizeLiveDevicesForReport(
  store: LiveDevicesReportStore,
  catalog: QqClientBuildCatalog,
  overrides: Readonly<Record<string, MessageDeviceOverride>>,
  startSec: number,
  endSec: number,
): Promise<DevicesLiveSummary | null> {
  const rows = store.summarizeByWindowAsync
    ? await store.summarizeByWindowAsync(startSec, endSec)
    : await store.summarizeByWindow(startSec, endSec);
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
