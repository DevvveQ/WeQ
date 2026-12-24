// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({}),
  requireBootstrap: () => ({}),
  requirePlatform: () => ({}),
}));
vi.mock('../src/main/capture_session', () => ({ resolveOnlineInstances: vi.fn() }));

import { createPhoneBackupExportDeps } from '../src/main/phone_backup_export';
import {
  inferPhoneBackupConversationIdentity,
  parsePhoneBackupMessageTable,
} from '../src/main/phone_backup';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('手机备份表前缀区分群聊与私聊，并解析私聊/临时会话身份', () => {
  expect(parsePhoneBackupMessageTable('msg_1_975790306')).toEqual({
    chatUin: '975790306',
    tableKind: 'group',
  });
  expect(parsePhoneBackupMessageTable('msg_3_1707889225')).toEqual({
    chatUin: '1707889225',
    tableKind: 'direct',
  });
  expect(parsePhoneBackupMessageTable('res_3_1707889225')).toBeNull();
  expect(parsePhoneBackupMessageTable('msg_2_1707889225')).toBeNull();

  expect(
    inferPhoneBackupConversationIdentity(
      '1707889225',
      { chatType: 1, peerUid: 'u_peer' },
      'direct',
    ),
  ).toEqual({ kind: 'direct', peerUid: 'u_peer', peerUin: '1707889225' });
  expect(
    inferPhoneBackupConversationIdentity(
      '3088951402',
      { chatType: 100, peerUid: 'u_temp' },
      'direct',
    ),
  ).toEqual({ kind: 'direct', peerUid: 'u_temp', peerUin: '3088951402' });
  // 最新消息解码失败时仍按表前缀判定为私聊，不误判成群聊。
  expect(inferPhoneBackupConversationIdentity('3088951402', null, 'direct')).toEqual({
    kind: 'direct',
    peerUid: '',
    peerUin: '3088951402',
  });
  expect(inferPhoneBackupConversationIdentity('975790306', null, 'group')).toEqual({
    kind: 'group',
    peerUid: '975790306',
    peerUin: '975790306',
  });
});

it('手机备份导出按 msgTable 读取私聊对应的 msg_3 / res_3 表', async () => {
  const cacheRoot = mkdtempSync(join(tmpdir(), 'weq-phone-backup-export-table-'));
  roots.push(cacheRoot);
  const recordDir = join(cacheRoot, 'backup-1');
  mkdirSync(join(recordDir, 'decrypted'), { recursive: true });
  writeFileSync(join(recordDir, 'decrypted', 'meta.sqlite'), '');
  writeFileSync(
    join(cacheRoot, 'state.json'),
    JSON.stringify({
      records: [{ id: 'backup-1', metaDbFile: 'meta.sqlite', media: {} }],
    }),
  );
  const queries: string[] = [];
  const nt = {
    executeSql: vi.fn(async (_db: string, sql: string) => {
      queries.push(sql);
      if (sql.includes('FROM "res_3_1707889225"')) {
        return [['1', '2', '3', '5', '0', '10']];
      }
      if (sql.includes('FROM "msg_3_1707889225"')) {
        return [['1', '1798138100', '1', '2', Buffer.alloc(0)]];
      }
      throw new Error(`意外的查询：${sql}`);
    }),
  };
  const deps = createPhoneBackupExportDeps(() => ({ nt: nt as never, cacheRoot }));
  const messages = await deps.loadConversation({
    backupId: 'backup-1',
    chatUin: '1707889225',
    msgTable: 'msg_3_1707889225',
    kind: 'c2c',
    peerUid: 'u_peer',
    peerUin: '1707889225',
    title: '好友',
    ownerUid: 'u_self',
    ownerUin: '2863253201',
  });
  expect(messages).toHaveLength(1);
  expect(queries.some((sql) => sql.includes('FROM "res_3_1707889225"'))).toBe(true);
  expect(queries.some((sql) => sql.includes('FROM "msg_3_1707889225"'))).toBe(true);
  expect(queries.some((sql) => sql.includes('msg_1_'))).toBe(false);
});
