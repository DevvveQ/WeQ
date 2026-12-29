import { readFileSync, unlinkSync } from 'node:fs';
import { writeFileAtomicSync } from '@weq/service';
import type { AccountServices } from '../../context/app_context';

type SpecialCareServices = {
  accountWrite: Pick<AccountServices['accountWrite'], 'friendRoster'>;
  webQuery: Pick<AccountServices['webQuery'], 'getSpecialCare'>;
};

export interface ContactSpecialCareResult {
  items: Array<{ uid: string; uin: string; name: string }>;
  fansCount: number | null;
}

export interface ContactSpecialCareCacheConfig {
  uin: string;
  cacheFilePath: string;
}

const SPECIAL_CARE_CACHE_TTL_MS = 30 * 60 * 1000;
const SPECIAL_CARE_PARTIAL_TTL_MS = 5 * 60 * 1000;

interface SpecialCareCacheEntry {
  generation: number;
  pid: number | null;
  cacheFilePath?: string;
  result?: ContactSpecialCareResult;
  expiresAt?: number;
  inflight?: Promise<ContactSpecialCareResult>;
}

interface PersistedSpecialCareSnapshot {
  version: 1;
  uin: string;
  pid: number;
  fetchedAt: number;
  result: ContactSpecialCareResult;
}

const specialCareCache = new WeakMap<object, SpecialCareCacheEntry>();
const specialCareCacheConfig = new WeakMap<object, ContactSpecialCareCacheConfig>();

function isValidPid(pid: number | null | undefined): pid is number {
  return typeof pid === 'number' && Number.isFinite(pid) && pid > 0;
}

function parseDiskSnapshot(
  raw: string,
  expectedUin: string,
  expectedPid: number,
  now: number,
  ttlMs?: number,
): { result: ContactSpecialCareResult; expiresAt: number } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || record.uin !== expectedUin) return null;
  if (
    typeof record.pid !== 'number' ||
    !Number.isFinite(record.pid) ||
    Math.floor(record.pid) !== Math.floor(expectedPid)
  ) {
    return null;
  }
  if (
    typeof record.fetchedAt !== 'number' ||
    !Number.isFinite(record.fetchedAt) ||
    record.fetchedAt <= 0
  ) {
    return null;
  }
  const rawResult = record.result;
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) return null;
  const resultRecord = rawResult as Record<string, unknown>;
  if (!Array.isArray(resultRecord.items)) return null;
  if (
    resultRecord.fansCount !== null &&
    (typeof resultRecord.fansCount !== 'number' || !Number.isFinite(resultRecord.fansCount))
  ) {
    return null;
  }
  const items: ContactSpecialCareResult['items'] = [];
  for (const item of resultRecord.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (
      typeof row.uid !== 'string' ||
      typeof row.uin !== 'string' ||
      typeof row.name !== 'string'
    ) {
      return null;
    }
    items.push({ uid: row.uid, uin: row.uin, name: row.name });
  }
  const result: ContactSpecialCareResult = {
    items,
    fansCount: resultRecord.fansCount,
  };
  const ttl =
    ttlMs ?? (result.fansCount === null ? SPECIAL_CARE_PARTIAL_TTL_MS : SPECIAL_CARE_CACHE_TTL_MS);
  const elapsed = now - record.fetchedAt;
  if (elapsed < 0 || elapsed >= ttl) return null;
  return { result, expiresAt: record.fetchedAt + ttl };
}

function readDiskSnapshot(
  cacheFilePath: string | undefined,
  uin: string | undefined,
  pid: number | null,
  now: number,
  ttlMs?: number,
): { result: ContactSpecialCareResult; expiresAt: number } | null {
  if (!cacheFilePath || !uin || !isValidPid(pid)) return null;
  try {
    const raw = readFileSync(cacheFilePath, 'utf-8');
    return parseDiskSnapshot(raw, uin, pid, now, ttlMs);
  } catch {
    return null;
  }
}

function writeDiskSnapshot(
  cacheFilePath: string | undefined,
  uin: string | undefined,
  pid: number | null,
  fetchedAt: number,
  result: ContactSpecialCareResult,
): void {
  if (!cacheFilePath || !uin || !isValidPid(pid)) return;
  const payload: PersistedSpecialCareSnapshot = {
    version: 1,
    uin,
    pid: Math.floor(pid),
    fetchedAt,
    result: {
      items: result.items.map((item) => ({ uid: item.uid, uin: item.uin, name: item.name })),
      fansCount: result.fansCount,
    },
  };
  try {
    writeFileAtomicSync(cacheFilePath, JSON.stringify(payload));
  } catch {
    // 磁盘快照落盘失败不影响主流程返回。
  }
}

