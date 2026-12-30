import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { getAuxSqliteWorkerClient } from '../aux_sqlite/client';
import type { SenderNameCheckpoint } from '../aux_sqlite/sender_name_handlers';
import type { QqDb } from '../qq_db';
import { withDatabasePriority } from '../query_schedule';
import type { StorageOptimizationListener } from '../storage_optimization';
import {
  SENDER_NAME_COLUMNS,
  type GroupSenderName,
  type GroupSenderNameFilter,
} from './group_sender_history';

const BATCH = 8192;
const CHECK_MS = 10_000;
const READER_IDLE_MS = 30_000;

export class GroupSenderNameIndex {
  private opened = false;
  private running?: Promise<void>;
  private checkAfter = 0;
  private readerUntil = 0;
  private readonly searchReaders = new Map<AbortSignal, number>();
  private error?: unknown;
  private readonly stop = new AbortController();
  private readonly handleKey: string;
  pending = false;

  constructor(
    private readonly source: QqDb,
    private readonly path: string,
    private readonly onStorageOptimization?: StorageOptimizationListener,
  ) {
    this.handleKey = `senderName:${resolve(path)}`;
  }

  close() {
    this.stop.abort();
    if (!this.opened) return;
    this.opened = false;
    const client = getAuxSqliteWorkerClient();
    client.untrackHandle(this.handleKey);
    void client.call('senderName:close', { path: this.path }).catch(() => undefined);
  }

  private sourceIdentity() {
    const sourceFile = statSync(this.source.dbPath);
    return JSON.stringify([1, sourceFile.dev, sourceFile.ino, sourceFile.birthtimeMs]);
  }

  private hasReader() {
    const now = Date.now();
    for (const [signal, until] of this.searchReaders)
      if (signal.aborted || until <= now) this.searchReaders.delete(signal);
    return this.readerUntil > now || this.searchReaders.size > 0;
  }

  private ensureTracked() {
    if (this.opened) return;
    this.opened = true;
    getAuxSqliteWorkerClient().trackHandle(this.handleKey);
  }

  async search(filter: GroupSenderNameFilter): Promise<GroupSenderName[]> {
    this.stop.signal.throwIfAborted();
    filter.signal?.throwIfAborted();
    const until = Date.now() + READER_IDLE_MS;
    if (filter.signal) this.searchReaders.set(filter.signal, until);
    else this.readerUntil = until;

    this.ensureTracked();
    const result = await getAuxSqliteWorkerClient().call<{
      rows: GroupSenderName[];
      sourceMatches: boolean;
      completedAt: number;
    }>(
      'senderName:search',
      {
        path: this.path,
        sourceIdentity: this.sourceIdentity(),
        filter: {
          senderUid: filter.senderUid,
          groupCode: filter.groupCode,
          keyword: filter.keyword,
          limit: filter.limit,
          offset: filter.offset,
          distinctSenders: filter.distinctSenders,
        },
      },
      { onEvent: this.onStorageOptimization },
    );
    this.stop.signal.throwIfAborted();

    if (!this.running && Date.now() >= this.checkAfter) {
      this.error = undefined;
      this.running = this.scan()
        .catch((error: unknown) => {
          if (!this.stop.signal.aborted) this.error = error;
        })
        .finally(async () => {
          this.running = undefined;
          this.pending = false;
          // 仅在扫描确实完成后才开启 CHECK_MS 节流；未收尾或中途中断时立即允许下次续扫。
          let completed = false;
          try {
            if (this.opened) {
              const meta = await getAuxSqliteWorkerClient().call<string | undefined>(
                'senderName:checkpoint',
                { path: this.path },
              );
              completed = Boolean(
                meta && (JSON.parse(meta) as SenderNameCheckpoint).completedAt > 0,
              );
            }
          } catch {
            completed = false;
          }
          this.checkAfter = completed && this.hasReader() ? Date.now() + CHECK_MS : 0;
        });
    }

    this.pending = Boolean(this.running && (!result.sourceMatches || !result.completedAt));
    if (!result.sourceMatches) {
      if (this.error) throw this.error;
      return [];
    }
    if (!result.rows.length && this.error) throw this.error;
    return result.rows;
  }

