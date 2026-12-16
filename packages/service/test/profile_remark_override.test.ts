import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountSession } from '@weq/account';
import { afterEach, describe, expect, it } from 'vitest';
import { ProfileService } from '../src/account/profile';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createFixture(initialRemark = 'J') {
  const state = { remark: initialRemark };
  const dir = mkdtempSync(join(tmpdir(), 'weq-remark-override-'));
  tempDirs.push(dir);
  const overridesPath = join(dir, 'account-a.json');

  const row = () => ({
    uid: 'u_peer',
    uin: 1707889225n,
    nick: 'H3CoF6',
    remark: state.remark,
    qid: '',
    avatarUrl: '',
    signature: '',
    gender: 1,
    age: 20,
    birthYear: 2006,
    birthMonth: 4,
    birthDay: 13,
    intimacy: 100,
    isFriend: true,
    friendshipKnown: true,
    isBot: false,
    extInfo: null,
  });

  const otherRow = () => ({
    ...row(),
    uid: 'u_other',
    uin: 1000000002n,
    nick: '其他好友',
    remark: '保留备注',
  });

  const session = {
    profileInfo: {
      getProfile: async (uid: string) =>
        uid === 'u_peer' ? row() : uid === 'u_other' ? otherRow() : null,
      getProfileByUin: async (uin: bigint) =>
        uin === 1707889225n ? row() : uin === 1000000002n ? otherRow() : null,
      profilesByUids: async (uids: string[]) =>
        uids.flatMap((uid) => (uid === 'u_peer' ? [row()] : uid === 'u_other' ? [otherRow()] : [])),
      listProfiles: async () => [row(), otherRow()],
      listFriendsByIntimacy: async () => [
        { uid: 'u_peer', uin: '1707889225', nick: 'H3CoF6', remark: state.remark, intimacy: 100 },
        { uid: 'u_other', uin: '1000000002', nick: '其他好友', remark: '保留备注', intimacy: 50 },
      ],
      searchContacts: async () => [
        {
          uid: 'u_peer',
          uin: '1707889225',
          nick: 'H3CoF6',
          remark: state.remark,
          avatarUrl: '',
          isFriend: true,
        },
      ],
      memberNamesByUids: async () => [{ uid: 'u_peer', nick: 'H3CoF6', remark: state.remark }],
    },
  } as unknown as AccountSession;

  const createService = () =>
    new ProfileService(session, undefined, { remarkOverridesPath: overridesPath });

  return { state, overridesPath, createService };
}

describe('ProfileService 带本地基线的备注覆盖', () => {
  it('本机 profile_info.db 滞后保留旧备注时，清空确认后所有资料读路径均返回空备注并跨重启生效', async () => {
    const f = createFixture('J');
    const service = f.createService();

    await service.recordConfirmedRemark('u_peer', '');
    expect(existsSync(f.overridesPath)).toBe(true);

    expect((await service.getProfile('u_peer'))?.remark).toBe('');
    expect((await service.getProfileByUin(1707889225n))?.remark).toBe('');
    expect((await service.profilesByUids(['u_peer', 'u_other'])).map((r) => r.remark)).toEqual([
      '',
      '保留备注',
    ]);
    expect((await service.listProfiles()).map((r) => r.remark)).toEqual(['', '保留备注']);
    expect((await service.listFriendsByIntimacy()).map((r) => r.remark)).toEqual(['', '保留备注']);
    expect((await service.searchContacts('H3CoF6'))[0]?.remark).toBe('');
    expect((await service.memberNamesByUids(['u_peer']))[0]?.remark).toBe('');

    // 模拟重启 WeQ：新建 ProfileService 实例，本机库仍为旧备注 J，依然返回空备注
    const restarted = f.createService();
    expect((await restarted.getProfile('u_peer'))?.remark).toBe('');
    expect((await restarted.listProfiles())[0]?.remark).toBe('');
  });

  it('本机库同步成空备注或其他新备注后自动清除覆盖并让位给本机库', async () => {
    const f = createFixture('J');
    const service = f.createService();

    await service.recordConfirmedRemark('u_peer', '');
    expect(existsSync(f.overridesPath)).toBe(true);

    // 模拟 QQ 客户端后来把本机库更新成了新备注
    f.state.remark = 'QQ端新备注';
    expect((await service.getProfile('u_peer'))?.remark).toBe('QQ端新备注');
    expect(existsSync(f.overridesPath)).toBe(false);
  });
});
