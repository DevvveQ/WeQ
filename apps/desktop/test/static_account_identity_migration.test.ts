// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountConfig, UserConfigService } from '@weq/service';
import { accountConfigId } from '@weq/service';
import type { Platform } from '@weq/platform';

const f = vi.hoisted(() => ({ probe: vi.fn(), loginDbPaths: vi.fn(() => [] as string[]) }));
vi.mock('../src/main/backup_probe', () => ({ runBackupProbe: f.probe }));
vi.mock('@weq/service', async (original) => ({
  ...(await original<typeof import('@weq/service')>()),
  loginDbPaths: f.loginDbPaths,
}));

import { migrateStaticAccountIdentity } from '../src/main/static_account_identity_migration';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  vi.clearAllMocks();
  f.loginDbPaths.mockReturnValue([]);
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'weq-identity-migration-'));
  roots.push(root);
  return root;
}

/** 只记录被改写的调用，避免依赖真实的 UserConfigService 文件布局。 */
function fakeConfig(records: AccountConfig[]) {
  const renamed: Array<{ oldId: string; patch: { uin: string; configId: string; uid?: string } }> =
    [];
  const service = {
    listAccountConfigs: () => records,
    renameAccountConfigId: (
      oldId: string,
      patch: { uin: string; configId: string; uid?: string },
    ) => {
      renamed.push({ oldId, patch });
      return patch.configId;
    },
  } as unknown as UserConfigService;
  return { service, renamed };
}

const platform = {} as unknown as Platform;

function record(patch: Partial<AccountConfig> = {}): AccountConfig {
  // 迁移会先查目录是否存在；默认给一个真实存在的路径，避免所有用例都被跳过。
  const dir = (patch.dataDir as string | undefined) ?? join(fixture(), 'backup');
  mkdirSync(dir, { recursive: true });
  return {
    uin: '11111',
    configId: '11111_abc',
    dbKey: 'key',
    algos: {},
    lastLoginAt: 0,
    static: true,
    ...patch,
    dataDir: dir,
  };
}

it('探测出的权威 uin 与记录不一致时改写配置 id 并带上权威 uid', async () => {
  f.probe.mockResolvedValue({ status: 'ready', preview: { uin: '22222', uid: 'u_real' } });
  const rec = record();
  const { service, renamed } = fakeConfig([rec]);
  const result = await migrateStaticAccountIdentity(platform, service);

  expect(result.corrected).toEqual([
    {
      from: '11111_abc',
      to: accountConfigId('22222', rec.dataDir),
      oldUin: '11111',
      newUin: '22222',
    },
  ]);
  expect(renamed[0]?.patch).toMatchObject({ uin: '22222', uid: 'u_real' });
});

it('uin 一致时不做任何改写', async () => {
  f.probe.mockResolvedValue({ status: 'ready', preview: { uin: '11111', uid: 'u_x' } });
  const { service, renamed } = fakeConfig([record()]);
  const result = await migrateStaticAccountIdentity(platform, service);

  expect(result.corrected).toHaveLength(0);
  expect(renamed).toHaveLength(0);
});

it('需要密钥或探测失败时保持记录原样，不在证据不足时改写', async () => {
  const { service, renamed } = fakeConfig([record({ uin: '11111' })]);
  f.probe.mockResolvedValueOnce({ status: 'needKey' });
  await migrateStaticAccountIdentity(platform, service);
  f.probe.mockResolvedValueOnce({ status: 'error', error: '损坏' });
  await migrateStaticAccountIdentity(platform, service);

  expect(renamed).toHaveLength(0);
});

it('在线账号与目录已不存在的记录都跳过', async () => {
  // 目录确实不存在：迁移不该为它去解库。
  const missing = records_withMissingDir();
  const { service, renamed } = fakeConfig(missing);
  const result = await migrateStaticAccountIdentity(platform, service);

  expect(result.checked).toBe(0);
  expect(f.probe).not.toHaveBeenCalled();
  expect(renamed).toHaveLength(0);
});

