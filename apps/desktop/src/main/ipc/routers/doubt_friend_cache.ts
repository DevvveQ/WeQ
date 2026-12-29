import { readFileSync, unlinkSync } from 'node:fs';
import { writeFileAtomicSync } from '@weq/service';
import type { NoticeOperationWire } from '../../../shared/contact_notices';
import type { BuddyRequestWire } from '../serde';

export const DOUBT_FRIEND_CACHE_TTL_MS = 15 * 60 * 1000;
export const ONLINE_FRIEND_REQUEST_CACHE_TTL_MS = DOUBT_FRIEND_CACHE_TTL_MS;

export interface DoubtFriendCacheConfig {
  uin: string;
  cacheFilePath: string;
}

export interface ReadCachedDoubtFriendOptions {
  pid?: number | null;
  uin?: string;
  cacheFilePath?: string;
  forceRefresh?: boolean;
  ttlMs?: number;
  now?: () => number;
}

interface DoubtFriendCacheEntry {
  generation: number;
  pid: number | null;
  cacheFilePath?: string;
  operations?: NoticeOperationWire[];
  expiresAt?: number;
  inflight?: Promise<NoticeOperationWire[]>;
}

interface PersistedDoubtFriendSnapshot {
  version: 1;
  uin: string;
  pid: number;
  fetchedAt: number;
  operations: NoticeOperationWire[];
}

interface OnlineFriendRequestCacheEntry {
  generation: number;
  pid: number | null;
  cacheFilePath?: string;
  requests?: BuddyRequestWire[];
  expiresAt?: number;
  inflight?: Promise<BuddyRequestWire[]>;
}

interface PersistedOnlineFriendRequestSnapshot {
  version: 1;
  uin: string;
  pid: number;
  fetchedAt: number;
  requests: BuddyRequestWire[];
}

const doubtFriendCache = new WeakMap<object, DoubtFriendCacheEntry>();
const doubtFriendCacheConfig = new WeakMap<object, DoubtFriendCacheConfig>();
const onlineFriendRequestCache = new WeakMap<object, OnlineFriendRequestCacheEntry>();

function deriveOnlineFriendCachePath(doubtCacheFilePath: string | undefined): string | undefined {
  if (!doubtCacheFilePath) return undefined;
  return doubtCacheFilePath.endsWith('-doubt-friend.json')
    ? doubtCacheFilePath.replace(/-doubt-friend\.json$/, '-online-friend-requests.json')
    : `${doubtCacheFilePath}.online-friend-requests.json`;
}

function sanitizeBuddyRequestWire(raw: unknown): BuddyRequestWire | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (
    typeof row.timestamp !== 'number' ||
    !Number.isFinite(row.timestamp) ||
    typeof row.peerUid !== 'string' ||
    typeof row.nick !== 'string' ||
    typeof row.isAccepted !== 'number' ||
    !Number.isFinite(row.isAccepted) ||
    typeof row.verifyMsg !== 'string' ||
    typeof row.source !== 'string' ||
    typeof row.status !== 'number' ||
    !Number.isFinite(row.status) ||
    typeof row.sourceGroupCode !== 'string' ||
    typeof row.initiator !== 'number' ||
    !Number.isFinite(row.initiator)
  ) {
    return null;
  }
  return {
    timestamp: row.timestamp,
    peerUid: row.peerUid,
    nick: row.nick,
    isAccepted: row.isAccepted,
    verifyMsg: row.verifyMsg,
    source: row.source,
    status: row.status,
    sourceGroupCode: row.sourceGroupCode,
    initiator: row.initiator,
  };
}

function parseOnlineFriendDiskSnapshot(
  raw: string,
  expectedUin: string,
  expectedPid: number,
  now: number,
  ttlMs: number,
  allowExpired: boolean,
): { requests: BuddyRequestWire[]; expiresAt: number } | null {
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
  if (!Array.isArray(record.requests)) return null;
  const requests: BuddyRequestWire[] = [];
  for (const item of record.requests) {
    const clean = sanitizeBuddyRequestWire(item);
    if (!clean) return null;
    requests.push(clean);
  }
  if (!allowExpired) {
    const elapsed = now - record.fetchedAt;
    if (elapsed < 0 || elapsed >= ttlMs) return null;
  }
  return { requests, expiresAt: record.fetchedAt + ttlMs };
}

