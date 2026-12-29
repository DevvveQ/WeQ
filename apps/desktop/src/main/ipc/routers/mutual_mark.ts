/**
 * `account.mutualMark.*` —— 好友/群友互动标识（任务 / 惊喜 / 限定 / 幸运字符）。
 *
 * 数据来自 ti.qq.com 的互动标识聚合页（`getFriendMutualMark`），要该账号的
 * QQ 票据（skey / p_skey @ ti.qq.com），因此必须在线实例发包。与 peerHome
 * 一样不预先按 qqOnline 短路 —— 一律先打一次，让服务端告诉我们行不行；
 * 失败统一转成「需要在线实例」的提示，底层票据错误不透给前端。
 *
 * 为避免反复点开好友资料卡连打 `ti.qq.com`，这里按 `(accountUin, configId, targetUin)`
 * 做内存 TTL 缓存（15 分钟）与并发单飞（in-flight dedup）；异常结果不缓存，
 * 账号切换或销毁时清理缓存并阻止在途旧请求回填。
 */
import { OperationError, type FriendMutualMark } from '@weq/service';

import { z } from 'zod/v3';
import {
  getAppContext,
  requireAttachEnabled,
  type AccountServices,
} from '../../context/app_context';
import { procedure, router } from '../trpc';

/** 互动标识内存缓存有效期（15 分钟）。 */
export const MUTUAL_MARK_CACHE_TTL_MS = 15 * 60 * 1000;

const MAX_CACHE_ENTRIES = 512;

interface MutualMarkCacheEntry {
  value: FriendMutualMark;
  expiresAt: number;
  accountUin: string;
  configId: string;
  services: AccountServices;
}

interface MutualMarkInFlightEntry {
  promise: Promise<FriendMutualMark>;
  accountUin: string;
  configId: string;
  services: AccountServices;
}

const cache = new Map<string, MutualMarkCacheEntry>();
const inFlight = new Map<string, MutualMarkInFlightEntry>();
const accountEpoch = new Map<string, number>();
let globalEpoch = 0;

function cacheKey(accountUin: string, configId: string, targetUin: string): string {
  return `${accountUin}\0${configId}\0${targetUin}`;
}

function isMatchingSession(
  services: AccountServices,
  accountUin: string,
  configId: string,
): boolean {
  const ctx = getAppContext();
  if (ctx.services !== services) return false;
  const currentUin = ctx.account?.context.uin != null ? String(ctx.account.context.uin) : '';
  if (currentUin !== accountUin) return false;
  const currentConfigId = services.accountConfig.getRecord()?.configId ?? '';
  return currentConfigId === configId;
}

function setCacheEntry(key: string, entry: MutualMarkCacheEntry): void {
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
    const now = Date.now();
    for (const [existingKey, existing] of cache) {
      if (existing.expiresAt <= now) cache.delete(existingKey);
    }
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
  }
  cache.set(key, entry);
}

/**
 * 清理互动标识内存缓存与在途记录。
 *
 * - 传入 `accountUin` 时仅清理该账号并递增该账号纪元（避免影响多窗口下的其它账号）；
 * - 省略时清空全部缓存并递增全局纪元。
 */
export function clearMutualMarkCache(accountUin?: string | null): void {
  const normalized = accountUin != null ? String(accountUin).trim() : '';
  if (!normalized) {
    cache.clear();
    inFlight.clear();
    accountEpoch.clear();
    globalEpoch += 1;
    return;
  }
  for (const [key, entry] of cache) {
    if (entry.accountUin === normalized) cache.delete(key);
  }
  for (const [key, entry] of inFlight) {
    if (entry.accountUin === normalized) inFlight.delete(key);
  }
  accountEpoch.set(normalized, (accountEpoch.get(normalized) ?? 0) + 1);
}

function requireServices(): AccountServices {
  const ctx = getAppContext();
  if (!ctx.services) {
    throw new OperationError(
      'No account session open — call bootstrap.openAccount first.',
      'expected',
    );
  }
  return ctx.services;
}

const MUTUAL_MARK_HINT =
  '获取失败 —— 互动标识要拿该账号的 QQ 票据去查，请确认这个账号的 QQ 客户端正在运行。';

export const mutualMarkRouter = router({
  /** 查 `uin` 与你之间的互动标识（任务 / 惊喜 / 限定 / 幸运字符）。 */
  get: procedure
    .input(
      z.object({
        uin: z.string().regex(/^\d{5,}$/),
        expectedAccountUin: z.string().optional(),
        expectedAccountConfigId: z.string().optional(),
      }),
    )
    .query(async ({ input }) => {
      requireAttachEnabled();
      const services = requireServices();
      const check = () => {
        const ctx = getAppContext();
        if (
          ctx.services !== services ||
          (input.expectedAccountUin &&
            String(ctx.account?.context.uin) !== input.expectedAccountUin) ||
          (input.expectedAccountConfigId &&
            services.accountConfig.getRecord()?.configId !== input.expectedAccountConfigId)
        )
          throw new Error('账号已切换，请重新打开互动标识。');
      };
      check();

      const ctx = getAppContext();
      const accountUin = ctx.account?.context.uin != null ? String(ctx.account.context.uin) : '';
      const configId = services.accountConfig.getRecord()?.configId ?? '';

      if (!accountUin) {
        const result = await services.webQuery.getFriendMutualMark(input.uin).catch(() => {
          throw new Error(MUTUAL_MARK_HINT);
        });
        check();
        return result;
      }

      const key = cacheKey(accountUin, configId, input.uin);
      const now = Date.now();
      const cached = cache.get(key);
      if (cached) {
        if (cached.expiresAt > now && cached.services === services) {
          return cached.value;
        }
        cache.delete(key);
      }

      let pending = inFlight.get(key);
      if (!pending || pending.services !== services) {
        const startGlobalEpoch = globalEpoch;
        const startAccountEpoch = accountEpoch.get(accountUin) ?? 0;
        const created: MutualMarkInFlightEntry = {
          accountUin,
          configId,
          services,
          promise: services.webQuery.getFriendMutualMark(input.uin).then((value) => {
            if (
              globalEpoch === startGlobalEpoch &&
              (accountEpoch.get(accountUin) ?? 0) === startAccountEpoch &&
              isMatchingSession(services, accountUin, configId)
            ) {
              setCacheEntry(key, {
                value,
                expiresAt: Date.now() + MUTUAL_MARK_CACHE_TTL_MS,
                accountUin,
                configId,
                services,
              });
            }
            return value;
          }),
        };
        void created.promise.then(
          () => {
            if (inFlight.get(key) === created) inFlight.delete(key);
          },
          () => {
            if (inFlight.get(key) === created) inFlight.delete(key);
          },
        );
        inFlight.set(key, created);
        pending = created;
      }

      const result = await pending.promise.catch(() => {
        throw new Error(MUTUAL_MARK_HINT);
      });
      check();
      return result;
    }),
});
