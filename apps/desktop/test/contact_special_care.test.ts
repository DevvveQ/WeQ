// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  decode,
  encode,
  GetFriendSnsPage,
  SNS_SPECIAL_CARE,
  type FriendSnsPage,
} from '@weqbot/protocol';
import { AccountWriteService } from '@weq/service';
import {
  invalidateContactSpecialCare,
  readCachedContactSpecialCare,
  readContactSpecialCare,
} from '../src/main/ipc/routers/contact_special_care';

function friend(uid: string, enabled: boolean | null, zone = false) {
  return {
    uid,
    uin: uid === 'u_care' ? '10002' : '10003',
    disturb: false,
    disturbPresent: false,
    specialCare: {
      enabled,
      zone,
      ring: false,
      enabledPresent: enabled !== null,
      zonePresent: true,
      ringPresent: true,
    },
  } satisfies FriendSnsPage['friends'][number];
}

function fixture(friends: FriendSnsPage['friends']) {
  return {
    accountWrite: {
      friendRoster: vi.fn(async () => ({ friends, categories: null })),
    },
    webQuery: {
      getSpecialCare: vi.fn(async () => ({
        items: [{ uin: '19999', name: '空间名单' }],
        fansCount: 3,
      })),
    },
  };
}

describe('联系人特别关心名单', () => {
  it('以好友名册整体开关为准，不使用空间名单或仅空间开关', async () => {
    const services = fixture([
      friend('u_care', true),
      friend('u_zone', false, true),
      friend('u_unknown', null, true),
    ]);
    expect(await readContactSpecialCare(services)).toEqual({
      items: [{ uid: 'u_care', uin: '10002', name: '' }],
      fansCount: 3,
    });
    expect(services.accountWrite.friendRoster).toHaveBeenCalledWith(false);
  });

  it('空间接口失败不丢失 QQ 名单，也不伪造被关心人数为零', async () => {
    const services = fixture([friend('u_care', true)]);
    services.webQuery.getSpecialCare.mockRejectedValueOnce(new Error('票据失效'));
    expect(await readContactSpecialCare(services)).toEqual({
      items: [{ uid: 'u_care', uin: '10002', name: '' }],
      fansCount: null,
    });
  });

  it('名册读取失败不能用空间名单或空名单冒充成功', async () => {
    const services = fixture([]);
    services.accountWrite.friendRoster.mockRejectedValueOnce(new Error('名册分页失败'));
    await expect(readContactSpecialCare(services)).rejects.toThrow('名册分页失败');
  });

  it('完整名册没有开启特别关心时才返回空名单', async () => {
    expect((await readContactSpecialCare(fixture([friend('u_other', false)]))).items).toEqual([]);
  });

  it('真实协议路径读取后续分页，不依赖本地好友资料缓存', async () => {
    const cookie = Uint8Array.of(7, 8);
    const pages = [
      { selfUin: 10001n, isEnd: false, cookie, friends: [{ uid: 'u_other', uin: 10003n }] },
      {
        selfUin: 10001n,
        isEnd: true,
        friends: [
          {
            uid: 'u_care',
            uin: 10002n,
            sns: [{ key: SNS_SPECIAL_CARE, value: Uint8Array.of(49) }],
          },
        ],
      },
    ];
    const send = vi.fn(async (_pid: number, _cmd: number, _sub: number, _request: Uint8Array) =>
      Buffer.from(encode(GetFriendSnsPage.respSchema, pages.shift()!)),
    );
    const services = fixture([]);
    const accountWrite = new AccountWriteService(
      { sendOidbPacket: send, sendPacket: async () => Buffer.alloc(0) },
      {
        uin: '10001',
        selfUid: 'u_self',
        getBuddy: async () => null,
        listCategories: async () => [],
      },
      () => 1,
    );
    expect((await readContactSpecialCare({ ...services, accountWrite })).items).toEqual([
      { uid: 'u_care', uin: '10002', name: '' },
    ]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(decode(GetFriendSnsPage.reqSchema, send.mock.calls[1]![3]).cookie).toEqual(
      Buffer.from(cookie),
    );
  });

  it('服务端缓存命中期间复用结果并合并并发请求，仅在过期、换进程、失效或强制刷新时重拉', async () => {
    const services = fixture([friend('u_care', true)]);
    let current = 1_000_000;
    const now = () => current;

    // 并发两次请求只发一次上游名册 + 空间调用。
    const [first, second] = await Promise.all([
      readCachedContactSpecialCare(services, { pid: 100, now }),
      readCachedContactSpecialCare(services, { pid: 100, now }),
    ]);
    expect(first).toEqual({ items: [{ uid: 'u_care', uin: '10002', name: '' }], fansCount: 3 });
    expect(second).toEqual(first);
    expect(services.accountWrite.friendRoster).toHaveBeenCalledTimes(1);
    expect(services.webQuery.getSpecialCare).toHaveBeenCalledTimes(1);

    // 30 分钟内重连/重载直接命中缓存。
    current += 29 * 60 * 1000;
    await readCachedContactSpecialCare(services, { pid: 100, now });
    expect(services.accountWrite.friendRoster).toHaveBeenCalledTimes(1);

    // 显式强制刷新绕过 TTL。
    await readCachedContactSpecialCare(services, { pid: 100, forceRefresh: true, now });
    expect(services.accountWrite.friendRoster).toHaveBeenCalledTimes(2);

    // 写入特别关心后主动失效缓存。
    invalidateContactSpecialCare(services);
    await readCachedContactSpecialCare(services, { pid: 100, now });
    expect(services.accountWrite.friendRoster).toHaveBeenCalledTimes(3);

    // QQ 重启换 PID 自动失效旧缓存。
    await readCachedContactSpecialCare(services, { pid: 101, now });
    expect(services.accountWrite.friendRoster).toHaveBeenCalledTimes(4);
  });

  it('空间人数失败时的部分结果仅短缓存，不因失败触发高频重试', async () => {
    const services = fixture([friend('u_care', true)]);
    services.webQuery.getSpecialCare.mockRejectedValueOnce(new Error('票据失效'));
    let current = 2_000_000;
    const now = () => current;

    const partial = await readCachedContactSpecialCare(services, { pid: 100, now });
    expect(partial.fansCount).toBeNull();
    expect(services.accountWrite.friendRoster).toHaveBeenCalledTimes(1);

    current += 4 * 60 * 1000;
    await readCachedContactSpecialCare(services, { pid: 100, now });
    expect(services.accountWrite.friendRoster).toHaveBeenCalledTimes(1);

    current += 2 * 60 * 1000;
    const recovered = await readCachedContactSpecialCare(services, { pid: 100, now });
    expect(recovered.fansCount).toBe(3);
    expect(services.accountWrite.friendRoster).toHaveBeenCalledTimes(2);
  });
});
