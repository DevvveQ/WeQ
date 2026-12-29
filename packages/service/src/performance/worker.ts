/** 自包含 Worker：SQLite、聚合、字典化 points、60 条 zstd 分块 records 与空间回收均不占用业务线程。 */
export function performanceWorker(load: NodeJS.Require) {
  const { parentPort, workerData } = load(
    'node:worker_threads',
  ) as typeof import('node:worker_threads');
  const { DatabaseSync } = load('node:sqlite') as typeof import('node:sqlite');
  const { zstdCompressSync, zstdDecompressSync } = load('node:zlib') as typeof import('node:zlib');
  const { mkdirSync, statSync, openSync, writeSync, closeSync, unlinkSync } = load(
    'node:fs',
  ) as typeof import('node:fs');
  const { dirname } = load('node:path') as typeof import('node:path');
  type RecordRow = import('./types').MonitorRecord;
  type Settings = import('./types').MonitorSettings;
  type Range = import('./types').MonitorRange;
  type ChunkPayload = { ids: number[]; ats: number[]; rows: string[] };

  const CHUNK_SIZE = 60;
  const CHUNK_LRU_LIMIT = 16;
  const metrics = [
    'cpuPercent',
    'residentBytes',
    'heapBytes',
    'externalBytes',
    'eventLoopP95Ms',
  ] as const;

  mkdirSync(dirname(workerData.path), { recursive: true });
  const db = new DatabaseSync(workerData.path);
  db.exec(`PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    PRAGMA wal_autocheckpoint=64; PRAGMA journal_size_limit=1048576;
    CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS dict_process(id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS dict_label(id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS dict_segment(id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS records_hot(
      id INTEGER PRIMARY KEY,
      at REAL NOT NULL,
      kind INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS records_hot_time ON records_hot(at, id);
    CREATE TABLE IF NOT EXISTS record_chunks(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      min_id INTEGER NOT NULL,
      max_id INTEGER NOT NULL,
      min_at REAL NOT NULL,
      max_at REAL NOT NULL,
      record_count INTEGER NOT NULL,
      zstd_blob BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS record_chunks_time ON record_chunks(min_at, max_at);
    CREATE INDEX IF NOT EXISTS record_chunks_id ON record_chunks(min_id, max_id);
    CREATE TABLE IF NOT EXISTS record_events(
      id INTEGER PRIMARY KEY,
      at REAL NOT NULL,
      event TEXT,
      session TEXT,
      reason TEXT
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS record_events_time ON record_events(at, id);
    CREATE TABLE IF NOT EXISTS points_v2(
      at REAL NOT NULL,
      record INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      process_id INTEGER NOT NULL,
      label_id INTEGER NOT NULL,
      segment_id INTEGER NOT NULL,
      interval_ms REAL NOT NULL,
      cpuPercent REAL,
      residentBytes REAL,
      heapBytes REAL,
      externalBytes REAL,
      eventLoopP95Ms REAL,
      PRIMARY KEY (at, record, seq)
    ) WITHOUT ROWID;
    PRAGMA foreign_keys=ON;`);

  const dictCaches = {
    process: new Map<string, number>(),
    label: new Map<string, number>(),
    segment: new Map<string, number>(),
  };
  const dictLookups = {
    process: db.prepare('SELECT id FROM dict_process WHERE val=?'),
    label: db.prepare('SELECT id FROM dict_label WHERE val=?'),
    segment: db.prepare('SELECT id FROM dict_segment WHERE val=?'),
  };
  const dictInserts = {
    process: db.prepare('INSERT INTO dict_process(val) VALUES(?)'),
    label: db.prepare('INSERT INTO dict_label(val) VALUES(?)'),
    segment: db.prepare('INSERT INTO dict_segment(val) VALUES(?)'),
  };
  const clearDictCaches = () => {
    dictCaches.process.clear();
    dictCaches.label.clear();
    dictCaches.segment.clear();
  };
  const internDict = (kind: keyof typeof dictCaches, val: string): number => {
    const cache = dictCaches[kind];
    const hit = cache.get(val);
    if (hit !== undefined) return hit;
    const found = dictLookups[kind].get(val) as { id: number } | undefined;
    if (found) {
      const id = Number(found.id);
      cache.set(val, id);
      return id;
    }
    const id = Number(dictInserts[kind].run(val).lastInsertRowid);
    cache.set(val, id);
    return id;
  };
  const lookupDict = (kind: keyof typeof dictCaches, val: string): number | undefined => {
    const cache = dictCaches[kind];
    const hit = cache.get(val);
    if (hit !== undefined) return hit;
    const found = dictLookups[kind].get(val) as { id: number } | undefined;
    if (!found) return undefined;
    const id = Number(found.id);
    cache.set(val, id);
    return id;
  };

  const chunkCache = new Map<number, ChunkPayload>();
  const putChunkCache = (id: number, payload: ChunkPayload): ChunkPayload => {
    chunkCache.delete(id);
    chunkCache.set(id, payload);
    if (chunkCache.size > CHUNK_LRU_LIMIT) {
      const oldest = chunkCache.keys().next().value;
      if (oldest !== undefined) chunkCache.delete(oldest);
    }
    return payload;
  };
  const decodeChunk = (id: number, blob: Uint8Array): ChunkPayload => {
    const hit = chunkCache.get(id);
    if (hit) {
      chunkCache.delete(id);
      chunkCache.set(id, hit);
      return hit;
    }
    const decoded = JSON.parse(zstdDecompressSync(blob).toString('utf8')) as ChunkPayload;
    return putChunkCache(id, decoded);
  };
  const encodeChunk = (payload: ChunkPayload): Buffer =>
    zstdCompressSync(Buffer.from(JSON.stringify(payload), 'utf8'));

  const insertHot = db.prepare('INSERT INTO records_hot(id,at,kind,data) VALUES(?,?,?,?)');
  const insertChunk = db.prepare(
    'INSERT INTO record_chunks(min_id,max_id,min_at,max_at,record_count,zstd_blob) VALUES(?,?,?,?,?,?)',
  );
  const insertEvent = db.prepare(
    'INSERT OR REPLACE INTO record_events(id,at,event,session,reason) VALUES(?,?,?,?,?)',
  );
  const insertPoint = db.prepare(
    'INSERT INTO points_v2(at,record,seq,process_id,label_id,segment_id,interval_ms,cpuPercent,residentBytes,heapBytes,externalBytes,eventLoopP95Ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
  );

  const tableExists = (name: string) =>
    Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  let hasLegacyRecords = tableExists('records');
  let hasLegacyPoints = tableExists('points');

  const withSyncFull = <T>(work: () => T): T => {
    let elevated = false;
    try {
      db.exec('PRAGMA synchronous = FULL;');
      elevated = true;
    } catch {
      /* 只读或已关闭连接跳过 */
    }
    try {
      return work();
    } finally {
      if (elevated) {
        try {
          db.exec('PRAGMA synchronous = NORMAL;');
        } catch {
          /* ignore */
        }
      }
    }
  };
  const emitOptimization = (payload: import('@weq/db').StorageOptimizationEvent) => {
    parentPort?.postMessage({ event: 'storageOptimization', payload });
  };
  const isDeferrableError = (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    return /locked|busy|disk.*full|no space|enospc|空间不足|SQLITE_BUSY|SQLITE_LOCKED|SQLITE_FULL|readonly/i.test(
      text,
    );
  };
  const bytes = () =>
    ['', '-wal', '-shm'].reduce((sum, suffix) => {
      try {
        return sum + statSync(workerData.path + suffix).size;
      } catch {
        return sum;
      }
    }, 0);

  const syncNextId = () => {
    const m = db.prepare("SELECT value FROM meta WHERE key='next_id'").get() as
      | { value: string }
      | undefined;
    const hotMax = Number(
      (db.prepare('SELECT COALESCE(MAX(id),0) m FROM records_hot').get() as { m: number }).m,
    );
    const chunkMax = Number(
      (db.prepare('SELECT COALESCE(MAX(max_id),0) m FROM record_chunks').get() as { m: number }).m,
    );
    const legacyMax = hasLegacyRecords
      ? Number((db.prepare('SELECT COALESCE(MAX(id),0) m FROM records').get() as { m: number }).m)
      : 0;
    const current = m ? Number(m.value) : 0;
    const nextFloor = Math.max(current, hotMax, chunkMax, legacyMax);
    if (!m || nextFloor > current) {
      db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('next_id',?)").run(
        String(nextFloor),
      );
    }
  };
  const allocateId = () => {
    const m = db.prepare("SELECT value FROM meta WHERE key='next_id'").get() as
      | { value: string }
      | undefined;
    const next = (m ? Number(m.value) : 0) + 1;
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('next_id',?)").run(String(next));
    return next;
  };

  /** 将热表中满 60 条的记录封成不可变 zstd 块（在同一事务内完成）。 */
  const sealHotChunks = () => {
    for (;;) {
      const rows = db
        .prepare('SELECT id, at, data FROM records_hot ORDER BY id ASC LIMIT ?')
        .all(CHUNK_SIZE) as Array<{ id: number; at: number; data: string }>;
      if (rows.length < CHUNK_SIZE) break;
      const ids: number[] = [];
      const ats: number[] = [];
      const dataRows: string[] = [];
      let minAt = Number.POSITIVE_INFINITY;
      let maxAt = Number.NEGATIVE_INFINITY;
      for (const r of rows) {
        const id = Number(r.id);
        const at = Number(r.at);
        ids.push(id);
        ats.push(at);
        dataRows.push(String(r.data));
        if (at < minAt) minAt = at;
        if (at > maxAt) maxAt = at;
      }
      const chunkId = Number(
        insertChunk.run(
          ids[0]!,
          ids[ids.length - 1]!,
          minAt,
          maxAt,
          ids.length,
          encodeChunk({ ids, ats, rows: dataRows }),
        ).lastInsertRowid,
      );
      putChunkCache(chunkId, { ids, ats, rows: dataRows });
      db.prepare('DELETE FROM records_hot WHERE id>=? AND id<=?').run(
        ids[0]!,
        ids[ids.length - 1]!,
      );
    }
  };

  /** 分批原子迁移旧 `records` + `points` 表到 60 条 zstd 块与字典化 `points_v2`。 */
  const migrateLegacy = () => {
    if (!hasLegacyRecords && !hasLegacyPoints) return;
    const beforeBytes = bytes();
    const totalLegacyRows = hasLegacyRecords
      ? Number(
          (db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number } | undefined)?.n ??
            0,
        )
      : 0;
    const totalBatches = Math.max(1, Math.ceil(totalLegacyRows / CHUNK_SIZE));
    emitOptimization({
      type: 'start',
      beforeBytes,
      totalUnits: totalBatches,
      stage: 'migrating',
      stageLabel: '正在压缩性能监控历史…',
    });
    const selectLegacy = hasLegacyRecords
      ? db.prepare('SELECT id, at, kind, data FROM records ORDER BY id ASC LIMIT ?')
      : undefined;
    const selectLegacyPoints = hasLegacyPoints
      ? db.prepare(
          'SELECT record, at, process, label, segment, interval_ms, cpuPercent, residentBytes, heapBytes, externalBytes, eventLoopP95Ms FROM points WHERE record>=? AND record<=?',
        )
      : undefined;
    let doneBatches = 0;
    try {
      withSyncFull(() => {
        for (;;) {
          db.exec('BEGIN IMMEDIATE');
          try {
            const batch = selectLegacy
              ? (selectLegacy.all(CHUNK_SIZE) as Array<{
                  id: number;
                  at: number;
                  kind: string;
                  data: string;
                }>)
              : [];
            if (!batch.length) {
              if (hasLegacyPoints) db.exec('DROP TABLE IF EXISTS points;');
              if (hasLegacyRecords) db.exec('DROP TABLE IF EXISTS records;');
              db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('version','2')").run();
              db.exec('COMMIT');
              hasLegacyRecords = false;
              hasLegacyPoints = false;
              break;
            }
            const minId = Number(batch[0]!.id);
            const maxId = Number(batch[batch.length - 1]!.id);
            if (selectLegacyPoints) {
              const pts = selectLegacyPoints.all(minId, maxId) as Array<{
                record: number;
                at: number;
                process: string;
                label: string;
                segment: string;
                interval_ms: number;
                cpuPercent: number | null;
                residentBytes: number | null;
                heapBytes: number | null;
                externalBytes: number | null;
                eventLoopP95Ms: number | null;
              }>;
              const seqByRecord = new Map<number, number>();
              for (const p of pts) {
                const recId = Number(p.record);
                const seq = seqByRecord.get(recId) ?? 0;
                seqByRecord.set(recId, seq + 1);
                insertPoint.run(
                  Number(p.at),
                  recId,
                  seq,
                  internDict('process', String(p.process)),
                  internDict('label', String(p.label)),
                  internDict('segment', String(p.segment)),
                  Number(p.interval_ms),
                  p.cpuPercent,
                  p.residentBytes,
                  p.heapBytes,
                  p.externalBytes,
                  p.eventLoopP95Ms,
                );
              }
            }
            for (const r of batch) {
              if (r.kind === 'event') {
                try {
                  const parsed = JSON.parse(String(r.data)) as {
                    event?: string;
                    session?: string;
                    reason?: string;
                  };
                  insertEvent.run(
                    Number(r.id),
                    Number(r.at),
                    parsed.event ?? null,
                    parsed.session ?? null,
                    parsed.reason ?? null,
                  );
                } catch {
                  /* ignore malformed legacy event */
                }
              }
            }
            if (batch.length === CHUNK_SIZE) {
              const ids = batch.map((r) => Number(r.id));
              const ats = batch.map((r) => Number(r.at));
              const rows = batch.map((r) => String(r.data));
              let minAt = Number.POSITIVE_INFINITY;
              let maxAt = Number.NEGATIVE_INFINITY;
              for (const at of ats) {
                if (at < minAt) minAt = at;
                if (at > maxAt) maxAt = at;
              }
              insertChunk.run(
                minId,
                maxId,
                minAt,
                maxAt,
                ids.length,
                encodeChunk({ ids, ats, rows }),
              );
            } else {
              for (const r of batch) {
                insertHot.run(
                  Number(r.id),
                  Number(r.at),
                  r.kind === 'event' ? 1 : 0,
                  String(r.data),
                );
              }
            }
            db.prepare('DELETE FROM records WHERE id>=? AND id<=?').run(minId, maxId);
            db.exec('COMMIT');
            doneBatches++;
            if (doneBatches % 5 === 0 || doneBatches >= totalBatches) {
              emitOptimization({
                type: 'progress',
                doneUnits: Math.min(doneBatches, totalBatches),
                totalUnits: totalBatches,
                stage: 'migrating',
              });
            }
          } catch (error) {
            try {
              db.exec('ROLLBACK');
            } catch {
              /* ignore */
            }
            chunkCache.clear();
            clearDictCaches();
            throw error;
          }
        }
        emitOptimization({
          type: 'progress',
          stage: 'reclaiming',
          stageLabel: '正在回收死页…',
        });
        try {
          const mode = Number(
            (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
          );
          if (mode !== 2) {
            db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM;');
          } else {
            db.exec(
              'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE);',
            );
          }
        } catch {
          /* 并发锁或磁盘紧张时延迟回收 */
        }
      });
      const afterBytes = bytes();
      emitOptimization({
        type: 'complete',
        beforeBytes,
        afterBytes,
        reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      emitOptimization(
        isDeferrableError(error)
          ? { type: 'deferred', reason, beforeBytes }
          : { type: 'failed', reason },
      );
      throw error;
    }
  };

  try {
    migrateLegacy();
  } catch {
    /* 锁竞争或磁盘满时保持双读，不阻断 Worker 启动 */
  }
  try {
    syncNextId();
  } catch {
    /* 若库处于写锁，首次写入前再同步 */
  }

  const status = (): import('./types').MonitorStorageStatus => {
    const hot = db
      .prepare('SELECT MIN(at) oldest, MAX(at) newest, COUNT(*) n FROM records_hot')
      .get() as { oldest: number | null; newest: number | null; n: number };
    const chunks = db
      .prepare(
        'SELECT MIN(min_at) oldest, MAX(max_at) newest, COALESCE(SUM(record_count),0) n FROM record_chunks',
      )
      .get() as { oldest: number | null; newest: number | null; n: number };
    const legacy = hasLegacyRecords
      ? (db.prepare('SELECT MIN(at) oldest, MAX(at) newest, COUNT(*) n FROM records').get() as {
          oldest: number | null;
          newest: number | null;
          n: number;
        })
      : { oldest: null, newest: null, n: 0 };
    const candidatesOld = [hot.oldest, chunks.oldest, legacy.oldest]
      .filter((v): v is number => v !== null)
      .map(Number);
    const candidatesNew = [hot.newest, chunks.newest, legacy.newest]
      .filter((v): v is number => v !== null)
      .map(Number);
    return {
      oldest: candidatesOld.length ? Math.min(...candidatesOld) : null,
      newest: candidatesNew.length ? Math.max(...candidatesNew) : null,
      records: Number(hot.n) + Number(chunks.n) + Number(legacy.n),
      bytes: bytes(),
    };
  };

  // 回收本身也会写 WAL，落盘后再按实际文件占用判断容量。
  const reclaim = () =>
    withSyncFull(() =>
      db.exec(
        'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum(2048); PRAGMA wal_checkpoint(TRUNCATE);',
      ),
    );
  const capacityBudget = (settings: Settings) =>
    settings.capacityMiB === 0 ? null : settings.capacityMiB * 1024 * 1024 * 0.9;
  const retentionCutoff = (settings: Settings) =>
    settings.retentionDays === 0 ? null : Date.now() - settings.retentionDays * 86400_000;

  const countExpired = (cutoff: number | null): number => {
    if (cutoff === null) return 0;
    let total = Number(
      (db.prepare('SELECT COUNT(*) n FROM records_hot WHERE at<?').get(cutoff) as { n: number }).n,
    );
    total += Number(
      (
        db
          .prepare('SELECT COALESCE(SUM(record_count),0) n FROM record_chunks WHERE max_at<?')
          .get(cutoff) as { n: number }
      ).n,
    );
    const straddling = db
      .prepare('SELECT id, zstd_blob FROM record_chunks WHERE min_at<? AND max_at>=?')
      .all(cutoff, cutoff) as Array<{ id: number; zstd_blob: Uint8Array }>;
    for (const c of straddling) {
      const payload = decodeChunk(Number(c.id), c.zstd_blob);
      for (const at of payload.ats) if (at < cutoff) total++;
    }
    if (hasLegacyRecords) {
      total += Number(
        (db.prepare('SELECT COUNT(*) n FROM records WHERE at<?').get(cutoff) as { n: number }).n,
      );
    }
    return total;
  };

  function previewPrune(settings: Settings): import('./types').MonitorPrunePreview {
    const capacityBudgetBytes = capacityBudget(settings);
    if (capacityBudgetBytes !== null) reclaim();
    const storage = status();
    const cutoff = retentionCutoff(settings);
    const expiredRecords = countExpired(cutoff);
    const capacityExceeded =
      capacityBudgetBytes !== null && storage.records > 0 && storage.bytes > capacityBudgetBytes;
    return {
      ...storage,
      cutoff,
      retentionDays: settings.retentionDays,
      capacityMiB: settings.capacityMiB,
      capacityBudgetBytes,
      expiredRecords,
      capacityExceeded,
      needsPrune: expiredRecords > 0 || capacityExceeded,
    };
  }

  const deletePointsAndEventsForIds = (ids: number[], minAt: number, maxAt: number) => {
    if (!ids.length) return;
    for (let i = 0; i < ids.length; i += 200) {
      const slice = ids.slice(i, i + 200);
      const ph = slice.map(() => '?').join(',');
      db.prepare(`DELETE FROM points_v2 WHERE at>=? AND at<=? AND record IN (${ph})`).run(
        minAt,
        maxAt,
        ...slice,
      );
      db.prepare(`DELETE FROM record_events WHERE id IN (${ph})`).run(...slice);
    }
  };

  const deleteExpiredBatch = (cutoff: number): number => {
    let removed = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (hasLegacyRecords) {
        const res = db
          .prepare(
            'DELETE FROM records WHERE id IN (SELECT id FROM records WHERE at<? ORDER BY at,id LIMIT 500)',
          )
          .run(cutoff);
        removed += Number(res.changes);
      }
      if (removed < 500) {
        // 先整块删除完全过期的冷块（每批最多 8 块 = 480 条）
        const expiredChunks = db
          .prepare(
            'SELECT id, min_id, max_id, min_at, max_at, record_count FROM record_chunks WHERE max_at<? ORDER BY min_at, id LIMIT 8',
          )
          .all(cutoff) as Array<{
          id: number;
          min_id: number;
          max_id: number;
          min_at: number;
          max_at: number;
          record_count: number;
        }>;
        for (const c of expiredChunks) {
          db.prepare('DELETE FROM points_v2 WHERE at>=? AND at<=? AND record>=? AND record<=?').run(
            c.min_at,
            c.max_at,
            c.min_id,
            c.max_id,
          );
          db.prepare('DELETE FROM record_events WHERE id>=? AND id<=?').run(c.min_id, c.max_id);
          db.prepare('DELETE FROM record_chunks WHERE id=?').run(c.id);
          chunkCache.delete(Number(c.id));
          removed += Number(c.record_count);
        }
      }
      if (removed < 500) {
        // 处理跨界冷块：精确剔除 at < cutoff 的记录后重压写回
        const straddling = db
          .prepare('SELECT id, zstd_blob FROM record_chunks WHERE min_at<? AND max_at>=? LIMIT 4')
          .all(cutoff, cutoff) as Array<{ id: number; zstd_blob: Uint8Array }>;
        for (const c of straddling) {
          const cid = Number(c.id);
          const payload = decodeChunk(cid, c.zstd_blob);
          const dropIds: number[] = [];
          let dropMinAt = Number.POSITIVE_INFINITY;
          let dropMaxAt = Number.NEGATIVE_INFINITY;
          const keepIds: number[] = [];
          const keepAts: number[] = [];
          const keepRows: string[] = [];
          let keepMinAt = Number.POSITIVE_INFINITY;
          let keepMaxAt = Number.NEGATIVE_INFINITY;
          for (let i = 0; i < payload.ids.length; i++) {
            const id = payload.ids[i]!;
            const at = payload.ats[i]!;
            if (at < cutoff) {
              dropIds.push(id);
              if (at < dropMinAt) dropMinAt = at;
              if (at > dropMaxAt) dropMaxAt = at;
            } else {
              keepIds.push(id);
              keepAts.push(at);
              keepRows.push(payload.rows[i]!);
              if (at < keepMinAt) keepMinAt = at;
              if (at > keepMaxAt) keepMaxAt = at;
            }
          }
          if (!dropIds.length) continue;
          deletePointsAndEventsForIds(dropIds, dropMinAt, dropMaxAt);
          chunkCache.delete(cid);
          if (!keepIds.length) {
            db.prepare('DELETE FROM record_chunks WHERE id=?').run(cid);
          } else {
            const nextPayload = { ids: keepIds, ats: keepAts, rows: keepRows };
            db.prepare(
              'UPDATE record_chunks SET min_id=?,max_id=?,min_at=?,max_at=?,record_count=?,zstd_blob=? WHERE id=?',
            ).run(
              keepIds[0]!,
              keepIds[keepIds.length - 1]!,
              keepMinAt,
              keepMaxAt,
              keepIds.length,
              encodeChunk(nextPayload),
              cid,
            );
            putChunkCache(cid, nextPayload);
          }
          removed += dropIds.length;
        }
      }
      if (removed < 500) {
        const hotExpired = db
          .prepare('SELECT id, at FROM records_hot WHERE at<? ORDER BY at, id LIMIT ?')
          .all(cutoff, 500 - removed) as Array<{ id: number; at: number }>;
        if (hotExpired.length) {
          const ids = hotExpired.map((r) => Number(r.id));
          let minAt = Number.POSITIVE_INFINITY;
          let maxAt = Number.NEGATIVE_INFINITY;
          for (const r of hotExpired) {
            const at = Number(r.at);
            if (at < minAt) minAt = at;
            if (at > maxAt) maxAt = at;
          }
          deletePointsAndEventsForIds(ids, minAt, maxAt);
          for (let i = 0; i < ids.length; i += 200) {
            const slice = ids.slice(i, i + 200);
            db.prepare(
              `DELETE FROM records_hot WHERE id IN (${slice.map(() => '?').join(',')})`,
            ).run(...slice);
          }
          removed += ids.length;
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      chunkCache.clear();
      throw error;
    }
    return removed;
  };

  const deleteOldestBatch = (): number => {
    let removed = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (hasLegacyRecords) {
        const res = db
          .prepare(
            'DELETE FROM records WHERE id IN (SELECT id FROM records ORDER BY at,id LIMIT 500)',
          )
          .run();
        removed += Number(res.changes);
      }
      if (!removed) {
        // 优先整块淘汰最旧的冷块（每次先删 1 块 = 60 条，避免超删）
        const oldestChunk = db
          .prepare(
            'SELECT id, min_id, max_id, min_at, max_at, record_count FROM record_chunks ORDER BY min_at ASC, id ASC LIMIT 1',
          )
          .get() as
          | {
              id: number;
              min_id: number;
              max_id: number;
              min_at: number;
              max_at: number;
              record_count: number;
            }
          | undefined;
        if (oldestChunk) {
          db.prepare('DELETE FROM points_v2 WHERE at>=? AND at<=? AND record>=? AND record<=?').run(
            oldestChunk.min_at,
            oldestChunk.max_at,
            oldestChunk.min_id,
            oldestChunk.max_id,
          );
          db.prepare('DELETE FROM record_events WHERE id>=? AND id<=?').run(
            oldestChunk.min_id,
            oldestChunk.max_id,
          );
          db.prepare('DELETE FROM record_chunks WHERE id=?').run(oldestChunk.id);
          chunkCache.delete(Number(oldestChunk.id));
          removed += Number(oldestChunk.record_count);
        }
      }
      if (!removed) {
        const hotRows = db
          .prepare('SELECT id, at FROM records_hot ORDER BY at ASC, id ASC LIMIT 60')
          .all() as Array<{ id: number; at: number }>;
        if (hotRows.length) {
          const ids = hotRows.map((r) => Number(r.id));
          let minAt = Number.POSITIVE_INFINITY;
          let maxAt = Number.NEGATIVE_INFINITY;
          for (const r of hotRows) {
            const at = Number(r.at);
            if (at < minAt) minAt = at;
            if (at > maxAt) maxAt = at;
          }
          deletePointsAndEventsForIds(ids, minAt, maxAt);
          db.prepare(`DELETE FROM records_hot WHERE id IN (${ids.map(() => '?').join(',')})`).run(
            ...ids,
          );
          removed += ids.length;
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      chunkCache.clear();
      throw error;
    }
    return removed;
  };

  async function prune(settings: Settings, confirmed = true) {
    const cutoff = retentionCutoff(settings);
    const budget = capacityBudget(settings);
    if (cutoff === null && budget === null) return 0;
    let removed = 0;
    for (;;) {
      const expired = countExpired(cutoff);
      if (budget !== null) reclaim();
      if (!expired && (budget === null || bytes() <= budget)) break;
      if (!confirmed && status().records > 0)
        throw new Error('当前性能历史会被新保存策略删除，请重新确认后保存');
      const delta = expired && cutoff !== null ? deleteExpiredBatch(cutoff) : deleteOldestBatch();
      removed += delta;
      if (!delta) {
        withSyncFull(() => db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum;'));
        break;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (removed || budget !== null)
      withSyncFull(() => db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum;'));
    return removed;
  }

  /** 读取 `[from, to]` 范围内所有记录（透明合并冷块、热表及尚未迁完的旧表）。 */
  const collectRecordsInRange = (
    from: number,
    to: number,
    afterId = 0,
    orderBy: 'id' | 'at' = 'id',
    cursorAt = from,
    cursorId = 0,
  ): Array<{ id: number; at: number; data: string }> => {
    const out: Array<{ id: number; at: number; data: string }> = [];
    const chunks = db
      .prepare(
        `SELECT id, zstd_blob FROM record_chunks
         WHERE max_at>=? AND min_at<=? ${orderBy === 'id' ? 'AND max_id>?' : ''}
         ORDER BY ${orderBy === 'id' ? 'min_id ASC' : 'min_at ASC, min_id ASC'}`,
      )
      .all(...(orderBy === 'id' ? [from, to, afterId] : [from, to])) as Array<{
      id: number;
      zstd_blob: Uint8Array;
    }>;
    for (const c of chunks) {
      const payload = decodeChunk(Number(c.id), c.zstd_blob);
      for (let i = 0; i < payload.ids.length; i++) {
        const id = payload.ids[i]!;
        const at = payload.ats[i]!;
        if (at < from || at > to) continue;
        if (orderBy === 'id') {
          if (id <= afterId) continue;
        } else if (at < cursorAt || (at === cursorAt && id <= cursorId)) {
          continue;
        }
        out.push({ id, at, data: payload.rows[i]! });
      }
    }
    const hotRows = (
      orderBy === 'id'
        ? db
            .prepare(
              'SELECT id, at, data FROM records_hot WHERE at>=? AND at<=? AND id>? ORDER BY id ASC',
            )
            .all(from, to, afterId)
        : db
            .prepare(
              'SELECT id, at, data FROM records_hot WHERE at>=? AND at<=? AND (at>? OR (at=? AND id>?)) ORDER BY at ASC, id ASC',
            )
            .all(from, to, cursorAt, cursorAt, cursorId)
    ) as Array<{ id: number; at: number; data: string }>;
    for (const r of hotRows) out.push({ id: Number(r.id), at: Number(r.at), data: String(r.data) });
    if (hasLegacyRecords) {
      const legacyRows = (
        orderBy === 'id'
          ? db
              .prepare(
                'SELECT id, at, data FROM records WHERE at>=? AND at<=? AND id>? ORDER BY id ASC',
              )
              .all(from, to, afterId)
          : db
              .prepare(
                'SELECT id, at, data FROM records WHERE at>=? AND at<=? AND (at>? OR (at=? AND id>?)) ORDER BY at ASC, id ASC',
              )
              .all(from, to, cursorAt, cursorAt, cursorId)
      ) as Array<{ id: number; at: number; data: string }>;
      for (const r of legacyRows)
        out.push({ id: Number(r.id), at: Number(r.at), data: String(r.data) });
    }
    out.sort((a, b) => (orderBy === 'id' ? a.id - b.id : a.at - b.at || a.id - b.id));
    return out;
  };

  async function dispatch(method: string, input: Record<string, unknown>): Promise<unknown> {
    if (method === 'settings')
      return db.prepare('SELECT data FROM settings WHERE id=1').get()?.data ?? null;
    if (method === 'configure-mode') {
      db.prepare('INSERT OR REPLACE INTO settings VALUES(1,?)').run(JSON.stringify(input.settings));
      return null;
    }
    if (method === 'configure') {
      const previous = db.prepare('SELECT data FROM settings WHERE id=1').get()?.data;
      if (input.confirmPrune === false && previewPrune(input.settings as Settings).needsPrune)
        throw new Error('当前性能历史会被新保存策略删除，请重新确认后保存');
      db.prepare('INSERT OR REPLACE INTO settings VALUES(1,?)').run(JSON.stringify(input.settings));
      try {
        await prune(input.settings as Settings, input.confirmPrune !== false);
      } catch (error) {
        if (input.confirmPrune === false) {
          if (previous === undefined) db.prepare('DELETE FROM settings WHERE id=1').run();
          else db.prepare('INSERT OR REPLACE INTO settings VALUES(1,?)').run(previous);
        }
        throw error;
      }
      return null;
    }
    if (method === 'prune-preview') return previewPrune(input.settings as Settings);
    if (method === 'batch') {
      db.exec('BEGIN IMMEDIATE');
      try {
        syncNextId();
        for (const record of input.records as RecordRow[]) {
          const id = allocateId();
          const data = JSON.stringify(record);
          insertHot.run(id, record.at, record.kind === 'event' ? 1 : 0, data);
          if (record.kind === 'event') {
            insertEvent.run(
              id,
              record.at,
              record.event ?? null,
              record.session ?? null,
              record.reason ?? null,
            );
          }
          for (const [seq, proc] of (record.processes ?? []).entries()) {
            insertPoint.run(
              record.at,
              id,
              seq,
              internDict('process', proc.key),
              internDict('label', proc.label),
              internDict('segment', record.segment),
              record.intervalMs,
              ...metrics.map((key) => proc.metrics[key]),
            );
          }
        }
        sealHotChunks();
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
        chunkCache.clear();
        clearDictCaches();
        throw error;
      }
      await prune(input.settings as Settings);
      return null;
    }
    if (method === 'prune') return prune(input.settings as Settings);
    if (method === 'status') return status();
    if (method === 'history') {
      const range = input as unknown as Range;
      const width = Math.max(1, (range.to - range.from) / range.buckets);
      const aggregates = metrics
        .flatMap((key) => [
          `MIN(${key}) ${key}_min`,
          `MAX(${key}) ${key}_max`,
          `AVG(${key}) ${key}_mean`,
        ])
        .join(',');

      const procFilter = range.process ?? '';
      const groupFilter = range.processGroup ?? '';
      const procId = procFilter ? lookupDict('process', procFilter) : undefined;
      const labelId = groupFilter ? lookupDict('label', groupFilter) : undefined;

      const v2Unmatched =
        (procFilter !== '' && procId === undefined) ||
        (groupFilter !== '' && labelId === undefined);

      const pointsSourceParts: string[] = [];
      const sourceParams: Array<number | string | bigint | Uint8Array | null> = [];

      if (!v2Unmatched) {
        const conds = ['p.at>=?', 'p.at<=?'];
        sourceParams.push(range.from, range.to);
        if (procId !== undefined) {
          conds.push('p.process_id=?');
          sourceParams.push(procId);
        }
        if (labelId !== undefined) {
          conds.push('p.label_id=?');
          sourceParams.push(labelId);
        }
        pointsSourceParts.push(
          `SELECT p.record, p.at, dp.val AS process, dl.val AS label, ds.val AS segment, p.interval_ms,
                  p.cpuPercent, p.residentBytes, p.heapBytes, p.externalBytes, p.eventLoopP95Ms
           FROM points_v2 p
           JOIN dict_process dp ON dp.id = p.process_id
           JOIN dict_label dl ON dl.id = p.label_id
           JOIN dict_segment ds ON ds.id = p.segment_id
           WHERE ${conds.join(' AND ')}`,
        );
      }
      if (hasLegacyPoints) {
        pointsSourceParts.push(
          `SELECT record, at, process, label, segment, interval_ms,
                  cpuPercent, residentBytes, heapBytes, externalBytes, eventLoopP95Ms
           FROM points
           WHERE at>=? AND at<=? AND (?='' OR process=?) AND (?='' OR label=?)`,
        );
        sourceParams.push(range.from, range.to, procFilter, procFilter, groupFilter, groupFilter);
      }

      const rawPointsSql = pointsSourceParts.length
        ? `(${pointsSourceParts.join(' UNION ALL ')})`
        : "(SELECT 0 record, 0 at, '' process, '' label, '' segment, 0 interval_ms, NULL cpuPercent, NULL residentBytes, NULL heapBytes, NULL externalBytes, NULL eventLoopP95Ms WHERE 0)";

      const label = range.processGroup || '全部进程';
      const source = range.aggregate
        ? `(SELECT record,at,? process,? label,segment,MAX(interval_ms) interval_ms,
          ${metrics.map((key) => `${key === 'eventLoopP95Ms' ? 'MAX' : 'SUM'}(${key}) ${key}`).join(',')}
          FROM ${rawPointsSql} GROUP BY record,segment)`
        : rawPointsSql;
      const rows = db
        .prepare(`SELECT process,label,segment,CAST((at-?)/? AS INTEGER) bucket,
        MIN(at) firstAt,MAX(at) lastAt,MAX(record) id,COUNT(*) count,MAX(interval_ms) intervalMs,${aggregates}
        FROM ${source} GROUP BY process,segment,bucket ORDER BY firstAt LIMIT 8001`)
        .all(
          range.from,
          width,
          ...(range.aggregate ? [`group:${label}`, label] : []),
          ...sourceParams,
        );
      const points = rows.slice(0, 8000).map((row) => ({
        process: row.process,
        label: row.label,
        segment: row.segment,
        start: range.from + Number(row.bucket) * width,
        end: Math.min(range.to, range.from + (Number(row.bucket) + 1) * width),
        firstAt: row.firstAt,
        lastAt: row.lastAt,
        id: row.id,
        count: row.count,
        intervalMs: row.intervalMs,
        metrics: Object.fromEntries(
          metrics.map((key) => [
            key,
            { min: row[`${key}_min`], max: row[`${key}_max`], mean: row[`${key}_mean`] },
          ]),
        ),
      }));

      const eventsSql = hasLegacyRecords
        ? `SELECT id, at, event, session, reason FROM (
             SELECT id, at, event, session, reason FROM record_events WHERE at>=? AND at<=?
             UNION ALL
             SELECT id, at, json_extract(data,'$.event') event, json_extract(data,'$.session') session,
                    json_extract(data,'$.reason') reason
             FROM records WHERE kind='event' AND at>=? AND at<=?
           ) ORDER BY at LIMIT 1001`
        : 'SELECT id, at, event, session, reason FROM record_events WHERE at>=? AND at<=? ORDER BY at LIMIT 1001';
      const events = db
        .prepare(eventsSql)
        .all(
          ...(hasLegacyRecords
            ? [range.from, range.to, range.from, range.to]
            : [range.from, range.to]),
        );

      const groupsSql = hasLegacyPoints
        ? `SELECT DISTINCT label FROM (
             SELECT dl.val AS label FROM points_v2 p JOIN dict_label dl ON dl.id=p.label_id WHERE p.at>=? AND p.at<=?
             UNION
             SELECT label FROM points WHERE at>=? AND at<=?
           ) ORDER BY label LIMIT 128`
        : `SELECT DISTINCT dl.val AS label FROM points_v2 p JOIN dict_label dl ON dl.id=p.label_id
           WHERE p.at>=? AND p.at<=? ORDER BY dl.val LIMIT 128`;
      const processGroups = db
        .prepare(groupsSql)
        .all(
          ...(hasLegacyPoints
            ? [range.from, range.to, range.from, range.to]
            : [range.from, range.to]),
        )
        .map((row) => String(row.label));

      return {
        points,
        processGroups,
        events: events.slice(0, 1000),
        eventLimitReached: events.length > 1000,
        pointLimitReached: rows.length > 8000,
      };
    }
    if (method === 'detail') {
      const targetId = Number(input.id);
      const hot = db.prepare('SELECT data FROM records_hot WHERE id=?').get(targetId) as
        | { data: string }
        | undefined;
      if (hot) return JSON.parse(String(hot.data));
      const chunk = db
        .prepare('SELECT id, zstd_blob FROM record_chunks WHERE min_id<=? AND max_id>=? LIMIT 1')
        .get(targetId, targetId) as { id: number; zstd_blob: Uint8Array } | undefined;
      if (chunk) {
        const payload = decodeChunk(Number(chunk.id), chunk.zstd_blob);
        const idx = payload.ids.indexOf(targetId);
        if (idx !== -1) return JSON.parse(payload.rows[idx]!);
      }
      if (hasLegacyRecords) {
        const legacy = db.prepare('SELECT data FROM records WHERE id=?').get(targetId) as
          | { data: string }
          | undefined;
        if (legacy) return JSON.parse(String(legacy.data));
      }
      return null;
    }
    if (method === 'export') {
      const all = collectRecordsInRange(
        Number(input.from),
        Number(input.to),
        Number(input.after ?? 0),
        'id',
      );
      const page = all.slice(0, 200);
      return {
        rows: page.map((r) => r.data),
        next: page.length === 200 ? page.at(-1)!.id : null,
      };
    }
    if (method === 'export-file') {
      const path = String(input.path),
        range = input.range as Range,
        started = Date.now();
      const fd = openSync(path, 'wx', 0o600);
      try {
        const write = (text: string) => {
          if (Date.now() - started > 25_000)
            throw new Error('导出超过 25 秒，请缩小时间范围后重试');
          const buf = Buffer.from(text);
          let offset = 0;
          while (offset < buf.length) offset += writeSync(fd, buf, offset);
        };
        if (input.format === 'jsonl') {
          const rows = collectRecordsInRange(range.from, range.to, 0, 'at', range.from, 0);
          for (const row of rows) write(`${row.data}\n`);
        } else {
          const history = (await dispatch(
            'history',
            range as unknown as Record<string, unknown>,
          )) as import('./types').MonitorHistory;
          if (history.pointLimitReached)
            throw new Error('图表聚合点过多，请缩小时间范围或选择单一进程后导出 CSV');
          write('start,end,process,segment,count,metric,min,max,mean\n');
          const cell = (value: unknown) => `"${String(value ?? '').replaceAll('"', '""')}"`;
          for (const point of history.points)
            for (const [metric, values] of Object.entries(point.metrics))
              write(
                `${[new Date(point.start).toISOString(), new Date(point.end).toISOString(), point.process, point.segment, point.count, metric, values.min, values.max, values.mean].map(cell).join(',')}\n`,
              );
        }
        closeSync(fd);
        return null;
      } catch (error) {
        closeSync(fd);
        unlinkSync(path);
        throw error;
      }
    }
    if (method === 'clear') {
      chunkCache.clear();
      clearDictCaches();
      db.exec(`
        DELETE FROM points_v2;
        DELETE FROM records_hot;
        DELETE FROM record_chunks;
        DELETE FROM record_events;
        DELETE FROM dict_process;
        DELETE FROM dict_label;
        DELETE FROM dict_segment;
        ${hasLegacyPoints ? 'DELETE FROM points;' : ''}
        ${hasLegacyRecords ? 'DELETE FROM records;' : ''}
      `);
      withSyncFull(() => db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum;'));
      return null;
    }
    if (method === 'close') {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.close();
      return null;
    }
    throw new Error('未知性能监视操作');
  }

  // 清理中让出 Worker，不允许下一条命令穿插事务或清空操作。
  let serial = Promise.resolve();
  parentPort!.on(
    'message',
    (message: { id: number; method: string; input: Record<string, unknown> }) => {
      serial = serial.then(async () => {
        try {
          parentPort!.postMessage({
            id: message.id,
            value: await dispatch(message.method, message.input),
          });
        } catch (error) {
          parentPort!.postMessage({
            id: message.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    },
  );
}
