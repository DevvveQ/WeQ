import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { StorageOptimizationListener } from '@weq/db';
import { getLogger } from '@weq/service';
import { lockOwnerFile } from './account_instances';
import {
  ensureDesktopAuxSqliteWorkerRegistered,
  getAuxSqliteWorkerClient,
} from './aux_sqlite_client';
import type { OverviewMessageObservation } from './overview_statistics_engine';

ensureDesktopAuxSqliteWorkerRegistered();

const logger = getLogger().child({ scope: 'overview-statistics' });
const CHECKPOINT_MS = 60_000;
const FLUSH_MS = 1_000;
const MAX_SQLITE_INT64 = (1n << 63n) - 1n;

interface IncomingMessage {
  kind: 'c2c' | 'group';
  conv: string;
  msgSeq: string | bigint;
  msgRandom?: string | bigint;
  senderUid: string;
  senderUin: string | bigint;
  sendTime: string | bigint;
}

interface Clock {
  wall(): number;
  steady(): number;
}

function parsePositiveInt64(raw: string): bigint | null {
  if (!/^[1-9]\d{0,19}$/.test(raw)) return null;
  try {
    const value = BigInt(raw);
    return value > 0n && value <= MAX_SQLITE_INT64 ? value : null;
  } catch {
    return null;
  }
}