/** 一条在线账号 + 一条 dataDir 指向不存在目录的静态账号。 */
function records_withMissingDir(): AccountConfig[] {
  return [
    { ...record(), static: false },
    { ...record(), dataDir: join(fixture(), 'nope', 'never-created') },
  ];
}

it('探测抛错只跳过该账号，不影响其它账号', async () => {
  const { service, renamed } = fakeConfig([record()]);
  f.probe.mockRejectedValueOnce(new Error('native 崩溃'));
  await expect(migrateStaticAccountIdentity(platform, service)).resolves.toMatchObject({
    corrected: [],
  });
  expect(renamed).toHaveLength(0);
});

it('真实目录缺失时不会被当成候选去探测', async () => {
  const root = fixture();
  const dir = join(root, 'backup');
  mkdirSync(dir, { recursive: true });
  f.probe.mockResolvedValue({ status: 'ready', preview: { uin: '22222', uid: 'u_real' } });
  const { service } = fakeConfig([record({ dataDir: dir })]);
  const result = await migrateStaticAccountIdentity(platform, service);
  expect(result.checked).toBe(1);
  expect(f.probe).toHaveBeenCalledOnce();
});

it('写入的账号记录能被重新读出（端到端走真实 UserConfigService）', async () => {
  // 这条用真实服务确认 renameAccountConfigId 与迁移意图能对接上。
  const root = fixture();
  const dir = join(root, 'backup');
  mkdirSync(dir, { recursive: true });
  const oldId = accountConfigId('11111', dir);
  mkdirSync(join(root, 'config', 'accounts'), { recursive: true });
  writeFileSync(
    join(root, 'config', 'accounts', `${oldId}.json`),
    JSON.stringify({ ...record({ configId: oldId, dataDir: dir }), uin: '11111' }, null, 2),
  );
  const { UserConfigService } = await import('@weq/service');
  const service = new UserConfigService({ appDataRoot: () => root });
  f.probe.mockResolvedValue({ status: 'ready', preview: { uin: '22222', uid: 'u_real' } });

  const result = await migrateStaticAccountIdentity(platform, service);
  expect(result.corrected).toHaveLength(1);

  const files = readdirSync(join(root, 'config', 'accounts')).filter((n) => n.endsWith('.json'));
  expect(files).toEqual([`${accountConfigId('22222', dir)}.json`]);
  const saved = JSON.parse(readFileSync(join(root, 'config', 'accounts', files[0]!), 'utf-8'));
  expect(saved).toMatchObject({ uin: '22222', uid: 'u_real' });
});

it('只交接本轮自动进入目标的隔离结果，按迁移后账号与密钥核对且只用一次', async () => {
  const rec = record({ dbKey: '' });
  const dir = rec.dataDir!;
  for (const name of ['nt_msg.db', 'profile_info.db']) writeFileSync(join(dir, name), 'synthetic');
  const ready = { status: 'ready', preview: { uin: '22222', uid: 'u_self' }, mobile: false };
  f.probe.mockResolvedValue(ready);
  const { service } = fakeConfig([rec]);
  const migrate = (id: string) => migrateStaticAccountIdentity(platform, service, id);
  expect((await migrate('other')).startupProbe).toBeUndefined();
  const { startupProbe, resolvedStartupConfigId } = await migrate(rec.configId);
  expect(resolvedStartupConfigId).toBe(accountConfigId('22222', dir));
  expect(await startupProbe!(dir, '22222')).toEqual(ready);
  expect(await startupProbe!(dir, '22222')).toBeUndefined();
  expect(await (await migrate(rec.configId)).startupProbe!(dir, '11111')).toBeUndefined();
  expect(await (await migrate(rec.configId)).startupProbe!(fixture(), '22222')).toBeUndefined();
  rec.dbKey = 'synthetic';
  const encryptedReady = {
    status: 'ready',
    dbKey: 'synthetic',
    preview: { uin: '22222', uid: 'u_self' },
    mobile: true,
  };
  f.probe.mockResolvedValue(encryptedReady);
  const encrypted = await migrate(rec.configId);
  expect(await encrypted.startupProbe!(dir, '22222', 'wrong-key')).toBeUndefined();
  expect(await (await migrate(rec.configId)).startupProbe!(dir, '22222', 'synthetic')).toEqual(
    encryptedReady,
  );
});

