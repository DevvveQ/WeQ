import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { getAuxSqliteWorkerClient } from '../aux_sqlite/client';
import type {
  SenderPeriodSourceVersion,
  SenderPeriodTarget,
} from '../aux_sqlite/sender_name_handlers';
import type { QqDb } from '../qq_db';
import { databaseRequestSignal, withDatabasePriority } from '../query_schedule';
import type { StorageOptimizationListener } from '../storage_optimization';
import type { GroupSenderName } from './group_sender_history';
import type { ProfileNameFilter } from './profile_sender_name_periods';
import { senderNameSource, type SenderNameSourceRow } from './sender_name_source';
import type { GroupMsg } from './types';

const MAX_BUILDS = 2;
const READER_IDLE_MS = 15_000;
const READ_BUDGET_MS = 15;

type ObservedMessage = Pick<GroupMsg, 'msgId' | 'senderUid' | 'targetGroupCode'>;

function sourceVersion(path: string): SenderPeriodSourceVersion {
  const db = statSync(path);
  const wal = statSync(`${path}-wal`, { throwIfNoEntry: false });
  return {
    identity: `${db.dev}:${db.ino}:${db.birthtimeMs}`,
    revision: JSON.stringify([db.size, db.mtimeMs, db.ctimeMs, wal?.ino, wal?.size, wal?.mtimeMs]),
  };
}

/** 按资料访问启动可续读的历史扫描。明确的新消息和修改只更新涉及的小块。 */
export class GroupSenderPeriodIndex {
  private opened = false;
  private readonly running = new Set<string>();
  private readonly readers = new Map<string, number>();
  private readonly errors = new Map<string, unknown>();
  private readonly synchronized = new Set<string>();
  private observedRevision?: string;
  private readonly changed = new Map<string, Set<string>>();
  private observing = false;
  private readonly stop = new AbortController();
  private source?: ReturnType<typeof senderNameSource>;
  private sourceWork = Promise.resolve();
  private readonly handleKey: string;

  constructor(
    private readonly qq: QqDb,
    private readonly path: string,
    private readonly onStorageOptimization?: StorageOptimizationListener,
  ) {
    this.handleKey = `senderPeriod:${resolve(path)}`;
  }

  close() {
    this.stop.abort();
    this.changed.clear();
    if (!this.opened) return;
    this.opened = false;
    const client = getAuxSqliteWorkerClient();
    client.untrackHandle(this.handleKey);
    void client.call('senderPeriod:close', { path: this.path }).catch(() => undefined);
  }

  private ensureTracked() {
    if (this.opened) return;
    this.opened = true;
    getAuxSqliteWorkerClient().trackHandle(this.handleKey);
  }

  async read(filter: ProfileNameFilter) {
    const signal = filter.signal ?? databaseRequestSignal();
    signal?.throwIfAborted();
    this.stop.signal.throwIfAborted();
    const source = sourceVersion(this.qq.dbPath);
    const now = Date.now();

    this.ensureTracked();
    const result = await getAuxSqliteWorkerClient().call<{
      rows: GroupSenderName[];
      indexPending: boolean;
      revision: string;
      target: string;
      resetTarget: boolean;
      trimmedTargets: string[];
      markSynchronized: boolean;
      shouldBuild: boolean;
    }>(
      'senderPeriod:read',
      {
        path: this.path,
        source,
        filter: {
          senderUid: filter.senderUid,
          groupCode: filter.groupCode,
          historyName: filter.historyName,
          summary: filter.summary,
          statusOnly: filter.statusOnly,
          limit: filter.limit,
          offset: filter.offset,
        },
        now,
        runningTargets: [...this.running],
        maxBuilds: MAX_BUILDS,
        synchronizedTargets: [...this.synchronized],
        observedRevision: this.observedRevision,
      },
      { onEvent: this.onStorageOptimization, signal },
    );

    const { target } = result;
    if (result.resetTarget) {
      this.synchronized.delete(target);
      this.errors.delete(target);
    }
    for (const removed of result.trimmedTargets) {
      this.readers.delete(removed);
      this.errors.delete(removed);
      this.synchronized.delete(removed);
    }
    this.readers.set(target, now);

    const error = this.errors.get(target);
    if (error !== undefined) {
      this.errors.delete(target);
      throw error;
    }

    if (result.markSynchronized) this.synchronized.add(target);
    if (result.shouldBuild && !this.running.has(target) && this.running.size < MAX_BUILDS) {
      this.running.add(target);
      void withDatabasePriority('background', () => this.build(target), this.stop.signal);
    }

    return {
      rows: result.rows,
      indexPending: result.indexPending,
      revision: result.revision,
    };
  }

  /** 活跃资料的入库通知提供精确的群和消息号。其他人的消息不会补读原库。 */
  observe(messages: readonly ObservedMessage[]) {
    if (!this.opened || this.stop.signal.aborted) return;
    try {
      this.observedRevision = sourceVersion(this.qq.dbPath).revision;
      if (!messages.length) return;
      const candidates = messages.map((msg) => ({
        senderUid: msg.senderUid,
        group: msg.targetGroupCode,
        msgId: String(msg.msgId),
      }));
      void getAuxSqliteWorkerClient()
        .call<Array<{ group: string; msgId: string }>>('senderPeriod:observeCheck', {
          path: this.path,
          candidates,
        })
        .then((matched) => {
          if (this.stop.signal.aborted) return;
          for (const item of matched) this.queue(item.group, item.msgId);
        })
        .catch((error: unknown) => {
          this.observedRevision = undefined;
          if (!this.stop.signal.aborted) console.warn('[历史称呼] 无法接收消息变化', error);
        });
    } catch (error) {
      this.observedRevision = undefined;
      console.warn('[历史称呼] 无法接收消息变化', error);
    }
  }

