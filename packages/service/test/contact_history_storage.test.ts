import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { UserConfigService } from '../src/bootstrap/user_config';

it('联系人历史单列统计且不进入普通缓存清理（兼容 .v2 与旧版文件）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-contact-storage-'));
  try {
    const config = new UserConfigService({ appDataRoot: () => root });
    const v2Path = join(config.cacheDir('contacts/fixture/99999'), 'history.v2.sqlite');
    const roamV2Path = join(config.cacheDir('roam-msg'), '99999.v2.db');
    await writeFile(v2Path, 'synthetic history');
    await writeFile(roamV2Path, 'synthetic roam v2');
    const usage = await config.listStorageUsage();
    const contactsItem = usage.find((value) => value.id === 'contacts');
    const roamItem = usage.find((value) => value.id === 'roam-msg');
    expect(contactsItem).toMatchObject({ clearable: true, requiresExit: true, bytes: 17 });
    expect(roamItem).toMatchObject({ clearable: true, bytes: 17 });
    expect((await config.clearCache(['contacts'])).cleared).not.toContain('contacts');
    expect(await readFile(v2Path, 'utf8')).toBe('synthetic history');
    expect(await readFile(roamV2Path, 'utf8')).toBe('synthetic roam v2');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
