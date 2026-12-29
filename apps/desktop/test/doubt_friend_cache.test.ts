// @vitest-environment node
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AutoOnlineCircuitOpenError, currentOnlineRequestOrigin } from '@weq/service';
import type { NoticeOperationWire } from '../src/shared/contact_notices';
import {
  createContactNoticeDoubtFriendInvalidator,
  DOUBT_FRIEND_CACHE_TTL_MS,
  invalidateDoubtFriendCache,
  invalidateDoubtFriendCacheForLiveBusiness,
  readCachedDoubtFriendInbox,
  registerDoubtFriendCachePath,
} from '../src/main/ipc/routers/doubt_friend_cache';
import { createQQActionsRouter, type QQActionServices } from '../src/main/ipc/routers/qq_actions';

vi.mock('../src/main/context/app_context', () => ({
  accountEventBus: new EventEmitter(),
  getAppContext: () => ({ account: null, services: null }),
  requirePlatform: () => ({ appDataRoot: () => undefined }),
}));

function sampleOperations(uid = 'u_doubt'): NoticeOperationWire[] {
  return [
    {
      token: uid,
      noticeId: `doubt-buddy-request:${uid}`,
      uid,
      uin: '',
      groupId: '',
      name: '可疑申请',
      message: '你好 验证',
      groupName: '',
    },
  ];
}

function routerFixture(options: { pid?: number; cacheFilePath?: string } = {}) {
  const record = { uin: '10001', qqPid: options.pid ?? 300 };
  const s = {
    accountConfig: { getRecord: () => record },
    accountWrite: {
      selfIdentity: () => ({ uin: '10001', uid: 'u_self' }),
      friendCategoryFromCloud: vi.fn(async () => ({ state: 'confirmed' as const })),
    },
    profile: {
      listBuddyRequests: vi.fn(async () => [
        {
          peerUid: 'u_friend',
          isAccepted: 0,
          initiator: 0,
          status: 1,
          nick: '申请人',
          verifyMsg: '你好',
          timestamp: 100,
        },
      ]),
      listDoubtFriendRequests: vi.fn(async () => [
        { uid: 'u_doubt', nick: '可疑申请', message: '你好', reason: '验证', requestTime: 0 },
      ]),
      handleFriendRequest: vi.fn(async () => {}),
      approveDoubtFriendRequest: vi.fn(async () => {}),
      rejectDoubtFriendRequest: vi.fn(async () => {}),
      getBuddy: vi.fn(async () => null),
      getIdentity: vi.fn(async (uid: string) => ({
        uid,
        uin: '',
        nick: '',
        card: '',
        remark: '',
        avatarUrl: '',
        error: null,
      })),
    },
  };
  if (options.cacheFilePath) {
    registerDoubtFriendCachePath(s, { uin: '10001', cacheFilePath: options.cacheFilePath });
  }
  const services = s as unknown as QQActionServices;
  const caller = createQQActionsRouter(
    () => services,
    () => services,
  ).createCaller({});
  const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' };
  return { s, record, caller, binding };
}

