import { createRequire } from 'node:module';
import {
  isMainThread,
  parentPort as workerParentPort,
  workerData as threadWorkerData,
} from 'node:worker_threads';
import {
  decodeContactValue,
  encodeContactValue,
  projectContactHistoryFields,
} from './contact_field_history';

export interface AtomicSwapFsLike {
  openSync(path: string, flags: string): number;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
}

/**
 * 为 `atomicSwap` 提供文件与父目录 fsync 能力：
 * 写完临时库后先刷盘再 rename，并在两次 rename 后刷新父目录元数据；
 * 对不支持目录 fsync 的平台（Windows 等抛出 EINVAL/EBADF/EPERM/EISDIR）安全降级。
 */
export function createAtomicSwapFsyncHelpers(fsModule: AtomicSwapFsLike) {
  const ignorableCodes = new Set(['EINVAL', 'EBADF', 'EPERM', 'EISDIR']);
  const fsyncFile = (filePath: string) => {
    let fd: number | undefined;
    try {
      fd = fsModule.openSync(filePath, 'r+');
      fsModule.fsyncSync(fd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
        if (fd !== undefined) {
          try {
            fsModule.closeSync(fd);
          } catch {
            // ignore
          }
          fd = undefined;
        }
        try {
          fd = fsModule.openSync(filePath, 'r');
          fsModule.fsyncSync(fd);
        } catch (readError) {
          const readCode = (readError as NodeJS.ErrnoException | null)?.code;
          if (!readCode || !ignorableCodes.has(readCode)) throw readError;
        }
      } else if (!code || !ignorableCodes.has(code)) {
        throw error;
      }
    } finally {
      if (fd !== undefined) {
        try {
          fsModule.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  };
  const fsyncDir = (dirPath: string) => {
    let fd: number | undefined;
    try {
      fd = fsModule.openSync(dirPath, 'r');
      fsModule.fsyncSync(fd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (!code || !ignorableCodes.has(code)) throw error;
    } finally {
      if (fd !== undefined) {
        try {
          fsModule.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  };
  return { fsyncFile, fsyncDir };
}

/** 联系人历史 SQLite 工作线程实现；以正常 ESM 模块直接导入投影器与编解码器，不再依赖 Function.prototype.toString() 注入。 */
export function contactHistoryWorker(
  encode: (value: unknown) => unknown = encodeContactValue,
  load: NodeRequire = createRequire(import.meta.url),
  projectFields: typeof projectContactHistoryFields = projectContactHistoryFields,
  decode: typeof decodeContactValue = decodeContactValue,
  buildFsyncHelpers: typeof createAtomicSwapFsyncHelpers = createAtomicSwapFsyncHelpers,
) {
  const { parentPort, workerData } = load(
    'node:worker_threads',
  ) as typeof import('node:worker_threads');
  const { DatabaseSync } = load('node:sqlite') as typeof import('node:sqlite');
  const { createHash } = load('node:crypto') as typeof import('node:crypto');
  const { brotliDecompressSync, constants, inflateRawSync, zstdCompressSync, zstdDecompressSync } =
    load('node:zlib') as typeof import('node:zlib');
  const {
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    renameSync,
    statSync,
    statfsSync,
    unlinkSync,
  } = load('node:fs') as typeof import('node:fs');
  const { dirname, join } = load('node:path') as typeof import('node:path');
  const { fsyncFile, fsyncDir } = buildFsyncHelpers
    ? buildFsyncHelpers({ openSync, fsyncSync, closeSync })
    : {
        fsyncFile: (filePath: string) => {
          let fd: number | undefined;
          try {
            fd = openSync(filePath, 'r+');
            fsyncSync(fd);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code;
            if (
              code !== 'EINVAL' &&
              code !== 'EBADF' &&
              code !== 'EPERM' &&
              code !== 'EISDIR' &&
              code !== 'EACCES' &&
              code !== 'EROFS'
            ) {
              throw error;
            }
          } finally {
            if (fd !== undefined) {
              try {
                closeSync(fd);
              } catch {
                // ignore
              }
            }
          }
        },
        fsyncDir: (dirPath: string) => {
          let fd: number | undefined;
          try {
            fd = openSync(dirPath, 'r');
            fsyncSync(fd);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code;
            if (code !== 'EINVAL' && code !== 'EBADF' && code !== 'EPERM' && code !== 'EISDIR') {
              throw error;
            }
          } finally {
            if (fd !== undefined) {
              try {
                closeSync(fd);
              } catch {
                // ignore
              }
            }
          }
        },
      };
  type OptimizationSource = 'v1-migration' | 'reclaim';
  const emitOptimization = (
    source: OptimizationSource,
    payload: import('@weq/db').StorageOptimizationEvent,
  ) => {
    parentPort?.postMessage({ event: 'storageOptimization', source, payload });
  };
  const isDeferrableError = (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    return /locked|busy|disk.*full|no space|enospc|空间不足|并发读取|并发读锁|SQLITE_BUSY|SQLITE_LOCKED|SQLITE_FULL|readonly|暂缓迁移/i.test(
      text,
    );
  };

  type DatabaseInstance = InstanceType<typeof DatabaseSync>;
  type StatementInstance = ReturnType<DatabaseInstance['prepare']>;

  const dbPath = String(workerData.path);
  const legacyPath =
    typeof workerData.legacyPath === 'string'
      ? workerData.legacyPath
      : join(dirname(dbPath), 'history.sqlite');
  const options = (workerData.options ?? {}) as {
    maxLatestCacheEntries?: number;
    maxRosterSnapshots?: number;
    maxThumbnailBytes?: number;
    minFreeBytesForCompaction?: number;
    freeBytesOverride?: number;
  };
  const MAX_LATEST_CACHE_ENTRIES = Math.max(16, options.maxLatestCacheEntries ?? 20_000);
  const MAX_ROSTER_SNAPSHOTS = Math.max(4, options.maxRosterSnapshots ?? 500);
  const MAX_THUMBNAIL_BYTES = Math.max(0, options.maxThumbnailBytes ?? 16 * 1024 * 1024);
  const MAX_SINGLE_THUMBNAIL_BYTES = 64 * 1024;
  const CHUNK_SIZE = 64;
  const SMALL_OBJECT_MAX_BYTES = 4096;
  const ROSTER_KEYFRAME_INTERVAL = 16;
  const FIELD_INDEX_FORMAT = 7;

  mkdirSync(dirname(dbPath), { recursive: true });

  const zstdOpts = { params: { [constants.ZSTD_c_compressionLevel]: 3 } };
  const zstdCompress = (buf: Buffer) => Buffer.from(zstdCompressSync(buf, zstdOpts));
  const zstdDecompress = (buf: Buffer) => Buffer.from(zstdDecompressSync(buf));

  function fileSize(path: string): number {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  }
  function dbTotalBytes(path: string): number {
    return fileSize(path) + fileSize(`${path}-wal`) + fileSize(`${path}-shm`);
  }
  function unlinkQuiet(path: string) {
    try {
      unlinkSync(path);
    } catch {
      // 文件不存在或已清理
    }
  }
  function removeSqliteSet(base: string) {
    unlinkQuiet(base);
    unlinkQuiet(`${base}-wal`);
    unlinkQuiet(`${base}-shm`);
  }
  function getFreeBytes(dir: string): number {
    if (typeof options.freeBytesOverride === 'number' && Number.isFinite(options.freeBytesOverride))
      return options.freeBytesOverride;
    try {
      const info = statfsSync(dir);
      return Number(info.bavail) * Number(info.bsize);
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
  }
  function quickCheckOk(path: string): boolean {
    if (!existsSync(path)) return false;
    let checkDb: DatabaseInstance | undefined;
    try {
      checkDb = new DatabaseSync(path);
      checkDb.exec('PRAGMA busy_timeout=500');
      const row = checkDb.prepare('PRAGMA quick_check(1)').get() as
        | Record<string, unknown>
        | undefined;
      const val = row ? String(Object.values(row)[0] ?? '') : '';
      return val.toLowerCase() === 'ok';
    } catch {
      return false;
    } finally {
      try {
        checkDb?.close();
      } catch {
        // ignore
      }
    }
  }

  /** 启动前恢复中断留下的临时文件或备份文件，确保库文件始终可用。 */
  function recoverSwapFiles() {
    const bakPath = `${dbPath}.bak`;
    const tmpPaths = [`${dbPath}.v2tmp`, `${dbPath}.compact.tmp`];
    for (const tmp of tmpPaths) {
      if (existsSync(tmp) || existsSync(`${tmp}-wal`) || existsSync(`${tmp}-shm`)) {
        removeSqliteSet(tmp);
      }
    }
    if (existsSync(bakPath)) {
      if (!existsSync(dbPath) || !quickCheckOk(dbPath)) {
        removeSqliteSet(dbPath);
        renameSync(bakPath, dbPath);
      } else {
        removeSqliteSet(bakPath);
      }
    }
  }
  recoverSwapFiles();

  // ---------------- Binary varint & delta codec helpers ----------------

  function pushVarint(out: number[], value: number) {
    let v = value;
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(v & 0x7f);
  }
  function readVarint(buf: Buffer, offset: number): [number, number] {
    let result = 0;
    let factor = 1;
    let pos = offset;
    while (pos < buf.length) {
      const byte = buf[pos++]!;
      result += (byte & 0x7f) * factor;
      if ((byte & 0x80) === 0) return [result, pos];
      factor *= 128;
    }
    throw new Error('varint 数据截断');
  }
  function toZigZag(n: number): number {
    return n >= 0 ? n * 2 : -n * 2 - 1;
  }
  function fromZigZag(z: number): number {
    return z % 2 === 0 ? z / 2 : -(z + 1) / 2;
  }
  function encodeVarintPair(a: number, b: number): Buffer {
    const out: number[] = [];
    pushVarint(out, a);
    pushVarint(out, b);
    return Buffer.from(out);
  }
  function decodeVarintPair(buf: Buffer): [number, number] {
    const [a, pos] = readVarint(buf, 0);
    const [b] = readVarint(buf, pos);
    return [a, b];
  }
  function wrapMaybeZstd(raw: Buffer): Buffer {
    if (raw.length > 64) {
      const zipped = zstdCompress(raw);
      if (zipped.length + 1 < raw.length + 1) {
        const out = Buffer.allocUnsafe(zipped.length + 1);
        out[0] = 1;
        zipped.copy(out, 1);
        return out;
      }
    }
    const out = Buffer.allocUnsafe(raw.length + 1);
    out[0] = 0;
    raw.copy(out, 1);
    return out;
  }
  function unwrapMaybeZstd(buf: Buffer): Buffer {
    if (!buf.length) throw new Error('压缩数据为空');
    const flag = buf[0]!;
    const body = buf.subarray(1);
    return flag === 1 ? zstdDecompress(body) : body;
  }
  function encodeIdArray(ids: number[]): Buffer {
    const out: number[] = [];
    pushVarint(out, ids.length);
    let prev = 0;
    for (const id of ids) {
      pushVarint(out, toZigZag(id - prev));
      prev = id;
    }
    return wrapMaybeZstd(Buffer.from(out));
  }
  function decodeIdArray(buf: Buffer): number[] {
    const raw = unwrapMaybeZstd(buf);
    let [count, pos] = readVarint(raw, 0);
    const ids: number[] = new Array(count);
    let prev = 0;
    for (let i = 0; i < count; i++) {
      const [zz, nextPos] = readVarint(raw, pos);
      pos = nextPos;
      prev += fromZigZag(zz);
      ids[i] = prev;
    }
    return ids;
  }
  /** 无损编码数组增量：保留任意顺序、重复项及增删改，解包只需 1 跳关键帧。 */
  function encodeRosterDelta(baseId: number, baseIds: number[], nextIds: number[]): Buffer {
    const positions = new Map<number, number[]>();
    for (let i = 0; i < baseIds.length; i++) {
      const id = baseIds[i]!;
      let list = positions.get(id);
      if (!list) {
        list = [];
        positions.set(id, list);
      }
      if (list.length < 4) list.push(i);
    }
    const ops: Array<{ kind: 0; basePos: number; len: number } | { kind: 1; ids: number[] }> = [];
    let i = 0;
    let baseCursor = 0;
    while (i < nextIds.length) {
      const target = nextIds[i]!;
      let matchPos = -1;
      if (baseCursor < baseIds.length && baseIds[baseCursor] === target) {
        matchPos = baseCursor;
      } else {
        const candidates = positions.get(target);
        if (candidates) {
          for (const c of candidates) {
            if (c >= baseCursor) {
              matchPos = c;
              break;
            }
          }
          if (matchPos < 0) matchPos = candidates[0]!;
        }
      }
      if (matchPos >= 0) {
        let len = 1;
        while (
          i + len < nextIds.length &&
          matchPos + len < baseIds.length &&
          nextIds[i + len] === baseIds[matchPos + len]
        ) {
          len++;
        }
        ops.push({ kind: 0, basePos: matchPos, len });
        i += len;
        baseCursor = matchPos + len;
      } else {
        const literals: number[] = [target];
        i++;
        while (i < nextIds.length) {
          const t = nextIds[i]!;
          if (baseCursor < baseIds.length && baseIds[baseCursor] === t) break;
          const cands = positions.get(t);
          if (cands && cands.length > 0) {
            // 仅当至少连续 2 项匹配或单跳回到游标附近时切回拷贝，避免过度碎片化。
            const p = cands.find((c) => c >= baseCursor) ?? cands[0]!;
            if (
              p === baseCursor ||
              (i + 1 < nextIds.length &&
                p + 1 < baseIds.length &&
                nextIds[i + 1] === baseIds[p + 1])
            )
              break;
          }
          literals.push(t);
          i++;
        }
        ops.push({ kind: 1, ids: literals });
      }
    }
    const out: number[] = [];
    pushVarint(out, baseId);
    pushVarint(out, ops.length);
    let prevBasePos = 0;
    let prevLit = 0;
    for (const op of ops) {
      if (op.kind === 0) {
        pushVarint(out, op.len * 2);
        pushVarint(out, toZigZag(op.basePos - prevBasePos));
        prevBasePos = op.basePos + op.len;
      } else {
        pushVarint(out, op.ids.length * 2 + 1);
        for (const id of op.ids) {
          pushVarint(out, toZigZag(id - prevLit));
          prevLit = id;
        }
      }
    }
    return wrapMaybeZstd(Buffer.from(out));
  }
  function decodeRosterDelta(
    buf: Buffer,
    readArrayIds: (id: number) => number[],
  ): { baseId: number; ids: number[] } {
    const raw = unwrapMaybeZstd(buf);
    let [baseId, pos] = readVarint(raw, 0);
    let opCount: number;
    [opCount, pos] = readVarint(raw, pos);
    const baseIds = readArrayIds(baseId);
    const result: number[] = [];
    let prevBasePos = 0;
    let prevLit = 0;
    for (let opIndex = 0; opIndex < opCount; opIndex++) {
      let header: number;
      [header, pos] = readVarint(raw, pos);
      const kind = header & 1;
      const len = Math.floor(header / 2);
      if (kind === 0) {
        let delta: number;
        [delta, pos] = readVarint(raw, pos);
        const start = prevBasePos + fromZigZag(delta);
        for (let k = 0; k < len; k++) result.push(baseIds[start + k]!);
        prevBasePos = start + len;
      } else {
        for (let k = 0; k < len; k++) {
          let delta: number;
          [delta, pos] = readVarint(raw, pos);
          prevLit += fromZigZag(delta);
          result.push(prevLit);
        }
      }
    }
    return { baseId, ids: result };
  }

  // ---------------- Pure value / URL / activity helpers ----------------

  const hashBufOf = (text: string) => createHash('sha256').update(text).digest();
  const hashHexOf = (text: string) => createHash('sha256').update(text).digest('hex');

  function canonical(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    const row = value as Record<string, unknown>;
    return `{${Object.keys(row)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(row[key])}`)
      .join(',')}}`;
  }

  function isPlainObject(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
  }

  function merge(previous: unknown, next: unknown): unknown {
    if (!isPlainObject(previous) || !isPlainObject(next)) return next;
    if (Object.hasOwn(next, '$type') || Object.hasOwn(previous, '$type')) return next;
    const result: Record<string, unknown> = { ...previous };
    for (const [key, field] of Object.entries(next)) {
      if (field && typeof field === 'object' && Reflect.get(field, '$type') === 'undefined')
        continue;
      Object.defineProperty(result, key, {
        value: merge(previous[key], field),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return result;
  }

  /** 仅剥离 QQ 头像主机上会定期轮转的 b/ek/s 查询参数，用于判断是否为纯参数轮转。 */
  function normalizeAvatarUrlForCompare(url: string): string {
    if (!/^https?:\/\//i.test(url)) return url;
    try {
      const parsed = new URL(url);
      if (!/(?:^|\.)qlogo\.cn$/i.test(parsed.hostname)) return url;
      const params = [...parsed.searchParams.entries()]
        .filter(([k]) => k !== 'b' && k !== 'ek' && k !== 's')
        .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
      const qs = new URLSearchParams(params).toString();
      return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${parsed.pathname}${qs ? `?${qs}` : ''}`;
    } catch {
      return url;
    }
  }

  function extractRawAvatarUrl(value: unknown): string | undefined {
    if (!isPlainObject(value)) return undefined;
    const url = value.avatarUrl;
    return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : undefined;
  }

  function withNormalizedAvatarUrl(value: unknown): unknown {
    if (!isPlainObject(value)) return value;
    const url = value.avatarUrl;
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return value;
    const normalized = normalizeAvatarUrlForCompare(url);
    if (normalized === url) return value;
    return { ...value, avatarUrl: normalized };
  }

  function scalarId(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (isPlainObject(value) && value.$type === 'bigint') return String(value.value ?? '');
    return '';
  }

  function activityMemberKey(entityKey: string, obj: Record<string, unknown>): string | null {
    const uid = typeof obj.uid === 'string' && /^u_[\w-]+$/.test(obj.uid) ? obj.uid : '';
    const uin = scalarId(obj.uin);
    const validUin = /^[1-9]\d*$/.test(uin) ? uin : '';
    if (entityKey.startsWith('group:')) {
      if (uid) return uid;
      if (validUin) return `uin:${validUin}`;
      return null;
    }
    const gc = scalarId(obj.groupCode ?? obj.groupId);
    if (/^[1-9]\d*$/.test(gc) && (uid || validUin)) {
      return `${gc}:${uid || `uin:${validUin}`}`;
    }
    return null;
  }

  interface ActivityPoint {
    entity: string;
    memberKey: string;
    field: 1 | 2;
    value: number;
  }

  /** 将成员对象中的高频整数时间戳 lastSpeakTime/lastSentTime 剥离至稀疏时序表，内容中以紧凑哨兵保位。 */
  function stripActivityTimestamps(
    entityKey: string,
    value: unknown,
    points: ActivityPoint[],
  ): unknown {
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((item) => {
        const next = stripActivityTimestamps(entityKey, item, points);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : value;
    }
    if (!isPlainObject(value) || Object.hasOwn(value, '$type')) return value;
    const mKey = activityMemberKey(entityKey, value);
    let cloned: Record<string, unknown> | undefined;
    if (mKey) {
      if (typeof value.lastSpeakTime === 'number' && Number.isSafeInteger(value.lastSpeakTime)) {
        points.push({ entity: entityKey, memberKey: mKey, field: 1, value: value.lastSpeakTime });
        cloned ??= { ...value };
        cloned.lastSpeakTime = { $ts: 1 };
      }
      if (typeof value.lastSentTime === 'number' && Number.isSafeInteger(value.lastSentTime)) {
        points.push({ entity: entityKey, memberKey: mKey, field: 2, value: value.lastSentTime });
        cloned ??= { ...value };
        cloned.lastSentTime = { $ts: 2 };
      }
    }
    return cloned ?? value;
  }

  function memberIdentityFromValue(value: unknown): { uid: string; uin: string } | null {
    if (!isPlainObject(value)) return null;
    const uid = value.uid;
    if (typeof uid !== 'string' || !/^u_[\w-]+$/.test(uid)) return null;
    const uin = scalarId(value.uin);
    return /^[1-9]\d*$/.test(uin) ? { uid, uin } : null;
  }

  function hasActivitySentinel(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(hasActivitySentinel);
    if (!isPlainObject(value)) return false;
    const ls = value.lastSpeakTime;
    const lsent = value.lastSentTime;
    return (isPlainObject(ls) && ls.$ts === 1) || (isPlainObject(lsent) && lsent.$ts === 2);
  }

  // ---------------- Schema V2 creation ----------------

  function createSchemaV2(target: DatabaseInstance) {
    target.exec(`
      PRAGMA auto_vacuum=INCREMENTAL;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      PRAGMA journal_size_limit=8388608;
      PRAGMA wal_autocheckpoint=256;

      CREATE TABLE IF NOT EXISTS storage_meta(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS content_chunks(
        id INTEGER PRIMARY KEY,
        count INTEGER NOT NULL,
        codec INTEGER NOT NULL,
        data BLOB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS content(
        id INTEGER PRIMARY KEY,
        hash BLOB NOT NULL UNIQUE,
        codec INTEGER NOT NULL,
        data BLOB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS aliases(
        alias TEXT PRIMARY KEY,
        entity TEXT NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS versions(
        id INTEGER PRIMARY KEY,
        entity TEXT NOT NULL,
        category TEXT NOT NULL,
        source TEXT NOT NULL,
        scope TEXT NOT NULL,
        completeness TEXT NOT NULL,
        content_id INTEGER NOT NULL REFERENCES content(id),
        first_at REAL NOT NULL,
        last_at REAL NOT NULL,
        effective_id INTEGER REFERENCES content(id)
      );
      CREATE INDEX IF NOT EXISTS history_entity ON versions(entity,first_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS history_stream ON versions(entity,category,source,scope,first_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS history_entity_id ON versions(entity,id);

      CREATE TABLE IF NOT EXISTS member_activity_ts(
        entity TEXT NOT NULL,
        member_key TEXT NOT NULL,
        field INTEGER NOT NULL,
        observed_at REAL NOT NULL,
        value INTEGER NOT NULL,
        PRIMARY KEY(entity,member_key,field,observed_at)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS latest_avatar_url(
        entity TEXT NOT NULL,
        category TEXT NOT NULL,
        source TEXT NOT NULL,
        scope TEXT NOT NULL,
        url TEXT NOT NULL,
        updated_at REAL NOT NULL,
        PRIMARY KEY(entity,category,source,scope)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS avatar_thumbnails(
        hash BLOB PRIMARY KEY,
        codec INTEGER NOT NULL,
        data BLOB NOT NULL,
        bytes INTEGER NOT NULL,
        last_used_at REAL NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS avatar_thumbnails_lru ON avatar_thumbnails(last_used_at ASC);

      CREATE TABLE IF NOT EXISTS projections(
        key TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS migrations(
        path TEXT PRIMARY KEY,
        hash TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS field_progress(
        entity TEXT NOT NULL,
        member_uid TEXT NOT NULL,
        cursor INTEGER NOT NULL,
        PRIMARY KEY(entity,member_uid)
      );
      CREATE TABLE IF NOT EXISTS field_changed(
        entity TEXT NOT NULL,
        member_uid TEXT NOT NULL,
        field TEXT NOT NULL,
        PRIMARY KEY(entity,member_uid,field)
      );
      CREATE TABLE IF NOT EXISTS field_versions(
        entity TEXT NOT NULL,
        member_uid TEXT NOT NULL,
        field TEXT NOT NULL,
        stream TEXT NOT NULL,
        version_id INTEGER NOT NULL,
        first_at REAL NOT NULL,
        last_at REAL NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY(entity,member_uid,field,version_id)
      );
      CREATE INDEX IF NOT EXISTS field_stream ON field_versions(entity,member_uid,field,stream,version_id DESC);
      CREATE INDEX IF NOT EXISTS field_progress_member ON field_progress(member_uid) WHERE member_uid!='';
      CREATE INDEX IF NOT EXISTS field_versions_member ON field_versions(member_uid) WHERE member_uid!='';
      CREATE INDEX IF NOT EXISTS field_changed_member ON field_changed(member_uid) WHERE member_uid!='';

      CREATE TABLE IF NOT EXISTS avatar_content(
        version_id INTEGER PRIMARY KEY,
        hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS avatar_pending(
        version_id INTEGER PRIMARY KEY,
        url TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS avatar_pending_url ON avatar_pending(url);

      CREATE TABLE IF NOT EXISTS field_index_meta(
        key TEXT PRIMARY KEY,
        version INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_member_history_latest(
        entity TEXT NOT NULL,
        uid TEXT NOT NULL,
        uin TEXT NOT NULL,
        version_id INTEGER NOT NULL,
        at REAL NOT NULL,
        content_id INTEGER NOT NULL REFERENCES content(id),
        PRIMARY KEY(entity,uid)
      );
      CREATE INDEX IF NOT EXISTS group_member_history_uin
        ON group_member_history_latest(entity,uin,at DESC,version_id DESC);
      CREATE TABLE IF NOT EXISTS group_member_history_progress(
        entity TEXT PRIMARY KEY,
        version_id INTEGER NOT NULL,
        row_offset INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_roster_snapshot(
        entity TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        data BLOB NOT NULL,
        updated_at REAL NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'local',
        codec INTEGER NOT NULL DEFAULT 2
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS latest_cache(
        entity TEXT NOT NULL,
        category TEXT NOT NULL,
        source TEXT NOT NULL,
        scope TEXT NOT NULL,
        completeness TEXT NOT NULL,
        updated_at REAL NOT NULL,
        codec INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY(entity,category,source,scope)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS latest_cache_updated ON latest_cache(updated_at ASC);

      CREATE TABLE IF NOT EXISTS former_name_index(
        entity TEXT NOT NULL,
        member_uid TEXT NOT NULL,
        kind TEXT NOT NULL,
        value TEXT NOT NULL,
        value_lower TEXT NOT NULL,
        first_at REAL NOT NULL,
        last_at REAL NOT NULL,
        version_id INTEGER NOT NULL,
        PRIMARY KEY(entity,member_uid,kind,value)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS former_name_lower ON former_name_index(value_lower);

      CREATE TABLE IF NOT EXISTS group_membership_progress(
        group_code TEXT PRIMARY KEY,
        last_version_id INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS group_membership_events(
        id INTEGER PRIMARY KEY,
        group_code TEXT NOT NULL,
        uid TEXT NOT NULL,
        uin TEXT NOT NULL,
        event_type TEXT NOT NULL,
        old_role INTEGER,
        new_role INTEGER,
        last_observed_at REAL NOT NULL,
        first_observed_at REAL NOT NULL,
        evidenced_at REAL,
        version_id INTEGER NOT NULL,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS group_membership_events_group
        ON group_membership_events(group_code,first_observed_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS group_membership_events_member
        ON group_membership_events(group_code,uid,first_observed_at DESC,id DESC);

      CREATE TABLE IF NOT EXISTS group_member_last_seen(
        group_code TEXT NOT NULL,
        uid TEXT NOT NULL,
        uin TEXT NOT NULL,
        status TEXT NOT NULL,
        first_seen_at REAL NOT NULL,
        last_in_group_at REAL NOT NULL,
        departed_at REAL,
        join_time INTEGER,
        last_speak_time INTEGER,
        nick TEXT NOT NULL,
        card TEXT NOT NULL,
        role INTEGER NOT NULL,
        PRIMARY KEY(group_code,uid)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS group_member_last_seen_status
        ON group_member_last_seen(group_code,status,last_in_group_at DESC);
      CREATE INDEX IF NOT EXISTS group_member_last_seen_uin
        ON group_member_last_seen(group_code,uin);
    `);
    target.prepare("INSERT OR IGNORE INTO storage_meta VALUES('schema_version','2')").run();
    target.prepare("INSERT OR IGNORE INTO storage_meta VALUES('recording_enabled','1')").run();
    target.prepare("INSERT OR IGNORE INTO storage_meta VALUES('former_name_cursor','0')").run();
    if (
      Number(
        target.prepare("SELECT version FROM field_index_meta WHERE key='format'").get()?.version ??
          0,
      ) !== FIELD_INDEX_FORMAT
    ) {
      target.exec(
        `DELETE FROM field_progress; DELETE FROM field_versions; DELETE FROM field_changed; INSERT OR REPLACE INTO field_index_meta VALUES('format',${FIELD_INDEX_FORMAT});`,
      );
    }
  }

  // ---------------- Storage Engine (V2) wrapper ----------------

  function createEngine(target: DatabaseInstance) {
    const chunkCache = new Map<number, Buffer[]>();
    const arrayIdCache = new Map<number, number[]>();
    const recentRoots = new Map<string, number>();
    const knownLinks = new Map<string, string>();
    const streamKeyframes = new Map<
      string,
      { keyframeId: number; baseIds: number[]; since: number }
    >();

    let openChunk: { id: number; count: number; items: Buffer[]; dirty: boolean } | undefined;

    const stmts = {
      getMeta: target.prepare('SELECT value FROM storage_meta WHERE key=?'),
      setMeta: target.prepare('INSERT OR REPLACE INTO storage_meta VALUES(?,?)'),
      getContentByHash: target.prepare('SELECT id FROM content WHERE hash=?'),
      getContentById: target.prepare('SELECT id,hash,codec,data FROM content WHERE id=?'),
      putContent: target.prepare('INSERT OR IGNORE INTO content(hash,codec,data) VALUES(?,?,?)'),
      getChunk: target.prepare('SELECT id,count,codec,data FROM content_chunks WHERE id=?'),
      getOpenChunk: target.prepare(
        'SELECT id,count,codec,data FROM content_chunks WHERE codec=0 AND count<? ORDER BY id DESC LIMIT 1',
      ),
      insertChunk: target.prepare('INSERT INTO content_chunks(count,codec,data) VALUES(?,?,?)'),
      updateChunk: target.prepare('UPDATE content_chunks SET count=?,codec=?,data=? WHERE id=?'),
      latestVersion: target.prepare(
        "SELECT * FROM versions WHERE entity=? AND category=? AND source=? AND scope=? AND (?='' OR completeness=?) ORDER BY first_at DESC,id DESC LIMIT 1",
      ),
      getLatestCache: target.prepare(
        "SELECT * FROM latest_cache WHERE entity=? AND category=? AND source=? AND scope=? AND (?='' OR completeness=?)",
      ),
      getLatestCacheExact: target.prepare(
        'SELECT * FROM latest_cache WHERE entity=? AND category=? AND source=? AND scope=?',
      ),
      putLatestCache: target.prepare(
        `INSERT INTO latest_cache VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(entity,category,source,scope) DO UPDATE SET
           completeness=excluded.completeness,updated_at=excluded.updated_at,
           codec=excluded.codec,data=excluded.data`,
      ),
      getRosterSnapshot: target.prepare(
        'SELECT hash,data,updated_at,source,codec FROM group_roster_snapshot WHERE entity=?',
      ),
      putRosterSnapshot: target.prepare(
        'INSERT OR REPLACE INTO group_roster_snapshot(entity,hash,data,updated_at,source,codec) VALUES(?,?,?,?,?,?)',
      ),
      getLatestAvatarUrl: target.prepare(
        'SELECT url,updated_at FROM latest_avatar_url WHERE entity=? AND category=? AND source=? AND scope=?',
      ),
      putLatestAvatarUrl: target.prepare(
        `INSERT INTO latest_avatar_url VALUES(?,?,?,?,?,?)
         ON CONFLICT(entity,category,source,scope) DO UPDATE SET
           url=excluded.url,updated_at=excluded.updated_at
         WHERE excluded.updated_at>=latest_avatar_url.updated_at`,
      ),
      putActivityTs: target.prepare('INSERT OR REPLACE INTO member_activity_ts VALUES(?,?,?,?,?)'),
      prevActivityTs: target.prepare(
        'SELECT observed_at,value FROM member_activity_ts WHERE entity=? AND member_key=? AND field=? AND observed_at<=? ORDER BY observed_at DESC LIMIT 1',
      ),
      nextActivityTs: target.prepare(
        'SELECT observed_at,value FROM member_activity_ts WHERE entity=? AND member_key=? AND field=? AND observed_at>? ORDER BY observed_at ASC LIMIT 1',
      ),
      delActivityTs: target.prepare(
        'DELETE FROM member_activity_ts WHERE entity=? AND member_key=? AND field=? AND observed_at=?',
      ),
      entityActivityUpTo: target.prepare(
        'SELECT member_key,field,value FROM member_activity_ts WHERE entity=? AND observed_at<=? ORDER BY member_key,field,observed_at ASC',
      ),
      indexGroupMember: target.prepare(`INSERT INTO group_member_history_latest VALUES(?,?,?,?,?,?)
        ON CONFLICT(entity,uid) DO UPDATE SET uin=excluded.uin,version_id=excluded.version_id,
          at=excluded.at,content_id=excluded.content_id
        WHERE (excluded.at,excluded.version_id)>=(group_member_history_latest.at,group_member_history_latest.version_id)`),
      getThumbnail: target.prepare('SELECT codec,data,bytes FROM avatar_thumbnails WHERE hash=?'),
      touchThumbnail: target.prepare('UPDATE avatar_thumbnails SET last_used_at=? WHERE hash=?'),
      putThumbnail: target.prepare(
        'INSERT OR REPLACE INTO avatar_thumbnails(hash,codec,data,bytes,last_used_at) VALUES(?,?,?,?,?)',
      ),
      totalThumbnailBytes: target.prepare(
        'SELECT COALESCE(SUM(bytes),0) AS total FROM avatar_thumbnails',
      ),
      oldestThumbnails: target.prepare(
        'SELECT hash,bytes FROM avatar_thumbnails ORDER BY last_used_at ASC LIMIT 32',
      ),
      deleteThumbnail: target.prepare('DELETE FROM avatar_thumbnails WHERE hash=?'),
    };

    function encodeChunkItems(items: Buffer[]): Buffer {
      const parts: Buffer[] = [];
      for (const item of items) {
        const lenBytes: number[] = [];
        pushVarint(lenBytes, item.length);
        parts.push(Buffer.from(lenBytes), item);
      }
      return Buffer.concat(parts);
    }
    function decodeChunkItems(buf: Buffer): Buffer[] {
      const items: Buffer[] = [];
      let pos = 0;
      while (pos < buf.length) {
        const [len, start] = readVarint(buf, pos);
        items.push(buf.subarray(start, start + len));
        pos = start + len;
      }
      return items;
    }

    function loadOpenChunk() {
      if (openChunk) return openChunk;
      const row = stmts.getOpenChunk.get(CHUNK_SIZE) as
        | { id: number; count: number; codec: number; data: Uint8Array }
        | undefined;
      if (row) {
        openChunk = {
          id: Number(row.id),
          count: Number(row.count),
          items: decodeChunkItems(Buffer.from(row.data)),
          dirty: false,
        };
        return openChunk;
      }
      const id = Number(stmts.insertChunk.run(0, 0, Buffer.alloc(0)).lastInsertRowid);
      openChunk = { id, count: 0, items: [], dirty: false };
      return openChunk;
    }

    function flushOpenChunk(forceSeal = false) {
      if (!openChunk) return;
      if (!openChunk.dirty && !(forceSeal && openChunk.count >= 8)) return;
      const raw = encodeChunkItems(openChunk.items);
      const shouldSeal = openChunk.count >= CHUNK_SIZE || (forceSeal && openChunk.count >= 8);
      if (shouldSeal) {
        const zipped = zstdCompress(raw);
        if (zipped.length < raw.length) {
          stmts.updateChunk.run(openChunk.count, 2, zipped, openChunk.id);
        } else {
          stmts.updateChunk.run(openChunk.count, 0, raw, openChunk.id);
        }
        chunkCache.delete(openChunk.id);
        openChunk = undefined;
      } else {
        stmts.updateChunk.run(openChunk.count, 0, raw, openChunk.id);
        chunkCache.delete(openChunk.id);
        openChunk.dirty = false;
      }
    }

    function resetVolatileCaches() {
      recentRoots.clear();
      knownLinks.clear();
      chunkCache.clear();
      arrayIdCache.clear();
      streamKeyframes.clear();
      openChunk = undefined;
    }

    function readChunkItems(chunkId: number): Buffer[] {
      if (openChunk && openChunk.id === chunkId) return openChunk.items;
      const cached = chunkCache.get(chunkId);
      if (cached) {
        chunkCache.delete(chunkId);
        chunkCache.set(chunkId, cached);
        return cached;
      }
      const row = stmts.getChunk.get(chunkId) as { codec: number; data: Uint8Array } | undefined;
      if (!row?.data) throw new Error('历史分块内容缺失');
      const bytes = Buffer.from(row.data);
      const raw = Number(row.codec) === 2 ? zstdDecompress(bytes) : bytes;
      const items = decodeChunkItems(raw);
      chunkCache.set(chunkId, items);
      if (chunkCache.size > 32) chunkCache.delete(chunkCache.keys().next().value!);
      return items;
    }

    function storeSmallObjectInChunk(raw: Buffer): Buffer {
      const chunk = loadOpenChunk();
      const slot = chunk.count;
      chunk.items.push(raw);
      chunk.count++;
      chunk.dirty = true;
      chunkCache.delete(chunk.id);
      const pointer = encodeVarintPair(chunk.id, slot);
      if (chunk.count >= CHUNK_SIZE) flushOpenChunk(false);
      return pointer;
    }

    function storeContentJson(text: string): number {
      const hash = hashBufOf(text);
      const existing = stmts.getContentByHash.get(hash) as { id: number } | undefined;
      if (existing) return Number(existing.id);
      const raw = Buffer.from(text);
      if (raw.length <= SMALL_OBJECT_MAX_BYTES) {
        const ptr = storeSmallObjectInChunk(raw);
        const info = stmts.putContent.run(hash, 5, ptr);
        if (info.changes) return Number(info.lastInsertRowid);
        return Number((stmts.getContentByHash.get(hash) as { id: number }).id);
      }
      const zipped = zstdCompress(raw);
      const codec = zipped.length < raw.length ? 2 : 0;
      const info = stmts.putContent.run(hash, codec, codec === 2 ? zipped : raw);
      if (info.changes) return Number(info.lastInsertRowid);
      return Number((stmts.getContentByHash.get(hash) as { id: number }).id);
    }

    function storeArrayRefContent(ids: number[], streamKey?: string): number {
      const canonicalArr = `{"a":[${ids.join(',')}]}`;
      const hash = hashBufOf(canonicalArr);
      const existing = stmts.getContentByHash.get(hash) as { id: number } | undefined;
      if (existing) return Number(existing.id);

      const fullPayload = encodeIdArray(ids);
      let codec = 3;
      let payload = fullPayload;
      let isKeyframe = true;

      if (streamKey && ids.length >= 16) {
        const prevKf = streamKeyframes.get(streamKey);
        if (prevKf && prevKf.since < ROSTER_KEYFRAME_INTERVAL) {
          const deltaPayload = encodeRosterDelta(prevKf.keyframeId, prevKf.baseIds, ids);
          if (deltaPayload.length < fullPayload.length * 0.75) {
            codec = 4;
            payload = deltaPayload;
            isKeyframe = false;
            prevKf.since++;
          }
        }
      }

      const info = stmts.putContent.run(hash, codec, payload);
      const contentId = info.changes
        ? Number(info.lastInsertRowid)
        : Number((stmts.getContentByHash.get(hash) as { id: number }).id);

      if (streamKey && isKeyframe && ids.length >= 16) {
        streamKeyframes.set(streamKey, { keyframeId: contentId, baseIds: ids, since: 0 });
        if (streamKeyframes.size > 128)
          streamKeyframes.delete(streamKeyframes.keys().next().value!);
      }
      return contentId;
    }

    function packNode(value: unknown): unknown {
      if (Array.isArray(value)) {
        const ids = value.map((item) => storeContentJson(canonical(packNode(item))));
        return { ai: ids };
      }
      if (isPlainObject(value)) {
        return {
          o: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, packNode(v)])),
        };
      }
      return { v: value };
    }

    function storePackedElement(value: unknown): number {
      return storeContentJson(canonical(packNode(value)));
    }

    function storePackedValue(value: unknown, arrayStreamKey?: string): number {
      if (Array.isArray(value)) {
        const ids = value.map((item) => storeContentJson(canonical(packNode(item))));
        return storeArrayRefContent(ids, arrayStreamKey);
      }
      return storeContentJson(canonical(packNode(value)));
    }

    function readArrayIdsById(contentId: number): number[] {
      const cached = arrayIdCache.get(contentId);
      if (cached) {
        arrayIdCache.delete(contentId);
        arrayIdCache.set(contentId, cached);
        return cached;
      }
      const row = stmts.getContentById.get(contentId) as
        | { codec: number; data: Uint8Array }
        | undefined;
      if (!row?.data) throw new Error('历史内容缺失');
      const codec = Number(row.codec);
      const bytes = Buffer.from(row.data);
      let ids: number[];
      if (codec === 3) {
        ids = decodeIdArray(bytes);
      } else if (codec === 4) {
        ids = decodeRosterDelta(bytes, readArrayIdsById).ids;
      } else {
        const parsed = parseContentRow(row) as { ai?: number[]; a?: number[] };
        if (Array.isArray(parsed.ai)) ids = parsed.ai;
        else if (Array.isArray(parsed.a)) ids = parsed.a;
        else throw new Error('预期数组引用内容');
      }
      arrayIdCache.set(contentId, ids);
      if (arrayIdCache.size > 64) arrayIdCache.delete(arrayIdCache.keys().next().value!);
      return ids;
    }

    function parseContentRow(row: { codec: number; data: Uint8Array } | undefined): unknown {
      if (!row?.data) throw new Error('历史内容缺失');
      const codec = Number(row.codec);
      const bytes = Buffer.from(row.data);
      if (codec === 0) return JSON.parse(bytes.toString('utf8'));
      if (codec === 1) return JSON.parse(brotliDecompressSync(bytes).toString('utf8'));
      if (codec === 2) return JSON.parse(zstdDecompress(bytes).toString('utf8'));
      if (codec === 3) return { ai: decodeIdArray(bytes) };
      if (codec === 4) return { ai: decodeRosterDelta(bytes, readArrayIdsById).ids };
      if (codec === 5) {
        const [chunkId, slot] = decodeVarintPair(bytes);
        const items = readChunkItems(chunkId);
        const item = items[slot];
        if (!item) throw new Error('历史分块槽位缺失');
        return JSON.parse(item.toString('utf8'));
      }
      throw new Error(`未知历史压缩编码：${codec}`);
    }

    function readContentById(contentId: number): unknown {
      const row = stmts.getContentById.get(contentId) as
        | { codec: number; data: Uint8Array }
        | undefined;
      return parseContentRow(row);
    }

    function unpackNode(node: unknown): unknown {
      const row = node as { ai?: number[]; o?: Record<string, unknown>; v?: unknown };
      if (row.ai) return row.ai.map((id) => unpackNode(readContentById(id)));
      if (row.o)
        return Object.fromEntries(Object.entries(row.o).map(([k, v]) => [k, unpackNode(v)]));
      return row.v;
    }

    function recordActivityPoints(points: ActivityPoint[], at: number): boolean {
      let anyChanged = false;
      for (const p of points) {
        const prev = stmts.prevActivityTs.get(p.entity, p.memberKey, p.field, at) as
          | { observed_at: number; value: number }
          | undefined;
        if (prev && Number(prev.value) === p.value) {
          continue;
        }
        stmts.putActivityTs.run(p.entity, p.memberKey, p.field, at, p.value);
        anyChanged = true;
        const next = stmts.nextActivityTs.get(p.entity, p.memberKey, p.field, at) as
          | { observed_at: number; value: number }
          | undefined;
        if (next && Number(next.value) === p.value) {
          stmts.delActivityTs.run(p.entity, p.memberKey, p.field, Number(next.observed_at));
        }
      }
      return anyChanged;
    }

    function hydrateActivityValue(entityKey: string, value: unknown, at: number): unknown {
      if (!hasActivitySentinel(value)) return value;
      const lookup = new Map<string, number>();
      for (const row of stmts.entityActivityUpTo.all(entityKey, at) as Array<{
        member_key: string;
        field: number;
        value: number;
      }>) {
        lookup.set(`${row.member_key}:${row.field}`, Number(row.value));
      }
      const apply = (item: unknown): unknown => {
        if (Array.isArray(item)) return item.map(apply);
        if (!isPlainObject(item) || Object.hasOwn(item, '$type')) return item;
        const ls = item.lastSpeakTime;
        const lsent = item.lastSentTime;
        const needSpeak = isPlainObject(ls) && ls.$ts === 1;
        const needSent = isPlainObject(lsent) && lsent.$ts === 2;
        if (!needSpeak && !needSent) return item;
        const mKey = activityMemberKey(entityKey, item);
        const clone = { ...item };
        if (needSpeak) clone.lastSpeakTime = mKey ? (lookup.get(`${mKey}:1`) ?? 0) : 0;
        if (needSent) clone.lastSentTime = mKey ? (lookup.get(`${mKey}:2`) ?? 0) : 0;
        return clone;
      };
      return apply(value);
    }

    function compressStandalone(value: unknown): { codec: number; data: Buffer } {
      const raw = Buffer.from(canonical(value));
      if (raw.length > 128) {
        const zipped = zstdCompress(raw);
        if (zipped.length < raw.length) return { codec: 2, data: zipped };
      }
      return { codec: 0, data: raw };
    }
    function decompressStandalone(codec: number, data: Uint8Array): unknown {
      const bytes = Buffer.from(data);
      if (codec === 0) return JSON.parse(bytes.toString('utf8'));
      if (codec === 1) return JSON.parse(brotliDecompressSync(bytes).toString('utf8'));
      if (codec === 2) return JSON.parse(zstdDecompress(bytes).toString('utf8'));
      if (codec === 10) return JSON.parse(inflateRawSync(bytes).toString('utf8'));
      throw new Error(`未知独立缓存编码：${codec}`);
    }

    function entity(key: string): string {
      return String(
        target.prepare('SELECT entity FROM aliases WHERE alias=?').get(key)?.entity ?? key,
      );
    }

    function isRecordingEnabled(): boolean {
      const row = stmts.getMeta.get('recording_enabled') as { value: string } | undefined;
      return row ? row.value !== '0' : true;
    }

    function setRecordingEnabled(enabled: boolean) {
      stmts.setMeta.run('recording_enabled', enabled ? '1' : '0');
    }

    function storeAvatarThumbnail(hashHex: string, bytes: Uint8Array, at: number) {
      if (!MAX_THUMBNAIL_BYTES || !bytes.length || bytes.length > MAX_SINGLE_THUMBNAIL_BYTES)
        return;
      const hashBuf = Buffer.from(hashHex, 'hex');
      const existing = stmts.getThumbnail.get(hashBuf) as { bytes: number } | undefined;
      if (existing) {
        stmts.touchThumbnail.run(at, hashBuf);
        return;
      }
      const raw = Buffer.from(bytes);
      const zipped = raw.length > 128 ? zstdCompress(raw) : raw;
      const codec = zipped.length < raw.length ? 2 : 0;
      const payload = codec === 2 ? zipped : raw;
      stmts.putThumbnail.run(hashBuf, codec, payload, payload.length, at);
      let total = Number((stmts.totalThumbnailBytes.get() as { total: number }).total);
      while (total > MAX_THUMBNAIL_BYTES) {
        const oldest = stmts.oldestThumbnails.all() as Array<{ hash: Uint8Array; bytes: number }>;
        if (!oldest.length) break;
        for (const item of oldest) {
          if (total <= MAX_THUMBNAIL_BYTES) break;
          stmts.deleteThumbnail.run(item.hash);
          total -= Number(item.bytes);
        }
      }
    }

    function trimLatestCache() {
      const count = Number(
        (target.prepare('SELECT COUNT(*) AS n FROM latest_cache').get() as { n: number }).n,
      );
      if (count <= MAX_LATEST_CACHE_ENTRIES) return;
      const excess = count - MAX_LATEST_CACHE_ENTRIES;
      // 优先淘汰最旧的分页缓存，保护完整群名册与核心资料（WITHOUT ROWID 表按主键精准删除）。
      const victims = target
        .prepare(
          `SELECT entity,category,source,scope FROM latest_cache
           ORDER BY CASE WHEN category='members' AND completeness='complete' AND scope='' THEN 2
                         WHEN completeness='page' THEN 0 ELSE 1 END ASC,
                    updated_at ASC
           LIMIT ?`,
        )
        .all(excess) as Array<{
        entity: string;
        category: string;
        source: string;
        scope: string;
      }>;
      const del = target.prepare(
        'DELETE FROM latest_cache WHERE entity=? AND category=? AND source=? AND scope=?',
      );
      for (const v of victims) del.run(v.entity, v.category, v.source, v.scope);
    }

    function trimRosterSnapshots() {
      const count = Number(
        (target.prepare('SELECT COUNT(*) AS n FROM group_roster_snapshot').get() as { n: number })
          .n,
      );
      if (count <= MAX_ROSTER_SNAPSHOTS) return;
      const excess = count - MAX_ROSTER_SNAPSHOTS;
      target
        .prepare(
          'DELETE FROM group_roster_snapshot WHERE entity IN (SELECT entity FROM group_roster_snapshot ORDER BY updated_at ASC LIMIT ?)',
        )
        .run(excess);
    }

    function versionContentId(row: Record<string, unknown>): number {
      return Number(row.effective_id ?? row.content_id);
    }

    function versionValue(row: Record<string, unknown>, hydrateAt?: number): unknown {
      const raw = unpackNode(readContentById(versionContentId(row)));
      return hydrateActivityValue(
        String(row.entity),
        raw,
        hydrateAt ?? Number(row.last_at ?? row.first_at ?? 0),
      );
    }

    function versionWithContent(row: Record<string, unknown>, applyLatestAvatar = false) {
      let value = versionValue(row);
      if (applyLatestAvatar && isPlainObject(value) && typeof value.avatarUrl === 'string') {
        const latestAvatar = stmts.getLatestAvatarUrl.get(
          String(row.entity),
          String(row.category),
          String(row.source),
          String(row.scope),
        ) as { url: string; updated_at: number } | undefined;
        if (latestAvatar && Number(latestAvatar.updated_at) >= Number(row.first_at)) {
          value = { ...value, avatarUrl: latestAvatar.url };
        }
      }
      const hasEffective =
        row.effective_id !== null &&
        row.effective_id !== undefined &&
        Number(row.effective_id) !== Number(row.content_id);
      return {
        id: Number(row.id),
        entity: String(row.entity),
        category: String(row.category),
        source: String(row.source),
        scope: String(row.scope),
        completeness: String(row.completeness),
        first_at: Number(row.first_at),
        last_at: Number(row.last_at),
        value,
        ...(hasEffective
          ? {
              observedValue: hydrateActivityValue(
                String(row.entity),
                unpackNode(readContentById(Number(row.content_id))),
                Number(row.last_at),
              ),
            }
          : {}),
      };
    }

    const rosterSources = ['local', 'online', 'legacy'] as const;

    interface RosterCandidate {
      origin: 'version' | 'latest_cache';
      source: string;
      sourceRank: number;
      at: number;
      hash: string;
      contentId?: number;
      cacheCodec?: number;
      cacheData?: Uint8Array;
    }

    function groupRosterCandidates(key: string): RosterCandidate[] {
      const candidates: RosterCandidate[] = [];
      for (let rank = 0; rank < rosterSources.length; rank++) {
        const source = rosterSources[rank]!;
        const vRow = stmts.latestVersion.get(key, 'members', source, '', 'complete', 'complete') as
          | Record<string, unknown>
          | undefined;
        const cRow = stmts.getLatestCache.get(key, 'members', source, '', 'complete', 'complete') as
          | Record<string, unknown>
          | undefined;
        if (cRow && (!vRow || Number(cRow.updated_at) >= Number(vRow.last_at))) {
          candidates.push({
            origin: 'latest_cache',
            source,
            sourceRank: rank,
            at: Number(cRow.updated_at),
            hash: `lc:${source}:${Number(cRow.updated_at)}:${hashHexOf(Buffer.from(cRow.data as Uint8Array).toString('base64'))}`,
            cacheCodec: Number(cRow.codec),
            cacheData: cRow.data as Uint8Array,
          });
        } else if (vRow) {
          const cid = versionContentId(vRow);
          const contentRow = stmts.getContentById.get(cid) as { hash: Uint8Array } | undefined;
          const hex = contentRow ? Buffer.from(contentRow.hash).toString('hex') : String(cid);
          candidates.push({
            origin: 'version',
            source,
            sourceRank: rank,
            at: Number(vRow.last_at),
            hash: `${hex}:${Number(vRow.last_at)}`,
            contentId: cid,
          });
        }
      }
      return candidates.sort((a, b) => b.at - a.at || a.sourceRank - b.sourceRank);
    }

    function saveRosterSnapshot(
      key: string,
      hash: string,
      list: unknown[],
      at: number,
      source: string,
    ) {
      const raw = Buffer.from(JSON.stringify(list));
      const zipped = zstdCompress(raw);
      const codec = zipped.length < raw.length ? 2 : 0;
      stmts.putRosterSnapshot.run(key, hash, codec === 2 ? zipped : raw, at, source, codec);
      trimRosterSnapshots();
    }

    function saveObservedRoster(
      key: string,
      hash: string,
      list: unknown[],
      at: number,
      source: string,
      forceUpdate = false,
    ) {
      const existing = stmts.getRosterSnapshot.get(key) as
        | { hash: string; updated_at: number }
        | undefined;
      if (!forceUpdate && existing?.hash === hash) return;
      const newest = groupRosterCandidates(key)[0];
      if (!newest || newest.hash === hash || at >= newest.at) {
        saveRosterSnapshot(key, hash, list, at, source);
      }
    }

    function latestGroupRoster(key: string) {
      const cached = stmts.getRosterSnapshot.get(key) as
        | { hash: string; data: Uint8Array; codec: number }
        | undefined;
      for (const candidate of groupRosterCandidates(key)) {
        if (cached && cached.hash === candidate.hash) {
          try {
            const value = decompressStandalone(Number(cached.codec ?? 2), cached.data);
            if (Array.isArray(value)) return decode(value);
          } catch {
            // 快照损坏时从历史版本或 latest_cache 重建。
          }
        }
        let value: unknown;
        let result: unknown;
        try {
          if (candidate.origin === 'latest_cache') {
            value = decompressStandalone(candidate.cacheCodec!, candidate.cacheData!);
          } else {
            const raw = unpackNode(readContentById(candidate.contentId!));
            value = hydrateActivityValue(key, raw, candidate.at);
          }
          result = decode(value);
        } catch {
          continue;
        }
        if (Array.isArray(value)) {
          target.exec('PRAGMA busy_timeout=0');
          try {
            saveRosterSnapshot(key, candidate.hash, value, candidate.at, candidate.source);
          } catch {
            // 写锁竞争时先返回名册，下次补写快照。
          } finally {
            target.exec('PRAGMA busy_timeout=1000');
          }
        }
        return result;
      }
      return null;
    }

    function memberRoleOf(value: Record<string, unknown>): number {
      const perm = Number(value.privilege ?? value.permission ?? 0);
      if (perm === 1 || perm === 2) return perm;
      if (value.adminFlag === 1) return 2;
      return 0;
    }

    const memberCategories = new Set([
      'member',
      'members',
      'listMembersInGroup',
      'listLeftMembersInGroup',
      'listMembersByLevel',
      'getMemberInfo',
      'getMembersByUids',
      'getMembersByUins',
      'getMemberPreview',
    ]);

    function indexLatestMembersDirectly(key: string, value: unknown, at: number) {
      if (!key.startsWith('group:')) return;
      const items = Array.isArray(value)
        ? value
        : isPlainObject(value) && Array.isArray(value.members)
          ? value.members
          : isPlainObject(value)
            ? [value]
            : [];
      for (const item of items) {
        const identity = memberIdentityFromValue(item);
        if (!identity) continue;
        const cid = storePackedValue(item);
        stmts.indexGroupMember.run(key, identity.uid, identity.uin, 0, at, cid);
      }
    }

    /** 场景 1 & 2 修复核心：latestOnly / 关闭历史录制时保留部分合并、完整名册快照和成员反查一致性。 */
    function writeLatestCache(input: Record<string, unknown>) {
      const key = entity(String(input.entity));
      const category = String(input.category);
      const source = String(input.source);
      const scope = String(input.scope ?? '');
      const incomingCompleteness = String(input.completeness ?? 'partial');
      const at = Number(input.at ?? Date.now());
      let nextValue: unknown = input.value;
      let effectiveCompleteness = incomingCompleteness;

      const existingCache = stmts.getLatestCacheExact.get(key, category, source, scope) as
        | { completeness: string; updated_at: number; codec: number; data: Uint8Array }
        | undefined;
      const existingVersion = stmts.latestVersion.get(key, category, source, scope, '', '') as
        | Record<string, unknown>
        | undefined;

      // 场景 1 保护：分页/局部成员结果绝不覆盖同槽位的完整群名册，防止误判离群。
      if (
        category === 'members' &&
        scope === '' &&
        incomingCompleteness !== 'complete' &&
        (existingCache?.completeness === 'complete' || existingVersion?.completeness === 'complete')
      ) {
        if (memberCategories.has(category)) indexLatestMembersDirectly(key, nextValue, at);
        return 0;
      }

      // 找当前最新基线（综合 latest_cache 与已有 versions），用于场景 2 的部分字段无损合并。
      let baselineValue: unknown;
      let baselineAt = -Infinity;
      let baselineCompleteness = '';
      if (
        existingCache &&
        (!existingVersion || Number(existingCache.updated_at) >= Number(existingVersion.last_at))
      ) {
        try {
          baselineValue = decompressStandalone(Number(existingCache.codec), existingCache.data);
          baselineAt = Number(existingCache.updated_at);
          baselineCompleteness = String(existingCache.completeness);
        } catch {
          baselineValue = undefined;
        }
      } else if (existingVersion) {
        try {
          baselineValue = versionValue(existingVersion);
          baselineAt = Number(existingVersion.last_at);
          baselineCompleteness = String(existingVersion.completeness);
        } catch {
          baselineValue = undefined;
        }
      }

      let storedAt = at;
      if (baselineValue !== undefined) {
        if (incomingCompleteness === 'partial') {
          if (at >= baselineAt) {
            nextValue = merge(baselineValue, nextValue);
            storedAt = at;
          } else {
            // 迟到的旧部分更新只补缺字段，绝不覆盖较新值。
            nextValue = merge(nextValue, baselineValue);
            storedAt = baselineAt;
          }
          if (
            baselineCompleteness === 'complete' &&
            isPlainObject(baselineValue) &&
            isPlainObject(nextValue)
          ) {
            effectiveCompleteness = 'complete';
          }
        } else if (at < baselineAt) {
          // 迟到的旧完整快照不覆盖更新的当前状态。
          return 0;
        }
      }

      const { codec, data } = compressStandalone(nextValue);
      stmts.putLatestCache.run(
        key,
        category,
        source,
        scope,
        effectiveCompleteness,
        storedAt,
        codec,
        data,
      );
      trimLatestCache();

      // 完整群名册同步更新 group_roster_snapshot 与成员反查索引，保证 latestGroupRoster/memberGroups/groupMembersByIdentity 一致。
      if (
        category === 'members' &&
        effectiveCompleteness === 'complete' &&
        scope === '' &&
        key.startsWith('group:') &&
        Array.isArray(nextValue)
      ) {
        const rosterHash = `lc:${source}:${storedAt}:${hashHexOf(data.toString('base64'))}`;
        saveObservedRoster(key, rosterHash, nextValue, storedAt, source, true);
      }
      if (memberCategories.has(category)) {
        indexLatestMembersDirectly(key, nextValue, storedAt);
      }
      return 0;
    }

    function rememberLink(uid: string, uin: string) {
      knownLinks.set(uid, uin);
      if (knownLinks.size > 20000) knownLinks.delete(knownLinks.keys().next().value!);
    }

    /** 场景 3 修复核心：UID↔UIN 归并同时迁移 versions、latest_cache、latest_avatar_url 与时序表，保证双向可查且隔离来源。 */
    function link(uid: string, uin: string) {
      if (!/^u_[\w-]+$/.test(uid) || !/^\d+$/.test(uin) || /^0+$/.test(uin)) return;
      if (knownLinks.get(uid) === uin) return;
      const a = entity(`friend:${uid}`);
      const b = entity(`friend:${uin}`);
      if (
        a === b &&
        target.prepare('SELECT entity FROM aliases WHERE alias=?').get(`friend:${uid}`)?.entity ===
          a &&
        target.prepare('SELECT entity FROM aliases WHERE alias=?').get(`friend:${uin}`)?.entity ===
          a
      ) {
        rememberLink(uid, uin);
        return;
      }
      if (a !== b) {
        target.prepare('DELETE FROM field_progress WHERE entity IN (?,?)').run(a, b);
        target.prepare('DELETE FROM field_versions WHERE entity IN (?,?)').run(a, b);
        target.prepare('DELETE FROM field_changed WHERE entity IN (?,?)').run(a, b);
        target.prepare("DELETE FROM field_progress WHERE member_uid=? AND member_uid!=''").run(uid);
        target.prepare("DELETE FROM field_versions WHERE member_uid=? AND member_uid!=''").run(uid);
        target.prepare("DELETE FROM field_changed WHERE member_uid=? AND member_uid!=''").run(uid);
        target.prepare('UPDATE versions SET entity=? WHERE entity=?').run(a, b);
        target.prepare('UPDATE aliases SET entity=? WHERE entity=?').run(a, b);

        // 合并 latest_cache（按 category, source, scope 严格隔离，冲突时按时间与完整性无损合并）
        const bCacheRows = target
          .prepare('SELECT * FROM latest_cache WHERE entity=?')
          .all(b) as Array<{
          category: string;
          source: string;
          scope: string;
          completeness: string;
          updated_at: number;
          codec: number;
          data: Uint8Array;
        }>;
        for (const row of bCacheRows) {
          const existingA = stmts.getLatestCacheExact.get(a, row.category, row.source, row.scope) as
            | { completeness: string; updated_at: number; codec: number; data: Uint8Array }
            | undefined;
          if (!existingA) {
            stmts.putLatestCache.run(
              a,
              row.category,
              row.source,
              row.scope,
              row.completeness,
              Number(row.updated_at),
              Number(row.codec),
              Buffer.from(row.data),
            );
          } else {
            const aTime = Number(existingA.updated_at);
            const bTime = Number(row.updated_at);
            const [older, newer] = aTime <= bTime ? [existingA, row] : [row, existingA];
            let mergedValue: unknown;
            let mergedCompleteness = String(newer.completeness);
            const olderVal = decompressStandalone(Number(older.codec), older.data);
            const newerVal = decompressStandalone(Number(newer.codec), newer.data);
            if (newer.completeness === 'partial') {
              mergedValue = merge(olderVal, newerVal);
              if (older.completeness === 'complete' && isPlainObject(mergedValue)) {
                mergedCompleteness = 'complete';
              }
            } else {
              mergedValue = newerVal;
            }
            const packed = compressStandalone(mergedValue);
            stmts.putLatestCache.run(
              a,
              row.category,
              row.source,
              row.scope,
              mergedCompleteness,
              Math.max(aTime, bTime),
              packed.codec,
              packed.data,
            );
          }
        }
        target.prepare('DELETE FROM latest_cache WHERE entity=?').run(b);

        // 迁移 latest_avatar_url
        for (const row of target
          .prepare('SELECT * FROM latest_avatar_url WHERE entity=?')
          .all(b) as Array<{
          category: string;
          source: string;
          scope: string;
          url: string;
          updated_at: number;
        }>) {
          stmts.putLatestAvatarUrl.run(
            a,
            row.category,
            row.source,
            row.scope,
            row.url,
            Number(row.updated_at),
          );
        }
        target.prepare('DELETE FROM latest_avatar_url WHERE entity=?').run(b);

        // 迁移 member_activity_ts
        for (const row of target
          .prepare(
            'SELECT member_key,field,observed_at,value FROM member_activity_ts WHERE entity=?',
          )
          .all(b) as Array<{
          member_key: string;
          field: number;
          observed_at: number;
          value: number;
        }>) {
          stmts.putActivityTs.run(
            a,
            row.member_key,
            Number(row.field),
            Number(row.observed_at),
            Number(row.value),
          );
        }
        target.prepare('DELETE FROM member_activity_ts WHERE entity=?').run(b);

        // 迁移 former_name_index
        for (const row of target
          .prepare('SELECT * FROM former_name_index WHERE entity=?')
          .all(b) as Array<{
          member_uid: string;
          kind: string;
          value: string;
          value_lower: string;
          first_at: number;
          last_at: number;
          version_id: number;
        }>) {
          target
            .prepare(
              `INSERT INTO former_name_index VALUES(?,?,?,?,?,?,?,?)
               ON CONFLICT(entity,member_uid,kind,value) DO UPDATE SET
                 first_at=MIN(former_name_index.first_at,excluded.first_at),
                 last_at=MAX(former_name_index.last_at,excluded.last_at)`,
            )
            .run(
              a,
              row.member_uid,
              row.kind,
              row.value,
              row.value_lower,
              Number(row.first_at),
              Number(row.last_at),
              Number(row.version_id),
            );
        }
        target.prepare('DELETE FROM former_name_index WHERE entity=?').run(b);
      }
      target.prepare('INSERT OR REPLACE INTO aliases VALUES(?,?)').run(`friend:${uin}`, a);
      target.prepare('INSERT OR REPLACE INTO aliases VALUES(?,?)').run(`friend:${uid}`, a);
      rememberLink(uid, uin);
    }

    function observe(input: Record<string, unknown>): number {
      // 关闭历史记录或明确 latestOnly 时，走最新态通道：不追加 versions，但保持最新态/群名册/反查完整。
      if (input.latestOnly || !isRecordingEnabled()) return writeLatestCache(input);

      const key = entity(String(input.entity));
      const category = String(input.category);
      const source = String(input.source);
      const scope = String(input.scope ?? '');
      const completeness = String(input.completeness ?? 'partial');
      const at = Number(input.at ?? Date.now());
      const avatarHash =
        typeof input.avatarContentHash === 'string' ? input.avatarContentHash : null;
      const thumbBytes =
        input.avatarThumbnailBytes instanceof Uint8Array
          ? input.avatarThumbnailBytes
          : Array.isArray(input.avatarThumbnailBytes)
            ? Uint8Array.from(input.avatarThumbnailBytes as number[])
            : undefined;
      if (avatarHash && thumbBytes?.length) {
        storeAvatarThumbnail(avatarHash, thumbBytes, at);
      }

      // 高频发言时间戳拆入稀疏时序表
      const activityPoints: ActivityPoint[] = [];
      const strippedValue = stripActivityTimestamps(key, input.value, activityPoints);
      const activityChanged = activityPoints.length
        ? recordActivityPoints(activityPoints, at)
        : false;

      const isCompleteRoster =
        category === 'members' &&
        completeness === 'complete' &&
        scope === '' &&
        key.startsWith('group:') &&
        (source === 'local' || source === 'online') &&
        Array.isArray(input.value);
      const arrayStreamKey =
        category === 'members' && Array.isArray(strippedValue)
          ? `${key}\0${category}\0${source}\0${scope}`
          : undefined;

      const prev = target
        .prepare(
          'SELECT id,entity,category,source,scope,completeness,content_id,effective_id,first_at,last_at FROM versions WHERE entity=? AND category=? AND source=? AND scope=? AND first_at<=? ORDER BY first_at DESC,id DESC LIMIT 1',
        )
        .get(key, category, source, scope, at) as Record<string, unknown> | undefined;

      const previousAvatarHash = prev
        ? ((target
            .prepare('SELECT hash FROM avatar_content WHERE version_id=?')
            .get(Number(prev.id))?.hash as string | undefined) ?? null)
        : null;

      // 在写入 content 之前先判定是否为纯 avatarUrl 查询参数（b/ek/s）轮转，避免泄漏孤立 content 行与分块槽位。
      const rawAvatarUrl = extractRawAvatarUrl(strippedValue);
      if (
        prev &&
        rawAvatarUrl &&
        prev.completeness === completeness &&
        at >= Number(prev.first_at) &&
        (!avatarHash || avatarHash === previousAvatarHash)
      ) {
        try {
          const prevRaw = unpackNode(readContentById(Number(prev.content_id)));
          const prevAvatarUrl = extractRawAvatarUrl(prevRaw);
          if (
            prevAvatarUrl &&
            prevAvatarUrl !== rawAvatarUrl &&
            (normalizeAvatarUrlForCompare(rawAvatarUrl) !== rawAvatarUrl ||
              normalizeAvatarUrlForCompare(prevAvatarUrl) !== prevAvatarUrl) &&
            canonical(withNormalizedAvatarUrl(prevRaw)) ===
              canonical(withNormalizedAvatarUrl(strippedValue))
          ) {
            target
              .prepare('UPDATE versions SET last_at=MAX(last_at,?) WHERE id=?')
              .run(at, Number(prev.id));
            stmts.putLatestAvatarUrl.run(key, category, source, scope, rawAvatarUrl, at);
            return Number(prev.id);
          }
        } catch {
          // 读取旧内容异常时回退常规写入
        }
      }

      const rawCanon = canonical(strippedValue);
      const rootCacheKey = arrayStreamKey ? `${arrayStreamKey}\0${rawCanon}` : rawCanon;
      let contentId = recentRoots.get(rootCacheKey);
      if (contentId === undefined) {
        contentId = storePackedValue(strippedValue, arrayStreamKey);
        recentRoots.set(rootCacheKey, contentId);
        if (recentRoots.size > 256) recentRoots.delete(recentRoots.keys().next().value!);
      }

      if (source === 'legacy') {
        const imported = target
          .prepare(
            'SELECT id FROM versions WHERE entity=? AND category=? AND source=? AND scope=? AND content_id=? AND first_at=?',
          )
          .get(key, category, source, scope, contentId, at) as { id: number } | undefined;
        if (imported) return Number(imported.id);
      }

      if (
        prev &&
        Number(prev.content_id) === contentId &&
        prev.completeness === completeness &&
        at >= Number(prev.first_at) &&
        (!avatarHash || avatarHash === previousAvatarHash)
      ) {
        target
          .prepare('UPDATE versions SET last_at=MAX(last_at,?) WHERE id=?')
          .run(at, Number(prev.id));
        if (isCompleteRoster) {
          const cid = versionContentId(prev);
          const hex = Buffer.from(
            (stmts.getContentById.get(cid) as { hash: Uint8Array }).hash,
          ).toString('hex');
          saveObservedRoster(
            key,
            `${hex}:${Math.max(at, Number(prev.last_at))}`,
            input.value as unknown[],
            at,
            source,
            activityChanged,
          );
        }
        return Number(prev.id);
      }

      let effectiveId: number | null = null;
      if (completeness === 'partial' && prev) {
        const merged = merge(unpackNode(readContentById(versionContentId(prev))), strippedValue);
        const mergedId = storePackedValue(merged, arrayStreamKey);
        if (mergedId !== contentId) effectiveId = mergedId;
      }

      const id = Number(
        target
          .prepare(
            'INSERT INTO versions(entity,category,source,scope,completeness,content_id,first_at,last_at,effective_id) VALUES(?,?,?,?,?,?,?,?,?)',
          )
          .run(key, category, source, scope, completeness, contentId, at, at, effectiveId)
          .lastInsertRowid,
      );
      if (avatarHash) target.prepare('INSERT INTO avatar_content VALUES(?,?)').run(id, avatarHash);
      if (rawAvatarUrl) {
        stmts.putLatestAvatarUrl.run(key, category, source, scope, rawAvatarUrl, at);
      }

      // 失败重试可能补入较早观察；按时间重建后继投影，不改变各次原始回包。
      let currentEffectiveId = effectiveId ?? contentId;
      let cursorAt = at;
      let cursorId = id;
      successors: while (true) {
        const followingRows = target
          .prepare(
            'SELECT id,content_id,effective_id,completeness,first_at FROM versions WHERE entity=? AND category=? AND source=? AND scope=? AND (first_at>? OR (first_at=? AND id>?)) ORDER BY first_at,id LIMIT 128',
          )
          .all(key, category, source, scope, cursorAt, cursorAt, cursorId) as Array<{
          id: number;
          content_id: number;
          effective_id: number | null;
          completeness: string;
          first_at: number;
        }>;
        for (const following of followingRows) {
          if (following.completeness !== 'partial') break successors;
          const mergedId = storePackedValue(
            merge(
              unpackNode(readContentById(currentEffectiveId)),
              unpackNode(readContentById(Number(following.content_id))),
            ),
          );
          const nextEffectiveId = mergedId === Number(following.content_id) ? null : mergedId;
          const prevFollowingEffective =
            following.effective_id === null ? null : Number(following.effective_id);
          if (prevFollowingEffective === nextEffectiveId) break successors;
          target
            .prepare('UPDATE versions SET effective_id=? WHERE id=?')
            .run(nextEffectiveId, Number(following.id));
          currentEffectiveId = mergedId;
          cursorAt = Number(following.first_at);
          cursorId = Number(following.id);
        }
        if (followingRows.length < 128) break;
      }

      if (isCompleteRoster) {
        const cid = effectiveId ?? contentId;
        const hex = Buffer.from(
          (stmts.getContentById.get(cid) as { hash: Uint8Array }).hash,
        ).toString('hex');
        saveObservedRoster(key, `${hex}:${at}`, input.value as unknown[], at, source, true);
      }
      return id;
    }

    function version(id: number, key: string) {
      const row = target
        .prepare('SELECT * FROM versions WHERE id=? AND entity=?')
        .get(id, entity(key)) as Record<string, unknown> | undefined;
      if (!row) throw new Error('历史版本不存在或不属于该对象');
      return versionWithContent(row);
    }

    // ---------------- Group member identity indexing ----------------

    const memberIndexCacheLimit = 8_192;
    let memberIndexCache:
      | {
          entity: string;
          through: number;
          identities: Map<number, { uid: string; uin: string } | null>;
          root?: { contentId: number; ids: number[] | null; single: unknown };
        }
      | undefined;

    function memberIdentityFromPacked(packed: unknown): { uid: string; uin: string } | null {
      const p = packed as { o?: Record<string, unknown> };
      const uid = p?.o?.uid ? unpackNode(p.o.uid) : undefined;
      if (typeof uid !== 'string' || !/^u_[\w-]+$/.test(uid)) return null;
      const number = p.o?.uin ? unpackNode(p.o.uin) : undefined;
      const uin = scalarId(number);
      return /^[1-9]\d*$/.test(uin) ? { uid, uin } : null;
    }

    function indexGroupMemberPage(key: string, through: number): boolean {
      if (memberIndexCache?.entity !== key || memberIndexCache.through !== through) {
        memberIndexCache = { entity: key, through, identities: new Map() };
      }
      const cache = memberIndexCache;
      const cursor = target
        .prepare('SELECT * FROM group_member_history_progress WHERE entity=?')
        .get(key) as { version_id: number; row_offset: number } | undefined;
      const versionId = Number(cursor?.version_id ?? 0);
      const offset = Number(cursor?.row_offset ?? 0);
      const versions = target
        .prepare(
          'SELECT id,category,first_at,content_id FROM versions WHERE entity=? AND id>=? AND id<=? ORDER BY id LIMIT 17',
        )
        .all(key, versionId + (offset ? 0 : 1), through) as Array<{
        id: number;
        category: string;
        first_at: number;
        content_id: number;
      }>;
      let indexed = 0;
      let lastId = versionId;
      let nextOffset = 0;
      const started = performance.now();
      for (const row of versions.slice(0, 16)) {
        const id = Number(row.id);
        const firstOffset = id === versionId ? offset : 0;
        if (memberCategories.has(String(row.category))) {
          const cid = Number(row.content_id);
          let itemIds: number[] | null = null;
          let singlePacked: unknown;
          if (cache.root?.contentId === cid) {
            itemIds = cache.root.ids;
            singlePacked = cache.root.single;
          } else {
            const cRow = stmts.getContentById.get(cid) as
              | { codec: number; data: Uint8Array }
              | undefined;
            if (cRow && (Number(cRow.codec) === 3 || Number(cRow.codec) === 4)) {
              itemIds = readArrayIdsById(cid);
            } else {
              const parsed = parseContentRow(cRow) as {
                ai?: number[];
                o?: Record<string, unknown>;
              };
              if (parsed.ai) itemIds = parsed.ai;
              else if (parsed.o) singlePacked = parsed;
            }
            cache.root =
              !itemIds || itemIds.length <= memberIndexCacheLimit
                ? { contentId: cid, ids: itemIds, single: singlePacked }
                : undefined;
          }
          const idsToWalk = itemIds ?? (singlePacked ? [cid] : []);
          for (let index = firstOffset; index < idsToWalk.length; index++) {
            if (index > firstOffset && (indexed >= 256 || performance.now() - started >= 8)) {
              nextOffset = index;
              break;
            }
            const memberContentId = idsToWalk[index]!;
            let member = cache.identities.get(memberContentId);
            if (member === undefined) {
              member = memberIdentityFromPacked(
                itemIds ? readContentById(memberContentId) : singlePacked,
              );
              cache.identities.set(memberContentId, member);
              if (cache.identities.size > memberIndexCacheLimit)
                cache.identities.delete(cache.identities.keys().next().value!);
            }
            indexed++;
            if (member) {
              stmts.indexGroupMember.run(
                key,
                member.uid,
                member.uin,
                id,
                Number(row.first_at),
                memberContentId,
              );
            }
          }
        }
        if (nextOffset) {
          lastId = id;
          break;
        }
        lastId = id;
        if (indexed >= 256 || performance.now() - started >= 8) break;
      }
      if (lastId !== versionId || nextOffset !== offset) {
        target
          .prepare('INSERT OR REPLACE INTO group_member_history_progress VALUES(?,?,?)')
          .run(key, lastId, nextOffset);
      }
      const more = nextOffset > 0 || versions.some((row) => Number(row.id) > lastId);
      if (!more) memberIndexCache = undefined;
      return more;
    }

    // ---------------- Former names / cards search index ----------------

    function syncFormerNameIndex(limitVersions = 200) {
      const cursor = Number(
        (stmts.getMeta.get('former_name_cursor') as { value: string } | undefined)?.value ?? 0,
      );
      const rows = target
        .prepare(
          'SELECT id,entity,category,content_id,first_at,last_at FROM versions WHERE id>? ORDER BY id ASC LIMIT ?',
        )
        .all(cursor, limitVersions) as Array<{
        id: number;
        entity: string;
        category: string;
        content_id: number;
        first_at: number;
        last_at: number;
      }>;
      if (!rows.length) return false;
      const upsert = target.prepare(
        `INSERT INTO former_name_index VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(entity,member_uid,kind,value) DO UPDATE SET
           first_at=MIN(former_name_index.first_at,excluded.first_at),
           last_at=MAX(former_name_index.last_at,excluded.last_at),
           version_id=MAX(former_name_index.version_id,excluded.version_id)`,
      );
      const recordName = (
        entityKey: string,
        memberUid: string,
        kind: string,
        raw: unknown,
        firstAt: number,
        lastAt: number,
        versionId: number,
      ) => {
        if (typeof raw !== 'string') return;
        const val = raw.trim();
        if (!val) return;
        upsert.run(entityKey, memberUid, kind, val, val.toLowerCase(), firstAt, lastAt, versionId);
      };
      for (const row of rows) {
        const cat = String(row.category);
        const entityKey = String(row.entity);
        const firstAt = Number(row.first_at);
        const lastAt = Number(row.last_at);
        const vid = Number(row.id);
        let val: unknown;
        try {
          val = unpackNode(readContentById(Number(row.content_id)));
        } catch {
          continue;
        }
        if (entityKey.startsWith('group:') && memberCategories.has(cat)) {
          const list = Array.isArray(val)
            ? val
            : isPlainObject(val) && Array.isArray(val.members)
              ? val.members
              : isPlainObject(val)
                ? [val]
                : [];
          for (const item of list) {
            if (!isPlainObject(item)) continue;
            const uid = typeof item.uid === 'string' && /^u_[\w-]+$/.test(item.uid) ? item.uid : '';
            if (!uid) continue;
            recordName(entityKey, uid, 'card', item.card, firstAt, lastAt, vid);
            recordName(entityKey, uid, 'nick', item.nick ?? item.nickname, firstAt, lastAt, vid);
            recordName(
              entityKey,
              uid,
              'customTitle',
              item.customTitle ?? item.specialTitle,
              firstAt,
              lastAt,
              vid,
            );
          }
        } else if (entityKey.startsWith('group:') && isPlainObject(val)) {
          recordName(entityKey, '', 'groupName', val.groupName ?? val.name, firstAt, lastAt, vid);
          recordName(entityKey, '', 'remark', val.remark, firstAt, lastAt, vid);
        } else if (entityKey.startsWith('friend:') && isPlainObject(val)) {
          recordName(entityKey, '', 'nick', val.nick ?? val.nickname, firstAt, lastAt, vid);
          recordName(entityKey, '', 'remark', val.remark, firstAt, lastAt, vid);
        } else if (
          entityKey.startsWith('friend:') &&
          cat === 'listUserGroups' &&
          Array.isArray(val)
        ) {
          for (const item of val) {
            if (!isPlainObject(item)) continue;
            const gc = scalarId(item.groupCode);
            const uid = typeof item.uid === 'string' ? item.uid : '';
            if (/^[1-9]\d*$/.test(gc) && /^u_[\w-]+$/.test(uid)) {
              recordName(`group:${gc}`, uid, 'card', item.card, firstAt, lastAt, vid);
            }
          }
        }
      }
      stmts.setMeta.run('former_name_cursor', String(rows.at(-1)!.id));
      return rows.length === limitVersions;
    }

    // ---------------- Group membership / departed / admin changes index ----------------

    function syncGroupMembershipIndex(groupCode: string) {
      const entityKey = `group:${groupCode}`;
      const progress = target
        .prepare('SELECT last_version_id FROM group_membership_progress WHERE group_code=?')
        .get(groupCode) as { last_version_id: number } | undefined;
      const lastVid = Number(progress?.last_version_id ?? 0);

      // 仅基于 completeness='complete' 的完整名册推断进退群和管理变动；分页绝不误判退群！
      const rosters = target
        .prepare(
          `SELECT id,source,content_id,effective_id,first_at,last_at FROM versions
           WHERE entity=? AND category='members' AND completeness='complete' AND scope='' AND id>?
           ORDER BY first_at ASC,id ASC`,
        )
        .all(entityKey, lastVid) as Array<{
        id: number;
        source: string;
        content_id: number;
        effective_id: number | null;
        first_at: number;
        last_at: number;
      }>;

      const upsertLastSeen = target.prepare(
        `INSERT INTO group_member_last_seen VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(group_code,uid) DO UPDATE SET
           uin=CASE WHEN excluded.uin!='' THEN excluded.uin ELSE group_member_last_seen.uin END,
           status=excluded.status,
           first_seen_at=MIN(group_member_last_seen.first_seen_at,excluded.first_seen_at),
           last_in_group_at=MAX(group_member_last_seen.last_in_group_at,excluded.last_in_group_at),
           departed_at=excluded.departed_at,
           join_time=COALESCE(excluded.join_time,group_member_last_seen.join_time),
           last_speak_time=COALESCE(excluded.last_speak_time,group_member_last_seen.last_speak_time),
           nick=CASE WHEN excluded.nick!='' THEN excluded.nick ELSE group_member_last_seen.nick END,
           card=excluded.card,
           role=excluded.role`,
      );
      const insertEvent = target.prepare(
        `INSERT INTO group_membership_events(
          group_code,uid,uin,event_type,old_role,new_role,last_observed_at,first_observed_at,evidenced_at,version_id,detail
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      );

      // 还原上一个完整名册状态作为基线
      let prevState: Map<
        string,
        {
          uin: string;
          nick: string;
          card: string;
          role: number;
          lastInGroupAt: number;
          joinTime: number | null;
          lastSpeakTime: number | null;
        }
      > | null = null;
      let prevRosterLastAt = 0;

      if (lastVid > 0) {
        const existing = target
          .prepare(
            "SELECT uid,uin,nick,card,role,last_in_group_at,join_time,last_speak_time FROM group_member_last_seen WHERE group_code=? AND status='present'",
          )
          .all(groupCode) as Array<{
          uid: string;
          uin: string;
          nick: string;
          card: string;
          role: number;
          last_in_group_at: number;
          join_time: number | null;
          last_speak_time: number | null;
        }>;
        prevState = new Map();
        for (const r of existing) {
          prevState.set(r.uid, {
            uin: r.uin,
            nick: r.nick,
            card: r.card,
            role: Number(r.role),
            lastInGroupAt: Number(r.last_in_group_at),
            joinTime: r.join_time === null ? null : Number(r.join_time),
            lastSpeakTime: r.last_speak_time === null ? null : Number(r.last_speak_time),
          });
          if (Number(r.last_in_group_at) > prevRosterLastAt) {
            prevRosterLastAt = Number(r.last_in_group_at);
          }
        }
      }

      let maxProcessedId = lastVid;
      for (const roster of rosters) {
        const vid = Number(roster.id);
        const firstAt = Number(roster.first_at);
        const lastAt = Number(roster.last_at);
        let list: unknown;
        try {
          const cid = Number(roster.effective_id ?? roster.content_id);
          list = hydrateActivityValue(entityKey, unpackNode(readContentById(cid)), lastAt);
        } catch {
          continue;
        }
        if (!Array.isArray(list)) continue;
        const currState = new Map<
          string,
          {
            uin: string;
            nick: string;
            card: string;
            role: number;
            joinTime: number | null;
            lastSpeakTime: number | null;
          }
        >();
        for (const item of list) {
          if (!isPlainObject(item)) continue;
          const uid = typeof item.uid === 'string' && /^u_[\w-]+$/.test(item.uid) ? item.uid : '';
          if (!uid) continue;
          const uin = scalarId(item.uin);
          const nick = String(item.nick ?? item.nickname ?? '');
          const card = String(item.card ?? '');
          const role = memberRoleOf(item);
          const jt =
            typeof item.joinTime === 'number' && Number.isFinite(item.joinTime) && item.joinTime > 1
              ? item.joinTime
              : null;
          const lst =
            typeof item.lastSpeakTime === 'number' &&
            Number.isFinite(item.lastSpeakTime) &&
            item.lastSpeakTime > 0
              ? item.lastSpeakTime
              : typeof item.lastSentTime === 'number' &&
                  Number.isFinite(item.lastSentTime) &&
                  item.lastSentTime > 0
                ? item.lastSentTime
                : null;
          currState.set(uid, { uin, nick, card, role, joinTime: jt, lastSpeakTime: lst });
          upsertLastSeen.run(
            groupCode,
            uid,
            uin,
            'present',
            firstAt,
            lastAt,
            null,
            jt,
            lst,
            nick,
            card,
            role,
          );
        }

        if (prevState !== null) {
          // 对比上一份完整名册：进群、离群、管理变动
          for (const [uid, curr] of currState) {
            const before = prevState.get(uid);
            if (!before) {
              const evidencedAt = curr.joinTime ? curr.joinTime * 1000 : null;
              insertEvent.run(
                groupCode,
                uid,
                curr.uin,
                'join',
                null,
                curr.role,
                prevRosterLastAt || firstAt,
                firstAt,
                evidencedAt,
                vid,
                curr.card || curr.nick || null,
              );
            } else if (before.role !== curr.role) {
              const eventType =
                curr.role === 1 || before.role === 1
                  ? 'owner_change'
                  : curr.role === 2
                    ? 'admin_grant'
                    : 'admin_revoke';
              insertEvent.run(
                groupCode,
                uid,
                curr.uin || before.uin,
                eventType,
                before.role,
                curr.role,
                before.lastInGroupAt,
                firstAt,
                null,
                vid,
                curr.card || curr.nick || null,
              );
            }
          }
          for (const [uid, before] of prevState) {
            if (!currState.has(uid)) {
              target
                .prepare(
                  "UPDATE group_member_last_seen SET status='left', departed_at=? WHERE group_code=? AND uid=?",
                )
                .run(firstAt, groupCode, uid);
              insertEvent.run(
                groupCode,
                uid,
                before.uin,
                'leave',
                before.role,
                null,
                before.lastInGroupAt,
                firstAt,
                null,
                vid,
                before.card || before.nick || null,
              );
            }
          }
        }

        prevState = new Map(
          [...currState.entries()].map(([uid, info]) => [uid, { ...info, lastInGroupAt: lastAt }]),
        );
        prevRosterLastAt = lastAt;
        if (vid > maxProcessedId) maxProcessedId = vid;
      }

      // 补充 listLeftMembersInGroup 记录（仅写入尚未在场或已知退群成员，不覆盖当前在群成员状态）
      const leftRows = target
        .prepare(
          `SELECT id,content_id,first_at,last_at FROM versions
           WHERE entity=? AND category='listLeftMembersInGroup' AND id>?
           ORDER BY first_at ASC,id ASC`,
        )
        .all(entityKey, lastVid) as Array<{
        id: number;
        content_id: number;
        first_at: number;
        last_at: number;
      }>;
      for (const row of leftRows) {
        let list: unknown;
        try {
          list = hydrateActivityValue(
            entityKey,
            unpackNode(readContentById(Number(row.content_id))),
            Number(row.last_at),
          );
        } catch {
          continue;
        }
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (!isPlainObject(item)) continue;
          const uid = typeof item.uid === 'string' && /^u_[\w-]+$/.test(item.uid) ? item.uid : '';
          if (!uid) continue;
          const existing = target
            .prepare('SELECT status FROM group_member_last_seen WHERE group_code=? AND uid=?')
            .get(groupCode, uid) as { status: string } | undefined;
          if (existing?.status === 'present') continue;
          const uin = scalarId(item.uin);
          const jt = typeof item.joinTime === 'number' && item.joinTime > 1 ? item.joinTime : null;
          const lst =
            typeof item.lastSpeakTime === 'number' && item.lastSpeakTime > 0
              ? item.lastSpeakTime
              : null;
          upsertLastSeen.run(
            groupCode,
            uid,
            uin,
            'left',
            Number(row.first_at),
            Number(row.last_at),
            Number(row.first_at),
            jt,
            lst,
            String(item.nick ?? item.nickname ?? ''),
            String(item.card ?? ''),
            memberRoleOf(item),
          );
        }
        if (Number(row.id) > maxProcessedId) maxProcessedId = Number(row.id);
      }

      if (maxProcessedId > lastVid) {
        target
          .prepare('INSERT OR REPLACE INTO group_membership_progress VALUES(?,?)')
          .run(groupCode, maxProcessedId);
      }
    }

    function hasCompleteRosterForGroup(groupCode: string): boolean {
      const entityKey = `group:${groupCode}`;
      return Boolean(
        target
          .prepare(
            "SELECT 1 FROM versions WHERE entity=? AND category='members' AND completeness='complete' AND scope='' LIMIT 1",
          )
          .get(entityKey) ||
          target
            .prepare(
              "SELECT 1 FROM latest_cache WHERE entity=? AND category='members' AND completeness='complete' AND scope='' LIMIT 1",
            )
            .get(entityKey),
      );
    }

    // ---------------- Dispatch handler ----------------

    function dispatch(method: string, input: Record<string, unknown>): unknown {
      if (method === 'getRecordingEnabled') return isRecordingEnabled();
      if (method === 'setRecordingEnabled') {
        setRecordingEnabled(Boolean(input.enabled));
        return isRecordingEnabled();
      }
      if (method === 'avatarThumbnail') {
        const hashHex = String(input.hash ?? '');
        if (!/^[0-9a-f]{64}$/i.test(hashHex)) return null;
        const hashBuf = Buffer.from(hashHex, 'hex');
        const row = stmts.getThumbnail.get(hashBuf) as
          | { codec: number; data: Uint8Array }
          | undefined;
        if (!row) return null;
        stmts.touchThumbnail.run(Date.now(), hashBuf);
        const bytes = Buffer.from(row.data);
        return Number(row.codec) === 2 ? zstdDecompress(bytes) : bytes;
      }
      if (method === 'avatarThumbnailStats') {
        const count = Number(
          (target.prepare('SELECT COUNT(*) AS n FROM avatar_thumbnails').get() as { n: number }).n,
        );
        const bytes = Number((stmts.totalThumbnailBytes.get() as { total: number }).total);
        return { count, bytes, limitBytes: MAX_THUMBNAIL_BYTES };
      }
      if (method === 'groupMemberIndexTarget') {
        const key = String(input.entity);
        const latest = Number(
          target.prepare('SELECT MAX(id) AS id FROM versions WHERE entity=?').get(key)?.id ?? 0,
        );
        const cursor = target
          .prepare('SELECT version_id,row_offset FROM group_member_history_progress WHERE entity=?')
          .get(key) as { version_id: number; row_offset: number } | undefined;
        return latest > Number(cursor?.version_id ?? 0) || Number(cursor?.row_offset ?? 0) > 0
          ? latest
          : 0;
      }
      if (method === 'indexGroupMembers')
        return indexGroupMemberPage(String(input.entity), Number(input.through));
      if (method === 'groupMembersByIdentity') {
        const key = String(input.entity);
        const query = input.byUin
          ? target.prepare(
              'SELECT content_id,at FROM group_member_history_latest WHERE entity=? AND uin=? ORDER BY at DESC,version_id DESC LIMIT 1',
            )
          : target.prepare(
              'SELECT content_id,at FROM group_member_history_latest WHERE entity=? AND uid=?',
            );
        return (input.identities as string[]).flatMap((identity) => {
          const row = query.get(key, identity) as { content_id: number; at: number } | undefined;
          if (!row) return [];
          const val = unpackNode(readContentById(Number(row.content_id)));
          return [hydrateActivityValue(key, val, Number(row.at))];
        });
      }
      if (method === 'fieldAvatarCandidates') {
        const key = entity(String(input.entity));
        const cursor = Number(
          target
            .prepare("SELECT cursor FROM field_progress WHERE entity=? AND member_uid=''")
            .get(key)?.cursor ?? 0,
        );
        const urls = new Set<string>();
        for (const row of target
          .prepare(
            'SELECT p.url FROM avatar_pending p JOIN versions v ON v.id=p.version_id WHERE v.entity=? LIMIT 100',
          )
          .all(key))
          urls.add(String(row.url));
        for (const row of target
          .prepare(
            'SELECT id,category,content_id,last_at FROM versions WHERE entity=? AND id>? ORDER BY id LIMIT 100',
          )
          .all(key, cursor)) {
          if (target.prepare('SELECT 1 FROM avatar_content WHERE version_id=?').get(row.id!))
            continue;
          for (const [field, value] of projectFields(String(row.category), () =>
            hydrateActivityValue(
              key,
              unpackNode(readContentById(Number(row.content_id))),
              Number(row.last_at),
            ),
          ))
            if (field === 'avatar' && typeof value === 'string' && /^https?:\/\//i.test(value))
              urls.add(value);
        }
        return [...urls];
      }
      if (method === 'fieldSummary') {
        const key = entity(String(input.entity));
        const uid = String(input.memberUid ?? '');
        const peer = uid ? entity(`friend:${uid}`) : key;
        if (!uid && Object.keys((input.avatarHashes ?? {}) as object).length) {
          let rebuild = false;
          for (const row of target
            .prepare(
              'SELECT p.version_id,p.url FROM avatar_pending p JOIN versions v ON v.id=p.version_id WHERE v.entity=? AND p.url IN (SELECT key FROM json_each(?)) LIMIT 100',
            )
            .all(key, JSON.stringify(input.avatarHashes))) {
            const hash = (input.avatarHashes as Record<string, string> | undefined)?.[
              String(row.url)
            ];
            if (!hash) continue;
            target
              .prepare('INSERT OR IGNORE INTO avatar_content VALUES(?,?)')
              .run(row.version_id!, hash);
            target.prepare('DELETE FROM avatar_pending WHERE version_id=?').run(row.version_id!);
            rebuild = true;
          }
          if (rebuild) {
            target.prepare("DELETE FROM field_progress WHERE entity=? AND member_uid=''").run(key);
            target.prepare("DELETE FROM field_versions WHERE entity=? AND member_uid=''").run(key);
            target.prepare("DELETE FROM field_changed WHERE entity=? AND member_uid=''").run(key);
          }
        }
        const cursor = Number(
          target
            .prepare('SELECT cursor FROM field_progress WHERE entity=? AND member_uid=?')
            .get(key, uid)?.cursor ?? 0,
        );
        const rows = target
          .prepare(
            'SELECT id,entity,category,source,scope,content_id,first_at,last_at FROM versions WHERE entity IN (?,?) AND id>? ORDER BY id LIMIT 100',
          )
          .all(key, peer, cursor);
        const previous = target.prepare(
          'SELECT f.version_id,f.value,a.hash AS avatar_hash FROM field_versions f LEFT JOIN avatar_content a ON a.version_id=f.version_id WHERE entity=? AND member_uid=? AND field=? AND stream=? ORDER BY f.version_id DESC LIMIT 1',
        );
        const insert = target.prepare('INSERT INTO field_versions VALUES(?,?,?,?,?,?,?,?)');
        const touch = target.prepare(
          'UPDATE field_versions SET last_at=? WHERE entity=? AND member_uid=? AND field=? AND version_id=?',
        );
        const changed = target.prepare('INSERT OR IGNORE INTO field_changed VALUES(?,?,?)');
        for (const row of rows) {
          const stream = JSON.stringify([row.source]);
          for (const [field, value] of projectFields(
            String(row.category),
            () =>
              hydrateActivityValue(
                String(row.entity),
                unpackNode(readContentById(Number(row.content_id))),
                Number(row.last_at),
              ),
            uid,
            key.startsWith('group:') ? key.slice(6) : '',
          )) {
            let avatarHash: string | undefined;
            if (field === 'avatar') {
              avatarHash = target
                .prepare('SELECT hash FROM avatar_content WHERE version_id=?')
                .get(row.id!)?.hash as string | undefined;
              avatarHash ??= (input.avatarHashes as Record<string, string> | undefined)?.[
                String(value)
              ];
              if (!avatarHash) {
                if (typeof value === 'string' && /^https?:\/\//i.test(value))
                  target
                    .prepare('INSERT OR IGNORE INTO avatar_pending VALUES(?,?)')
                    .run(row.id!, value);
                continue;
              }
              target
                .prepare('INSERT OR IGNORE INTO avatar_content VALUES(?,?)')
                .run(row.id!, avatarHash);
            }
            const old = previous.get(key, uid, field, stream);
            const text = canonical(
              old &&
                (['birthday', 'region', 'hometown'].includes(field) ||
                  (field === 'labels' && key.startsWith('group:')))
                ? merge(JSON.parse(String(old.value)), value)
                : value,
            );
            if (old && (field === 'avatar' ? old.avatar_hash === avatarHash : old.value === text))
              touch.run(Number(row.last_at), key, uid, field, Number(old.version_id));
            else {
              insert.run(
                key,
                uid,
                field,
                stream,
                Number(row.id),
                Number(row.first_at),
                Number(row.last_at),
                text,
              );
              if (old) changed.run(key, uid, field);
            }
          }
        }
        const next = Number(rows.at(-1)?.id ?? cursor);
        target.prepare('INSERT OR REPLACE INTO field_progress VALUES(?,?,?)').run(key, uid, next);
        const fields = target
          .prepare('SELECT field FROM field_changed WHERE entity=? AND member_uid=? ORDER BY field')
          .all(key, uid)
          .map((row) => String(row.field));
        if (
          !uid &&
          !fields.includes('avatar') &&
          Number(
            target
              .prepare(
                "SELECT COUNT(DISTINCT a.hash) AS n FROM field_versions f JOIN avatar_content a ON a.version_id=f.version_id WHERE f.entity=? AND f.member_uid='' AND f.field='avatar'",
              )
              .get(key)?.n ?? 0,
          ) > 1
        )
          fields.push('avatar');
        // 检查拆分后的稀疏发言时间表是否有变化
        if (uid && key.startsWith('group:') && !fields.includes('lastSpeakAt')) {
          const tsCount = Number(
            target
              .prepare(
                'SELECT COUNT(DISTINCT value) AS n FROM member_activity_ts WHERE entity=? AND member_key=? AND field IN (1,2)',
              )
              .get(key, uid)?.n ?? 0,
          );
          if (tsCount > 1) fields.push('lastSpeakAt');
        }
        fields.sort();
        return {
          fields,
          pending: Boolean(
            target
              .prepare('SELECT 1 FROM versions WHERE entity IN (?,?) AND id>? LIMIT 1')
              .get(key, peer, next),
          ),
        };
      }
      if (method === 'fieldVersions') {
        const key = entity(String(input.entity));
        const uid = String(input.memberUid ?? '');
        const field = String(input.field);
        const limit = Number(input.limit ?? 30);

        // 若查询群成员 lastSpeakAt 且存在稀疏时序表记录，直接返回稀疏时序历史。
        if (uid && key.startsWith('group:') && field === 'lastSpeakAt') {
          const tsRows = target
            .prepare(
              'SELECT observed_at,value FROM member_activity_ts WHERE entity=? AND member_key=? AND field=1 ORDER BY observed_at DESC',
            )
            .all(key, uid) as Array<{ observed_at: number; value: number }>;
          if (tsRows.length) {
            const beforeId = Number(input.before ?? 0);
            const mapped = tsRows.map((r, idx) => {
              const prev = tsRows[idx + 1];
              const val = Number(r.value);
              const evidencedAt = val > 1 ? val * 1000 : null;
              return {
                id: Math.max(1, Math.floor(Number(r.observed_at))),
                first_at: Number(r.observed_at),
                last_at: Number(r.observed_at),
                value: val,
                previous_last_at: prev ? Number(prev.observed_at) : null,
                evidenced_at: evidencedAt,
                time_kind: evidencedAt
                  ? ('evidenced' as const)
                  : prev
                    ? ('observed_window' as const)
                    : ('last_observed' as const),
              };
            });
            const filtered = beforeId ? mapped.filter((r) => r.id < beforeId) : mapped;
            const page = filtered.slice(0, limit);
            return {
              rows: page,
              nextBefore: filtered.length > limit ? page.at(-1)!.id : null,
            };
          }
        }

        const rows = target
          .prepare(
            `WITH ordered AS (
              SELECT f.*,COALESCE(a.hash,f.value) AS identity,
                LAG(COALESCE(a.hash,f.value)) OVER (ORDER BY f.first_at,f.version_id) AS previous
              FROM field_versions f LEFT JOIN avatar_content a ON f.field='avatar' AND a.version_id=f.version_id
              WHERE entity=? AND member_uid=? AND field=?
            ), runs AS (
              SELECT *,SUM(CASE WHEN identity=previous THEN 0 ELSE 1 END)
                OVER (ORDER BY first_at,version_id) AS run FROM ordered
            ), grouped AS (
              SELECT MIN(version_id) AS id,MIN(first_at) AS first_at,MAX(last_at) AS last_at,value FROM runs GROUP BY run
            ), windowed AS (
              SELECT id,first_at,last_at,value,
                LAG(last_at) OVER (ORDER BY first_at,id) AS previous_last_at
              FROM grouped
            ) SELECT id,first_at,last_at,value,previous_last_at FROM windowed
            WHERE first_at<COALESCE((SELECT first_at FROM windowed WHERE id=?),?)
              OR (first_at=(SELECT first_at FROM windowed WHERE id=?) AND id<?)
            ORDER BY first_at DESC,id DESC LIMIT ?`,
          )
          .all(
            key,
            uid,
            field,
            Number(input.before ?? 0),
            Number.MAX_VALUE,
            Number(input.before ?? 0),
            Number(input.before ?? Number.MAX_SAFE_INTEGER),
            limit + 1,
          ) as Array<{
          id: number;
          first_at: number;
          last_at: number;
          value: string;
          previous_last_at: number | null;
        }>;
        const evidencedFields = new Set([
          'joinedAt',
          'createTime',
          'addedAt',
          'lastSpeakAt',
          'signatureTime',
        ]);
        return {
          rows: rows.slice(0, limit).map((row) => {
            const parsed = JSON.parse(String(row.value));
            const evidencedAt =
              evidencedFields.has(field) && typeof parsed === 'number' && parsed > 1
                ? parsed * 1000
                : null;
            const prevLastAt =
              row.previous_last_at === null || row.previous_last_at === undefined
                ? null
                : Number(row.previous_last_at);
            return {
              id: Number(row.id),
              first_at: Number(row.first_at),
              last_at: Number(row.last_at),
              value: parsed,
              previous_last_at: prevLastAt,
              evidenced_at: evidencedAt,
              time_kind: evidencedAt
                ? 'evidenced'
                : prevLastAt !== null
                  ? 'observed_window'
                  : 'last_observed',
            };
          }),
          nextBefore: rows.length > limit ? Number(rows[limit - 1]?.id) : null,
        };
      }
      if (method === 'searchFormerNames') {
        // 先增量同步未索引的版本
        while (syncFormerNameIndex(200)) {
          // 离线索引完所有未处理版本
        }
        const keyword = String(input.keyword ?? '')
          .trim()
          .toLowerCase();
        if (!keyword) return [];
        const entityFilter = input.entity ? entity(String(input.entity)) : '';
        const kindFilter = String(input.kind ?? '');
        const limit = Math.min(100, Math.max(1, Number(input.limit ?? 30)));
        const pattern = `%${keyword.replace(/[\\%_]/g, '\\$&')}%`;
        const rows = target
          .prepare(
            `SELECT entity,member_uid,kind,value,first_at,last_at,version_id FROM former_name_index
             WHERE value_lower LIKE ? ESCAPE '\\'
               AND (?='' OR entity=?)
               AND (?='' OR kind=?)
             ORDER BY last_at DESC, version_id DESC
             LIMIT ?`,
          )
          .all(pattern, entityFilter, entityFilter, kindFilter, kindFilter, limit) as Array<{
          entity: string;
          member_uid: string;
          kind: string;
          value: string;
          first_at: number;
          last_at: number;
          version_id: number;
        }>;
        return rows.map((row) => {
          const latestRow = target
            .prepare(
              'SELECT value FROM former_name_index WHERE entity=? AND member_uid=? AND kind=? ORDER BY last_at DESC, version_id DESC LIMIT 1',
            )
            .get(row.entity, row.member_uid, row.kind) as { value: string } | undefined;
          return {
            entity: row.entity,
            memberUid: row.member_uid,
            kind: row.kind,
            value: row.value,
            firstObservedAt: Number(row.first_at),
            lastObservedAt: Number(row.last_at),
            versionId: Number(row.version_id),
            isCurrent: latestRow?.value === row.value,
            timeKind: 'last_observed' as const,
          };
        });
      }
      if (method === 'departedMembers') {
        const groupCode = String(input.groupCode);
        syncGroupMembershipIndex(groupCode);
        const collected = hasCompleteRosterForGroup(groupCode);
        const keyword = String(input.keyword ?? '')
          .trim()
          .toLowerCase();
        const limit = Math.min(200, Math.max(1, Number(input.limit ?? 50)));
        const before = Number(input.before ?? Number.MAX_VALUE);
        const rows = target
          .prepare(
            `SELECT * FROM group_member_last_seen
             WHERE group_code=? AND status='left' AND last_in_group_at<?
             ORDER BY last_in_group_at DESC, uid ASC`,
          )
          .all(groupCode, before) as Array<{
          uid: string;
          uin: string;
          first_seen_at: number;
          last_in_group_at: number;
          departed_at: number | null;
          join_time: number | null;
          last_speak_time: number | null;
          nick: string;
          card: string;
          role: number;
        }>;
        const filtered = keyword
          ? rows.filter(
              (r) =>
                r.nick.toLowerCase().includes(keyword) ||
                r.card.toLowerCase().includes(keyword) ||
                r.uin.includes(keyword) ||
                r.uid.toLowerCase().includes(keyword),
            )
          : rows;
        const page = filtered.slice(0, limit);
        return {
          collectionState:
            collected || rows.length > 0 ? ('collected' as const) : ('uncollected' as const),
          members: page.map((r) => ({
            uid: r.uid,
            uin: r.uin,
            nick: r.nick,
            card: r.card,
            role: Number(r.role),
            firstObservedAt: Number(r.first_seen_at),
            lastInGroupAt: Number(r.last_in_group_at),
            departedObservedAt: r.departed_at === null ? null : Number(r.departed_at),
            evidencedJoinAt: r.join_time && r.join_time > 1 ? Number(r.join_time) * 1000 : null,
            evidencedLastSpeakAt:
              r.last_speak_time && r.last_speak_time > 0 ? Number(r.last_speak_time) * 1000 : null,
            timeKind:
              r.departed_at !== null ? ('observed_window' as const) : ('last_observed' as const),
          })),
          nextBefore: filtered.length > limit ? Number(page.at(-1)!.last_in_group_at) : null,
        };
      }
      if (method === 'lastInGroupRecord') {
        const groupCode = String(input.groupCode);
        const identity = String(input.identity);
        syncGroupMembershipIndex(groupCode);
        const byUid = /^u_[\w-]+$/.test(identity);
        const row = (
          byUid
            ? target
                .prepare('SELECT * FROM group_member_last_seen WHERE group_code=? AND uid=?')
                .get(groupCode, identity)
            : target
                .prepare(
                  'SELECT * FROM group_member_last_seen WHERE group_code=? AND uin=? ORDER BY last_in_group_at DESC LIMIT 1',
                )
                .get(groupCode, identity)
        ) as
          | {
              uid: string;
              uin: string;
              status: string;
              first_seen_at: number;
              last_in_group_at: number;
              departed_at: number | null;
              join_time: number | null;
              last_speak_time: number | null;
              nick: string;
              card: string;
              role: number;
            }
          | undefined;
        if (row) {
          return {
            collectionState: 'collected' as const,
            status: row.status as 'present' | 'left',
            uid: row.uid,
            uin: row.uin,
            nick: row.nick,
            card: row.card,
            role: Number(row.role),
            firstObservedAt: Number(row.first_seen_at),
            lastInGroupAt: Number(row.last_in_group_at),
            departedObservedAt: row.departed_at === null ? null : Number(row.departed_at),
            evidencedJoinAt:
              row.join_time && row.join_time > 1 ? Number(row.join_time) * 1000 : null,
            evidencedLastSpeakAt:
              row.last_speak_time && row.last_speak_time > 0
                ? Number(row.last_speak_time) * 1000
                : null,
            timeKind:
              row.status === 'left' && row.departed_at !== null
                ? ('observed_window' as const)
                : ('last_observed' as const),
          };
        }
        // 回退查 group_member_history_latest（如关闭历史录制后仍有单成员缓存）
        const fallback = (
          byUid
            ? target
                .prepare(
                  'SELECT uid,uin,at,content_id FROM group_member_history_latest WHERE entity=? AND uid=?',
                )
                .get(`group:${groupCode}`, identity)
            : target
                .prepare(
                  'SELECT uid,uin,at,content_id FROM group_member_history_latest WHERE entity=? AND uin=? ORDER BY at DESC,version_id DESC LIMIT 1',
                )
                .get(`group:${groupCode}`, identity)
        ) as { uid: string; uin: string; at: number; content_id: number } | undefined;
        if (!fallback) {
          return {
            collectionState: hasCompleteRosterForGroup(groupCode)
              ? ('collected' as const)
              : ('uncollected' as const),
            status: 'uncollected' as const,
          };
        }
        const val = hydrateActivityValue(
          `group:${groupCode}`,
          unpackNode(readContentById(Number(fallback.content_id))),
          Number(fallback.at),
        ) as Record<string, unknown>;
        const jt = typeof val?.joinTime === 'number' && val.joinTime > 1 ? val.joinTime : null;
        const lst =
          typeof val?.lastSpeakTime === 'number' && val.lastSpeakTime > 0
            ? val.lastSpeakTime
            : null;
        return {
          collectionState: 'collected' as const,
          status: 'unknown' as const,
          uid: fallback.uid,
          uin: fallback.uin,
          nick: String(val?.nick ?? val?.nickname ?? ''),
          card: String(val?.card ?? ''),
          role: isPlainObject(val) ? memberRoleOf(val) : 0,
          firstObservedAt: Number(fallback.at),
          lastInGroupAt: Number(fallback.at),
          departedObservedAt: null,
          evidencedJoinAt: jt ? jt * 1000 : null,
          evidencedLastSpeakAt: lst ? lst * 1000 : null,
          timeKind: 'last_observed' as const,
        };
      }
      if (method === 'groupMembershipChanges') {
        const groupCode = String(input.groupCode);
        syncGroupMembershipIndex(groupCode);
        const collected = hasCompleteRosterForGroup(groupCode);
        const uidFilter = String(input.uid ?? '');
        const types = Array.isArray(input.types) ? new Set(input.types.map(String)) : null;
        const before = Number(input.before ?? Number.MAX_SAFE_INTEGER);
        const limit = Math.min(200, Math.max(1, Number(input.limit ?? 50)));
        const rows = target
          .prepare(
            `SELECT * FROM group_membership_events
             WHERE group_code=? AND (?='' OR uid=?) AND id<?
             ORDER BY first_observed_at DESC, id DESC`,
          )
          .all(groupCode, uidFilter, uidFilter, before) as Array<{
          id: number;
          uid: string;
          uin: string;
          event_type: string;
          old_role: number | null;
          new_role: number | null;
          last_observed_at: number;
          first_observed_at: number;
          evidenced_at: number | null;
          version_id: number;
          detail: string | null;
        }>;
        const filtered = types ? rows.filter((r) => types.has(r.event_type)) : rows;
        const page = filtered.slice(0, limit);
        return {
          collectionState: collected ? ('collected' as const) : ('uncollected' as const),
          events: page.map((r) => ({
            id: Number(r.id),
            groupCode,
            uid: r.uid,
            uin: r.uin,
            eventType: r.event_type,
            oldRole: r.old_role === null ? null : Number(r.old_role),
            newRole: r.new_role === null ? null : Number(r.new_role),
            previousObservedAt: Number(r.last_observed_at),
            observedAt: Number(r.first_observed_at),
            evidencedAt: r.evidenced_at === null ? null : Number(r.evidenced_at),
            versionId: Number(r.version_id),
            detail: r.detail,
            timeKind:
              r.evidenced_at !== null ? ('evidenced' as const) : ('observed_window' as const),
          })),
          nextBefore: filtered.length > limit ? Number(page.at(-1)!.id) : null,
        };
      }
      if (method === 'importMetrics') {
        for (const [key, fields] of Object.entries(input.rows as Record<string, unknown>)) {
          if (
            !/^(friend|group):[\w-]+$/.test(key) ||
            !fields ||
            typeof fields !== 'object' ||
            Array.isArray(fields)
          )
            throw new Error('旧指标对象格式错误');
          for (const cell of Object.values(fields)) {
            if (
              !cell ||
              typeof cell !== 'object' ||
              Array.isArray(cell) ||
              !Number.isFinite(Reflect.get(cell, 'attemptedAt')) ||
              !['ready', 'failed', 'stale'].includes(Reflect.get(cell, 'state'))
            )
              throw new Error('旧指标字段格式错误');
          }
        }
        dispatch('projection', { rows: input.rows, insertOnly: true });
        for (const [key, fields] of Object.entries(
          input.rows as Record<
            string,
            Record<string, { updatedAt?: number; attemptedAt?: number }>
          >,
        )) {
          for (const [metric, cell] of Object.entries(fields)) {
            const value = encode(cell);
            const id = Number(
              observe({
                entity: key,
                category: `metric.${metric}`,
                source: 'legacy',
                completeness: 'complete',
                value,
                at: cell.updatedAt ?? cell.attemptedAt ?? input.at,
              }),
            );
            if (id > 0) {
              const restored = version(id, key);
              if (canonical(restored.observedValue ?? restored.value) !== canonical(value))
                throw new Error('旧指标迁移校验失败');
            }
          }
        }
        return null;
      }
      if (method === 'batch') {
        for (const pair of (input.links ?? []) as Array<{ uid: string; uin: string }>)
          link(pair.uid, pair.uin);
        return (input.observations as Record<string, unknown>[]).map((observation) =>
          observe(input.raw ? { ...observation, value: encode(observation.value) } : observation),
        );
      }
      if (method === 'observe') return observe(input);
      if (method === 'link') return link(String(input.uid), String(input.uin));
      if (method === 'list') {
        const key = entity(String(input.entity));
        const before = Number(
          target
            .prepare('SELECT first_at FROM versions WHERE id=? AND entity=?')
            .get(Number(input.before ?? 0), key)?.first_at ?? Number.MAX_VALUE,
        );
        const rows = target
          .prepare(`SELECT id,category,source,scope,completeness,first_at,last_at FROM versions
          WHERE entity=? AND (first_at<? OR (first_at=? AND id<?)) AND (?='' OR category=?) ORDER BY first_at DESC,id DESC LIMIT ?`)
          .all(
            key,
            before,
            before,
            Number(input.before ?? Number.MAX_SAFE_INTEGER),
            String(input.category ?? ''),
            String(input.category ?? ''),
            Number(input.limit ?? 30) + 1,
          );
        const more = rows.length > Number(input.limit ?? 30);
        if (more) rows.pop();
        return { rows, nextBefore: more ? rows.at(-1)?.id : null };
      }
      if (method === 'version') return version(Number(input.id), String(input.entity));
      if (method === 'latest') {
        const key = entity(String(input.entity));
        const rawCategories =
          Array.isArray(input.categories) && input.categories.length
            ? input.categories.map(String)
            : [String(input.category)];
        const categories = [...new Set(rawCategories)];
        const source = String(input.source);
        const scope = String(input.scope ?? '');
        const completeness = String(input.completeness ?? '');
        let bestVersion: Record<string, unknown> | undefined;
        let bestCache: Record<string, unknown> | undefined;
        for (const category of categories) {
          const versionRow = stmts.latestVersion.get(
            key,
            category,
            source,
            scope,
            completeness,
            completeness,
          ) as Record<string, unknown> | undefined;
          if (
            versionRow &&
            (!bestVersion ||
              Number(versionRow.last_at) > Number(bestVersion.last_at) ||
              (Number(versionRow.last_at) === Number(bestVersion.last_at) &&
                Number(versionRow.id) > Number(bestVersion.id)))
          )
            bestVersion = versionRow;
          const cacheRow = stmts.getLatestCache.get(
            key,
            category,
            source,
            scope,
            completeness,
            completeness,
          ) as Record<string, unknown> | undefined;
          if (
            cacheRow &&
            (!bestCache || Number(cacheRow.updated_at) > Number(bestCache.updated_at))
          )
            bestCache = cacheRow;
        }
        if (
          bestCache &&
          (!bestVersion || Number(bestCache.updated_at) >= Number(bestVersion.last_at))
        )
          return {
            id: 0,
            entity: String(bestCache.entity),
            category: String(bestCache.category),
            source: String(bestCache.source),
            scope: String(bestCache.scope),
            completeness: String(bestCache.completeness),
            first_at: Number(bestCache.updated_at),
            last_at: Number(bestCache.updated_at),
            value: decompressStandalone(Number(bestCache.codec), bestCache.data as Uint8Array),
          };
        return bestVersion ? versionWithContent(bestVersion, true) : null;
      }
      if (method === 'latestGroupRoster')
        return latestGroupRoster(entity(`group:${String(input.code)}`));
      if (method === 'groups') {
        const rows = target
          .prepare(
            `SELECT DISTINCT entity FROM versions WHERE category='members' AND completeness='complete' AND scope='' AND entity LIKE 'group:%'
             UNION
             SELECT DISTINCT entity FROM latest_cache WHERE category='members' AND completeness='complete' AND scope='' AND entity LIKE 'group:%'`,
          )
          .all() as Array<{ entity: string }>;
        return rows.map((row) => String(row.entity).slice(6));
      }
      if (method === 'categories')
        return target
          .prepare('SELECT DISTINCT category FROM versions WHERE entity=? ORDER BY category')
          .all(entity(String(input.entity)))
          .map((row) => String(row.category));
      if (method === 'previous') {
        const key = entity(String(input.entity));
        const row = target
          .prepare('SELECT * FROM versions WHERE id=? AND entity=?')
          .get(Number(input.id), key) as Record<string, unknown> | undefined;
        if (!row) throw new Error('历史版本不存在');
        const prev = target
          .prepare(
            'SELECT id FROM versions WHERE entity=? AND category=? AND source=? AND scope=? AND (first_at<? OR (first_at=? AND id<?)) ORDER BY first_at DESC,id DESC LIMIT 1',
          )
          .get(
            String(row.entity),
            String(row.category),
            String(row.source),
            String(row.scope),
            Number(row.first_at),
            Number(row.first_at),
            Number(row.id),
          ) as { id: number } | undefined;
        return prev ? version(Number(prev.id), String(input.entity)) : null;
      }
      if (method === 'projection') {
        const get = target.prepare('SELECT data FROM projections WHERE key=?');
        for (const [key, value] of Object.entries(input.rows as Record<string, unknown>)) {
          if (input.insertOnly && get.get(key)) continue;
          const row = encode(value) as Record<string, Record<string, unknown>>;
          for (const cell of Object.values(row)) {
            if (
              cell &&
              typeof cell === 'object' &&
              Object.hasOwn(cell, 'value') &&
              canonical(cell.value).length > 96
            )
              cell.value = { $historyValueId: storePackedValue(cell.value) };
          }
          const data = canonical(row);
          if (get.get(key)?.data !== data)
            target.prepare('INSERT OR REPLACE INTO projections VALUES(?,?)').run(key, data);
        }
        if (input.replace) {
          const keys = new Set(Object.keys(input.rows as object));
          for (const row of target.prepare('SELECT key FROM projections').all())
            if (!keys.has(String(row.key)))
              target.prepare('DELETE FROM projections WHERE key=?').run(row.key!);
        }
        return null;
      }
      if (method === 'projections')
        return Object.fromEntries(
          target
            .prepare('SELECT key,data FROM projections')
            .all()
            .map((row) => {
              const data = JSON.parse(String(row.data));
              for (const cell of Object.values(data) as Array<Record<string, unknown>>) {
                if (cell?.value && typeof cell.value === 'object') {
                  if (Reflect.has(cell.value, '$historyValueId')) {
                    cell.value = unpackNode(
                      readContentById(Number(Reflect.get(cell.value, '$historyValueId'))),
                    );
                  } else if (Reflect.has(cell.value, '$historyValue')) {
                    const hex = String(Reflect.get(cell.value, '$historyValue'));
                    const ref = stmts.getContentByHash.get(Buffer.from(hex, 'hex')) as
                      | { id: number }
                      | undefined;
                    if (ref) cell.value = unpackNode(readContentById(Number(ref.id)));
                  }
                }
              }
              return [row.key, data];
            }),
        );
      if (method === 'migrated')
        return (
          target.prepare('SELECT hash FROM migrations WHERE path=?').get(String(input.path))
            ?.hash === input.hash
        );
      if (method === 'migration')
        return target
          .prepare('INSERT OR REPLACE INTO migrations VALUES(?,?)')
          .run(String(input.path), String(input.hash)).changes;
      if (method === 'status') {
        return {
          schemaVersion: 2,
          recordingEnabled: isRecordingEnabled(),
          versions: Number(
            (target.prepare('SELECT COUNT(*) AS n FROM versions').get() as { n: number }).n,
          ),
          contents: Number(
            (target.prepare('SELECT COUNT(*) AS n FROM content').get() as { n: number }).n,
          ),
          chunks: Number(
            (target.prepare('SELECT COUNT(*) AS n FROM content_chunks').get() as { n: number }).n,
          ),
          latestCacheEntries: Number(
            (target.prepare('SELECT COUNT(*) AS n FROM latest_cache').get() as { n: number }).n,
          ),
          activityPoints: Number(
            (target.prepare('SELECT COUNT(*) AS n FROM member_activity_ts').get() as { n: number })
              .n,
          ),
          thumbnailBytes: Number((stmts.totalThumbnailBytes.get() as { total: number }).total),
          bytes: dbTotalBytes(dbPath),
        };
      }
      if (method === 'flush') {
        target.exec('BEGIN IMMEDIATE');
        try {
          flushOpenChunk(true);
          target.exec('COMMIT');
        } catch (err) {
          target.exec('ROLLBACK');
          throw err;
        }
        target.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        return null;
      }
      throw new Error('未知历史查询');
    }

    return {
      dispatch,
      flushOpenChunk,
      resetVolatileCaches,
      storePackedValue,
      storePackedElement,
      storeArrayRefContent,
      unpackNode,
      readContentById,
      versionContentId,
      versionValue,
      decompressStandalone,
      compressStandalone,
      recordActivityPoints,
      hydrateActivityValue,
      stmts,
    };
  }

  // ---------------- V1 → V2 migration & atomic compaction / reclamation ----------------

  function isV1Database(candidate: DatabaseInstance): boolean {
    const cols = candidate.prepare('PRAGMA table_info(content)').all() as Array<{ name: string }>;
    if (!cols.length) return false;
    return !cols.some((c) => c.name === 'id');
  }

  function isV2Database(candidate: DatabaseInstance): boolean {
    const cols = candidate.prepare('PRAGMA table_info(content)').all() as Array<{ name: string }>;
    return cols.some((c) => c.name === 'id');
  }

  function isReadOnlyWalRecoveryError(err: unknown): boolean {
    const errcode = (err as { errcode?: unknown } | null)?.errcode;
    if (errcode === 264) return true;
    const msg = err instanceof Error ? err.message : String(err);
    return /SQLITE_READONLY_RECOVERY/i.test(msg);
  }

  /**
   * WAL 模式库在异常退出或缺失 `-shm` 时，SQLite 只读打开可能触发 `SQLITE_READONLY_RECOVERY`（264）；
   * 先以只读探测，仅命中该恢复错误时短暂读写打开让 SQLite 完成 WAL 恢复后再切回只读句柄。
   */
  function openReadOnlyRecoverable(filePath: string): DatabaseInstance {
    const openRo = () => {
      const handle = new DatabaseSync(filePath, { readOnly: true });
      try {
        handle.exec(`${defaultBusyTimeout}; PRAGMA query_only=ON;`);
        handle.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
        return handle;
      } catch (err) {
        try {
          handle.close();
        } catch {
          // ignore
        }
        throw err;
      }
    };
    try {
      return openRo();
    } catch (err) {
      if (!isReadOnlyWalRecoveryError(err)) throw err;
      const rw = new DatabaseSync(filePath);
      try {
        rw.exec(defaultBusyTimeout);
        rw.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
      } finally {
        try {
          rw.close();
        } catch {
          // ignore
        }
      }
      return openRo();
    }
  }

  function readV1Blob(getV1Content: StatementInstance, hash: string): unknown {
    const row = getV1Content.get(hash) as { codec: number; data: Uint8Array } | undefined;
    if (!row?.data) throw new Error(`V1 历史内容缺失: ${hash}`);
    const bytes = Buffer.from(row.data);
    return JSON.parse(
      (Number(row.codec) === 1 ? brotliDecompressSync(bytes) : bytes).toString('utf8'),
    );
  }
  function unpackV1(getV1Content: StatementInstance, node: unknown): unknown {
    const n = node as { a?: string[]; o?: Record<string, unknown>; v?: unknown };
    if (n.a) return n.a.map((h) => unpackV1(getV1Content, readV1Blob(getV1Content, h)));
    if (n.o)
      return Object.fromEntries(
        Object.entries(n.o).map(([k, v]) => [k, unpackV1(getV1Content, v)]),
      );
    return n.v;
  }

  function installNewV2FromTmp(
    tmpPath: string,
    verifyFn: (reopened: DatabaseInstance) => void,
    source: OptimizationSource,
    legacySourcePath?: string,
  ) {
    emitOptimization(source, {
      type: 'progress',
      stage: 'swapping',
      stageLabel: '正在校验并安全替换旧库…',
    });
    const parentDir = dirname(dbPath);
    fsyncFile(tmpPath);
    renameSync(tmpPath, dbPath);
    unlinkQuiet(`${tmpPath}-wal`);
    unlinkQuiet(`${tmpPath}-shm`);
    fsyncDir(parentDir);
    try {
      const reopened = new DatabaseSync(dbPath);
      try {
        reopened.exec('PRAGMA busy_timeout=1000');
        const check = reopened.prepare('PRAGMA quick_check(1)').get() as
          | Record<string, unknown>
          | undefined;
        if (String(Object.values(check ?? {})[0] ?? '').toLowerCase() !== 'ok') {
          throw new Error('切换后完整性校验失败');
        }
        verifyFn(reopened);
      } finally {
        reopened.close();
      }
    } catch (error) {
      removeSqliteSet(dbPath);
      try {
        fsyncDir(parentDir);
      } catch {
        // ignore
      }
      removeSqliteSet(tmpPath);
      throw error;
    }
    if (legacySourcePath && legacySourcePath !== dbPath) {
      removeSqliteSet(legacySourcePath);
      try {
        fsyncDir(parentDir);
      } catch {
        // ignore
      }
    }
  }

  function atomicSwap(
    tmpPath: string,
    verifyFn: (reopened: DatabaseInstance) => void,
    source?: OptimizationSource,
  ) {
    if (source) {
      emitOptimization(source, {
        type: 'progress',
        stage: 'swapping',
        stageLabel: '正在校验并安全替换旧库…',
      });
    }
    const parentDir = dirname(dbPath);
    // 切换前先把构建好的临时库刷盘，防止断电后新库落盘不完整。
    fsyncFile(tmpPath);
    const bakPath = `${dbPath}.bak`;
    removeSqliteSet(bakPath);
    renameSync(dbPath, bakPath);
    unlinkQuiet(`${dbPath}-wal`);
    unlinkQuiet(`${dbPath}-shm`);
    fsyncDir(parentDir);
    try {
      renameSync(tmpPath, dbPath);
      unlinkQuiet(`${tmpPath}-wal`);
      unlinkQuiet(`${tmpPath}-shm`);
      fsyncDir(parentDir);
      const reopened = new DatabaseSync(dbPath);
      try {
        reopened.exec('PRAGMA busy_timeout=1000');
        const check = reopened.prepare('PRAGMA quick_check(1)').get() as
          | Record<string, unknown>
          | undefined;
        if (String(Object.values(check ?? {})[0] ?? '').toLowerCase() !== 'ok') {
          throw new Error('切换后完整性校验失败');
        }
        verifyFn(reopened);
      } finally {
        reopened.close();
      }
      removeSqliteSet(bakPath);
      fsyncDir(parentDir);
    } catch (error) {
      // 切换失败自动回滚恢复原库
      removeSqliteSet(dbPath);
      if (existsSync(bakPath)) {
        renameSync(bakPath, dbPath);
        try {
          fsyncDir(parentDir);
        } catch {
          // 回滚后目录 fsync 失败不遮盖原始错误
        }
      }
      removeSqliteSet(tmpPath);
      throw error;
    }
  }

  function checkpointTruncateStrict(conn: DatabaseInstance, label: string) {
    const cp = conn.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
      | { busy?: number; log?: number; checkpointed?: number }
      | undefined;
    if (Number(cp?.busy ?? 0) !== 0) {
      throw new Error(`${label}：数据库存在并发读取占用，已中止以避免未提交 WAL 帧丢失`);
    }
  }

  const yieldTick = () => new Promise<void>((resolve) => setImmediate(resolve));

  async function migrateV1FileToV2Async(
    v1Db: DatabaseInstance,
    optSource: OptimizationSource = 'v1-migration',
    sourcePath: string = dbPath,
    abortSignal?: { aborted: boolean },
    beforeSwap?: () => void,
    skipSamePathLockCheck = false,
  ): Promise<void> {
    const migratingFromLegacyFile = sourcePath !== dbPath;
    const beforeBytes = dbTotalBytes(sourcePath);
    const minFree =
      options.minFreeBytesForCompaction ?? Math.max(4 * 1024 * 1024, Math.ceil(beforeBytes * 0.75));
    const freeBytes = getFreeBytes(dirname(dbPath));
    if (freeBytes < minFree) {
      const reason = `可用磁盘空间不足（需要至少 ${minFree} 字节，当前剩余 ${freeBytes} 字节）`;
      emitOptimization(optSource, { type: 'deferred', reason, beforeBytes });
      throw new Error(reason);
    }

    const tmpPath = `${dbPath}.v2tmp`;
    removeSqliteSet(tmpPath);
    if (!migratingFromLegacyFile && !skipSamePathLockCheck) {
      // 同路径原地升级时提前检测外部写锁与并发读者，遇占用安全暂缓升级。
      try {
        v1Db.exec('BEGIN IMMEDIATE; ROLLBACK;');
        checkpointTruncateStrict(v1Db, 'V1 升级检查点');
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        emitOptimization(optSource, {
          type: isDeferrableError(error) ? 'deferred' : 'failed',
          reason,
          ...(isDeferrableError(error) ? { beforeBytes } : {}),
        });
        throw error;
      }
    }

    const v2Db = new DatabaseSync(tmpPath);
    let expectedVersions = 0;
    let expectedAliases = 0;
    let expectedProjections = 0;
    let expectedLatestCache = 0;
    let started = false;
    try {
      createSchemaV2(v2Db);
      // 临时迁移文件在原子替换并 fsync 前不被业务读取，构建阶段关闭逐事务日志刷盘以大幅提速。
      v2Db.exec(`
        PRAGMA journal_mode=OFF;
        PRAGMA synchronous=OFF;
        PRAGMA temp_store=MEMORY;
        PRAGMA cache_size=-65536;
      `);
      const eng = createEngine(v2Db);
      const getV1Content = v1Db.prepare('SELECT codec,data FROM content WHERE hash=?');

      const v1HasEffective = (
        v1Db.prepare('PRAGMA table_info(versions)').all() as Array<{ name: string }>
      ).some((c) => c.name === 'effective_hash');
      expectedVersions = Number(
        (v1Db.prepare('SELECT COUNT(*) AS n FROM versions').get() as { n: number }).n,
      );
      const progressStep = 200;
      const totalUnits = Math.max(1, Math.ceil(expectedVersions / progressStep));
      started = true;
      emitOptimization(optSource, {
        type: 'start',
        beforeBytes,
        totalUnits,
        stage: 'migrating',
        stageLabel: '正在迁移联系人资料历史…',
      });
      if (abortSignal?.aborted) throw new Error('账号关闭或退出，已暂缓迁移');

      const rollbackQuiet = (target: DatabaseInstance) => {
        try {
          target.exec('ROLLBACK');
        } catch {
          // SQLite 可能已因磁盘满等原因自动中止事务
        }
      };

      // 1. aliases & migrations
      v2Db.exec('BEGIN');
      try {
        const aliasRows = v1Db.prepare('SELECT alias,entity FROM aliases').all() as Array<{
          alias: string;
          entity: string;
        }>;
        expectedAliases = aliasRows.length;
        const putAlias = v2Db.prepare('INSERT OR REPLACE INTO aliases VALUES(?,?)');
        for (const r of aliasRows) putAlias.run(r.alias, r.entity);

        const migRows = v1Db.prepare('SELECT path,hash FROM migrations').all() as Array<{
          path: string;
          hash: string;
        }>;
        const putMig = v2Db.prepare('INSERT OR REPLACE INTO migrations VALUES(?,?)');
        for (const r of migRows) putMig.run(r.path, r.hash);
        v2Db.exec('COMMIT');
      } catch (err) {
        rollbackQuiet(v2Db);
        throw err;
      }

      // 2. versions（分页按 id 顺序重建，启用元素级与根节点级有界哈希复用，避免重复解压/哈希大数组条目）
      const putVersion = v2Db.prepare(
        'INSERT INTO versions(id,entity,category,source,scope,completeness,content_id,first_at,last_at,effective_id) VALUES(?,?,?,?,?,?,?,?,?,?)',
      );
      const nextVersionsPage = v1Db.prepare(
        v1HasEffective
          ? 'SELECT id,entity,category,source,scope,completeness,hash,first_at,last_at,effective_hash FROM versions WHERE id>? ORDER BY id ASC LIMIT ?'
          : 'SELECT id,entity,category,source,scope,completeness,hash,first_at,last_at,NULL AS effective_hash FROM versions WHERE id>? ORDER BY id ASC LIMIT ?',
      );
      type ActivityEntry = { memberKey: string; field: 1 | 2; value: number };
      type CachedV1Pack = { cid: number; activity: ActivityEntry[] | null };
      const MAX_ELEM_CACHE = 80_000;
      const MAX_ROOT_CACHE = 30_000;
      const v1ElemCache = new Map<string, CachedV1Pack>();
      const v1RootCache = new Map<string, CachedV1Pack>();
      const v1HashToV2Id = new Map<string, number>();
      const setBounded = <K, V>(map: Map<K, V>, key: K, val: V, limit: number) => {
        map.set(key, val);
        if (map.size > limit) map.delete(map.keys().next().value!);
      };

      const migrateV1Hash = (
        hash: string,
        entityKey: string,
        arrayStreamKey: string | undefined,
        at: number,
        recordActivity: boolean,
      ): number => {
        const scopePrefix = entityKey.startsWith('group:') ? 'g:' : 'o:';
        const rootKey = scopePrefix + hash;
        if (!arrayStreamKey) {
          const cachedRoot = v1RootCache.get(rootKey);
          if (cachedRoot) {
            if (recordActivity && cachedRoot.activity) {
              eng.recordActivityPoints(
                cachedRoot.activity.map((p) => ({ entity: entityKey, ...p })),
                at,
              );
            }
            return cachedRoot.cid;
          }
        }
        const rootNode = readV1Blob(getV1Content, hash) as {
          a?: string[];
          o?: Record<string, unknown>;
          v?: unknown;
        };
        if (Array.isArray(rootNode?.a)) {
          const arr = rootNode.a;
          const ids: number[] = new Array(arr.length);
          const collectedActivity: ActivityEntry[] = [];
          let trackRootActivity = !arrayStreamKey;
          for (let i = 0; i < arr.length; i++) {
            const elemHash = arr[i]!;
            const elemKey = scopePrefix + elemHash;
            let cachedElem = v1ElemCache.get(elemKey);
            if (!cachedElem) {
              const rawElem = unpackV1(getV1Content, readV1Blob(getV1Content, elemHash));
              const elemPoints: ActivityPoint[] = [];
              const strippedElem = stripActivityTimestamps(entityKey, rawElem, elemPoints);
              const elemCid = eng.storePackedElement(strippedElem);
              cachedElem = {
                cid: elemCid,
                activity: elemPoints.length
                  ? elemPoints.map(({ memberKey, field, value }) => ({
                      memberKey,
                      field,
                      value,
                    }))
                  : null,
              };
              setBounded(v1ElemCache, elemKey, cachedElem, MAX_ELEM_CACHE);
            }
            ids[i] = cachedElem.cid;
            if (cachedElem.activity) {
              if (recordActivity) {
                eng.recordActivityPoints(
                  cachedElem.activity.map((p) => ({ entity: entityKey, ...p })),
                  at,
                );
              }
              if (trackRootActivity) {
                if (collectedActivity.length + cachedElem.activity.length <= 512) {
                  for (const p of cachedElem.activity) collectedActivity.push(p);
                } else {
                  trackRootActivity = false;
                }
              }
            }
          }
          const cid = eng.storeArrayRefContent(ids, arrayStreamKey);
          if (!arrayStreamKey && trackRootActivity) {
            setBounded(
              v1RootCache,
              rootKey,
              { cid, activity: collectedActivity.length ? collectedActivity : null },
              MAX_ROOT_CACHE,
            );
          }
          setBounded(v1HashToV2Id, hash, cid, MAX_ROOT_CACHE);
          return cid;
        }
        const rawVal = unpackV1(getV1Content, rootNode);
        const points: ActivityPoint[] = [];
        const stripped = stripActivityTimestamps(entityKey, rawVal, points);
        const activity = points.length
          ? points.map(({ memberKey, field, value }) => ({ memberKey, field, value }))
          : null;
        if (recordActivity && points.length) {
          eng.recordActivityPoints(points, at);
        }
        const cid = eng.storePackedValue(stripped, arrayStreamKey);
        setBounded(v1RootCache, rootKey, { cid, activity }, MAX_ROOT_CACHE);
        setBounded(v1HashToV2Id, hash, cid, MAX_ROOT_CACHE);
        return cid;
      };

      let lastId = -Infinity;
      let processed = 0;
      for (;;) {
        if (abortSignal?.aborted) throw new Error('账号关闭或退出，已暂缓迁移');
        const page = nextVersionsPage.all(
          lastId === -Infinity ? -9007199254740991 : lastId,
          progressStep,
        ) as Array<{
          id: number;
          entity: string;
          category: string;
          source: string;
          scope: string;
          completeness: string;
          hash: string;
          first_at: number;
          last_at: number;
          effective_hash: string | null;
        }>;
        if (!page.length) break;
        v2Db.exec('BEGIN');
        try {
          for (const r of page) {
            const id = Number(r.id);
            lastId = id;
            const entityKey = String(r.entity);
            const category = String(r.category);
            const source = String(r.source);
            const scope = String(r.scope);
            const arrayStreamKey =
              category === 'members' ? `${entityKey}\0${category}\0${source}\0${scope}` : undefined;

            const cid = migrateV1Hash(
              String(r.hash),
              entityKey,
              arrayStreamKey,
              Number(r.last_at),
              true,
            );
            let effectiveId: number | null = null;
            if (r.effective_hash && String(r.effective_hash) !== String(r.hash)) {
              const eid = migrateV1Hash(
                String(r.effective_hash),
                entityKey,
                arrayStreamKey,
                Number(r.last_at),
                false,
              );
              if (eid !== cid) effectiveId = eid;
            }
            putVersion.run(
              id,
              entityKey,
              category,
              source,
              scope,
              String(r.completeness),
              cid,
              Number(r.first_at),
              Number(r.last_at),
              effectiveId,
            );
            processed++;
          }
          v2Db.exec('COMMIT');
        } catch (err) {
          rollbackQuiet(v2Db);
          throw err;
        }
        emitOptimization(optSource, {
          type: 'progress',
          doneUnits: Math.min(totalUnits, Math.ceil(processed / progressStep)),
          totalUnits,
          stage: 'migrating',
        });
        await yieldTick();
      }

      if (abortSignal?.aborted) throw new Error('账号关闭或退出，已暂缓迁移');

      // 3-6. 辅助表与缓存表（分步写入并让出事件循环）
      const tables = new Set(
        (
          v1Db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
            name: string;
          }>
        ).map((t) => t.name),
      );
      v2Db.exec('BEGIN');
      try {
        if (tables.has('avatar_content')) {
          const putAv = v2Db.prepare('INSERT OR IGNORE INTO avatar_content VALUES(?,?)');
          for (const r of v1Db
            .prepare('SELECT version_id,hash FROM avatar_content')
            .all() as Array<{
            version_id: number;
            hash: string;
          }>) {
            putAv.run(Number(r.version_id), String(r.hash));
          }
        }
        if (tables.has('avatar_pending')) {
          const putPend = v2Db.prepare('INSERT OR IGNORE INTO avatar_pending VALUES(?,?)');
          for (const r of v1Db.prepare('SELECT version_id,url FROM avatar_pending').all() as Array<{
            version_id: number;
            url: string;
          }>) {
            putPend.run(Number(r.version_id), String(r.url));
          }
        }

        // 4. projections（把 $historyValue 旧哈希重映射到 V2 整数 content_id）
        if (tables.has('projections')) {
          const projRows = v1Db.prepare('SELECT key,data FROM projections').all() as Array<{
            key: string;
            data: string;
          }>;
          expectedProjections = projRows.length;
          const putProj = v2Db.prepare('INSERT OR REPLACE INTO projections VALUES(?,?)');
          for (const r of projRows) {
            const parsed = JSON.parse(String(r.data)) as Record<string, Record<string, unknown>>;
            for (const cell of Object.values(parsed)) {
              if (
                cell?.value &&
                typeof cell.value === 'object' &&
                Reflect.has(cell.value, '$historyValue')
              ) {
                const oldHash = String(Reflect.get(cell.value, '$historyValue'));
                let cid = v1HashToV2Id.get(oldHash);
                if (cid === undefined) {
                  const unpacked = unpackV1(getV1Content, readV1Blob(getV1Content, oldHash));
                  cid = eng.storePackedValue(unpacked);
                  setBounded(v1HashToV2Id, oldHash, cid, MAX_ROOT_CACHE);
                }
                cell.value = { $historyValueId: cid };
              }
            }
            putProj.run(r.key, canonical(parsed));
          }
        }
        v2Db.exec('COMMIT');
      } catch (err) {
        rollbackQuiet(v2Db);
        throw err;
      }

      await yieldTick();
      if (abortSignal?.aborted) throw new Error('账号关闭或退出，已暂缓迁移');

      v2Db.exec('BEGIN');
      try {
        // 5. latest_cache（重压缩为 zstd）
        if (tables.has('latest_cache')) {
          const lcRows = v1Db.prepare('SELECT * FROM latest_cache').all() as Array<{
            entity: string;
            category: string;
            source: string;
            scope: string;
            completeness: string;
            updated_at: number;
            codec: number;
            data: Uint8Array;
          }>;
          expectedLatestCache = lcRows.length;
          for (const r of lcRows) {
            const raw = Buffer.from(r.data);
            const val = JSON.parse(
              (Number(r.codec) === 1 ? brotliDecompressSync(raw) : raw).toString('utf8'),
            );
            const packed = eng.compressStandalone(val);
            eng.stmts.putLatestCache.run(
              r.entity,
              r.category,
              r.source,
              r.scope,
              r.completeness,
              Number(r.updated_at),
              packed.codec,
              packed.data,
            );
          }
        }

        // 6. group_roster_snapshot（保留原快照并改 zstd）
        if (tables.has('group_roster_snapshot')) {
          for (const r of v1Db
            .prepare('SELECT entity,hash,data FROM group_roster_snapshot')
            .all() as Array<{ entity: string; hash: string; data: Uint8Array }>) {
            try {
              const list = JSON.parse(inflateRawSync(Buffer.from(r.data)).toString('utf8'));
              if (Array.isArray(list)) {
                const raw = Buffer.from(JSON.stringify(list));
                const zipped = zstdCompress(raw);
                const codec = zipped.length < raw.length ? 2 : 0;
                eng.stmts.putRosterSnapshot.run(
                  r.entity,
                  r.hash,
                  codec === 2 ? zipped : raw,
                  Date.now(),
                  'local',
                  codec,
                );
              }
            } catch {
              // 损坏快照在 V2 读取时可自动从 versions 重建
            }
          }
        }

        eng.flushOpenChunk(true);
        v2Db.exec('COMMIT');
      } catch (err) {
        rollbackQuiet(v2Db);
        throw err;
      }

      if (abortSignal?.aborted) throw new Error('账号关闭或退出，已暂缓迁移');

      v2Db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=256;');
      checkpointTruncateStrict(v2Db, 'V2 临时库检查点');
      const check = v2Db.prepare('PRAGMA quick_check(1)').get() as Record<string, unknown>;
      if (String(Object.values(check ?? {})[0] ?? '').toLowerCase() !== 'ok') {
        throw new Error('V2 迁移产物完整性校验失败');
      }
      v2Db.close();
    } catch (err) {
      try {
        v2Db.close();
      } catch {
        // ignore
      }
      removeSqliteSet(tmpPath);
      if (started) {
        const reason = err instanceof Error ? err.message : String(err);
        emitOptimization(
          optSource,
          isDeferrableError(err)
            ? { type: 'deferred', reason, beforeBytes }
            : { type: 'failed', reason },
        );
      }
      throw err;
    }

    v1Db.close();
    beforeSwap?.();
    const verifyMigratedCounts = (reopened: DatabaseInstance) => {
      const actualVersions = Number(
        (reopened.prepare('SELECT COUNT(*) AS n FROM versions').get() as { n: number }).n,
      );
      const actualAliases = Number(
        (reopened.prepare('SELECT COUNT(*) AS n FROM aliases').get() as { n: number }).n,
      );
      const actualProjections = Number(
        (reopened.prepare('SELECT COUNT(*) AS n FROM projections').get() as { n: number }).n,
      );
      const actualLatestCache = Number(
        (reopened.prepare('SELECT COUNT(*) AS n FROM latest_cache').get() as { n: number }).n,
      );
      if (
        actualVersions !== expectedVersions ||
        actualAliases !== expectedAliases ||
        actualProjections !== expectedProjections ||
        actualLatestCache !== expectedLatestCache
      ) {
        throw new Error('V2 迁移记录数核对不一致');
      }
    };
    try {
      if (migratingFromLegacyFile) {
        installNewV2FromTmp(tmpPath, verifyMigratedCounts, optSource, sourcePath);
      } else {
        atomicSwap(tmpPath, verifyMigratedCounts, optSource);
      }
      const afterBytes = dbTotalBytes(dbPath);
      emitOptimization(optSource, {
        type: 'complete',
        beforeBytes,
        afterBytes,
        reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      emitOptimization(
        optSource,
        isDeferrableError(err)
          ? { type: 'deferred', reason, beforeBytes }
          : { type: 'failed', reason },
      );
      throw err;
    }
  }

  function reclaimSpaceV2(
    liveDb: DatabaseInstance,
    liveEngine: ReturnType<typeof createEngine>,
    mode: 'compact' | 'pruneHistory',
    minFreeOverride?: number,
  ): {
    beforeBytes: number;
    afterBytes: number;
    reclaimedBytes: number;
    mode: 'compact' | 'pruneHistory';
    versions: number;
    contents: number;
  } {
    const beforeBytes = dbTotalBytes(dbPath);
    try {
      liveDb.exec('BEGIN IMMEDIATE');
      try {
        liveEngine.flushOpenChunk(true);
        liveDb.exec('COMMIT');
      } catch (err) {
        liveDb.exec('ROLLBACK');
        throw err;
      }
      checkpointTruncateStrict(liveDb, '空间整理检查点');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      emitOptimization(
        'reclaim',
        isDeferrableError(err)
          ? { type: 'deferred', reason, beforeBytes }
          : { type: 'failed', reason },
      );
      throw err;
    }

    const updatedBeforeBytes = dbTotalBytes(dbPath);
    const minFree =
      minFreeOverride ??
      options.minFreeBytesForCompaction ??
      Math.max(2 * 1024 * 1024, Math.ceil(updatedBeforeBytes * 0.5));
    const freeBytes = getFreeBytes(dirname(dbPath));
    if (freeBytes < minFree) {
      const reason = `可用磁盘空间不足，已取消整理并保留原库（需要 ${minFree} 字节，剩余 ${freeBytes} 字节）`;
      emitOptimization('reclaim', {
        type: 'deferred',
        reason,
        beforeBytes: updatedBeforeBytes,
      });
      throw new Error(reason);
    }

    const tmpPath = `${dbPath}.compact.tmp`;
    removeSqliteSet(tmpPath);
    const outDb = new DatabaseSync(tmpPath);
    let expectedVersions = 0;
    let expectedAliases = 0;
    let expectedProjections = 0;
    let outVersions = 0;
    let outContents = 0;
    const progressStep = 200;
    const versionCountRow = liveDb.prepare('SELECT COUNT(*) AS n FROM versions').get() as
      | { n: number }
      | undefined;
    const totalUnits = Math.max(1, Math.ceil(Number(versionCountRow?.n ?? 0) / progressStep));
    emitOptimization('reclaim', {
      type: 'start',
      beforeBytes: updatedBeforeBytes,
      totalUnits,
      stage: 'migrating',
      stageLabel: mode === 'pruneHistory' ? '正在精简联系人历史版本…' : '正在整理联系人资料历史…',
    });

    try {
      createSchemaV2(outDb);
      const outEng = createEngine(outDb);

      outDb.exec('BEGIN IMMEDIATE');
      try {
        // 1. storage_meta, aliases, migrations（former_name_index 在整理后按需增量重建，compact 与 pruneHistory 均归零游标）
        for (const r of liveDb.prepare('SELECT key,value FROM storage_meta').all() as Array<{
          key: string;
          value: string;
        }>) {
          outEng.stmts.setMeta.run(r.key, r.value);
        }
        outEng.stmts.setMeta.run('former_name_cursor', '0');

        const aliases = liveDb.prepare('SELECT alias,entity FROM aliases').all() as Array<{
          alias: string;
          entity: string;
        }>;
        expectedAliases = aliases.length;
        const putAlias = outDb.prepare('INSERT OR REPLACE INTO aliases VALUES(?,?)');
        for (const r of aliases) putAlias.run(r.alias, r.entity);

        const migs = liveDb.prepare('SELECT path,hash FROM migrations').all() as Array<{
          path: string;
          hash: string;
        }>;
        const putMig = outDb.prepare('INSERT OR REPLACE INTO migrations VALUES(?,?)');
        for (const r of migs) putMig.run(r.path, r.hash);

        // 2. latest_cache & latest_avatar_url
        for (const r of liveDb.prepare('SELECT * FROM latest_cache').all() as Array<{
          entity: string;
          category: string;
          source: string;
          scope: string;
          completeness: string;
          updated_at: number;
          codec: number;
          data: Uint8Array;
        }>) {
          const val = liveEngine.decompressStandalone(Number(r.codec), r.data);
          const packed = outEng.compressStandalone(val);
          outEng.stmts.putLatestCache.run(
            r.entity,
            r.category,
            r.source,
            r.scope,
            r.completeness,
            Number(r.updated_at),
            packed.codec,
            packed.data,
          );
        }
        for (const r of liveDb.prepare('SELECT * FROM latest_avatar_url').all() as Array<{
          entity: string;
          category: string;
          source: string;
          scope: string;
          url: string;
          updated_at: number;
        }>) {
          outEng.stmts.putLatestAvatarUrl.run(
            r.entity,
            r.category,
            r.source,
            r.scope,
            r.url,
            Number(r.updated_at),
          );
        }

        // 3. projections（复制并重映射大值引用，确保排序/分组投影完全独立不丢失）
        const projRows = liveDb.prepare('SELECT key,data FROM projections').all() as Array<{
          key: string;
          data: string;
        }>;
        expectedProjections = projRows.length;
        const putProj = outDb.prepare('INSERT OR REPLACE INTO projections VALUES(?,?)');
        for (const r of projRows) {
          const parsed = JSON.parse(String(r.data)) as Record<string, Record<string, unknown>>;
          for (const cell of Object.values(parsed)) {
            if (
              cell?.value &&
              typeof cell.value === 'object' &&
              Reflect.has(cell.value, '$historyValueId')
            ) {
              const oldCid = Number(Reflect.get(cell.value, '$historyValueId'));
              const val = liveEngine.unpackNode(liveEngine.readContentById(oldCid));
              cell.value = { $historyValueId: outEng.storePackedValue(val) };
            }
          }
          putProj.run(r.key, canonical(parsed));
        }

        if (mode === 'compact') {
          // 无损压缩模式：完整保留所有历史版本、稀疏发言时间表、头像指纹与缩略图、群成员反查索引
          for (const r of liveDb.prepare('SELECT * FROM member_activity_ts').all() as Array<{
            entity: string;
            member_key: string;
            field: number;
            observed_at: number;
            value: number;
          }>) {
            outEng.stmts.putActivityTs.run(
              r.entity,
              r.member_key,
              Number(r.field),
              Number(r.observed_at),
              Number(r.value),
            );
          }

          const versions = liveDb.prepare('SELECT * FROM versions ORDER BY id ASC').all() as Array<
            Record<string, unknown>
          >;
          expectedVersions = versions.length;
          const putVersion = outDb.prepare(
            'INSERT INTO versions(id,entity,category,source,scope,completeness,content_id,first_at,last_at,effective_id) VALUES(?,?,?,?,?,?,?,?,?,?)',
          );
          for (let idx = 0; idx < versions.length; idx++) {
            const r = versions[idx]!;
            const entityKey = String(r.entity);
            const category = String(r.category);
            const source = String(r.source);
            const scope = String(r.scope);
            const arrayStreamKey =
              category === 'members' ? `${entityKey}\0${category}\0${source}\0${scope}` : undefined;
            const rawVal = liveEngine.unpackNode(liveEngine.readContentById(Number(r.content_id)));
            const newCid = outEng.storePackedValue(rawVal, arrayStreamKey);
            let newEid: number | null = null;
            if (
              r.effective_id !== null &&
              r.effective_id !== undefined &&
              Number(r.effective_id) !== Number(r.content_id)
            ) {
              const effVal = liveEngine.unpackNode(
                liveEngine.readContentById(Number(r.effective_id)),
              );
              const eid = outEng.storePackedValue(effVal, arrayStreamKey);
              if (eid !== newCid) newEid = eid;
            }
            putVersion.run(
              Number(r.id),
              entityKey,
              category,
              source,
              scope,
              String(r.completeness),
              newCid,
              Number(r.first_at),
              Number(r.last_at),
              newEid,
            );
            const processed = idx + 1;
            if (processed % progressStep === 0 || processed === versions.length) {
              emitOptimization('reclaim', {
                type: 'progress',
                doneUnits: Math.min(totalUnits, Math.ceil(processed / progressStep)),
                totalUnits,
                stage: 'migrating',
              });
            }
          }

          const putAv = outDb.prepare('INSERT OR IGNORE INTO avatar_content VALUES(?,?)');
          for (const r of liveDb
            .prepare('SELECT version_id,hash FROM avatar_content')
            .all() as Array<{
            version_id: number;
            hash: string;
          }>) {
            putAv.run(Number(r.version_id), String(r.hash));
          }
          const putPend = outDb.prepare('INSERT OR IGNORE INTO avatar_pending VALUES(?,?)');
          for (const r of liveDb
            .prepare('SELECT version_id,url FROM avatar_pending')
            .all() as Array<{
            version_id: number;
            url: string;
          }>) {
            putPend.run(Number(r.version_id), String(r.url));
          }
          for (const r of liveDb.prepare('SELECT * FROM avatar_thumbnails').all() as Array<{
            hash: Uint8Array;
            codec: number;
            data: Uint8Array;
            bytes: number;
            last_used_at: number;
          }>) {
            outEng.stmts.putThumbnail.run(
              r.hash,
              Number(r.codec),
              r.data,
              Number(r.bytes),
              Number(r.last_used_at),
            );
          }

          // 重建 group_member_history_latest 到新 content_id
          for (const r of liveDb
            .prepare(
              'SELECT entity,uid,uin,version_id,at,content_id FROM group_member_history_latest',
            )
            .all() as Array<{
            entity: string;
            uid: string;
            uin: string;
            version_id: number;
            at: number;
            content_id: number;
          }>) {
            const val = liveEngine.unpackNode(liveEngine.readContentById(Number(r.content_id)));
            const newCid = outEng.storePackedValue(val);
            outEng.stmts.indexGroupMember.run(
              r.entity,
              r.uid,
              r.uin,
              Number(r.version_id),
              Number(r.at),
              newCid,
            );
          }
          const putProg = outDb.prepare(
            'INSERT OR REPLACE INTO group_member_history_progress VALUES(?,?,?)',
          );
          for (const r of liveDb
            .prepare('SELECT entity,version_id,row_offset FROM group_member_history_progress')
            .all() as Array<{ entity: string; version_id: number; row_offset: number }>) {
            putProg.run(r.entity, Number(r.version_id), Number(r.row_offset));
          }
          for (const r of liveDb
            .prepare('SELECT entity,hash,data,updated_at,source,codec FROM group_roster_snapshot')
            .all() as Array<{
            entity: string;
            hash: string;
            data: Uint8Array;
            updated_at: number;
            source: string;
            codec: number;
          }>) {
            outEng.stmts.putRosterSnapshot.run(
              r.entity,
              r.hash,
              r.data,
              Number(r.updated_at),
              r.source,
              Number(r.codec),
            );
          }
        } else {
          // pruneHistory 模式：按流取最新一条版本提升到 latest_cache（使用窗口函数避免乱序写入丢失），保留最新态、完整群名册与成员反查。
          expectedVersions = 0;
          const latestPerStream = liveDb
            .prepare(
              `WITH ranked AS (
                 SELECT *, ROW_NUMBER() OVER (
                   PARTITION BY entity,category,source,scope
                   ORDER BY last_at DESC, first_at DESC, id DESC
                 ) AS rn
                 FROM versions
               )
               SELECT id,entity,category,source,scope,completeness,content_id,first_at,last_at,effective_id
               FROM ranked WHERE rn=1`,
            )
            .all() as Array<Record<string, unknown>>;

          for (const vRow of latestPerStream) {
            const entityKey = String(vRow.entity);
            const category = String(vRow.category);
            const source = String(vRow.source);
            const scope = String(vRow.scope);
            const at = Number(vRow.last_at);
            const existingOut = outEng.stmts.getLatestCacheExact.get(
              entityKey,
              category,
              source,
              scope,
            ) as { updated_at: number } | undefined;
            if (!existingOut || at > Number(existingOut.updated_at)) {
              let val = liveEngine.versionValue(vRow, at);
              const latestAvatar = liveEngine.stmts.getLatestAvatarUrl.get(
                entityKey,
                category,
                source,
                scope,
              ) as { url: string; updated_at: number } | undefined;
              if (latestAvatar && isPlainObject(val) && typeof val.avatarUrl === 'string') {
                val = { ...val, avatarUrl: latestAvatar.url };
              }
              const packed = outEng.compressStandalone(val);
              outEng.stmts.putLatestCache.run(
                entityKey,
                category,
                source,
                scope,
                String(vRow.completeness),
                at,
                packed.codec,
                packed.data,
              );
              if (
                category === 'members' &&
                String(vRow.completeness) === 'complete' &&
                scope === '' &&
                entityKey.startsWith('group:') &&
                Array.isArray(val)
              ) {
                const raw = Buffer.from(JSON.stringify(val));
                const zipped = zstdCompress(raw);
                const codec = zipped.length < raw.length ? 2 : 0;
                const hash = `lc:${source}:${at}:${hashHexOf(packed.data.toString('base64'))}`;
                outEng.stmts.putRosterSnapshot.run(
                  entityKey,
                  hash,
                  codec === 2 ? zipped : raw,
                  at,
                  source,
                  codec,
                );
                // 同时确保群成员反查表包含最新完整名册成员
                for (const item of val) {
                  const ident = memberIdentityFromValue(item);
                  if (!ident) continue;
                  const newCid = outEng.storePackedValue(item);
                  outEng.stmts.indexGroupMember.run(entityKey, ident.uid, ident.uin, 0, at, newCid);
                }
              }
            }
          }

          // 保留既有成员反查索引（含已退群成员的最后名片；回填被拆入稀疏时序表的 lastSpeakTime/lastSentTime 防止归零）
          for (const r of liveDb
            .prepare('SELECT entity,uid,uin,at,content_id FROM group_member_history_latest')
            .all() as Array<{
            entity: string;
            uid: string;
            uin: string;
            at: number;
            content_id: number;
          }>) {
            const rawVal = liveEngine.unpackNode(liveEngine.readContentById(Number(r.content_id)));
            const hydratedVal = liveEngine.hydrateActivityValue(r.entity, rawVal, Number(r.at));
            const newCid = outEng.storePackedValue(hydratedVal);
            outEng.stmts.indexGroupMember.run(r.entity, r.uid, r.uin, 0, Number(r.at), newCid);
          }
        }

        outEng.flushOpenChunk(true);
        outDb.exec('COMMIT');
      } catch (err) {
        outDb.exec('ROLLBACK');
        throw err;
      }

      checkpointTruncateStrict(outDb, '整理临时库检查点');
      outVersions = Number(
        (outDb.prepare('SELECT COUNT(*) AS n FROM versions').get() as { n: number }).n,
      );
      outContents = Number(
        (outDb.prepare('SELECT COUNT(*) AS n FROM content').get() as { n: number }).n,
      );
      const check = outDb.prepare('PRAGMA quick_check(1)').get() as Record<string, unknown>;
      if (String(Object.values(check ?? {})[0] ?? '').toLowerCase() !== 'ok') {
        throw new Error('整理产物完整性校验失败');
      }
      outDb.close();
    } catch (err) {
      try {
        outDb.close();
      } catch {
        // ignore
      }
      removeSqliteSet(tmpPath);
      const reason = err instanceof Error ? err.message : String(err);
      emitOptimization(
        'reclaim',
        isDeferrableError(err)
          ? { type: 'deferred', reason, beforeBytes: updatedBeforeBytes }
          : { type: 'failed', reason },
      );
      throw err;
    }

    liveDb.close();
    try {
      atomicSwap(
        tmpPath,
        (reopened) => {
          const actualVersions = Number(
            (reopened.prepare('SELECT COUNT(*) AS n FROM versions').get() as { n: number }).n,
          );
          const actualAliases = Number(
            (reopened.prepare('SELECT COUNT(*) AS n FROM aliases').get() as { n: number }).n,
          );
          const actualProjections = Number(
            (reopened.prepare('SELECT COUNT(*) AS n FROM projections').get() as { n: number }).n,
          );
          if (
            actualVersions !== expectedVersions ||
            actualAliases !== expectedAliases ||
            actualProjections !== expectedProjections
          ) {
            throw new Error('空间整理核对不一致');
          }
        },
        'reclaim',
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      emitOptimization(
        'reclaim',
        isDeferrableError(err)
          ? { type: 'deferred', reason, beforeBytes: updatedBeforeBytes }
          : { type: 'failed', reason },
      );
      throw err;
    }

    const afterBytes = dbTotalBytes(dbPath);
    const reclaimedBytes = Math.max(0, updatedBeforeBytes - afterBytes);
    emitOptimization('reclaim', {
      type: 'complete',
      beforeBytes: updatedBeforeBytes,
      afterBytes,
      reclaimedBytes,
    });
    return {
      beforeBytes: updatedBeforeBytes,
      afterBytes,
      reclaimedBytes,
      mode,
      versions: outVersions,
      contents: outContents,
    };
  }

  // ---------------- Open DB (with V1 → V2 upgrade + dual-read fallback) ----------------

  const defaultBusyTimeout = 'PRAGMA busy_timeout=1000';
  let db: DatabaseInstance;
  let engine: ReturnType<typeof createEngine> | null = null;
  let v1Fallback = false;
  let v1FallbackReadOnly = false;
  let v1FallbackPath = dbPath;
  let migrationDeferredReason: string | null = null;
  let pendingV1Migration: { sourcePath: string; migratingFromLegacyFile: boolean } | null = null;
  let activeV1Migration: { abort: { aborted: boolean }; done: Promise<void> } | null = null;
  let activeReclaim: { abort: { aborted: boolean }; done: Promise<void> } | null = null;

  function ensureSamePathWritable(
    sourcePath: string,
    optSource: OptimizationSource,
    beforeBytes: number,
  ) {
    try {
      db.close();
    } catch {
      // ignore
    }
    let rwProbe: DatabaseInstance | undefined;
    try {
      rwProbe = new DatabaseSync(sourcePath);
      rwProbe.exec(defaultBusyTimeout);
      rwProbe.exec('BEGIN IMMEDIATE; ROLLBACK;');
      checkpointTruncateStrict(rwProbe, 'V1 升级检查点');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      emitOptimization(
        optSource,
        isDeferrableError(error)
          ? { type: 'deferred', reason, beforeBytes }
          : { type: 'failed', reason },
      );
      throw error;
    } finally {
      if (rwProbe) {
        try {
          rwProbe.close();
        } catch {
          // ignore
        }
      }
    }
    openV1ReadOnly(sourcePath);
  }

  function restoreHandleAfterV1Error(sourcePath: string) {
    try {
      db.prepare('SELECT 1').get();
      return;
    } catch {
      // fall through
    }
    try {
      if (existsSync(sourcePath)) {
        openV1ReadOnly(sourcePath);
      } else if (existsSync(dbPath)) {
        openV2();
      }
    } catch {
      // 尽量恢复句柄，绝不掩盖原始错误或导致未捕获异常
    }
  }

  function openV2() {
    db = new DatabaseSync(dbPath);
    db.exec(defaultBusyTimeout);
    createSchemaV2(db);
    engine = createEngine(db);
    v1Fallback = false;
    v1FallbackReadOnly = false;
    v1FallbackPath = dbPath;
    migrationDeferredReason = null;
  }

  function openV1ReadOnly(sourcePath: string) {
    db = openReadOnlyRecoverable(sourcePath);
    v1Fallback = true;
    v1FallbackReadOnly = true;
    v1FallbackPath = sourcePath;
  }

  // 启动阶段只做轻量探测并以 V1 只读兜底立即就绪，不阻塞消息循环；真正迁移由 migrateV1 分片推进。
  if (existsSync(dbPath)) {
    const probe = openReadOnlyRecoverable(dbPath);
    let isV1 = false;
    try {
      isV1 = isV1Database(probe);
    } catch (err) {
      try {
        probe.close();
      } catch {
        // ignore
      }
      throw err;
    }
    if (isV1) {
      db = probe;
      v1Fallback = true;
      v1FallbackReadOnly = true;
      v1FallbackPath = dbPath;
      pendingV1Migration = { sourcePath: dbPath, migratingFromLegacyFile: false };
    } else {
      probe.close();
      openV2();
    }
  } else if (legacyPath !== dbPath && existsSync(legacyPath) && dbTotalBytes(legacyPath) > 0) {
    const probe = openReadOnlyRecoverable(legacyPath);
    let isV1 = false;
    let isV2 = false;
    try {
      isV1 = isV1Database(probe);
      if (!isV1) isV2 = isV2Database(probe);
    } catch (err) {
      try {
        probe.close();
      } catch {
        // ignore
      }
      throw err;
    }
    if (isV1) {
      db = probe;
      v1Fallback = true;
      v1FallbackReadOnly = true;
      v1FallbackPath = legacyPath;
      pendingV1Migration = { sourcePath: legacyPath, migratingFromLegacyFile: true };
    } else if (isV2) {
      // 兼容早期过渡版本已在 `history.sqlite` 落盘的 V2 库：刷盘并原子改名至 `history.v2.sqlite`；
      // 若刷盘或改名失败必须暴露错误，绝不可静默新建空的 `history.v2.sqlite` 覆盖旧库入口。
      probe.close();
      const rwLegacy = new DatabaseSync(legacyPath);
      try {
        rwLegacy.exec(defaultBusyTimeout);
        checkpointTruncateStrict(rwLegacy, 'V2 文件迁移检查点');
      } finally {
        try {
          rwLegacy.close();
        } catch {
          // ignore
        }
      }
      const parentDir = dirname(dbPath);
      fsyncFile(legacyPath);
      renameSync(legacyPath, dbPath);
      unlinkQuiet(`${legacyPath}-wal`);
      unlinkQuiet(`${legacyPath}-shm`);
      fsyncDir(parentDir);
      openV2();
    } else {
      probe.close();
      openV2();
    }
  } else {
    openV2();
  }

  // 最小 V1 双读兜底（仅当 V1→V2 因低磁盘/锁竞争暂缓升级时生效）
  function dispatchV1Fallback(method: string, input: Record<string, unknown>): unknown {
    const getV1Content = db.prepare('SELECT codec,data FROM content WHERE hash=?');
    const entityV1 = (key: string) =>
      String(db.prepare('SELECT entity FROM aliases WHERE alias=?').get(key)?.entity ?? key);
    if (method === 'status') {
      return {
        schemaVersion: 1,
        recordingEnabled: false,
        versions: Number(
          (db.prepare('SELECT COUNT(*) AS n FROM versions').get() as { n: number }).n,
        ),
        contents: Number(
          (db.prepare('SELECT COUNT(*) AS n FROM content').get() as { n: number }).n,
        ),
        chunks: 0,
        latestCacheEntries: 0,
        activityPoints: 0,
        thumbnailBytes: 0,
        bytes: dbTotalBytes(v1FallbackPath),
        migrationDeferredReason,
      };
    }
    if (method === 'getRecordingEnabled') return false;
    if (method === 'list') {
      const key = entityV1(String(input.entity));
      const rows = db
        .prepare(
          "SELECT id,category,source,scope,completeness,first_at,last_at FROM versions WHERE entity=? AND (?='' OR category=?) ORDER BY first_at DESC,id DESC LIMIT ?",
        )
        .all(
          key,
          String(input.category ?? ''),
          String(input.category ?? ''),
          Number(input.limit ?? 30),
        );
      return { rows, nextBefore: null };
    }
    if (method === 'version') {
      const row = db
        .prepare('SELECT * FROM versions WHERE id=? AND entity=?')
        .get(Number(input.id), entityV1(String(input.entity))) as
        | Record<string, unknown>
        | undefined;
      if (!row) throw new Error('历史版本不存在或不属于该对象');
      const val = unpackV1(
        getV1Content,
        readV1Blob(getV1Content, String(row.effective_hash ?? row.hash)),
      );
      return { ...row, value: val };
    }
    if (method === 'previous') {
      const key = entityV1(String(input.entity));
      const row = db
        .prepare('SELECT * FROM versions WHERE id=? AND entity=?')
        .get(Number(input.id), key) as Record<string, unknown> | undefined;
      if (!row) throw new Error('历史版本不存在');
      const prev = db
        .prepare(
          'SELECT * FROM versions WHERE entity=? AND category=? AND source=? AND scope=? AND (first_at<? OR (first_at=? AND id<?)) ORDER BY first_at DESC,id DESC LIMIT 1',
        )
        .get(
          String(row.entity),
          String(row.category),
          String(row.source),
          String(row.scope),
          Number(row.first_at),
          Number(row.first_at),
          Number(row.id),
        ) as Record<string, unknown> | undefined;
      if (!prev) return null;
      const val = unpackV1(
        getV1Content,
        readV1Blob(getV1Content, String(prev.effective_hash ?? prev.hash)),
      );
      return { ...prev, value: val };
    }
    if (method === 'latest') {
      const key = entityV1(String(input.entity));
      const categories =
        Array.isArray(input.categories) && input.categories.length
          ? [...new Set(input.categories.map(String))]
          : [String(input.category)];
      const source = String(input.source);
      const scope = String(input.scope ?? '');
      const completeness = String(input.completeness ?? '');
      const stmt = db.prepare(
        "SELECT * FROM versions WHERE entity=? AND category=? AND source=? AND scope=? AND (?='' OR completeness=?) ORDER BY first_at DESC,id DESC LIMIT 1",
      );
      const hasLatestCache = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='latest_cache'").get(),
      );
      const cacheStmt = hasLatestCache
        ? db.prepare(
            "SELECT * FROM latest_cache WHERE entity=? AND category=? AND source=? AND scope=? AND (?='' OR completeness=?)",
          )
        : null;
      let bestVersion: Record<string, unknown> | undefined;
      let bestCache: Record<string, unknown> | undefined;
      for (const cat of categories) {
        const candidate = stmt.get(key, cat, source, scope, completeness, completeness) as
          | Record<string, unknown>
          | undefined;
        if (
          candidate &&
          (!bestVersion ||
            Number(candidate.last_at) > Number(bestVersion.last_at) ||
            (Number(candidate.last_at) === Number(bestVersion.last_at) &&
              Number(candidate.id) > Number(bestVersion.id)))
        ) {
          bestVersion = candidate;
        }
        const cacheRow = cacheStmt?.get(key, cat, source, scope, completeness, completeness) as
          | Record<string, unknown>
          | undefined;
        if (
          cacheRow &&
          (!bestCache || Number(cacheRow.updated_at) > Number(bestCache.updated_at))
        ) {
          bestCache = cacheRow;
        }
      }
      if (
        bestCache &&
        (!bestVersion || Number(bestCache.updated_at) >= Number(bestVersion.last_at))
      ) {
        const raw = Buffer.from(bestCache.data as Uint8Array);
        const val = JSON.parse(
          (Number(bestCache.codec) === 1 ? brotliDecompressSync(raw) : raw).toString('utf8'),
        );
        return {
          id: 0,
          entity: String(bestCache.entity),
          category: String(bestCache.category),
          source: String(bestCache.source),
          scope: String(bestCache.scope),
          completeness: String(bestCache.completeness),
          first_at: Number(bestCache.updated_at),
          last_at: Number(bestCache.updated_at),
          value: val,
        };
      }
      if (!bestVersion) return null;
      return {
        ...bestVersion,
        value: unpackV1(
          getV1Content,
          readV1Blob(getV1Content, String(bestVersion.effective_hash ?? bestVersion.hash)),
        ),
      };
    }
    if (method === 'latestGroupRoster') {
      const key = entityV1(`group:${String(input.code)}`);
      const row = db
        .prepare(
          "SELECT * FROM versions WHERE entity=? AND category='members' AND scope='' AND completeness='complete' ORDER BY last_at DESC,id DESC LIMIT 1",
        )
        .get(key) as Record<string, unknown> | undefined;
      if (!row) return null;
      return decode(
        unpackV1(getV1Content, readV1Blob(getV1Content, String(row.effective_hash ?? row.hash))),
      );
    }
    if (method === 'groups') {
      return db
        .prepare(
          "SELECT DISTINCT entity FROM versions WHERE category='members' AND completeness='complete' AND entity LIKE 'group:%'",
        )
        .all()
        .map((r) => String(r.entity).slice(6));
    }
    if (method === 'projections') {
      return Object.fromEntries(
        db
          .prepare('SELECT key,data FROM projections')
          .all()
          .map((row) => {
            const data = JSON.parse(String(row.data));
            for (const cell of Object.values(data) as Array<Record<string, unknown>>) {
              if (
                cell?.value &&
                typeof cell.value === 'object' &&
                Reflect.has(cell.value, '$historyValue')
              ) {
                cell.value = unpackV1(
                  getV1Content,
                  readV1Blob(getV1Content, String(Reflect.get(cell.value, '$historyValue'))),
                );
              }
            }
            return [row.key, data];
          }),
      );
    }
    if (method === 'flush') {
      if (!v1FallbackReadOnly) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      return null;
    }
    throw new Error(migrationDeferredReason ?? '旧库升级暂缓，请释放磁盘空间后重试');
  }

  parentPort!.on(
    'message',
    (message: { id: number; method: string; input: Record<string, unknown> }) => {
      const indexing = message.method === 'indexGroupMembers';
      try {
        if (message.method === 'abortV1Migration') {
          if (activeV1Migration) activeV1Migration.abort.aborted = true;
          if (activeReclaim) activeReclaim.abort.aborted = true;
          parentPort!.postMessage({ id: message.id, value: null });
          return;
        }
        if (message.method === 'migrateV1') {
          if (!pendingV1Migration) {
            parentPort!.postMessage({ id: message.id, value: { migrated: false } });
            return;
          }
          const plan = pendingV1Migration;
          pendingV1Migration = null;
          const abort = { aborted: false };
          const run = async () => {
            let reader: DatabaseInstance | undefined;
            try {
              const beforeBytes = dbTotalBytes(plan.sourcePath);
              const minFree =
                options.minFreeBytesForCompaction ??
                Math.max(4 * 1024 * 1024, Math.ceil(beforeBytes * 0.75));
              const freeBytes = getFreeBytes(dirname(dbPath));
              if (freeBytes < minFree) {
                const reason = `可用磁盘空间不足（需要至少 ${minFree} 字节，当前剩余 ${freeBytes} 字节）`;
                emitOptimization('v1-migration', { type: 'deferred', reason, beforeBytes });
                throw new Error(reason);
              }
              if (!plan.migratingFromLegacyFile) {
                ensureSamePathWritable(plan.sourcePath, 'v1-migration', beforeBytes);
              }
              reader = openReadOnlyRecoverable(plan.sourcePath);
              await migrateV1FileToV2Async(
                reader,
                'v1-migration',
                plan.sourcePath,
                abort,
                () => {
                  try {
                    db.close();
                  } catch {
                    // ignore
                  }
                },
                true,
              );
              openV2();
              parentPort!.postMessage({ id: message.id, value: { migrated: true } });
            } catch (err) {
              if (reader) {
                try {
                  reader.close();
                } catch {
                  // ignore
                }
              }
              const reason = err instanceof Error ? err.message : String(err);
              migrationDeferredReason = reason;
              restoreHandleAfterV1Error(plan.sourcePath);
              parentPort!.postMessage({
                id: message.id,
                value: {
                  migrated: false,
                  deferred: true,
                  aborted: abort.aborted,
                  reason,
                },
              });
            } finally {
              if (activeV1Migration?.abort === abort) activeV1Migration = null;
            }
          };
          const done = run();
          activeV1Migration = { abort, done };
          return;
        }
        if (message.method === 'close') {
          const finishClose = () => {
            try {
              if (!v1Fallback && engine) {
                try {
                  db.exec('BEGIN IMMEDIATE');
                  engine.flushOpenChunk(true);
                  db.exec('COMMIT');
                } catch {
                  try {
                    db.exec('ROLLBACK');
                  } catch {
                    // ignore
                  }
                }
                db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
                db.exec('PRAGMA incremental_vacuum(128)');
              }
              try {
                db.close();
              } catch {
                // ignore
              }
              parentPort!.postMessage({ id: message.id, value: null });
              parentPort!.close();
            } catch (error) {
              parentPort!.postMessage({
                id: message.id,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          };
          const pendingOps: Promise<void>[] = [];
          if (activeV1Migration) {
            activeV1Migration.abort.aborted = true;
            pendingOps.push(activeV1Migration.done);
          }
          if (activeReclaim) {
            activeReclaim.abort.aborted = true;
            pendingOps.push(activeReclaim.done);
          }
          if (pendingOps.length) {
            void Promise.allSettled(pendingOps).finally(finishClose);
            return;
          }
          finishClose();
          return;
        }
        if (message.method === 'reclaimSpace') {
          const mode =
            message.input?.mode === 'pruneHistory' ? 'pruneHistory' : ('compact' as const);
          const minFreeOverride =
            typeof message.input?.minFreeBytes === 'number'
              ? message.input.minFreeBytes
              : undefined;
          const previousReclaim = activeReclaim?.done;
          const abort = { aborted: false };
          const runReclaim = async () => {
            try {
              if (previousReclaim) await previousReclaim;
              if (activeV1Migration) await activeV1Migration.done;
              if (abort.aborted) throw new Error('账号关闭或退出，已暂缓迁移');
              if (v1Fallback) {
                const sourcePath = v1FallbackPath;
                const beforeBytes = dbTotalBytes(sourcePath);
                let reader: DatabaseInstance | undefined;
                try {
                  const minFree =
                    minFreeOverride ??
                    options.minFreeBytesForCompaction ??
                    Math.max(4 * 1024 * 1024, Math.ceil(beforeBytes * 0.75));
                  const freeBytes = getFreeBytes(dirname(dbPath));
                  if (freeBytes < minFree) {
                    const reason = `可用磁盘空间不足（需要至少 ${minFree} 字节，当前剩余 ${freeBytes} 字节）`;
                    emitOptimization('reclaim', { type: 'deferred', reason, beforeBytes });
                    throw new Error(reason);
                  }
                  if (sourcePath === dbPath) {
                    ensureSamePathWritable(sourcePath, 'reclaim', beforeBytes);
                  }
                  reader = openReadOnlyRecoverable(sourcePath);
                  await migrateV1FileToV2Async(
                    reader,
                    'reclaim',
                    sourcePath,
                    abort,
                    () => {
                      try {
                        db.close();
                      } catch {
                        // ignore
                      }
                    },
                    true,
                  );
                  openV2();
                } catch (err) {
                  if (reader) {
                    try {
                      reader.close();
                    } catch {
                      // ignore
                    }
                  }
                  restoreHandleAfterV1Error(sourcePath);
                  throw err;
                }
                if (mode === 'compact') {
                  const afterBytes = dbTotalBytes(dbPath);
                  const status = engine!.dispatch('status', {}) as {
                    versions: number;
                    contents: number;
                  };
                  parentPort!.postMessage({
                    id: message.id,
                    value: {
                      beforeBytes,
                      afterBytes,
                      reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
                      mode,
                      versions: status.versions,
                      contents: status.contents,
                    },
                  });
                  return;
                }
              }
              try {
                const result = reclaimSpaceV2(db, engine!, mode, minFreeOverride);
                openV2();
                parentPort!.postMessage({ id: message.id, value: result });
              } catch (err) {
                // 失败时确保 liveDb 重新可用
                try {
                  db.prepare('SELECT 1').get();
                } catch {
                  openV2();
                }
                throw err;
              }
            } catch (error) {
              parentPort!.postMessage({
                id: message.id,
                error: error instanceof Error ? error.message : String(error),
              });
            } finally {
              if (activeReclaim?.abort === abort) activeReclaim = null;
            }
          };
          const done = runReclaim();
          activeReclaim = { abort, done };
          return;
        }
        if (v1Fallback) {
          const value = dispatchV1Fallback(message.method, message.input);
          parentPort!.postMessage({ id: message.id, value });
          return;
        }
        const transactional = [
          'observe',
          'batch',
          'link',
          'projection',
          'migration',
          'importMetrics',
          'fieldSummary',
          'indexGroupMembers',
          'setRecordingEnabled',
          'searchFormerNames',
          'departedMembers',
          'lastInGroupRecord',
          'groupMembershipChanges',
        ].includes(message.method);
        if (indexing) db.exec('PRAGMA busy_timeout=0');
        if (transactional) db.exec('BEGIN IMMEDIATE');
        try {
          const value = engine!.dispatch(message.method, message.input);
          if (transactional) {
            engine!.flushOpenChunk(false);
            db.exec('COMMIT');
          }
          parentPort!.postMessage({ id: message.id, value });
        } catch (error) {
          if (transactional) {
            try {
              db.exec('ROLLBACK');
            } catch {
              // ignore
            }
          }
          engine!.resetVolatileCaches();
          throw error;
        }
      } catch (error) {
        if (indexing) {
          const sqliteCode = Number((error as { errcode?: number } | null)?.errcode) & 0xff;
          if (sqliteCode === 5 || sqliteCode === 6) {
            parentPort!.postMessage({ id: message.id, value: 'busy' });
            return;
          }
        }
        parentPort!.postMessage({
          id: message.id,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (indexing) {
          try {
            db.exec(defaultBusyTimeout);
          } catch {
            // ignore
          }
        }
      }
    },
  );
  parentPort!.postMessage({
    event: 'ready',
    v1MigrationPending: Boolean(pendingV1Migration),
  });
}

if (
  !isMainThread &&
  workerParentPort &&
  threadWorkerData &&
  typeof threadWorkerData === 'object' &&
  (threadWorkerData as { contactHistoryWorker?: boolean }).contactHistoryWorker === true
) {
  contactHistoryWorker(
    encodeContactValue,
    createRequire(import.meta.url),
    projectContactHistoryFields,
    decodeContactValue,
    createAtomicSwapFsyncHelpers,
  );
}