function readOnlineFriendDiskSnapshot(
  cacheFilePath: string | undefined,
  uin: string | undefined,
  pid: number | null,
  now: number,
  ttlMs: number,
  allowExpired: boolean,
): { requests: BuddyRequestWire[]; expiresAt: number } | null {
  if (!cacheFilePath || !uin || !isValidPid(pid)) return null;
  try {
    const raw = readFileSync(cacheFilePath, 'utf-8');
    return parseOnlineFriendDiskSnapshot(raw, uin, pid, now, ttlMs, allowExpired);
  } catch {
    return null;
  }
}

function writeOnlineFriendDiskSnapshot(
  cacheFilePath: string | undefined,
  uin: string | undefined,
  pid: number | null,
  fetchedAt: number,
  requests: BuddyRequestWire[],
): void {
  if (!cacheFilePath || !uin || !isValidPid(pid)) return;
  const cleanRows: BuddyRequestWire[] = [];
  for (const item of requests) {
    const clean = sanitizeBuddyRequestWire(item);
    if (clean) cleanRows.push(clean);
  }
  const payload: PersistedOnlineFriendRequestSnapshot = {
    version: 1,
    uin,
    pid: Math.floor(pid),
    fetchedAt,
    requests: cleanRows,
  };
  try {
    writeFileAtomicSync(cacheFilePath, JSON.stringify(payload));
  } catch {
    // 磁盘快照落盘失败不影响主流程返回。
  }
}

function isValidPid(pid: number | null | undefined): pid is number {
  return typeof pid === 'number' && Number.isFinite(pid) && pid > 0;
}

function sanitizeOperation(raw: unknown): NoticeOperationWire | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (
    typeof row.token !== 'string' ||
    typeof row.uid !== 'string' ||
    typeof row.uin !== 'string' ||
    typeof row.groupId !== 'string' ||
    typeof row.name !== 'string' ||
    typeof row.groupName !== 'string' ||
    typeof row.message !== 'string'
  ) {
    return null;
  }
  if (row.noticeId !== undefined && typeof row.noticeId !== 'string') return null;
  if (row.sequence !== undefined && typeof row.sequence !== 'string') return null;
  if (row.inboxCursor !== undefined && typeof row.inboxCursor !== 'string') return null;
  return {
    token: row.token,
    ...(row.noticeId !== undefined ? { noticeId: row.noticeId } : {}),
    ...(row.sequence !== undefined ? { sequence: row.sequence } : {}),
    ...(row.inboxCursor !== undefined ? { inboxCursor: row.inboxCursor } : {}),
    uid: row.uid,
    uin: row.uin,
    groupId: row.groupId,
    name: row.name,
    groupName: row.groupName,
    message: row.message,
  };
}

function parseDiskSnapshot(
  raw: string,
  expectedUin: string,
  expectedPid: number,
  now: number,
  ttlMs: number,
  allowExpired: boolean,
): { operations: NoticeOperationWire[]; expiresAt: number } | null {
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
  if (!Array.isArray(record.operations)) return null;
  const operations: NoticeOperationWire[] = [];
  for (const item of record.operations) {
    const clean = sanitizeOperation(item);
    if (!clean) return null;
    operations.push(clean);
  }
  if (!allowExpired) {
    const elapsed = now - record.fetchedAt;
    if (elapsed < 0 || elapsed >= ttlMs) return null;
  }
  return { operations, expiresAt: record.fetchedAt + ttlMs };
}

function readDiskSnapshot(
  cacheFilePath: string | undefined,
  uin: string | undefined,
  pid: number | null,
  now: number,
  ttlMs: number,
  allowExpired: boolean,
): { operations: NoticeOperationWire[]; expiresAt: number } | null {
  if (!cacheFilePath || !uin || !isValidPid(pid)) return null;
  try {
    const raw = readFileSync(cacheFilePath, 'utf-8');
    return parseDiskSnapshot(raw, uin, pid, now, ttlMs, allowExpired);
  } catch {
    return null;
  }
}

function writeDiskSnapshot(
  cacheFilePath: string | undefined,
  uin: string | undefined,
  pid: number | null,
  fetchedAt: number,
  operations: NoticeOperationWire[],
): void {
  if (!cacheFilePath || !uin || !isValidPid(pid)) return;
  const cleanOps: NoticeOperationWire[] = [];
  for (const item of operations) {
    const clean = sanitizeOperation(item);
    if (clean) cleanOps.push(clean);
  }
  const payload: PersistedDoubtFriendSnapshot = {
    version: 1,
    uin,
    pid: Math.floor(pid),
    fetchedAt,
    operations: cleanOps,
  };
  try {
    writeFileAtomicSync(cacheFilePath, JSON.stringify(payload));
  } catch {
    // 磁盘快照落盘失败不影响主流程返回。
  }
}

