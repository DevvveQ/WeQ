// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Platform } from '@weq/platform';

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({}),
  requireBootstrap: () => ({}),
  requirePlatform: () => ({}),
}));
vi.mock('../src/main/capture_session', () => ({ resolveOnlineInstances: vi.fn() }));

import { listCurrentAccountBackups } from '../src/main/phone_backup';

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'weq-phone-backup-scan-'));
  roots.push(root);
  return root;
}

function fakePlatform(paths: { ntData?: string | null; account?: string | null }): Platform {
  return {
    kind: 'win32',
    ntDataDir: () => paths.ntData ?? null,
    accountDir: () => paths.account ?? null,
  } as unknown as Platform;
}

function hashDir(root: string, hash: string, files: string[]) {
  const dir = join(root, hash);
  mkdirSync(dir, { recursive: true });
  for (const name of files) writeFileSync(join(dir, name), 'synthetic');
  writeFileSync(join(dir, `${files[0]}-journal`), '');
  return dir;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('同时扫描 nt_data/msgbackup 与账号目录下的 MsgBackup 并合并候选', async () => {
  const root = fixture();
  const accountDir = join(root, '2863253201');
  const ntData = join(accountDir, 'nt_qq', 'nt_data');
  const legacyRoot = join(ntData, 'msgbackup');
  const altRoot = join(accountDir, 'MsgBackup');
  const legacyHash = 'A'.repeat(32);
  const altHash = 'DDA34BB01EA7554DA41A8DF5A0EF737B';
  const legacyDir = hashDir(legacyRoot, legacyHash, ['nt_msg.db', 'profile_info.db']);
  const altDir = hashDir(altRoot, altHash, [
    '4CE2D1BA31D654813499BCC4D2F4C35C',
    'A3168538D179E70713EB7E2E16C9C7EE',
    'AB78B209878C9108D9164EE42248FDC6',
    'EA90859982730B7CEDA1313AFA410876',
  ]);
  // MsgBackup 里真实的 hash 目录还会带空的 32 位子目录，不应被当作数据库。
  mkdirSync(join(altDir, 'FB815838CA93EF68F051EBBBEAEAB98B'));

  const result = await listCurrentAccountBackups(
    fakePlatform({ ntData, account: accountDir }),
    '2863253201',
  );
  expect(result.rootPaths).toEqual([legacyRoot, altRoot]);
  const byName = new Map(result.candidates.map((item) => [item.dirName, item]));
  expect(byName.get(legacyHash)).toMatchObject({
    dirPath: legacyDir,
    databaseCount: 2,
    sizeBytes: 18,
  });
  expect(byName.get(altHash)).toMatchObject({
    dirPath: altDir,
    databaseCount: 4,
    sizeBytes: 36,
  });
  expect(result.candidates).toHaveLength(2);
});

it('没有 nt_data/msgbackup 时仍会扫描账号目录下的 MsgBackup', async () => {
  const root = fixture();
  const accountDir = join(root, '2863253201');
  const altRoot = join(accountDir, 'MsgBackup');
  const hash = 'DDA34BB01EA7554DA41A8DF5A0EF737B';
  const altDir = hashDir(altRoot, hash, ['4CE2D1BA31D654813499BCC4D2F4C35C']);

  const result = await listCurrentAccountBackups(
    fakePlatform({ ntData: null, account: accountDir }),
    '2863253201',
  );
  expect(result.rootPaths).toEqual([altRoot]);
  expect(result.candidates).toEqual([
    {
      dirPath: altDir,
      dirName: hash,
      mtimeMs: expect.any(Number) as number,
      sizeBytes: 9,
      databaseCount: 1,
    },
  ]);
});

it('两个位置都不存在时不报错并返回空结果', async () => {
  const root = fixture();
  const accountDir = join(root, '2863253201');
  mkdirSync(accountDir, { recursive: true });
  const result = await listCurrentAccountBackups(
    fakePlatform({ ntData: join(accountDir, 'nt_qq', 'nt_data'), account: accountDir }),
    '2863253201',
  );
  expect(result).toEqual({ rootPaths: [], candidates: [] });
});