it('未变动的已核验静态备份在重启时跳过子进程探测，同路径替换文件后自动重新核验', async () => {
  const root = fixture();
  const dir = join(root, 'backup');
  const otherDir = join(root, 'backup-other');
  mkdirSync(dir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  for (const d of [dir, otherDir]) {
    for (const name of ['nt_msg.db', 'profile_info.db']) writeFileSync(join(d, name), 'synthetic');
  }
  const targetId = accountConfigId('11111', dir);
  const otherId = accountConfigId('33333', otherDir);
  mkdirSync(join(root, 'config', 'accounts'), { recursive: true });
  writeFileSync(
    join(root, 'config', 'accounts', `${targetId}.json`),
    JSON.stringify(
      { ...record({ configId: targetId, dataDir: dir, dbKey: '' }), uin: '11111' },
      null,
      2,
    ),
  );
  writeFileSync(
    join(root, 'config', 'accounts', `${otherId}.json`),
    JSON.stringify(
      { ...record({ configId: otherId, dataDir: otherDir, dbKey: '' }), uin: '33333' },
      null,
      2,
    ),
  );
  const { UserConfigService } = await import('@weq/service');
  const service = new UserConfigService({ appDataRoot: () => root });
  f.probe.mockResolvedValue({
    status: 'ready',
    preview: { uin: '11111', uid: 'u_1' },
    mobile: false,
  });

  // 首次启动：仅核验当前启动目标，不阻塞于无关静态备份。
  const first = await migrateStaticAccountIdentity(platform, service, targetId, {
    onlyConfigId: targetId,
  });
  expect(first.checked).toBe(1);
  expect(first.skippedVerified).toBe(0);
  expect(f.probe).toHaveBeenCalledTimes(1);

  // 第二次重启：文件未变，跳过子进程探测并交接 startupProbe。
  f.probe.mockClear();
  const second = await migrateStaticAccountIdentity(platform, service, targetId, {
    onlyConfigId: targetId,
  });
  expect(second.checked).toBe(0);
  expect(second.skippedVerified).toBe(1);
  expect(f.probe).not.toHaveBeenCalled();
  const handedOff = await second.startupProbe!(dir, '11111');
  expect(handedOff).toMatchObject({ status: 'ready', preview: { uin: '11111' } });

  // 同路径替换为另一账号备份后：印记失配，自动重新探测并更正身份。
  writeFileSync(join(dir, 'nt_msg.db'), 'replaced-backup-payload');
  f.probe.mockResolvedValue({
    status: 'ready',
    preview: { uin: '44444', uid: 'u_4' },
    mobile: false,
  });
  const third = await migrateStaticAccountIdentity(platform, service, targetId, {
    onlyConfigId: targetId,
  });
  expect(third.checked).toBe(1);
  expect(third.resolvedStartupConfigId).toBe(accountConfigId('44444', dir));
  expect(third.corrected).toHaveLength(1);
});

it.each(['nt_msg.db', 'profile_info.db', 'nt_msg.db-wal', 'profile_info.db-journal'])(
  '校验后 %s 变化则不再复用该结果',
  async (file) => {
    const rec = record({ dbKey: '' });
    const dir = rec.dataDir!;
    for (const name of ['nt_msg.db', 'profile_info.db'])
      writeFileSync(join(dir, name), 'synthetic');
    f.probe.mockResolvedValue({ status: 'ready', preview: { uin: rec.uin }, mobile: false });
    const { service } = fakeConfig([rec]);
    const { startupProbe } = await migrateStaticAccountIdentity(platform, service, rec.configId);
    writeFileSync(join(dir, file), 'changed');
    expect(await startupProbe!(dir, rec.uin)).toBeUndefined();
  },
);
