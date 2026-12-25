import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decode,
  encode,
  FetchStrangerRemarks,
  FRIEND_MUTUAL_MARK_REQ_BYTES,
  GetFriendSnsPage,
  message,
  MoveFriendCategory,
  SetFriendRemark,
  SetGroupMessagePolicy,
  SetOnlineStatus,
  SyncBusinessInfo,
} from '@weqbot/protocol';
import { AccountWriteService, type AccountWriteIdentity } from '../src/account/account_write';
import { ContactMetricsService } from '../src/account/contact_metrics';
import { OnlineStatusService, OnlineType, ONLINE_TYPE_NAMES } from '../src/account/online_status';

function fixture(
  sendPacket = async (_pid: number, _cmd: string, _body: Buffer) => Buffer.alloc(0),
) {
  const calls: Array<{ command: number; sub: number; body: Buffer }> = [];
  let live = true;
  let categoryId = 0;
  let strangerRemark = '同群旧备注';
  const identity: AccountWriteIdentity = {
    uin: '10001',
    selfUid: 'u_self',
    getBuddy: async (uid) =>
      uid === 'u_friend' ? { uid, uin: 10002n, qid: '', categoryId: 0 } : null,
    listCategories: async () => [{ id: 5, name: '同学', buddyCount: 0 }],
    resolveRemarkGroupId: async (uid) => (uid === 'u_group_peer' ? 888001 : null),
  };
  const service = new AccountWriteService(
    {
      sendOidbPacket: async (_pid, command, sub, body) => {
        calls.push({ command, sub, body });
        if (command === GetFriendSnsPage.command)
          return Buffer.from(
            encode(GetFriendSnsPage.respSchema, {
              selfUin: 10001n,
              friends: [{ uid: 'u_friend', uin: 10002n, categoryId }],
              categories: [
                { id: 0, name: '默认' },
                { id: 5, name: '同学' },
              ],
            }),
          );
        if (command === MoveFriendCategory.command)
          categoryId = Number(decode(MoveFriendCategory.reqSchema, body).categoryId);
        if (command === SetFriendRemark.command) {
          const req = decode(SetFriendRemark.reqSchema, body) as {
            change?: { target?: { uid?: string }; remark?: string };
          };
          const uid = req.change?.target?.uid ?? 'u_friend';
          const remark = req.change?.remark ?? '同学';
          if (uid !== 'u_friend') strangerRemark = remark;
          return Buffer.from(
            encode(SetFriendRemark.respSchema, {
              result: { target: { uid }, remark },
            }),
          );
        }
        if (command === 0x912f) {
          strangerRemark = '';
          return Buffer.alloc(0);
        }
        if (command === FetchStrangerRemarks.command) {
          return Buffer.from(
            encode(FetchStrangerRemarks.respSchema, {
              items: strangerRemark
                ? [
                    {
                      account: { uid: 'u_group_peer' },
                      remark: strangerRemark,
                      lastTime: 1700000100,
                      nick: '群友昵称',
                      uin: 30003n,
                    },
                  ]
                : [],
              nextBegin: 0n,
              lastTime: 1700000100n,
            }),
          );
        }
        if (command === SetGroupMessagePolicy.command)
          return Buffer.from(encode(SetGroupMessagePolicy.respSchema, { body: { groupId: 123 } }));
        return Buffer.alloc(0);
      },
      sendPacket,
    },
    identity,
    () => {
      if (!live) throw new Error('账号已切换');
      return 5;
    },
  );
  return {
    service,
    calls,
    identity,
    close: () => {
      live = false;
    },
  };
}