/** 为账号服务注册可疑好友申请磁盘快照路径，供路由读/失效自动共享。 */
export function registerDoubtFriendCachePath(
  services: object,
  config: DoubtFriendCacheConfig,
): void {
  doubtFriendCacheConfig.set(services, {
    uin: config.uin,
    cacheFilePath: config.cacheFilePath,
  });
}

/** 读取同 `uin + pid` 的已有快照（允许过期，用于后台熔断时的静默降级回退）。 */
export function readStaleDoubtFriendSnapshot(
  services: object,
  options: {
    pid?: number | null;
    uin?: string;
    cacheFilePath?: string;
    now?: () => number;
  } = {},
): NoticeOperationWire[] | null {
  const pid = options.pid ?? null;
  const entry = doubtFriendCache.get(services);
  if (entry && entry.pid === pid && entry.operations) {
    return entry.operations;
  }
  const registered = doubtFriendCacheConfig.get(services);
  const cacheFilePath = options.cacheFilePath ?? registered?.cacheFilePath ?? entry?.cacheFilePath;
  const uin = options.uin ?? registered?.uin;
  const disk = readDiskSnapshot(
    cacheFilePath,
    uin,
    pid,
    (options.now ?? Date.now)(),
    DOUBT_FRIEND_CACHE_TTL_MS,
    true,
  );
  return disk?.operations ?? null;
}