  messageChanged(group: string, id: string) {
    if (!this.opened || this.stop.signal.aborted) return;
    this.queue(group, id);
  }

  private queue(group: string, id: string) {
    let ids = this.changed.get(group);
    if (!ids) {
      ids = new Set();
      this.changed.set(group, ids);
    }
    ids.add(id);
    if (this.observing) return;
    this.observing = true;
    setImmediate(
      () => void withDatabasePriority('background', () => this.flush(), this.stop.signal),
    );
  }

  private async flush() {
    try {
      while (this.opened && this.changed.size && !this.stop.signal.aborted) {
        const [group, queue] = this.changed.entries().next().value!;
        const ids = [...queue].slice(0, 64);
        for (const id of ids) queue.delete(id);
        if (!queue.size) this.changed.delete(group);
        await this.withSourceWork(async () => {
          const source = await this.sourceReader();
          const rows = source ? await source.messages(group, ids) : [];
          this.stop.signal.throwIfAborted();
          const version = sourceVersion(this.qq.dbPath);
          await getAuxSqliteWorkerClient().call(
            'senderPeriod:applyFlush',
            {
              path: this.path,
              group,
              ids,
              identity: version.identity,
              rows,
            },
            { signal: this.stop.signal },
          );
        });
        await new Promise<void>((done) => setImmediate(done));
      }
    } catch (error) {
      // 未确认的变化由下一次资料读取或定期对账补齐。
      this.observedRevision = undefined;
      this.changed.clear();
      if (!this.stop.signal.aborted) console.warn('[历史称呼] 更新已索引消息失败', error);
    } finally {
      this.observing = false;
    }
  }

  private observations(rows: readonly SenderNameSourceRow[], entry: SenderPeriodTarget) {
    return rows
      .filter((row) => row.uid === entry.uid && (!entry.grp || entry.grp === row.group))
      .flatMap((row) =>
        entry.grp ? row.observations.filter((item) => item.scope === entry.grp) : row.observations,
      );
  }

  private sourceReader() {
    this.source ??= senderNameSource(this.qq).catch((error: unknown) => {
      this.source = undefined;
      throw error;
    });
    return this.source;
  }

  private withSourceWork<T>(work: () => Promise<T>) {
    const pending = this.sourceWork.then(() => {
      this.stop.signal.throwIfAborted();
      return work();
    });
    this.sourceWork = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  private async build(target: string) {
    let size = 256;
    let quick = 0;
    const client = getAuxSqliteWorkerClient();
    try {
      const source = await this.sourceReader();
      while ((this.readers.get(target) ?? 0) > Date.now() - READER_IDLE_MS) {
        this.stop.signal.throwIfAborted();
        const step = await client.call<
          | { action: 'done' }
          | { action: 'continue'; markSynchronized: boolean; trimmedTargets: string[] }
          | { action: 'scan'; entry: SenderPeriodTarget }
        >(
          'senderPeriod:buildStep',
          {
            path: this.path,
            target,
            sourceIdentity: sourceVersion(this.qq.dbPath).identity,
            now: Date.now(),
          },
          { signal: this.stop.signal },
        );
        if (step.action === 'done') return;
        if (step.action === 'continue') {
          if (step.markSynchronized) this.synchronized.add(target);
          for (const removed of step.trimmedTargets) {
            this.readers.delete(removed);
            this.errors.delete(removed);
            this.synchronized.delete(removed);
          }
        } else {
          const before = step.entry;
          await this.withSourceWork(async () => {
            const start = performance.now();
            const page = source
              ? await source.page(before.uid, before.grp || undefined, before.cursor, size)
              : undefined;
            this.stop.signal.throwIfAborted();
            const readElapsed = performance.now() - start;
            const nextPhase =
              page && page.cursor !== null && page.scanned === page.limit ? 'scan' : 'prune';
            const { writeElapsedMs } = await client.call<{ writeElapsedMs: number }>(
              'senderPeriod:commitScanPage',
              {
                path: this.path,
                target,
                before,
                observations: this.observations(page?.rows ?? [], before),
                nextCursor: page?.cursor ?? null,
                nextPhase,
              },
              { signal: this.stop.signal },
            );
            if (page) {
              size = page.limit;
              if (writeElapsedMs > READ_BUDGET_MS) size = Math.max(1, Math.floor(size / 2));
              quick = readElapsed + writeElapsedMs < READ_BUDGET_MS / 2 ? quick + 1 : 0;
              if (quick >= 3) {
                size = Math.min(1024, size * 2);
                quick = 0;
              }
            }
          });
        }
        await new Promise<void>((done) => setImmediate(done));
      }
    } catch (error) {
      if (!this.stop.signal.aborted) this.errors.set(target, error);
    } finally {
      this.running.delete(target);
    }
  }
}
