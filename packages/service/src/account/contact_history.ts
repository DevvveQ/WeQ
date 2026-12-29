import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { StorageOptimizationEvent } from '@weq/db';
import type { ContactMetricRows } from './contact_metrics';
import { validGroupProfile, validGroupRosterMember } from './contact_cache_validation';
import {
  decodeContactValue,
  encodeContactValue,
  projectContactHistoryFields,
} from './contact_field_history';

export { decodeContactValue, encodeContactValue } from './contact_field_history';

/** 在源码/测试直跑 `.ts` worker 时为 Node 原生 strip-types 补齐无后缀相对 `.ts` 解析。 */
const TS_EXTENSION_HOOK_URL =
  'data:text/javascript,' +
  encodeURIComponent(`
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !/\\.[cm]?[jt]s$/i.test(specifier) &&
        context.parentURL
      ) {
        const tsUrl = new URL(specifier + '.ts', context.parentURL);
        if (existsSync(fileURLToPath(tsUrl))) return nextResolve(tsUrl.href, context);
      }
      throw error;
    }
  },
});
`);

function resolveContactHistoryModuleDir(): string | null {
  try {
    if (import.meta.url.startsWith('file:')) {
      return dirname(fileURLToPath(import.meta.url));
    }
    const parsed = new URL(import.meta.url);
    if (parsed.pathname.startsWith('/@fs/')) {
      return dirname(decodeURIComponent(parsed.pathname.slice('/@fs'.length)));
    }
  } catch {
    // 非标准 URL 时返回 null，交由下游回退
  }
  return null;
}

function resolveContactHistoryWorker(customPath?: string | URL): {
  workerPath: string | URL;
  execArgv: string[];
} {
  if (customPath) {
    const isTs = (typeof customPath === 'string' ? customPath : customPath.pathname).endsWith(
      '.ts',
    );
    return {
      workerPath: customPath,
      execArgv: isTs ? ['--import', TS_EXTENSION_HOOK_URL] : [],
    };
  }
  const baseDir = resolveContactHistoryModuleDir();
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const bundledCandidates = [
    ...(resourcesPath ? [join(resourcesPath, 'out', 'main', 'contactHistoryWorker.mjs')] : []),
    ...(baseDir
      ? [join(baseDir, 'contactHistoryWorker.mjs'), join(baseDir, '..', 'contactHistoryWorker.mjs')]
      : []),
  ];
  const bundledPath = bundledCandidates.find(
    (candidate) => !/[\\/]app\.asar[\\/]/.test(candidate) && existsSync(candidate),
  );
  if (bundledPath) {
    return { workerPath: pathToFileURL(bundledPath), execArgv: [] };
  }
  if (baseDir) {
    return {
      workerPath: pathToFileURL(join(baseDir, 'contact_history_worker.ts')),
      execArgv: ['--import', TS_EXTENSION_HOOK_URL],
    };
  }
  return {
    workerPath: new URL('./contact_history_worker.ts', import.meta.url),
    execArgv: ['--import', TS_EXTENSION_HOOK_URL],
  };
}

export function canonicalContactValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalContactValue).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalContactValue(item)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

export type ContactHistoryTimeKind = 'evidenced' | 'observed_window' | 'last_observed';

export interface ContactHistoryOptimizationEvent {
  source: 'v1-migration' | 'reclaim';
  event: StorageOptimizationEvent;
}

export interface ContactHistoryOptions {
  maxLatestCacheEntries?: number;
  maxRosterSnapshots?: number;
  maxThumbnailBytes?: number;
  minFreeBytesForCompaction?: number;
  freeBytesOverride?: number;
  /** 可选自定义 worker 入口路径（打包后传 `contactHistoryWorker.mjs`）。 */
  workerPath?: string | URL;
  onStorageOptimization?: (update: ContactHistoryOptimizationEvent) => void;
}