  private async scan() {
    const signal = this.stop.signal;
    const identity = this.sourceIdentity();
    const query = (sql: string, params?: Array<bigint | null>) =>
      withDatabasePriority('background', () => this.source.query(sql, params), signal);
    const schema = await this.source.tableColumns('group_msg_table');
    signal.throwIfAborted();
    if (!this.hasReader() || !SENDER_NAME_COLUMNS.some((column) => schema.has(column))) return;
    const nameFields = SENDER_NAME_COLUMNS.map((column, i) =>
      schema.has(column) ? `trim("${column}") AS n${i}` : `NULL AS n${i}`,
    );
    const high = (await query('SELECT max(rowid) FROM group_msg_table'))[0]?.[0];
    signal.throwIfAborted();
    const highKey = high == null ? null : String(high);

    this.ensureTracked();
    const client = getAuxSqliteWorkerClient();
    const prepared = await client.call<{ shouldScan: boolean; checkpointRaw?: string }>(
      'senderName:prepareScan',
      {
        path: this.path,
        identity,
        highKey,
        now: Date.now(),
      },
      { onEvent: this.onStorageOptimization, signal },
    );
    if (!prepared.shouldScan) return;

    let previous = prepared.checkpointRaw;
    while (this.hasReader()) {
      signal.throwIfAborted();
      if (!previous) return;
      const state = JSON.parse(previous) as SenderNameCheckpoint;
      if (state.completedAt || state.source !== identity) return;
      const exhaustedByBounds =
        state.high === null ||
        (state.next !== null && state.floor !== null && BigInt(state.next) <= BigInt(state.floor));
      const rows = exhaustedByBounds
        ? []
        : await query(
            `
        WITH page AS MATERIALIZED (
          SELECT rowid AS cursor,"40027" AS grp,"40020" AS uid,"40033" AS uin,"40011" AS type,
            "40050" AS sent,${nameFields.join(',')},
            printf('%020d:%020d:%020d',"40050","40001","40003") AS evidence
          FROM group_msg_table
          WHERE ${state.next === null ? 'rowid<=?' : 'rowid<?'} ${state.floor === null ? '' : 'AND rowid>?'}
          ORDER BY rowid DESC LIMIT ${BATCH}
        ), kinds(kind) AS (VALUES ('display'),('nickname')), observations AS (
          SELECT grp,uid,uin,CASE kind WHEN 'display' THEN n0 ELSE n1 END AS name,kind,evidence
          FROM page CROSS JOIN kinds WHERE uid GLOB 'u_*' AND type>1 AND type<>5 AND sent>0
        )
        SELECT grp,uid,max(uin),name,kind,min(evidence),max(evidence)
          FROM observations WHERE name<>'' GROUP BY grp,uid,name,kind
        UNION ALL SELECT min(cursor),count(*),NULL,NULL,NULL,NULL,NULL FROM page
      `,
            [
              BigInt(state.next ?? state.high!),
              ...(state.floor === null ? [] : [BigInt(state.floor)]),
            ],
          );
      signal.throwIfAborted();
      const sentinel = exhaustedByBounds ? undefined : rows.pop();
      const last = sentinel?.[0];
      const scanned = sentinel ? Number(sentinel[1] ?? 0) : 0;
      const finished = last == null || scanned < BATCH;

      const committed = await client.call<{ checkpointRaw?: string }>(
        'senderName:commitScanBatch',
        {
          path: this.path,
          previous,
          state,
          rows: rows.map((row) => [
            row[0] == null ? null : String(row[0]),
            String(row[1] ?? ''),
            row[2] == null ? null : String(row[2]),
            String(row[3] ?? ''),
            String(row[4] ?? ''),
            String(row[5] ?? '0:0:0'),
            String(row[6] ?? '0:0:0'),
          ]),
          finished,
          lastCursor: last == null ? null : String(last),
          now: Date.now(),
        },
        { onEvent: this.onStorageOptimization, signal },
      );
      previous = committed.checkpointRaw;
      if (finished) return;
      await new Promise<void>((done) => setTimeout(done, 10));
    }
  }
}
