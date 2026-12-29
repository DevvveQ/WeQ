import type { AccountServices } from '../../context/app_context';

type SpecialCareServices = {
  accountWrite: Pick<AccountServices['accountWrite'], 'friendRoster'>;
  webQuery: Pick<AccountServices['webQuery'], 'getSpecialCare'>;
};

export interface ContactSpecialCareResult {
  items: Array<{ uid: string; uin: string; name: string }>;
  fansCount: number | null;
}

const SPECIAL_CARE_CACHE_TTL_MS = 30 * 60 * 1000;
const SPECIAL_CARE_PARTIAL_TTL_MS = 5 * 60 * 1000;

interface SpecialCareCacheEntry {
  generation: number;
  pid: number | null;
  result?: ContactSpecialCareResult;
  expiresAt?: number;
  inflight?: Promise<ContactSpecialCareResult>;
}

const specialCareCache = new WeakMap<object, SpecialCareCacheEntry>();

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
    forceRefresh?: boolean;
    ttlMs?: number;
    now?: () => number;
  } = {},
): Promise<ContactSpecialCareResult> {
  const pid = options.pid ?? null;
  const now = options.now ?? Date.now;
  let entry = specialCareCache.get(services);
  if (!entry) {
    entry = { generation: 0, pid };
    specialCareCache.set(services, entry);
  }
  if (entry.pid !== pid) {
    entry.generation += 1;
    entry.pid = pid;
    entry.result = undefined;
    entry.expiresAt = undefined;
    entry.inflight = undefined;
  }
  if (
    !options.forceRefresh &&
    entry.result &&
    entry.expiresAt !== undefined &&
    now() < entry.expiresAt
  ) {
    return entry.result;
  }
  if (entry.inflight) return entry.inflight;

  const generation = entry.generation;
  const inflight = readContactSpecialCare(services).then(
    (result) => {
      if (entry.generation === generation && entry.pid === pid) {
        const ttl =
          options.ttlMs ??
          (result.fansCount === null ? SPECIAL_CARE_PARTIAL_TTL_MS : SPECIAL_CARE_CACHE_TTL_MS);
        entry.result = result;
        entry.expiresAt = now() + ttl;
        entry.inflight = undefined;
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

export function invalidateContactSpecialCare(services: object): void {
  const entry = specialCareCache.get(services);
  if (!entry) return;
  entry.generation += 1;
  entry.result = undefined;
  entry.expiresAt = undefined;
  entry.inflight = undefined;
}