describe('可疑好友申请同 pid 磁盘快照缓存', () => {
  it('跨重启同 pid 15 分钟内命中磁盘快照（0 次 OIDB），超期与换 pid 自动失效', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-doubt-friend-cache-'));
    try {
      const cacheFilePath = join(dir, 'doubt-friends.json');
      let current = 10_000_000;
      const now = () => current;

      const firstServices = {};
      registerDoubtFriendCachePath(firstServices, { uin: '10001', cacheFilePath });
      const fetchFirst = vi.fn(async () => sampleOperations('u_doubt_1'));
      const first = await readCachedDoubtFriendInbox(firstServices, { pid: 500, now }, fetchFirst);
      expect(first).toEqual(sampleOperations('u_doubt_1'));
      expect(fetchFirst).toHaveBeenCalledTimes(1);

      const persisted = JSON.parse(readFileSync(cacheFilePath, 'utf-8'));
      expect(persisted).toEqual({
        version: 1,
        uin: '10001',
        pid: 500,
        fetchedAt: 10_000_000,
        operations: sampleOperations('u_doubt_1'),
      });

      // 重启后新 services 实例、同 pid、14 分钟内：直接命中磁盘快照，0 次 OIDB。
      current += DOUBT_FRIEND_CACHE_TTL_MS - 60_000;
      const restartedServices = {};
      registerDoubtFriendCachePath(restartedServices, { uin: '10001', cacheFilePath });
      const fetchRestarted = vi.fn(async () => sampleOperations('u_doubt_2'));
      const hit = await readCachedDoubtFriendInbox(
        restartedServices,
        { pid: 500, now },
        fetchRestarted,
      );
      expect(hit).toEqual(sampleOperations('u_doubt_1'));
      expect(fetchRestarted).not.toHaveBeenCalled();

      // 换 pid 失效并重新拉取。
      const switchedPid = {};
      registerDoubtFriendCachePath(switchedPid, { uin: '10001', cacheFilePath });
      const fetchSwitched = vi.fn(async () => sampleOperations('u_doubt_3'));
      const refreshed = await readCachedDoubtFriendInbox(
        switchedPid,
        { pid: 501, now },
        fetchSwitched,
      );
      expect(refreshed).toEqual(sampleOperations('u_doubt_3'));
      expect(fetchSwitched).toHaveBeenCalledTimes(1);

      // 超过 15 分钟 TTL 后重新拉取。
      current += DOUBT_FRIEND_CACHE_TTL_MS + 1;
      const fetchExpired = vi.fn(async () => sampleOperations('u_doubt_4'));
      const afterExpiry = await readCachedDoubtFriendInbox(
        switchedPid,
        { pid: 501, now },
        fetchExpired,
      );
      expect(afterExpiry).toEqual(sampleOperations('u_doubt_4'));
      expect(fetchExpired).toHaveBeenCalledTimes(1);

      // 损坏的磁盘 JSON 容错回退。
      writeFileSync(cacheFilePath, 'not-json', 'utf-8');
      const corruptServices = {};
      registerDoubtFriendCachePath(corruptServices, { uin: '10001', cacheFilePath });
      const fetchCorrupt = vi.fn(async () => sampleOperations('u_doubt_5'));
      expect(
        await readCachedDoubtFriendInbox(corruptServices, { pid: 501, now }, fetchCorrupt),
      ).toEqual(sampleOperations('u_doubt_5'));
      expect(fetchCorrupt).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('并发读取合并为一次上游请求，invalidate 与 forceRefresh 正常穿透', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-doubt-friend-dedupe-'));
    try {
      const cacheFilePath = join(dir, 'doubt-friends.json');
      const services = {};
      registerDoubtFriendCachePath(services, { uin: '10001', cacheFilePath });

      const deferred = Promise.withResolvers<NoticeOperationWire[]>();
      const fetchFn = vi.fn(() => deferred.promise);
      const p1 = readCachedDoubtFriendInbox(services, { pid: 600 }, fetchFn);
      const p2 = readCachedDoubtFriendInbox(services, { pid: 600 }, fetchFn);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      deferred.resolve(sampleOperations('u_concurrent'));
      expect(await Promise.all([p1, p2])).toEqual([
        sampleOperations('u_concurrent'),
        sampleOperations('u_concurrent'),
      ]);

      // forceRefresh 穿透缓存。
      const fetchForced = vi.fn(async () => sampleOperations('u_forced'));
      expect(
        await readCachedDoubtFriendInbox(services, { pid: 600, forceRefresh: true }, fetchForced),
      ).toEqual(sampleOperations('u_forced'));
      expect(fetchForced).toHaveBeenCalledTimes(1);

      // invalidate 清理内存与磁盘快照（容错 ENOENT）。
      invalidateDoubtFriendCache(services);
      expect(existsSync(cacheFilePath)).toBe(false);
      expect(() => invalidateDoubtFriendCache(services)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('qqActions 路由：自动读取走缓存且标记 auto，manual 强制刷新，处理好友申请后失效，熔断静默回退', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-doubt-friend-router-'));
    try {
      const cacheFilePath = join(dir, 'doubt-friends.json');
      const f = routerFixture({ pid: 700, cacheFilePath });
      const origins: string[] = [];
      f.s.profile.listDoubtFriendRequests.mockImplementation(async () => {
        origins.push(currentOnlineRequestOrigin());
        return [
          { uid: 'u_doubt', nick: '可疑申请', message: '你好', reason: '验证', requestTime: 0 },
        ];
      });

      // 首次自动读取走 auto 并落盘，二次自动读取命中缓存。
      const first = await f.caller.requestInbox({ ...f.binding, kind: 'doubtFriend' });
      expect(first.operations).toHaveLength(1);
      expect(origins).toEqual(['auto']);

      const cached = await f.caller.requestInbox({ ...f.binding, kind: 'doubtFriend' });
      expect(cached.operations).toEqual(first.operations);
      expect(f.s.profile.listDoubtFriendRequests).toHaveBeenCalledTimes(1);

      // manual: true 穿透缓存且使用 user 来源。
      await f.caller.requestInbox({ ...f.binding, kind: 'doubtFriend', manual: true });
      expect(f.s.profile.listDoubtFriendRequests).toHaveBeenCalledTimes(2);
      expect(origins).toEqual(['auto', 'user']);

      // 处理可疑好友申请后失效内存与磁盘快照。
      await f.caller.request({
        ...f.binding,
        kind: 'doubtFriend',
        token: 'u_doubt',
        approve: false,
      });
      expect(existsSync(cacheFilePath)).toBe(false);

      // 处理普通好友申请后同样失效缓存。
      await f.caller.requestInbox({ ...f.binding, kind: 'doubtFriend' });
      expect(existsSync(cacheFilePath)).toBe(true);
      await f.caller.request({
        ...f.binding,
        kind: 'friend',
        token: 'u_friend',
        approve: false,
      });
      expect(existsSync(cacheFilePath)).toBe(false);

      // 自动读取遇熔断：无快照时返回空数组，有旧快照时回退快照，不抛异常。
      f.s.profile.listDoubtFriendRequests.mockRejectedValueOnce(
        new AutoOnlineCircuitOpenError('sendOidbPacket', 18, 18, 60_000),
      );
      const emptyFallback = await f.caller.requestInbox({ ...f.binding, kind: 'doubtFriend' });
      expect(emptyFallback).toEqual({ operations: [], readSequence: null, canReportRead: false });

      // 写入一份已过期的同 pid 磁盘快照，再次触发熔断应回退该快照。
      writeFileSync(
        cacheFilePath,
        JSON.stringify({
          version: 1,
          uin: '10001',
          pid: 700,
          fetchedAt: 1,
          operations: sampleOperations('u_stale'),
        }),
        'utf-8',
      );
      f.s.profile.listDoubtFriendRequests.mockRejectedValueOnce(
        new AutoOnlineCircuitOpenError('sendOidbPacket', 18, 18, 60_000),
      );
      const staleFallback = await f.caller.requestInbox({ ...f.binding, kind: 'doubtFriend' });
      expect(staleFallback.operations).toEqual(sampleOperations('u_stale'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('实时 friend-request 业务事件与后续 friend 通知变化立即失效缓存，启动基线与无关事件不误清', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-doubt-friend-live-invalidation-'));
    try {
      const cacheFilePath = join(dir, 'doubt-friends.json');
      const services = {};
      registerDoubtFriendCachePath(services, { uin: '10001', cacheFilePath });

      let fetchCount = 0;
      const fetchFn = vi.fn(async () => sampleOperations(`u_doubt_${++fetchCount}`));

      // 首次写入内存与磁盘快照。
      const initial = await readCachedDoubtFriendInbox(services, { pid: 800 }, fetchFn);
      expect(initial[0]?.uid).toBe('u_doubt_1');
      expect(existsSync(cacheFilePath)).toBe(true);

      // contactNoticeWatch 首次建立 'friend' 基线快照以及 'group'/'buddy' 通知不得误清跨重启磁盘缓存。
      const onContactNotice = createContactNoticeDoubtFriendInvalidator(() => services);
      expect(onContactNotice('group')).toBe(false);
      expect(onContactNotice('buddy')).toBe(false);
      expect(onContactNotice('friend')).toBe(false);
      expect(existsSync(cacheFilePath)).toBe(true);
      expect((await readCachedDoubtFriendInbox(services, { pid: 800 }, fetchFn))[0]?.uid).toBe(
        'u_doubt_1',
      );
      expect(fetchFn).toHaveBeenCalledTimes(1);

      // 后续真实的 'friend' 小表变更立即失效内存与磁盘快照，下一次读取穿透上游。
      expect(onContactNotice('friend')).toBe(true);
      expect(existsSync(cacheFilePath)).toBe(false);
      const afterNotice = await readCachedDoubtFriendInbox(services, { pid: 800 }, fetchFn);
      expect(afterNotice[0]?.uid).toBe('u_doubt_2');
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(existsSync(cacheFilePath)).toBe(true);

      // 无关实时业务事件不失效缓存；'friend-request' 实时业务事件立即失效。
      expect(
        invalidateDoubtFriendCacheForLiveBusiness(services, [
          { kind: 'input-status' },
          { kind: 'group-request' },
        ]),
      ).toBe(false);
      expect(existsSync(cacheFilePath)).toBe(true);

      expect(
        invalidateDoubtFriendCacheForLiveBusiness(services, [{ kind: 'friend-request' }]),
      ).toBe(true);
      expect(existsSync(cacheFilePath)).toBe(false);

      const afterLiveRequest = await readCachedDoubtFriendInbox(services, { pid: 800 }, fetchFn);
      expect(afterLiveRequest[0]?.uid).toBe('u_doubt_3');
      expect(fetchFn).toHaveBeenCalledTimes(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('普通好友申请支持在线 0x5cf_11 补齐本地空表、同 pid 缓存与未落库直接审批', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-online-friend-req-'));
    try {
      const cacheFilePath = join(dir, 'source-a-doubt-friend.json');
      const f = routerFixture({ pid: 900, cacheFilePath });
      const origins: Array<string | undefined> = [];
      const listOnlineBuddyRequests = vi.fn(async () => {
        origins.push(currentOnlineRequestOrigin());
        return [
          {
            timestamp: 300,
            peerUid: 'u_online_only',
            nick: '',
            isAccepted: 0,
            verifyMsg: '线上新申请',
            source: 'QQ群',
            status: 1,
            sourceGroupCode: 66666n,
            initiator: 0,
          },
          {
            timestamp: 100,
            peerUid: 'u_friend',
            nick: '',
            isAccepted: 0,
            verifyMsg: '你好',
            source: '搜索账号',
            status: 3,
            sourceGroupCode: 0n,
            initiator: 1,
          },
        ];
      });
      (f.s.profile as Record<string, unknown>).listOnlineBuddyRequests = listOnlineBuddyRequests;
      // 本地库只有一条旧待处理记录；在线返回一条本地没有的新待处理 + 旧记录已变为已同意。
      const first = await f.caller.requestInbox({ ...f.binding, kind: 'friend' });
      expect(listOnlineBuddyRequests).toHaveBeenCalledTimes(1);
      expect(origins).toEqual(['auto']);
      expect(first.buddyRequests?.map((r) => [r.peerUid, r.nick, r.status])).toEqual([
        ['u_online_only', '', 1],
        ['u_friend', '申请人', 3],
      ]);
      // 旧记录在线已同意，只剩 u_online_only 待审批。
      expect(first.operations.map((op) => op.uid)).toEqual(['u_online_only']);

      // 同 pid 重复自动读取命中缓存，不重复发包。
      const cached = await f.caller.requestInbox({ ...f.binding, kind: 'friend' });
      expect(listOnlineBuddyRequests).toHaveBeenCalledTimes(1);
      expect(cached.buddyRequests).toHaveLength(2);

      // 手动刷新穿透缓存且标记为 user（非 auto）。
      await f.caller.requestInbox({ ...f.binding, kind: 'friend', manual: true });
      expect(listOnlineBuddyRequests).toHaveBeenCalledTimes(2);
      expect(origins).toEqual(['auto', 'user']);

      // 本地库清空后，仍可直接审批尚未落库的在线普通好友申请，并触发缓存失效。
      f.s.profile.listBuddyRequests.mockResolvedValueOnce([]);
      await expect(
        f.caller.request({
          ...f.binding,
          kind: 'friend',
          token: 'u_online_only',
          approve: true,
        }),
      ).resolves.toEqual({ state: 'accepted' });
      expect(f.s.profile.handleFriendRequest).toHaveBeenCalledWith('u_online_only', true);
      expect(listOnlineBuddyRequests).toHaveBeenCalledTimes(3);

      // 后台自动熔断时静默回退到已有快照，不报错。
      listOnlineBuddyRequests.mockRejectedValueOnce(
        new AutoOnlineCircuitOpenError('sendOidbPacket', 18, 18, 60_000),
      );
      f.s.profile.listBuddyRequests.mockResolvedValueOnce([]);
      const fallback = await f.caller.requestInbox({ ...f.binding, kind: 'friend' });
      expect(fallback.buddyRequests).toEqual([]);

      // 在线 0x5cf_11 非熔断报错时，仍保留本地待处理好友申请的操作入口并透出错误。
      listOnlineBuddyRequests.mockRejectedValueOnce(new Error('网络波动'));
      const degraded = await f.caller.requestInbox({ ...f.binding, kind: 'friend', manual: true });
      expect(degraded.error).toBe('网络波动');
      expect(degraded.operations.map((op) => op.uid)).toEqual(['u_friend']);

      // 审批发包超时/失败时仍清理审批前缓存，避免后续读回命中旧快照。
      f.s.profile.listBuddyRequests.mockResolvedValueOnce([]);
      f.s.profile.handleFriendRequest.mockRejectedValueOnce(new Error('请求超时'));
      await expect(
        f.caller.request({
          ...f.binding,
          kind: 'friend',
          token: 'u_online_only',
          approve: true,
        }),
      ).rejects.toThrow('请求超时');
      const callsBeforeReadback = listOnlineBuddyRequests.mock.calls.length;
      await f.caller.requestInbox({ ...f.binding, kind: 'friend' });
      expect(listOnlineBuddyRequests).toHaveBeenCalledTimes(callsBeforeReadback + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