/** 服务端按 `uin + pid` 缓存可疑好友申请列表并合并并发请求，跨同 PID 重启复用磁盘快照。 */
export async function readCachedDoubtFriendInbox(
  services: object,
  options: ReadCachedDoubtFriendOptions,
  fetchFn: () => Promise<NoticeOperationWire[]>,
): Promise<NoticeOperationWire[]> {
  const pid = options.pid ?? null;
  const now = options.now ?? Date.now;
  const ttlMs =
    options.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? Math.floor(options.ttlMs)
      : DOUBT_FRIEND_CACHE_TTL_MS;
  const registered = doubtFriendCacheConfig.get(services);
  const cacheFilePath = options.cacheFilePath ?? registered?.cacheFilePath;
  const uin = options.uin ?? registered?.uin;

  let entry = doubtFriendCache.get(services);
  if (!entry) {
    entry = { generation: 0, pid, cacheFilePath };
    doubtFriendCache.set(services, entry);
  } else if (cacheFilePath) {
    entry.cacheFilePath = cacheFilePath;
  }
  if (entry.pid !== pid) {
    entry.generation += 1;
    entry.pid = pid;
    entry.operations = undefined;
    entry.expiresAt = undefined;
    entry.inflight = undefined;
  }

  if (!options.forceRefresh) {
    if (entry.operations && entry.expiresAt !== undefined && now() < entry.expiresAt) {
      return entry.operations;
    }
    if (entry.inflight) return entry.inflight;
    const diskHit = readDiskSnapshot(cacheFilePath, uin, pid, now(), ttlMs, false);
    if (diskHit) {
      entry.operations = diskHit.operations;
      entry.expiresAt = diskHit.expiresAt;
      return diskHit.operations;
    }
  } else {
    entry.generation += 1;
    entry.inflight = undefined;
  }

  const generation = entry.generation;
  const inflight = fetchFn().then(
    (operations) => {
      if (entry.generation === generation && entry.pid === pid) {
        const fetchedAt = now();
        entry.operations = operations;
        entry.expiresAt = fetchedAt + ttlMs;
        entry.inflight = undefined;
        writeDiskSnapshot(cacheFilePath, uin, pid, fetchedAt, operations);
      }
      return operations;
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

/** 读取普通好友申请同 `uin + pid` 的已有快照（允许过期，用于后台熔断降级回退）。 */
export function readStaleOnlineFriendRequests(
  services: object,
  options: {
    pid?: number | null;
    uin?: string;
    cacheFilePath?: string;
    now?: () => number;
  } = {},
): BuddyRequestWire[] | null {
  const pid = options.pid ?? null;
  const entry = onlineFriendRequestCache.get(services);
  if (entry && entry.pid === pid && entry.requests) {
    return entry.requests;
  }
  const registered = doubtFriendCacheConfig.get(services);
  const cacheFilePath =
    options.cacheFilePath ??
    deriveOnlineFriendCachePath(registered?.cacheFilePath) ??
    entry?.cacheFilePath;
  const uin = options.uin ?? registered?.uin;
  const disk = readOnlineFriendDiskSnapshot(
    cacheFilePath,
    uin,
    pid,
    (options.now ?? Date.now)(),
    ONLINE_FRIEND_REQUEST_CACHE_TTL_MS,
    true,
  );
  return disk?.requests ?? null;
}

/** 服务端按 `uin + pid` 缓存普通好友在线申请列表并合并并发请求，跨同 PID 重启复用磁盘快照。 */
export async function readCachedOnlineFriendRequests(
  services: object,
  options: ReadCachedDoubtFriendOptions,
  fetchFn: () => Promise<BuddyRequestWire[]>,
): Promise<BuddyRequestWire[]> {
  const pid = options.pid ?? null;
  const now = options.now ?? Date.now;
  const ttlMs =
    options.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? Math.floor(options.ttlMs)
      : ONLINE_FRIEND_REQUEST_CACHE_TTL_MS;
  const registered = doubtFriendCacheConfig.get(services);
  const cacheFilePath =
    options.cacheFilePath ?? deriveOnlineFriendCachePath(registered?.cacheFilePath);
  const uin = options.uin ?? registered?.uin;

  let entry = onlineFriendRequestCache.get(services);
  if (!entry) {
    entry = { generation: 0, pid, cacheFilePath };
    onlineFriendRequestCache.set(services, entry);
  } else if (cacheFilePath) {
    entry.cacheFilePath = cacheFilePath;
  }
  if (entry.pid !== pid) {
    entry.generation += 1;
    entry.pid = pid;
    entry.requests = undefined;
    entry.expiresAt = undefined;
    entry.inflight = undefined;
  }

  if (!options.forceRefresh) {
    if (entry.requests && entry.expiresAt !== undefined && now() < entry.expiresAt) {
      return entry.requests;
    }
    if (entry.inflight) return entry.inflight;
    const diskHit = readOnlineFriendDiskSnapshot(cacheFilePath, uin, pid, now(), ttlMs, false);
    if (diskHit) {
      entry.requests = diskHit.requests;
      entry.expiresAt = diskHit.expiresAt;
      return diskHit.requests;
    }
  } else {
    entry.generation += 1;
    entry.inflight = undefined;
  }

  const generation = entry.generation;
  const inflight = fetchFn().then(
    (requests) => {
      if (entry.generation === generation && entry.pid === pid) {
        const fetchedAt = now();
        entry.requests = requests;
        entry.expiresAt = fetchedAt + ttlMs;
        entry.inflight = undefined;
        writeOnlineFriendDiskSnapshot(cacheFilePath, uin, pid, fetchedAt, requests);
      }
      return requests;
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

export function invalidateDoubtFriendCache(
  services: object,
  options?: { cacheFilePath?: string },
): void {
  const entry = doubtFriendCache.get(services);
  if (entry) {
    entry.generation += 1;
    entry.operations = undefined;
    entry.expiresAt = undefined;
    entry.inflight = undefined;
  }
  const onlineEntry = onlineFriendRequestCache.get(services);
  if (onlineEntry) {
    onlineEntry.generation += 1;
    onlineEntry.requests = undefined;
    onlineEntry.expiresAt = undefined;
    onlineEntry.inflight = undefined;
  }
  const filePath =
    options?.cacheFilePath ??
    doubtFriendCacheConfig.get(services)?.cacheFilePath ??
    entry?.cacheFilePath;
  const onlineFilePath =
    deriveOnlineFriendCachePath(
      options?.cacheFilePath ?? doubtFriendCacheConfig.get(services)?.cacheFilePath,
    ) ?? onlineEntry?.cacheFilePath;
  for (const target of [filePath, onlineFilePath]) {
    if (!target) continue;
    try {
      unlinkSync(target);
    } catch {
      // 文件不存在或已清理时静默忽略。
    }
  }
}

/** 实时业务事件包含好友申请或好友新增通知时立即失效可疑好友申请缓存。 */
export function invalidateDoubtFriendCacheForLiveBusiness(
  services: object | null | undefined,
  events: ReadonlyArray<{ kind: string }>,
): boolean {
  if (!services) return false;
  if (!events.some((event) => event.kind === 'friend-request' || event.kind === 'friend-add')) {
    return false;
  }
  invalidateDoubtFriendCache(services);
  return true;
}

/**
 * 为 `mountContactNoticeWatch` 包装 `'friend'` 变更回调：
 * 首次建立基线快照不触发失效（保留跨重启磁盘快照），后续真实变更立即失效。
 */
export function createContactNoticeDoubtFriendInvalidator(
  getServices: () => object | null | undefined,
): (kind: string) => boolean {
  let friendBaselineSeen = false;
  return (kind) => {
    if (kind !== 'friend') return false;
    if (!friendBaselineSeen) {
      friendBaselineSeen = true;
      return false;
    }
    const services = getServices();
    if (!services) return false;
    invalidateDoubtFriendCache(services);
    return true;
  };
}
