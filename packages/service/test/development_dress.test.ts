import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import type { Platform } from '@weq/platform';
import {
  DEVELOPMENT_DRESS_FLAG,
  canEnableDevelopmentDressTools,
  configureDevelopmentDressTools,
  developmentDressToolsEnabled,
  dismissDevelopmentDressCliFlag,
  requireDevelopmentDressTools,
  resolveDevelopmentDressTools,
} from '../src/common/development_dress';
import { withHost, type HostBridge } from '../src/common/host';
import { EmojiService } from '../src/account/emoji';
import { snapshotWeqSettings, validateWeqAppSettings } from '../src/bootstrap/backup_settings';
import { DEFAULT_APP_SETTINGS } from '../src/bootstrap/user_config';

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  configureDevelopmentDressTools(null);
  dismissDevelopmentDressCliFlag(false);
  vi.unstubAllEnvs();
});

it.each([
  [false, 'development', [], false, false, false],
  [false, 'development', [DEVELOPMENT_DRESS_FLAG], false, false, true],
  [false, 'development', [DEVELOPMENT_DRESS_FLAG], false, true, false],
  [true, 'development', [DEVELOPMENT_DRESS_FLAG], false, false, false],
  [true, 'production', [DEVELOPMENT_DRESS_FLAG], false, false, false],
  [true, 'production', [], true, false, true],
  [false, 'production', [DEVELOPMENT_DRESS_FLAG], false, false, false],
  [false, undefined, [DEVELOPMENT_DRESS_FLAG], false, false, false],
  [false, 'test', [DEVELOPMENT_DRESS_FLAG], false, false, false],
  [false, 'development', [`${DEVELOPMENT_DRESS_FLAG}=false`], false, false, false],
] as const)(
  '装扮工具开关判断 packaged=%s env=%s args=%j configured=%s dismissed=%s',
  (packaged, nodeEnv, args, configuredEnabled, cliDismissed, expected) => {
    expect(
      resolveDevelopmentDressTools({ packaged, nodeEnv, args, configuredEnabled, cliDismissed }),
    ).toBe(expected);
  },
);

it('未安装宿主时默认关闭；正式版仅允许沿用本机已有配置并关闭，不允许开启', () => {
  vi.stubEnv('NODE_ENV', 'development');
  process.argv = [...argv, DEVELOPMENT_DRESS_FLAG];
  expect(developmentDressToolsEnabled()).toBe(false);
  expect(canEnableDevelopmentDressTools()).toBe(false);

  withHost({ isPackaged: () => true } as HostBridge, () => {
    expect(canEnableDevelopmentDressTools()).toBe(false);
    expect(developmentDressToolsEnabled()).toBe(false);
    expect(requireDevelopmentDressTools).toThrow('未启用');

    let enabled = true;
    configureDevelopmentDressTools(() => enabled);
    expect(developmentDressToolsEnabled()).toBe(true);
    expect(requireDevelopmentDressTools).not.toThrow();

    enabled = false;
    expect(developmentDressToolsEnabled()).toBe(false);
    expect(requireDevelopmentDressTools).toThrow('未启用');
  });

  configureDevelopmentDressTools(null);
  withHost({ isPackaged: () => false } as HostBridge, () => {
    expect(canEnableDevelopmentDressTools()).toBe(true);
    expect(developmentDressToolsEnabled()).toBe(true);
    expect(requireDevelopmentDressTools).not.toThrow();

    dismissDevelopmentDressCliFlag(true);
    expect(developmentDressToolsEnabled()).toBe(false);
    expect(requireDevelopmentDressTools).toThrow('未启用');
  });

  withHost({ isPackaged: () => false, remoteClient: true } as HostBridge, () => {
    expect(canEnableDevelopmentDressTools()).toBe(false);
  });

  vi.stubEnv('NODE_ENV', 'production');
  withHost({ isPackaged: () => false } as HostBridge, () => {
    expect(canEnableDevelopmentDressTools()).toBe(false);
  });
});

it('后台静默表情解码不受显式工具开关阻断，不影响正常表情显示', async () => {
  const recover = vi.fn(async () => ({ key: 'synthetic-key', timestamp: 123, source: 'xydata' }));
  const service = new EmojiService(
    { context: {} } as Pick<AccountSession, 'context'>,
    { native: { ntHelper: { getMarketFaceKey: recover } } } as unknown as Platform,
  );
  const manual = await service.getMarketPackKey('123', 123456);
  expect(manual?.key).toBe(createHash('md5').update('123456').digest('hex').slice(0, 16));
  expect(recover).not.toHaveBeenCalled();
  expect(await service.getMarketPackKey('123')).toMatchObject({ source: 'xydata' });
  expect(recover).toHaveBeenCalledOnce();
});

it('高级装扮工具开关仅留在本机配置，不随备份导出，导入也不接受覆盖', () => {
  const exported = snapshotWeqSettings({ ...DEFAULT_APP_SETTINGS, dressToolsEnabled: true });
  expect(exported).not.toHaveProperty('dressToolsEnabled');
  expect(() => validateWeqAppSettings({ dressToolsEnabled: true })).toThrow();
});
