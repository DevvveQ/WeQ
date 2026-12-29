import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../../common/atomic_write';
import type { PageAvailability, ReportPageResult, ReportScope } from './types';

export function scopeKey(scope: ReportScope): string {
  return JSON.stringify(scope);
}

const maxPageBytes = 512 * 1024;
const retainedPages = 128;
const CACHE_ENVELOPE_VERSION = 2;

type CachedPageEnvelope = {
  __weqReportCacheV: typeof CACHE_ENVELOPE_VERSION;
  savedAt: number;
  dbRevision?: string;
  result: ReportPageResult;
};

/**
 * 源库的稳定文件身份（路径 + 设备号 + inode），不绑死 `-wal` / `-journal` 实时大小与修改时间。
 * 已封存的历史年份只依赖文件身份，确保 QQ 运行收新消息期间仍稳定落盘命中。
 */
export function reportDatabaseIdentity(path: string): string | undefined {
  try {
    const info = statSync(path, { bigint: true });
    return JSON.stringify([path, String(info.dev), String(info.ino)]);
  } catch {
    /* 无法识别源库文件身份时只使用本次运行的内存缓存。 */
    return undefined;
  }
}

export function reportDatabaseRevision(path: string) {
  try {
    const identity = (file: string) => {
      try {
        const info = statSync(file, { bigint: true });
        return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    };
    const main = identity(path);
    if (main)
      return JSON.stringify([path, main, identity(`${path}-wal`), identity(`${path}-journal`)]);
  } catch {
    /* 无法识别源库版本时只使用本次运行的内存缓存。 */
  }
}

export type ReportPageReadOptions = {
  /** 活跃年份（当年 / 历史以来）允许复用的最大缓存时长（毫秒）。省略则不按时间过期。 */
  maxAgeMs?: number;
  /** 最早可接受的落盘时间戳（毫秒），用于保证跨年封存前缓存过的数据在新年零点后至少刷新一次。 */
  minSavedAtMs?: number;
  /** 当前源库实时修订；若与落盘时一致（静态/离线库无新写入），即使超出 `maxAgeMs` 也可直接命中。 */
  currentRevision?: string;
  now?: () => number;
};

export type ReportPageSaveMeta = {
  savedAt?: number;
  dbRevision?: string;
};

export class ReportPageFiles {
  constructor(private readonly root: string) {}

  private path(key: string) {
    return join(this.root, `${createHash('sha256').update(key).digest('hex')}.json`);
  }

  async read(
    key: string,
    pageId: string,
    version: string,
    options: ReportPageReadOptions = {},
  ): Promise<ReportPageResult | undefined> {
    const path = this.path(key);
    try {
      const info = await stat(path);
      if (info.size > maxPageBytes) return;
      const raw = JSON.parse(await readFile(path, 'utf8')) as CachedPageEnvelope | ReportPageResult;
      let saved: ReportPageResult | undefined;
      let savedAt = info.mtimeMs;
      let dbRevision: string | undefined;
      if (
        raw &&
        typeof raw === 'object' &&
        '__weqReportCacheV' in raw &&
        raw.__weqReportCacheV === CACHE_ENVELOPE_VERSION
      ) {
        saved = raw.result;
        if (typeof raw.savedAt === 'number' && Number.isFinite(raw.savedAt)) savedAt = raw.savedAt;
        if (typeof raw.dbRevision === 'string') dbRevision = raw.dbRevision;
      } else {
        saved = raw as ReportPageResult;
      }
      if (
        saved?.pageId !== pageId ||
        saved.version !== version ||
        (saved.status !== 'ok' && saved.status !== 'unavailable')
      ) {
        return;
      }
      if (options.minSavedAtMs != null && savedAt < options.minSavedAtMs) {
        return;
      }
      if (options.maxAgeMs != null) {
        const unchanged =
          Boolean(options.currentRevision) &&
          Boolean(dbRevision) &&
          options.currentRevision === dbRevision;
        if (!unchanged) {
          const ageMs = (options.now ?? Date.now)() - savedAt;
          if (ageMs < 0 || ageMs >= options.maxAgeMs) return;
        }
      }
      return saved;
    } catch {
      /* 单页缓存不可用时重新计算。 */
    }
  }

  async save(key: string, result: ReportPageResult, meta: ReportPageSaveMeta = {}) {
    const envelope: CachedPageEnvelope = {
      __weqReportCacheV: CACHE_ENVELOPE_VERSION,
      savedAt: meta.savedAt ?? Date.now(),
      ...(meta.dbRevision ? { dbRevision: meta.dbRevision } : {}),
      result,
    };
    const json = JSON.stringify(envelope);
    if (Buffer.byteLength(json) > maxPageBytes) return;
    await writeFileAtomic(this.path(key), json);
    const files = (await readdir(this.root)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
    if (files.length <= retainedPages) return;
    const stamps = await Promise.all(
      files.map(async (name) => {
        const path = join(this.root, name);
        return { path, time: (await stat(path).catch(() => undefined))?.mtimeMs ?? 0 };
      }),
    );
    await Promise.all(
      stamps
        .sort((a, b) => b.time - a.time)
        .slice(retainedPages)
        .map(({ path }) => rm(path, { force: true })),
    );
  }
}

export type InFlightPageEntry = {
  key: string;
  controller: AbortController;
  signal: AbortSignal;
  promise: Promise<ReportPageResult>;
  waiters: number;
  foregroundWaiters: number;
  settled: boolean;
};

export class AnnualReportCache {
  private readonly pages = new Map<string, ReportPageResult>();
  private readonly inFlight = new Map<string, InFlightPageEntry>();
  private readonly availability = new Map<string, Promise<PageAvailability>>();

  getPage(key: string): ReportPageResult | undefined {
    return this.pages.get(key);
  }

  setPage(key: string, value: ReportPageResult): void {
    this.pages.set(key, value);
  }

  getInFlight(key: string): InFlightPageEntry | undefined {
    return this.inFlight.get(key);
  }

  setInFlight(key: string, value: InFlightPageEntry): void {
    this.inFlight.set(key, value);
  }

  deleteInFlight(key: string): void {
    this.inFlight.delete(key);
  }

  getAvailability(key: string): Promise<PageAvailability> | undefined {
    return this.availability.get(key);
  }

  setAvailability(key: string, value: Promise<PageAvailability>): void {
    this.availability.set(key, value);
  }

  deleteAvailability(key: string): void {
    this.availability.delete(key);
  }

  clear(): void {
    for (const entry of this.inFlight.values()) {
      entry.controller.abort();
    }
    this.pages.clear();
    this.inFlight.clear();
    this.availability.clear();
  }
}