describe('账号写操作编排', () => {
  it('电量先切换桌面状态，再同步包含充电标志的手机电量', async () => {
    const calls: Array<{ cmd: string; body: Buffer }> = [];
    const { service } = fixture(async (_pid, cmd, body) => {
      calls.push({ cmd, body });
      return Buffer.from('0800', 'hex');
    });
    await expect(
      service.onlineStatus({
        status: 10,
        extStatus: 1000,
        details: { kind: 'battery', value: { percent: 42, charging: true } },
      }),
    ).resolves.toEqual({ state: 'accepted' });
    expect(calls.map(({ cmd }) => cmd)).toEqual([SetOnlineStatus.cmd, SyncBusinessInfo.cmd]);
    expect(decode(SetOnlineStatus.reqSchema, calls[0]!.body)).toEqual({
      status: 10,
      extStatus: 1000,
      batteryStatus: 42,
    });
    expect(decode(SyncBusinessInfo.reqSchema, calls[1]!.body)).toEqual({
      status: 11,
      extStatus: 1000,
      battery: 170,
    });
  });

  it('状态切换后账号失效时终止详情发送并报告部分成功', async () => {
    const calls: string[] = [];
    const f = fixture(async (_pid, cmd) => {
      calls.push(cmd);
      f.close();
      return Buffer.from('0800', 'hex');
    });
    await expect(
      f.service.onlineStatus({
        status: 10,
        extStatus: 1000,
        details: { kind: 'battery', value: { percent: 42, charging: true } },
      }),
    ).rejects.toThrow(/已受理状态切换.*账号已切换/);
    expect(calls).toEqual([SetOnlineStatus.cmd]);
  });

  it('状态切换返回空回包时直接报错且不继续发送详情', async () => {
    const calls: string[] = [];
    const { service } = fixture(async (_pid, cmd) => {
      calls.push(cmd);
      return Buffer.alloc(0);
    });
    await expect(
      service.onlineStatus({
        status: 10,
        extStatus: 1000,
        details: { kind: 'battery', value: { percent: 42, charging: true } },
      }),
    ).rejects.toThrow(/空回执/);
    expect(calls).toEqual([SetOnlineStatus.cmd]);
  });

  it('可编辑状态沿用读取侧的枚举，不把离线混成状态设置', () => {
    const options = OnlineStatusService.prototype.editableStatuses();
    expect(options).not.toContainEqual({
      value: OnlineType.OFFLINE,
      label: ONLINE_TYPE_NAMES[OnlineType.OFFLINE],
    });
    expect(options).toEqual(
      Object.entries(ONLINE_TYPE_NAMES)
        .filter(([value]) => Number(value) !== OnlineType.OFFLINE)
        .map(([value, label]) => ({ value: Number(value), label })),
    );
  });
  it('非好友不能修改备注、置顶、免打扰或分组', async () => {
    const f = fixture();
    await expect(f.service.friendRemark('u_stranger', '同学')).rejects.toThrow(/不是/);
    await expect(f.service.pin({ kind: 'c2c', uid: 'u_stranger' }, true)).rejects.toThrow(/不是/);
    await expect(f.service.friendDisturb('u_stranger', true)).rejects.toThrow(/不是/);
    await expect(f.service.friendCategory('u_stranger', 5)).rejects.toThrow(/不是/);
    expect(f.calls).toHaveLength(0);
  });

  it('设置和清空备注选择不同命令，保留不同确认程度', async () => {
    const f = fixture();
    expect(await f.service.friendRemark('u_friend', '同学')).toEqual({ state: 'confirmed' });
    expect(await f.service.friendRemark('u_friend', '')).toEqual({ state: 'accepted' });
    expect(f.calls.map((c) => c.command)).toEqual([0x912e, 0x912f]);
  });

  it('云端未知分组不写入，已在目标分组不重复操作，不依赖过期本地归属', async () => {
    const f = fixture();
    await expect(f.service.friendCategory('u_friend', 9)).rejects.toThrow(/不存在/);
    expect(await f.service.friendCategory('u_friend', 0)).toEqual({ state: 'confirmed' });
    expect(f.calls.every((call) => call.command === GetFriendSnsPage.command)).toBe(true);
    await f.service.friendCategory('u_friend', 5);
    expect(f.calls.filter((call) => call.command === MoveFriendCategory.command)).toHaveLength(1);
  });

  it('审批后置设分组不卡在本地 buddy_list，并按云端名册短时重读后移组', async () => {
    const calls: number[] = [];
    let rosterReads = 0;
    let movedCategory = 0;
    const service = new AccountWriteService(
      {
        sendOidbPacket: async (_pid, command, _sub, body) => {
          calls.push(command);
          if (command === GetFriendSnsPage.command) {
            rosterReads += 1;
            const friends =
              rosterReads === 1 ? [] : [{ uid: 'u_new', uin: 10099n, categoryId: movedCategory }];
            return Buffer.from(
              encode(GetFriendSnsPage.respSchema, {
                selfUin: 10001n,
                friends,
                categories: [
                  { id: 0, name: '默认' },
                  { id: 5, name: '同学' },
                ],
              }),
            );
          }
          if (command === MoveFriendCategory.command) {
            movedCategory = Number(decode(MoveFriendCategory.reqSchema, body).categoryId);
          }
          return Buffer.alloc(0);
        },
        sendSsoPacket: async () => Buffer.alloc(0),
      },
      {
        uin: '10001',
        selfUid: 'u_self',
        getBuddy: async () => null,
        listCategories: async () => [{ id: 5, name: '同学', buddyCount: 0 }],
      },
      () => 1,
    );

    expect(await service.friendCategoryFromCloud('u_new', 5, { retryDelaysMs: [0] })).toEqual({
      state: 'confirmed',
    });
    expect(rosterReads).toBe(3);
    expect(calls.filter((cmd) => cmd === MoveFriendCategory.command)).toHaveLength(1);
    expect(movedCategory).toBe(5);

    await expect(
      service.friendCategoryFromCloud('u_missing', 5, { retryDelaysMs: [0] }),
    ).rejects.toThrow('云端好友名册暂未同步到该好友');
    expect(calls.filter((cmd) => cmd === MoveFriendCategory.command)).toHaveLength(1);

    const beforeBadCategory = calls.filter((cmd) => cmd === GetFriendSnsPage.command).length;
    await expect(
      service.friendCategoryFromCloud('u_new', 99, { retryDelaysMs: [0] }),
    ).rejects.toThrow(/不存在/);
    expect(calls.filter((cmd) => cmd === GetFriendSnsPage.command).length).toBe(
      beforeBadCategory + 1,
    );

    let checks = 0;
    await expect(
      service.friendCategoryFromCloud('u_missing', 5, {
        retryDelaysMs: [0],
        beforeAttempt: () => {
          checks += 1;
          if (checks >= 2) throw new Error('账号已切换');
        },
      }),
    ).rejects.toThrow('账号已切换');
    expect(calls.filter((cmd) => cmd === MoveFriendCategory.command)).toHaveLength(1);
  });

  it('等待本地好友身份期间切号，发包前重新核对绑定', async () => {
    const f = fixture();
    const get = f.identity.getBuddy;
    f.identity.getBuddy = async (uid) => {
      const result = await get(uid);
      f.close();
      return result;
    };
    await expect(f.service.friendRemark('u_friend', '同学')).rejects.toThrow(/切换/);
    expect(f.calls).toHaveLength(0);
  });
  it('特别关心和明确的本人资料字段可以提交，不预读旧值', async () => {
    const f = fixture();
    await expect(f.service.friendSpecialCare('u_friend', true)).resolves.toEqual({
      state: 'unconfirmed',
    });
    await expect(f.service.editSelfProfile({ birthday: '2000-02-29' })).resolves.toEqual({
      state: 'unconfirmed',
    });
    expect(f.calls.map(({ command, sub }) => [command, sub])).toEqual([
      [0x5d6, 6],
      [0x112a, 2],
    ]);
  });

  it('群策略使用账号自己的 UID，好友免打扰不伪造确认', async () => {
    const f = fixture();
    await f.service.groupMessagePolicy(123, 4);
    expect(f.calls[0]?.body.includes(Buffer.from('u_self'))).toBe(true);
    expect(await f.service.friendDisturb('u_friend', true)).toEqual({ state: 'unconfirmed' });
  });

  it('同群与临时会话非好友可设置、读取并清空备注，写入后失效缓存', async () => {
    const f = fixture();
    // 1. 通过 0x9130_0 读取非好友备注并命中短缓存
    expect(await f.service.getFriendRemark('u_group_peer')).toEqual({
      uid: 'u_group_peer',
      remark: '同群旧备注',
    });
    expect(await f.service.getFriendRemark('u_group_peer')).toEqual({
      uid: 'u_group_peer',
      remark: '同群旧备注',
    });
    expect(f.calls.filter((c) => c.command === FetchStrangerRemarks.command)).toHaveLength(1);

    // 2. 自动解析同群来源群号，发 0x912E_0 (scene=1) 并失效缓存
    expect(await f.service.friendRemark('u_group_peer', '群友新备注')).toEqual({
      state: 'confirmed',
    });
    const setCall = f.calls.find((c) => c.command === SetFriendRemark.command)!;
    const setReq = decode(SetFriendRemark.reqSchema, setCall.body);
    expect(setReq.scene).toBe(1);
    expect(setReq.sign).toBeInstanceOf(Uint8Array);
    expect(await f.service.getFriendRemark('u_group_peer')).toEqual({
      uid: 'u_group_peer',
      remark: '群友新备注',
    });
    expect(f.calls.filter((c) => c.command === FetchStrangerRemarks.command)).toHaveLength(2);

    // 3. 临时会话显式传 tempChat 走 scene=2
    expect(
      await f.service.friendRemark('u_stranger', '临时会话备注', {
        tempChat: { c2cType: 1, serviceType: 0, sig: Uint8Array.from([1, 2, 3]) },
      }),
    ).toEqual({ state: 'confirmed' });
    const tempReq = decode(
      SetFriendRemark.reqSchema,
      f.calls.filter((c) => c.command === SetFriendRemark.command)[1]!.body,
    );
    expect(tempReq.scene).toBe(2);

    // 4. 非好友清空备注走 0x912F_0，再读回为空
    expect(await f.service.friendRemark('u_group_peer', '')).toEqual({ state: 'accepted' });
    expect(await f.service.getFriendRemark('u_group_peer', { force: true })).toEqual({
      uid: 'u_group_peer',
      remark: null,
    });
  });

  it('friendMetrics 批量写入密友值与亲密度，空 type=8 不清零已有缓存', async () => {
    const mutualLayer = message([
      { name: 'scoreInfo', tag: 2, type: message([{ name: 'score', tag: 1, type: 'uint64' }]) },
    ]);
    const intimacyLayer = message([{ name: 'score', tag: 3, type: 'double' }]);
    const root = await mkdtemp(join(tmpdir(), 'weq-fd4-metrics-'));
    const cache = new ContactMetricsService(join(root, 'metrics.json'), () => true);
    try {
      await cache.project('friend:10002', { intimacyScore: 127 }, 100);
      await cache.project('friend:10003', { intimacyScore: 55 }, 100);
      const reqBodies: Buffer[] = [];
      const service = new AccountWriteService(
        {
          sendOidbPacket: async (_pid, command, _sub, body) => {
            expect(command).toBe(GetFriendSnsPage.command);
            reqBodies.push(body);
            return Buffer.from(
              encode(GetFriendSnsPage.respWithMetricsSchema, {
                selfUin: 10001n,
                isEnd: true,
                friends: [
                  {
                    uid: 'u_a',
                    uin: 10002n,
                    categoryId: 0,
                    additional: [
                      { type: 6, layer: encode(mutualLayer, { scoreInfo: { score: 1811n } }) },
                      { type: 8, layer: new Uint8Array(0) },
                    ],
                  },
                  {
                    uid: 'u_b',
                    uin: 10003n,
                    categoryId: 0,
                    additional: [
                      { type: 6, layer: encode(mutualLayer, { scoreInfo: {} }) },
                      { type: 8, layer: encode(intimacyLayer, { score: 423 }) },
                    ],
                  },
                ],
              }),
            );
          },
          sendPacket: async () => Buffer.alloc(0),
        },
        {
          uin: '10001',
          selfUid: 'u_self',
          getBuddy: async () => null,
          listCategories: async () => [],
        },
        () => 1,
        () => {},
      );
      service.contactMetrics = cache;

      const summary = await service.friendMetrics();
      expect(summary).toEqual({ total: 2, intimacyUpdated: 2, intimacyScoreUpdated: 1 });
      const decodedReq = decode(GetFriendSnsPage.reqWithMetricsSchema, reqBodies[0]!);
      const profiles = decodedReq.profiles as Array<{ type: number; payload: Uint8Array }>;
      expect(profiles.map((p) => p.type)).toEqual([1, 4, 6, 8]);
      expect(Buffer.from(profiles[2]!.payload)).toEqual(Buffer.from(FRIEND_MUTUAL_MARK_REQ_BYTES));
      expect(profiles[3]!.payload.length).toBe(0);

      // u_a：密友值更新为 1811，空 type=8 保留旧亲密度 127
      expect(await cache.row('friend:10002')).toMatchObject({
        intimacy: { value: 1811, state: 'ready' },
        intimacyScore: { value: 127, state: 'ready' },
      });
      // u_b：空 type=6 tag 2 明确写 0，type=8 写 423
      expect(await cache.row('friend:10003')).toMatchObject({
        intimacy: { value: 0, state: 'ready' },
        intimacyScore: { value: 423, state: 'ready' },
      });
    } finally {
      await cache.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});