export interface ContactObservation {
  entity: string;
  category: string;
  source: 'local' | 'online' | 'legacy';
  scope?: string;
  completeness?: 'partial' | 'complete' | 'page';
  value: unknown;
  at?: number;
  avatarContentHash?: string;
  avatarThumbnailBytes?: Uint8Array;
  /** 仅原地保留最新一份快照供离线回退，不追加 versions 或 content 历史链。 */
  latestOnly?: boolean;
}
export interface ContactHistoryRow {
  id: number;
  category: string;
  source: string;
  scope: string;
  completeness: string;
  first_at: number;
  last_at: number;
}
export interface ContactHistoryVersion extends ContactHistoryRow {
  value: unknown;
  observedValue?: unknown;
}
export interface ContactFieldVersionRow {
  id: number;
  first_at: number;
  last_at: number;
  value: unknown;
  previous_last_at?: number | null;
  evidenced_at?: number | null;
  time_kind?: ContactHistoryTimeKind;
}
export interface FormerNameMatch {
  entity: string;
  memberUid: string;
  kind: string;
  value: string;
  firstObservedAt: number;
  lastObservedAt: number;
  versionId: number;
  isCurrent: boolean;
  timeKind: 'last_observed';
}
export interface DepartedGroupMember {
  uid: string;
  uin: string;
  nick: string;
  card: string;
  role: number;
  firstObservedAt: number;
  lastInGroupAt: number;
  departedObservedAt: number | null;
  evidencedJoinAt: number | null;
  evidencedLastSpeakAt: number | null;
  timeKind: 'observed_window' | 'last_observed';
}
export interface GroupLastInRecord {
  collectionState: 'collected' | 'uncollected';
  status: 'present' | 'left' | 'unknown' | 'uncollected';
  uid?: string;
  uin?: string;
  nick?: string;
  card?: string;
  role?: number;
  firstObservedAt?: number;
  lastInGroupAt?: number;
  departedObservedAt?: number | null;
  evidencedJoinAt?: number | null;
  evidencedLastSpeakAt?: number | null;
  timeKind?: 'observed_window' | 'last_observed';
}
export interface GroupMembershipChangeEvent {
  id: number;
  groupCode: string;
  uid: string;
  uin: string;
  eventType: 'join' | 'leave' | 'admin_grant' | 'admin_revoke' | 'owner_change';
  oldRole: number | null;
  newRole: number | null;
  previousObservedAt: number;
  observedAt: number;
  evidencedAt: number | null;
  versionId: number;
  detail: string | null;
  timeKind: 'evidenced' | 'observed_window';
}
export interface ContactHistoryReclaimResult {
  beforeBytes: number;
  afterBytes: number;
  reclaimedBytes: number;
  mode: 'compact' | 'pruneHistory';
  versions: number;
  contents: number;
}

export const CONTACT_HISTORY_DB_FILENAME = 'history.v2.sqlite';
export const LEGACY_CONTACT_HISTORY_DB_FILENAME = 'history.sqlite';