/** 为账号服务注册特别关心磁盘快照路径，供读写与失效路由自动共享。 */
export function registerContactSpecialCareCachePath(
  services: object,
  config: ContactSpecialCareCacheConfig,
): void {
  specialCareCacheConfig.set(services, {
    uin: config.uin,
    cacheFilePath: config.cacheFilePath,
  });
}

export async function readContactSpecialCare(
  services: SpecialCareServices,
): Promise<ContactSpecialCareResult> {
  const [roster, fansCount] = await Promise.all([
    services.accountWrite.friendRoster(false),
    // 空间只提供被关心人数，票据失败不能影响 QQ 好友名单。
    services.webQuery.getSpecialCare().then(
      (result) => result.fansCount,
      () => null,
    ),
  ]);
  return {
    items: roster.friends
      .filter((friend) => friend.specialCare.enabled === true)
      .map((friend) => ({ uid: friend.uid, uin: friend.uin, name: '' })),
    fansCount,
  };
}

/** 服务端按会话缓存特别关心结果并合并并发请求，避免重载/重连反复分页拉 0xfd4_1 与空间接口。 */
export async function readCachedContactSpecialCare(
  services: SpecialCareServices,
  options: {
    pid?: number | null;
    uin?: string;
    cacheFilePath?: string;
    forceRefresh?: boolean;
    ttlMs?: number;
    now?: () => number;
  } = {},
): Promise<ContactSpecialCareResult> {
  const pid = options.pid ?? null;
  const now = options.now ?? Date.now;
  const registered = specialCareCacheConfig.get(services);
  const cacheFilePath = options.cacheFilePath ?? registered?.cacheFilePath;
  const uin = options.uin ?? registered?.uin;
  let entry = specialCareCache.get(services);
  if (!entry) {
    entry = { generation: 0, pid, cacheFilePath };
    specialCareCache.set(services, entry);
  } else if (cacheFilePath) {
    entry.cacheFilePath = cacheFilePath;
  }
  if (entry.pid !== pid) {
    entry.generation += 1;
    entry.pid = pid;
    entry.result = undefined;
    entry.expiresAt = undefined;
    entry.inflight = undefined;
  }
  if (!options.forceRefresh) {
    if (entry.result && entry.expiresAt !== undefined && now() < entry.expiresAt) {
      return entry.result;
    }
    if (entry.inflight) return entry.inflight;
    const diskHit = readDiskSnapshot(cacheFilePath, uin, pid, now(), options.ttlMs);
    if (diskHit) {
      entry.result = diskHit.result;
      entry.expiresAt = diskHit.expiresAt;
      return diskHit.result;
    }
  } else {
    entry.generation += 1;
    entry.inflight = undefined;
  }

  const generation = entry.generation;
  const inflight = readContactSpecialCare(services).then(
    (result) => {
      if (entry.generation === generation && entry.pid === pid) {
        const fetchedAt = now();
        const ttl =
          options.ttlMs ??
          (result.fansCount === null ? SPECIAL_CARE_PARTIAL_TTL_MS : SPECIAL_CARE_CACHE_TTL_MS);
        entry.result = result;
        entry.expiresAt = fetchedAt + ttl;
        entry.inflight = undefined;
        writeDiskSnapshot(cacheFilePath, uin, pid, fetchedAt, result);
      }
      return result;
    },
    (error) => {
      if (entry.generation === generation && entry.inflight === inflight) {
        entry.inflight = undefined;
      }
      throw error;
    },
  );
  entry.inflight = inflight;
  return inflight;
}

export function invalidateContactSpecialCare(
  services: object,
  options?: { cacheFilePath?: string },
): void {
  const entry = specialCareCache.get(services);
  if (entry) {
    entry.generation += 1;
    entry.result = undefined;
    entry.expiresAt = undefined;
    entry.inflight = undefined;
  }
  const filePath =
    options?.cacheFilePath ??
    specialCareCacheConfig.get(services)?.cacheFilePath ??
    entry?.cacheFilePath;
  if (filePath) {
    try {
      unlinkSync(filePath);
    } catch {
      // 文件不存在或已清理时静默忽略。
    }
  }
}