export class OverviewStatistics {
  private readonly directory: string;
  private readonly clock: Clock;
  private readonly onStorageOptimization?: StorageOptimizationListener;
  private readonly handleKey: string;
  private clockOwner?: DatabaseSync;
  private activeSince: number | undefined;
  private sleeping = false;
  private pendingTime = 0;
  private readonly launchedAt: number;
  private pending = new Map<string, OverviewMessageObservation>();
  private readonly messageListeners = new Map<string, Set<() => void>>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private readonly checkpoints: ReturnType<typeof setInterval>;
  private readonly initPromise: Promise<void>;
  private opQueue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    directory: string,
    clock: Clock = { wall: Date.now, steady: () => performance.now() },
    options?: { onStorageOptimization?: StorageOptimizationListener },
  ) {
    this.directory = directory;
    this.clock = clock;
    this.onStorageOptimization = options?.onStorageOptimization;
    this.launchedAt = clock.wall();
    this.handleKey = `overviewStats:${resolve(directory)}:${randomUUID()}`;
    this.claimClock();
    getAuxSqliteWorkerClient().trackHandle(this.handleKey);
    this.initPromise = this.runBackgroundAsync(() =>
      this.enqueue(() =>
        getAuxSqliteWorkerClient().call<null>(
          'overviewStats:open',
          {
            directory: this.directory,
            launchedAt: this.launchedAt,
            now: this.clock.wall(),
            registerRef: true,
          },
          { onEvent: this.onStorageOptimization },
        ),
      ),
    );
    this.checkpoints = setInterval(() => {
      void this.runBackgroundAsync(() => this.checkpoint());
      void this.runBackgroundAsync(() => this.flush());
      void this.runBackgroundAsync(() => this.resumeMaintenance());
    }, CHECKPOINT_MS).unref();
  }

  /** 等待启动期的异步建库/旧表迁移尝试结束（测试与诊断用）。 */
  ready(): Promise<void> {
    return this.initPromise;
  }

  private claimClock() {
    if (this.clockOwner) return;
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      this.clockOwner = lockOwnerFile(join(this.directory, 'runtime-owner.sqlite')) ?? undefined;
      if (this.clockOwner && !this.sleeping) this.activeSince = this.clock.steady();
    } catch (error) {
      logger.warn('保存总览统计失败', { error: String(error) });
    }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = () => work();
    const next = this.opQueue.then(run, run);
    this.opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async runBackgroundAsync(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (error) {
      logger.warn('保存总览统计失败', { error: String(error) });
    }
  }

  private consumeClock() {
    if (this.activeSince === undefined) return;
    const now = this.clock.steady();
    this.pendingTime += Math.max(0, now - this.activeSince);
    this.activeSince = now;
  }

  private takeWholePendingMs(): number {
    const wholeMs = Math.floor(this.pendingTime);
    if (wholeMs > 0) this.pendingTime -= wholeMs;
    return wholeMs;
  }

  private takePendingObservations(): OverviewMessageObservation[] {
    if (!this.pending.size) return [];
    const batch = [...this.pending.values()];
    this.pending.clear();
    return batch;
  }

  private notifyChanged(changed: readonly string[]) {
    for (const source of changed) {
      for (const listener of this.messageListeners.get(source) ?? []) listener();
    }
  }

  private async persistClock(): Promise<void> {
    const wholeMs = this.takeWholePendingMs();
    if (!wholeMs) return;
    try {
      await getAuxSqliteWorkerClient().call(
        'overviewStats:persistClock',
        {
          directory: this.directory,
          launchedAt: this.launchedAt,
          now: this.clock.wall(),
          wholeMs,
        },
        { onEvent: this.onStorageOptimization },
      );
    } catch (error) {
      this.pendingTime += wholeMs;
      throw error;
    }
  }

  checkpoint(): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) return;
      this.claimClock();
      if (!this.clockOwner) return;
      this.consumeClock();
      await this.persistClock();
    });
  }

  suspend = () => {
    this.consumeClock();
    this.activeSince = undefined;
    this.sleeping = true;
    if (this.clockOwner)
      void this.runBackgroundAsync(() => this.enqueue(() => this.persistClock()));
  };

  resume = () => {
    if (!this.sleeping) return;
    this.sleeping = false;
    if (this.clockOwner) this.activeSince = this.clock.steady();
    else this.claimClock();
  };

  startSource(source: string) {
    void this.runBackgroundAsync(() =>
      this.enqueue(() =>
        getAuxSqliteWorkerClient().call(
          'overviewStats:ensureSource',
          {
            directory: this.directory,
            launchedAt: this.launchedAt,
            source,
            now: this.clock.wall(),
          },
          { onEvent: this.onStorageOptimization },
        ),
      ),
    );
  }

  receive(
    source: string,
    self: { uid?: string; uin: string },
    row: IncomingMessage,
    at = this.clock.wall(),
    watchedSince = 0,
  ) {
    const senderUin = String(row.senderUin);
    if (
      !row.conv ||
      !/^u_[A-Za-z0-9_-]+$/.test(row.senderUid) ||
      row.senderUid === self.uid ||
      senderUin === self.uin
    )
      return;
    const sentAt = Number(row.sendTime) * 1000;
    const sequence = String(row.msgSeq);
    if (!Number.isSafeInteger(sentAt) || sentAt <= 0 || !/^[1-9]\d*$/.test(sequence)) return;
    if (sentAt < watchedSince) return;
    const randomValue = String(row.msgRandom ?? '');
    const random = /^-?\d{1,20}$/.test(randomValue) ? BigInt.asUintN(32, BigInt(randomValue)) : 0n;
    const identity = JSON.stringify([
      row.kind,
      row.conv,
      sequence,
      row.senderUid,
      random ? String(random) : sentAt,
    ]);
    const parsedSeq = row.kind === 'group' ? parsePositiveInt64(sequence) : null;
    this.queue({
      source,
      direction: 'received',
      identity,
      at,
      ...(parsedSeq !== null ? { groupSeq: { conv: row.conv, seq: parsedSeq.toString() } } : {}),
    });
  }

  send(source: string, identity: string = randomUUID(), at = this.clock.wall()) {
    this.queue({ source, direction: 'sent', identity, at });
  }

  onMessagesChanged(source: string, listener: () => void): () => void {
    const listeners = this.messageListeners.get(source) ?? new Set<() => void>();
    listeners.add(listener);
    this.messageListeners.set(source, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.messageListeners.get(source) === listeners)
        this.messageListeners.delete(source);
    };
  }

  private queue(observation: OverviewMessageObservation) {
    const key = JSON.stringify([observation.source, observation.direction, observation.identity]);
    if (!this.pending.has(key)) this.pending.set(key, observation);
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.runBackgroundAsync(() => this.flush());
    }, FLUSH_MS).unref();
  }

  flush(): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) return;
      const batch = this.takePendingObservations();
      if (!batch.length) return;
      try {
        const changed = await getAuxSqliteWorkerClient().call<string[]>(
          'overviewStats:flush',
          {
            directory: this.directory,
            launchedAt: this.launchedAt,
            now: this.clock.wall(),
            observations: batch,
          },
          { onEvent: this.onStorageOptimization },
        );
        this.notifyChanged(changed);
      } catch (error) {
        for (const item of batch) {
          const key = JSON.stringify([item.source, item.direction, item.identity]);
          if (!this.pending.has(key)) this.pending.set(key, item);
        }
        throw error;
      }
    });
  }

  /** 供后台周期维护或测试触发断点续迁与热表清理。 */
  resumeMaintenance(maxMigrationBatches?: number): Promise<void> {
    return this.enqueue(async () => {
      await getAuxSqliteWorkerClient().call(
        'overviewStats:resumeMaintenance',
        {
          directory: this.directory,
          launchedAt: this.launchedAt,
          now: this.clock.wall(),
          ...(maxMigrationBatches !== undefined ? { maxMigrationBatches } : {}),
        },
        { onEvent: this.onStorageOptimization },
      );
    });
  }

  snapshot(source?: string): Promise<{
    runtime: { startedAt: number; counting: boolean; totalSeconds: number };
    messages: {
      startedAt: number;
      received: number;
      sent: number;
      received24h: number;
      sent24h: number;
      lastReceivedAt: number | null;
    } | null;
  }> {
    return this.enqueue(async () => {
      const observations = this.takePendingObservations();
      const now = this.clock.wall();
      let result: {
        saved: { started_at: number; elapsed_ms: number };
        messages: {
          startedAt: number;
          received: number;
          sent: number;
          received24h: number;
          sent24h: number;
          lastReceivedAt: number | null;
        } | null;
        changed: string[];
      };
      try {
        result = await getAuxSqliteWorkerClient().call(
          'overviewStats:snapshot',
          {
            directory: this.directory,
            launchedAt: this.launchedAt,
            now,
            source,
            observations,
          },
          { onEvent: this.onStorageOptimization },
        );
      } catch (error) {
        for (const item of observations) {
          const key = JSON.stringify([item.source, item.direction, item.identity]);
          if (!this.pending.has(key)) this.pending.set(key, item);
        }
        throw error;
      }
      if (result.changed.length) this.notifyChanged(result.changed);
      const active =
        this.activeSince === undefined ? 0 : Math.max(0, this.clock.steady() - this.activeSince);
      return {
        runtime: {
          startedAt: result.saved.started_at,
          counting: this.activeSince !== undefined,
          totalSeconds: Math.floor((result.saved.elapsed_ms + this.pendingTime + active) / 1000),
        },
        messages: result.messages,
      };
    });
  }

  close(): Promise<void> {
    if (this.closed) return this.opQueue;
    this.closed = true;
    clearInterval(this.checkpoints);
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.messageListeners.clear();
    if (this.clockOwner) this.consumeClock();
    const wholeMs = this.clockOwner ? this.takeWholePendingMs() : 0;
    const observations = this.takePendingObservations();
    this.clockOwner?.close();
    this.clockOwner = undefined;
    const client = getAuxSqliteWorkerClient();
    client.untrackHandle(this.handleKey);
    return this.enqueue(async () => {
      await client
        .call(
          'overviewStats:close',
          {
            directory: this.directory,
            launchedAt: this.launchedAt,
            now: this.clock.wall(),
            wholeMs,
            observations,
          },
          { onEvent: this.onStorageOptimization },
        )
        .catch(() => undefined);
    });
  }
}

let hostStatistics: OverviewStatistics | undefined;

export function startOverviewStatistics(
  dataRoot: string,
  options?: { onStorageOptimization?: StorageOptimizationListener },
) {
  hostStatistics ??= new OverviewStatistics(join(dataRoot, 'statistics'), undefined, options);
  return hostStatistics;
}

export function overviewStatistics(): OverviewStatistics | undefined {
  return hostStatistics;
}
