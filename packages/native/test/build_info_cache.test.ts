import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { readNativeBuildInfo, resetNativeCache } from '../src/loader';

const fixture = vi.hoisted(() => ({
  verify: vi.fn(() => ({ sealActive: true })),
  getBuildInfo: vi.fn(),
}));

vi.mock('../src/provenance', () => ({ verifyAddonBeforeRequire: fixture.verify }));
vi.mock('node:module', async (original) => ({
  ...(await original<typeof import('node:module')>()),
  createRequire: () => () => ({ getBuildInfo: fixture.getBuildInfo }),
}));

it('缓存密封验签，但开发授权撤销、查询失败或恢复后都读取最新状态', () => {
  const nativeRoot = mkdtempSync(join(tmpdir(), 'weq-build-info-'));
  const dir = join(nativeRoot, process.platform, process.arch);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'nt_helper.node'), 'fixture');
    const read = () => readNativeBuildInfo({ nativeRoot });
    fixture.getBuildInfo
      .mockReturnValueOnce({ hostAuthorization: 'lease' })
      .mockReturnValueOnce({ hostAuthorization: 'denied' })
      .mockImplementationOnce(() => {
        throw new Error('unavailable');
      })
      .mockReturnValue({ hostAuthorization: 'verified' });
    expect(read()).toEqual({ hostAuthorization: 'lease', sealActive: true });
    expect(read()).toEqual({ hostAuthorization: 'denied', sealActive: true });
    expect(read()).toBeNull();
    expect(read()).toEqual({ hostAuthorization: 'verified', sealActive: true });
    expect(fixture.verify).toHaveBeenCalledTimes(1);
    resetNativeCache();
    expect(read()?.hostAuthorization).toBe('verified');
    expect(fixture.verify).toHaveBeenCalledTimes(2);
  } finally {
    resetNativeCache();
    rmSync(nativeRoot, { recursive: true, force: true });
  }
});