export class ContactHistoryService {
  readonly dbPath: string;
  private readonly worker: Worker;
  private sequence = 0;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private closed = false;
  private failure?: Error;
  readonly migration: Promise<void>;
  readonly migrationErrors: string[] = [];
  lastError: string | null = null;
  private migrating = true;
  private v1Migrating = false;
  private v1MigrationAborted = false;
  private readonly workerReady: Promise<boolean>;
  private resolveWorkerReady?: (v1MigrationPending: boolean) => void;
  private failedCaptures: Array<{
    observations: ContactObservation[];
    links: Array<{ uid: string; uin: string }>;
  }> = [];
  private waiting: Array<() => void> = [];
  private captures = new Set<Promise<void>>();
  private memberIndexing = new Map<string, Promise<void>>();
  private admissions = 0;
  private accepting = true;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private checkpointTimer?: ReturnType<typeof setTimeout>;
  private flushing?: Promise<void>;
  private avatarReader?: (url: string, cachedOnly: boolean) => Promise<Uint8Array | null>;
  private readonly onStorageOptimization?: (update: ContactHistoryOptimizationEvent) => void;
  private activeOptimizationSource?: 'v1-migration' | 'reclaim';
  setAvatarReader(reader: NonNullable<ContactHistoryService['avatarReader']>) {
    this.avatarReader = reader;
  }
  private async avatarDigest(
    url: string,
    cachedOnly: boolean,
  ): Promise<{ hash: string; bytes?: Uint8Array } | undefined> {
    try {
      const bytes = await this.avatarReader?.(url, cachedOnly);
      if (!bytes?.length) return undefined;
      return {
        hash: createHash('sha256').update(bytes).digest('hex'),
        bytes: bytes.length <= 64 * 1024 ? bytes : undefined,
      };
    } catch {
      // 无法取得图片时保留原始资料，不把地址变化冒充已确认的头像变化。
      return undefined;
    }
  }
  private async avatarHash(url: string, cachedOnly: boolean) {
    return (await this.avatarDigest(url, cachedOnly))?.hash;
  }
  private async fingerprint(input: ContactObservation): Promise<ContactObservation> {
    if (input.latestOnly || !this.avatarReader) return input;
    const avatar = projectContactHistoryFields(input.category, input.value).find(
      ([field]) => field === 'avatar',
    )?.[1];
    if (typeof avatar !== 'string' || !/^https?:\/\//i.test(avatar)) return input;
    const digest = await this.avatarDigest(
      avatar,
      !/^(profile|getProfile|getBuddy|getBotProfile|exactProfile)$/.test(input.category),
    );
    return digest
      ? {
          ...input,
          avatarContentHash: digest.hash,
          ...(digest.bytes ? { avatarThumbnailBytes: digest.bytes } : {}),
        }
      : input;
  }
  constructor(
    readonly root: string,
    options?: ContactHistoryOptions,
  ) {
    this.dbPath = join(root, CONTACT_HISTORY_DB_FILENAME);
    this.onStorageOptimization = options?.onStorageOptimization;
    this.workerReady = new Promise<boolean>((resolve) => {
      this.resolveWorkerReady = resolve;
    });
    const workerOptions = options
      ? {
          maxLatestCacheEntries: options.maxLatestCacheEntries,
          maxRosterSnapshots: options.maxRosterSnapshots,
          maxThumbnailBytes: options.maxThumbnailBytes,
          minFreeBytesForCompaction: options.minFreeBytesForCompaction,
          freeBytesOverride: options.freeBytesOverride,
        }
      : undefined;
    const { workerPath, execArgv } = resolveContactHistoryWorker(options?.workerPath);
    this.worker = new Worker(workerPath, {
      workerData: {
        contactHistoryWorker: true,
        path: this.dbPath,
        legacyPath: join(root, LEGACY_CONTACT_HISTORY_DB_FILENAME),
        options: workerOptions,
      },
      execArgv,
    });
    this.worker.unref();
    this.worker.on(
      'message',
      (
        reply:
          | {
              event: 'ready';
              v1MigrationPending: boolean;
            }
          | {
              event: 'storageOptimization';
              source: 'v1-migration' | 'reclaim';
              payload: StorageOptimizationEvent;
            }
          | { id: number; value?: unknown; error?: string },
      ) => {
        if ('event' in reply) {
          if (reply.event === 'ready') {
            if (reply.v1MigrationPending && !this.v1MigrationAborted) this.v1Migrating = true;
            this.resolveWorkerReady?.(reply.v1MigrationPending);
            this.resolveWorkerReady = undefined;
            return;
          }
          if (reply.event === 'storageOptimization') {
            if (reply.payload.type === 'start') {
              this.activeOptimizationSource = reply.source;
            } else if (
              reply.payload.type === 'complete' ||
              reply.payload.type === 'deferred' ||
              reply.payload.type === 'failed'
            ) {
              this.activeOptimizationSource = undefined;
            }
            try {
              this.onStorageOptimization?.({ source: reply.source, event: reply.payload });
            } catch {
              // 任务面板回调异常不中断存储 worker 通信
            }
          }
          return;
        }
        const task = this.pending.get(reply.id);
        if (!task) return;
        this.pending.delete(reply.id);
        if (reply.error) {
          this.lastError = reply.error;
          task.reject(new Error(reply.error));
        } else task.resolve(reply.value);
        this.waiting.shift()?.();
        if (!this.pending.size) this.worker.unref();
      },
    );
    const fail = (error: Error) => {
      if (this.activeOptimizationSource) {
        const source = this.activeOptimizationSource;
        this.activeOptimizationSource = undefined;
        try {
          this.onStorageOptimization?.({
            source,
            event: { type: 'failed', reason: error.message },
          });
        } catch {
          // ignore
        }
      }
      this.v1Migrating = false;
      this.resolveWorkerReady?.(false);
      this.resolveWorkerReady = undefined;
      this.failure = error;
      this.lastError = error.message;
      for (const task of this.pending.values()) task.reject(error);
      this.pending.clear();
      for (const wake of this.waiting.splice(0)) wake();
    };
    this.worker.on('error', fail);
    this.worker.on('exit', (code) => {
      if (!this.closed) fail(new Error(`历史存储进程已退出：${code}`));
    });
    this.migration = this.migrate()
      .catch((error: unknown) => {
        this.lastError = String(error);
        this.migrationErrors.push(String(error));
      })
      .finally(() => {
        this.migrating = false;
      });
  }
  private async request<T>(method: string, input: object = {}): Promise<T> {
    while (this.pending.size >= 64 && !this.failure && !this.closed)
      await new Promise<void>((done) => this.waiting.push(done));
    if (this.closed || this.failure) throw this.failure ?? new Error('历史存储已关闭');
    const id = ++this.sequence;
    this.worker.ref();
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        this.worker.postMessage({ id, method, input });
      } catch (error) {
        this.pending.delete(id);
        if (!this.pending.size) this.worker.unref();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
  async observe(input: ContactObservation) {
    input = { ...input, at: input.at ?? Date.now() };
    await this.migration;
    input = await this.fingerprint(input);
    return this.request<number>('observe', { ...input, value: encodeContactValue(input.value) });
  }
  /** 正常读取无需等待写盘；仅直接调用方在缓冲满时施加背压，旁路捕获遇迁移或满队列即跳过。 */
  async capture(
    observations: ContactObservation[],
    links: Array<{ uid: string; uin: string }> = [],
    options?: { nonBlocking?: boolean },
  ) {
    if (!this.accepting) return;
    if (this.failedCaptures.length >= 32) {
      if (options?.nonBlocking) return;
      throw new Error('资料历史保存失败，待重试缓冲已满');
    }
    if (options?.nonBlocking && (this.v1Migrating || this.captures.size >= 32)) return;
    observations = structuredClone(observations).map((input) => ({
      ...input,
      at: input.at ?? Date.now(),
    }));
    this.admissions++;
    try {
      while (this.captures.size >= 32) await Promise.race(this.captures);
      const task = new Promise<void>((done) => setImmediate(done))
        .then(async () => {
          await this.migration;
          if (this.v1MigrationAborted || this.closed) return;
          observations = await Promise.all(observations.map((input) => this.fingerprint(input)));
          await this.request('batch', { links, observations, raw: true });
          if (!this.failedCaptures.length) this.lastError = null;
        })
        .catch((error: unknown) => {
          this.failedCaptures.push({ observations, links });
          this.lastError = error instanceof Error ? error.message : String(error);
          console.error('[contacts] 历史保存失败', error);
          this.scheduleRetry();
        });
      this.captures.add(task);
      void task.finally(() => {
        this.captures.delete(task);
        if (!this.captures.size && !this.checkpointTimer && this.accepting) {
          this.checkpointTimer = setTimeout(() => {
            this.checkpointTimer = undefined;
            if (this.accepting && !this.captures.size && !this.admissions && !this.pending.size)
              void this.request('flush').catch((error: unknown) => {
                this.lastError = String(error);
              });
          }, 2000);
          this.checkpointTimer.unref();
        }
      });
    } finally {
      this.admissions--;
    }
  }
  private async drain() {
    while (this.captures.size || this.admissions) {
      if (this.captures.size) await Promise.all([...this.captures]);
      else await new Promise<void>((done) => setImmediate(done));
    }
  }
  private scheduleRetry() {
    if (!this.accepting || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.flush().catch(() => this.scheduleRetry());
    }, 5000);
    this.retryTimer.unref();
  }
  async link(uid: string, uin: string) {
    await this.migration;
    await this.request('link', { uid, uin });
  }
  private async isV1Migrating(): Promise<boolean> {
    const pending = await this.workerReady;
    return pending && this.v1Migrating;
  }
  async list(entity: string, category = '', before?: number, limit = 30) {
    if (!(await this.isV1Migrating())) {
      await this.migration;
      await this.drain();
    }
    return this.request<{ rows: ContactHistoryRow[]; nextBefore: number | null }>('list', {
      entity,
      category,
      before,
      limit: Math.min(100, Math.max(1, limit)),
    });
  }
  async version(entity: string, id: number) {
    if (!(await this.isV1Migrating())) {
      await this.migration;
      await this.drain();
    }
    return this.request<ContactHistoryVersion>('version', { entity, id });
  }
  async diff(entity: string, id: number) {
    const current = await this.version(entity, id);
    const previous = await this.request<ContactHistoryVersion | null>('previous', { entity, id });
    return { current, previous };
  }
  async latest(
    input: Omit<ContactObservation, 'value' | 'at' | 'latestOnly'> & {
      categories?: readonly string[];
    },
    waitForMigration = true,
  ) {
    if (waitForMigration && !(await this.isV1Migrating())) {
      await this.migration;
      await this.drain();
    }
    const row = await this.request<ContactHistoryVersion | null>('latest', input);
    return row ? { ...row, value: decodeContactValue(row.value) } : null;
  }
  async latestGroupRoster(code: string) {
    if (!(await this.isV1Migrating())) {
      await this.migration;
      await this.drain();
    }
    return this.request<unknown>('latestGroupRoster', { code });
  }
  async projections(waitForMigration = true) {
    if (waitForMigration && !(await this.isV1Migrating())) await this.migration;
    return decodeContactValue(await this.request('projections')) as ContactMetricRows;
  }
  async memberGroups() {
    if (!(await this.isV1Migrating())) {
      await this.migration;
      await this.drain();
    }
    return this.request<string[]>('groups');
  }
  /** 只为需要回读名片的群索引已有名单，worker 每批都让出其他历史查询。 */
  async groupMembersByIdentity(groupCode: string, identities: string[], byUin: boolean) {
    const keys = [...new Set(identities)].slice(0, 200);
    if (!keys.length || (await this.isV1Migrating())) return [];
    await this.migration;
    const entity = `group:${groupCode}`;
    let task = this.memberIndexing.get(entity);
    if (!task) {
      task = (async () => {
        const through = await this.request<number>('groupMemberIndexTarget', { entity });
        if (!through) return;
        let busySince: number | undefined;
        while (true) {
          const more = await this.request<boolean | 'busy'>('indexGroupMembers', {
            entity,
            through,
          });
          if (!more) break;
          if (more === 'busy') {
            const now = performance.now();
            busySince ??= now;
            if (now - busySince >= 1_000) break;
            await delay(20);
          } else {
            busySince = undefined;
          }
        }
      })().finally(() => this.memberIndexing.delete(entity));
      this.memberIndexing.set(entity, task);
    }
    await task;
    const rows = await this.request<unknown[]>('groupMembersByIdentity', {
      entity,
      identities: keys,
      byUin,
    });
    return rows.map(decodeContactValue);
  }
  async categories(entity: string) {
    await this.migration;
    await this.drain();
    return this.request<string[]>('categories', { entity });
  }
  async fieldSummary(entity: string, memberUid = '') {
    await this.migration;
    await this.drain();
    const avatarHashes: Record<string, string> = {};
    if (this.avatarReader && !memberUid) {
      const urls = await this.request<string[]>('fieldAvatarCandidates', { entity });
      for (const url of urls) {
        const hash = await this.avatarHash(url, true);
        if (hash) avatarHashes[url] = hash;
      }
    }
    return this.request<{ fields: string[]; pending: boolean }>('fieldSummary', {
      entity,
      memberUid,
      avatarHashes,
    });
  }
  async fieldVersions(entity: string, field: string, memberUid = '', before?: number, limit = 30) {
    await this.migration;
    await this.drain();
    return this.request<{
      rows: ContactFieldVersionRow[];
      nextBefore: number | null;
    }>('fieldVersions', { entity, field, memberUid, before, limit });
  }
  async isRecordingEnabled(): Promise<boolean> {
    await this.migration;
    return this.request<boolean>('getRecordingEnabled');
  }
  async setRecordingEnabled(enabled: boolean): Promise<boolean> {
    await this.migration;
    await this.drain();
    return this.request<boolean>('setRecordingEnabled', { enabled });
  }
  async reclaimSpace(
    mode: 'compact' | 'pruneHistory' = 'compact',
    options?: { minFreeBytes?: number },
  ): Promise<ContactHistoryReclaimResult> {
    await this.migration;
    await this.flush();
    return this.request<ContactHistoryReclaimResult>('reclaimSpace', {
      mode,
      ...(options?.minFreeBytes !== undefined ? { minFreeBytes: options.minFreeBytes } : {}),
    });
  }
  async searchFormerNames(input: {
    keyword: string;
    entity?: string;
    kind?: 'nick' | 'remark' | 'card' | 'customTitle' | 'groupName';
    limit?: number;
  }): Promise<FormerNameMatch[]> {
    await this.migration;
    await this.drain();
    return this.request<FormerNameMatch[]>('searchFormerNames', input);
  }
  async departedMembers(
    groupCode: string,
    options?: { keyword?: string; before?: number; limit?: number },
  ): Promise<{
    collectionState: 'collected' | 'uncollected';
    members: DepartedGroupMember[];
    nextBefore: number | null;
  }> {
    await this.migration;
    await this.drain();
    return this.request('departedMembers', { groupCode, ...options });
  }
  async lastInGroupRecord(groupCode: string, identity: string): Promise<GroupLastInRecord> {
    await this.migration;
    await this.drain();
    return this.request<GroupLastInRecord>('lastInGroupRecord', { groupCode, identity });
  }
  async groupMembershipChanges(
    groupCode: string,
    options?: {
      uid?: string;
      types?: Array<'join' | 'leave' | 'admin_grant' | 'admin_revoke' | 'owner_change'>;
      before?: number;
      limit?: number;
    },
  ): Promise<{
    collectionState: 'collected' | 'uncollected';
    events: GroupMembershipChangeEvent[];
    nextBefore: number | null;
  }> {
    await this.migration;
    await this.drain();
    return this.request('groupMembershipChanges', { groupCode, ...options });
  }
  async avatarThumbnail(hashHex: string): Promise<Uint8Array | null> {
    await this.migration;
    return this.request<Uint8Array | null>('avatarThumbnail', { hash: hashHex });
  }
  async avatarThumbnailStats(): Promise<{ count: number; bytes: number; limitBytes: number }> {
    await this.migration;
    return this.request('avatarThumbnailStats');
  }
  async saveProjections(rows: ContactMetricRows) {
    await this.migration;
    await this.request('projection', { rows, replace: true });
  }
  async status() {
    const data = await this.request<{
      schemaVersion: number;
      recordingEnabled: boolean;
      versions: number;
      contents: number;
      chunks: number;
      latestCacheEntries: number;
      activityPoints: number;
      thumbnailBytes: number;
      bytes: number;
      migrationDeferredReason?: string | null;
    }>('status');
    return {
      ...data,
      migrating: this.migrating,
      pendingRetries: this.failedCaptures.length,
      lastError: this.lastError,
      migrationErrors: [...this.migrationErrors],
    };
  }
  flush(): Promise<void> {
    this.flushing ??= this.flushOnce().finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }
  private async flushOnce() {
    await this.migration;
    await this.drain();
    for (const batch of [...this.failedCaptures]) {
      await this.request('batch', {
        links: batch.links,
        observations: batch.observations,
        raw: true,
      });
      this.failedCaptures.splice(this.failedCaptures.indexOf(batch), 1);
    }
    if (!this.failedCaptures.length) this.lastError = null;
    await this.request('flush');
  }
  async dispose() {
    if (this.closed) return;
    this.accepting = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.checkpointTimer) clearTimeout(this.checkpointTimer);
    try {
      const needsV1 = await this.workerReady;
      if (needsV1 && this.v1Migrating) {
        this.v1MigrationAborted = true;
        await this.request('abortV1Migration').catch(() => undefined);
        await this.migration.catch(() => undefined);
        await this.request('close');
      } else {
        await this.flush();
        await this.drain();
        await this.flush();
        await this.request('close');
      }
    } finally {
      this.closed = true;
      await this.worker.terminate();
    }
  }
  private async migrate() {
    const needsV1 = await this.workerReady;
    if (needsV1) {
      if (this.v1MigrationAborted) {
        this.v1Migrating = false;
        return;
      }
      let v1Result: { migrated: boolean; deferred?: boolean; aborted?: boolean } | undefined;
      try {
        v1Result = await this.request<{ migrated: boolean; deferred?: boolean; aborted?: boolean }>(
          'migrateV1',
        );
      } finally {
        this.v1Migrating = false;
      }
      if (v1Result?.deferred || v1Result?.aborted || this.v1MigrationAborted) return;
    }
    const files = ['metrics.json'];
    for (const dir of ['group-profiles', 'group-members']) {
      try {
        for (const name of await readdir(join(this.root, dir)))
          if (/^\d+\.json$/.test(name)) files.push(join(dir, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          this.migrationErrors.push(`${dir}: ${String(error)}`);
      }
    }
    for (const file of files) {
      try {
        const path = join(this.root, file),
          text = await readFile(path, 'utf8');
        const hash = createHash('sha256').update(text).digest('hex');
        if (await this.request<boolean>('migrated', { path: file, hash })) {
          if (
            createHash('sha256')
              .update(await readFile(path))
              .digest('hex') === hash
          )
            await unlink(path);
          else this.migrationErrors.push(`${file}: 迁移期间内容已更新，保留新文件`);
          continue;
        }
        const data = JSON.parse(text);
        if (data.version !== 1) throw new Error('旧缓存版本不支持，保留原件');
        if (file === 'metrics.json') {
          if (!data.rows || typeof data.rows !== 'object' || Array.isArray(data.rows))
            throw new Error('指标格式错误');
          const rows = Object.entries(data.rows),
            at = Date.now();
          for (let offset = 0; offset < rows.length; offset += 200)
            await this.request('importMetrics', {
              rows: Object.fromEntries(rows.slice(offset, offset + 200)),
              at,
            });
        } else {
          const groupId = file.split(/[\\/]/).at(-1)!.slice(0, -5);
          const members = file.startsWith('group-members');
          if (
            members
              ? !Array.isArray(data.members) || !data.members.every(validGroupRosterMember)
              : !validGroupProfile(data.profile) || String(data.groupId) !== groupId
          )
            throw new Error('旧群资料格式错误');
          const value = members ? data.members : data.profile;
          const id = await this.request<number>('observe', {
            entity: `group:${groupId}`,
            category: members ? 'members' : 'extendedProfile',
            source: 'legacy',
            completeness: 'complete',
            value: encodeContactValue(value),
            at: data.updatedAt ?? Date.now(),
          });
          const restored = await this.request<ContactHistoryVersion>('version', {
            entity: `group:${groupId}`,
            id,
          });
          if (
            canonicalContactValue(decodeContactValue(restored.value)) !==
            canonicalContactValue(value)
          )
            throw new Error('迁移校验失败');
        }
        await this.request('migration', { path: file, hash });
        if (
          createHash('sha256')
            .update(await readFile(path))
            .digest('hex') === hash
        )
          await unlink(path);
        else this.migrationErrors.push(`${file}: 迁移期间内容已更新，保留新文件`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          this.migrationErrors.push(`${file}: ${String(error)}`);
      }
    }
    await this.request('flush');
  }
}
