import { FetchRobotUinRanges, FetchUserProfile } from '@weqbot/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountWriteService } from '../src/account/account_write';

describe('AccountWriteService.onlinePerson 缓存与强刷', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function createService() {
    let pid = 101;
    const nt = { sendOidbPacket: vi.fn(), sendPacket: vi.fn() };
    const service = new AccountWriteService(
      nt as never,
      {
        uin: '10001',
        selfUid: 'u_self',
        getBuddy: async () => null,
        listCategories: async () => [],
      },
      () => pid,
    );
    return {
      service,
      setPid: (next: number) => {
        pid = next;
      },
    };
  }

  it('短时间内重复读取复用内存缓存并合并在途请求，传入 force 时穿透缓存', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T01:00:00+08:00'));

    const profileSpy = vi
      .spyOn(FetchUserProfile, 'invoke')
      .mockResolvedValueOnce({
        uin: 10002,
        uid: 'u_peer',
        nickname: '第一次昵称',
        remark: '',
        qid: 'qid-1',
        sign: '旧签名',
        sex: 'female',
        age: 20,
        level: 32,
      })
      .mockResolvedValueOnce({
        uin: 10002,
        uid: 'u_peer',
        nickname: '最新昵称',
        remark: '',
        qid: 'qid-2',
        sign: '新签名',
        sex: 'female',
        age: 21,
        level: 33,
      });
    const robotSpy = vi
      .spyOn(FetchRobotUinRanges, 'invoke')
      .mockResolvedValue({ version: 1, ranges: [] } as never);
    const { service } = createService();

    const [a, b] = await Promise.all([
      service.onlinePerson('10002'),
      service.onlinePerson('10002'),
    ]);
    expect(a.nickname).toBe('第一次昵称');
    expect(b.nickname).toBe('第一次昵称');
    expect(profileSpy).toHaveBeenCalledTimes(1);
    expect(robotSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(30_000);
    const cached = await service.onlinePerson('10002');
    expect(cached.nickname).toBe('第一次昵称');
    expect(profileSpy).toHaveBeenCalledTimes(1);

    const forced = await service.onlinePerson('10002', { force: true });
    expect(forced.nickname).toBe('最新昵称');
    expect(forced.qid).toBe('qid-2');
    expect(profileSpy).toHaveBeenCalledTimes(2);
    expect(robotSpy).toHaveBeenCalledTimes(2);
  });

  it('读取失败后在冷却期内不重复打服务端，显式 force 可立即重试', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T01:00:00+08:00'));

    const profileSpy = vi
      .spyOn(FetchUserProfile, 'invoke')
      .mockRejectedValueOnce(new Error('QQ 离线'))
      .mockResolvedValueOnce({
        uin: 10002,
        uid: 'u_peer',
        nickname: '恢复昵称',
        remark: '',
        qid: 'qid-ok',
        sign: '',
        sex: 'unknown',
        age: 0,
        level: 10,
      });
    vi.spyOn(FetchRobotUinRanges, 'invoke').mockResolvedValue({ version: 1, ranges: [] } as never);
    const { service } = createService();

    await expect(service.onlinePerson('10002')).rejects.toThrow('QQ 离线');
    vi.advanceTimersByTime(10_000);
    await expect(service.onlinePerson('10002')).rejects.toThrow('QQ 离线');
    expect(profileSpy).toHaveBeenCalledTimes(1);

    const forced = await service.onlinePerson('10002', { force: true });
    expect(forced.nickname).toBe('恢复昵称');
    expect(profileSpy).toHaveBeenCalledTimes(2);
  });
});
