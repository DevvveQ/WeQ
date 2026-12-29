import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { Platform } from '@weq/platform';
import { openAccount } from '../src/session';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStubPlatform(): { platform: Platform; msgDbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'weq-account-session-'));
  dirs.push(dir);
  const msgDbPath = join(dir, 'nt_msg.db');
  const profileInfoPath = join(dir, 'profile_info.db');
  writeFileSync(msgDbPath, 'msg');
  writeFileSync(`${msgDbPath}-shm`, 'shm');
  writeFileSync(profileInfoPath, 'profile');

  const ntHelper = {
    executeSql: async () => [],
    executeSqlWithKey: async () => [],
    testDatabaseKey: async () => ({ success: false }),
    closeDb: () => 0,
  };

  const platform = {
    ntMsgDbPath: () => msgDbPath,
    profileInfoDbPath: () => profileInfoPath,
    groupInfoDbPath: () => join(dir, 'group_info.db'),
    buddyMsgFtsDbPath: () => join(dir, 'buddy_msg_fts.db'),
    groupMsgFtsDbPath: () => join(dir, 'group_msg_fts.db'),
    miscDbPath: () => join(dir, 'misc.db'),
    appDataRoot: () => dir,
    native: { ntHelper },
  } as unknown as Platform;

  return { platform, msgDbPath };
}

test('静态/离线账号打开不无条件同步采样 -shm，在线监听账号按需采样', async () => {
  const { platform } = createStubPlatform();

  const staticSession = await openAccount(platform, { uin: '10001', dbKey: '', algos: {} });
  try {
    assert.equal(staticSession.messageReaderOpening, undefined);
  } finally {
    staticSession.dispose();
  }

  const onlineSession = await openAccount(
    platform,
    { uin: '10001', dbKey: '', algos: {} },
    () => {},
  );
  try {
    assert.ok(onlineSession.messageReaderOpening);
    assert.equal(typeof onlineSession.messageReaderOpening.identity, 'string');
  } finally {
    onlineSession.dispose();
  }

  const optOutSession = await openAccount(
    platform,
    { uin: '10001', dbKey: '', algos: {} },
    () => {},
    undefined,
    { captureReaderOpening: false },
  );
  try {
    assert.equal(optOutSession.messageReaderOpening, undefined);
  } finally {
    optOutSession.dispose();
  }
});

test('AccountSession 提供统一消息库读前刷新屏障门面，dispose 后解绑并返回 false', async () => {
  const { platform } = createStubPlatform();
  const session = await openAccount(platform, { uin: '10001', dbKey: '', algos: {} });

  // 默认未挂载屏障时返回 true。
  assert.equal(session.beforeMessageWindowRead?.(), true);

  let barrierCalls = 0;
  session.setMessageWindowReadBarrier?.(async () => {
    barrierCalls += 1;
    return barrierCalls > 1;
  });
  assert.equal(await session.beforeMessageWindowRead?.(), false);
  assert.equal(await session.beforeMessageWindowRead?.(), true);
  assert.equal(barrierCalls, 2);

  // 清除屏障恢复默认 true。
  session.setMessageWindowReadBarrier?.(undefined);
  assert.equal(session.beforeMessageWindowRead?.(), true);

  // dispose 后恒返回 false，且不再调用已卸载的屏障。
  session.setMessageWindowReadBarrier?.(() => {
    barrierCalls += 100;
    return true;
  });
  session.dispose();
  assert.equal(session.beforeMessageWindowRead?.(), false);
  assert.equal(barrierCalls, 2);
});
