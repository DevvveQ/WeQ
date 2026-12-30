import { afterEach, expect, it, vi } from 'vitest';
import {
  dataSaverBehaviorDefaults,
  allowNetwork,
  allowPreviewAutoOriginal,
  effectivePreviewOriginalLimitMiB,
  shouldPauseTransfer,
  networkCost,
  UNKNOWN_NETWORK,
} from '../src/common/data_saver';
import { preferenceDefaults, validatePreferencePatch } from '../src/common/client_preferences';
import { networkScope, scopedNetworkAllowed } from '../src/common/network_scope';
import { automaticAiRestricted, updateTransferPolicy } from '../src/common/transfer_policy';
import { ManagedDownload } from '../src/common/managed_download';

afterEach(() => updateTransferPolicy('auto', networkCost(false, false, 'fixture-reset')));

it('默认值兼容旧配置，计费触发与暂停自动联网 AI 默认关闭，预览原图默认开启且支持小数阈值', () => {
  expect(preferenceDefaults).toMatchObject({
    dataSaverOnMetered: false,
    dataSaverPreviewOriginal: true,
    dataSaverPreviewOriginalMaxMiB: 0.5,
    dataSaverPauseAi: false,
  });
  for (const dataSaverOnMetered of [true, false])
    expect(() => validatePreferencePatch({ dataSaverOnMetered })).not.toThrow();
  expect(() => validatePreferencePatch({ dataSaverOnMetered: 'false' })).toThrow();
  expect(preferenceDefaults).toMatchObject(dataSaverBehaviorDefaults);
  expect(() => validatePreferencePatch(dataSaverBehaviorDefaults)).not.toThrow();
  for (const dataSaverImageLoading of ['none', 'thumbnail', 'original'])
    expect(() => validatePreferencePatch({ dataSaverImageLoading })).not.toThrow();
  for (const dataSaverLargeMiB of [1, 10, 1024, 1048576])
    expect(() => validatePreferencePatch({ dataSaverLargeMiB })).not.toThrow();
  for (const dataSaverLargeMiB of [0, -1, 1.5, Infinity, NaN, '10', 1048577])
    expect(() => validatePreferencePatch({ dataSaverLargeMiB })).toThrow();
  for (const dataSaverPreviewOriginalMaxMiB of [0, 0.5, 1, 1.5, 10, 1048576])
    expect(() => validatePreferencePatch({ dataSaverPreviewOriginalMaxMiB })).not.toThrow();
  for (const dataSaverPreviewOriginalMaxMiB of [-1, -0.5, Infinity, NaN, '1', 1048577])
    expect(() => validatePreferencePatch({ dataSaverPreviewOriginalMaxMiB })).toThrow();
  expect(() => validatePreferencePatch({ dataSaverPreviewOriginal: 'true' })).toThrow();
  expect(() => validatePreferencePatch({ dataSaverAvatars: 'false' })).toThrow();
  expect(() => validatePreferencePatch({ dataSaverImageLoading: 'auto' })).toThrow();
});

it('省流量模式默认不暂停自动联网 AI，仅显式开启后生效', () => {
  updateTransferPolicy('always', UNKNOWN_NETWORK);
  expect(automaticAiRestricted()).toBe(false);
  updateTransferPolicy('always', UNKNOWN_NETWORK, { dataSaverPauseAi: true });
  expect(automaticAiRestricted()).toBe(true);
  updateTransferPolicy('never', UNKNOWN_NETWORK, { dataSaverPauseAi: true });
  expect(automaticAiRestricted()).toBe(false);
});

it('省流量预览自动获取原图受常规开关与更严上限共同约束', () => {
  const mib = 1024 * 1024;
  // 常规关闭时省流量不会反向放宽
  expect(
    effectivePreviewOriginalLimitMiB(true, false, 5, {
      dataSaverPreviewOriginal: true,
      dataSaverPreviewOriginalMaxMiB: 1,
    }),
  ).toBeNull();
  expect(
    allowPreviewAutoOriginal(true, 1024, false, 5, {
      dataSaverPreviewOriginal: true,
      dataSaverPreviewOriginalMaxMiB: 1,
    }),
  ).toBe(false);

  // 省流量默认开启，上限 0.5 MiB；关闭后拦截
  expect(effectivePreviewOriginalLimitMiB(true, true, 5)).toBe(0.5);
  expect(allowPreviewAutoOriginal(true, 512 * 1024, true, 5)).toBe(true);
  expect(allowPreviewAutoOriginal(true, 512 * 1024 + 1, true, 5)).toBe(false);
  expect(allowPreviewAutoOriginal(true, undefined, true, 5)).toBe(false);
  expect(
    allowPreviewAutoOriginal(true, 1024, true, 5, {
      dataSaverPreviewOriginal: false,
      dataSaverPreviewOriginalMaxMiB: 0.5,
    }),
  ).toBe(false);

  // 省流量开启时取常规与省流量的更严上限
  expect(
    effectivePreviewOriginalLimitMiB(true, true, 5, {
      dataSaverPreviewOriginal: true,
      dataSaverPreviewOriginalMaxMiB: 1,
    }),
  ).toBe(1);
  expect(
    effectivePreviewOriginalLimitMiB(true, true, 2, {
      dataSaverPreviewOriginal: true,
      dataSaverPreviewOriginalMaxMiB: 10,
    }),
  ).toBe(2);
  expect(
    effectivePreviewOriginalLimitMiB(true, true, 0, {
      dataSaverPreviewOriginal: true,
      dataSaverPreviewOriginalMaxMiB: 2,
    }),
  ).toBe(2);
  expect(
    effectivePreviewOriginalLimitMiB(true, true, 5, {
      dataSaverPreviewOriginal: true,
      dataSaverPreviewOriginalMaxMiB: 0,
    }),
  ).toBe(5);
  expect(
    effectivePreviewOriginalLimitMiB(true, true, 0, {
      dataSaverPreviewOriginal: true,
      dataSaverPreviewOriginalMaxMiB: 0,
    }),
  ).toBe(0);

  // 省流量正上限下，超限与未知大小均拦截；双方不限时未知大小可放行
  const saver1MiB = { dataSaverPreviewOriginal: true, dataSaverPreviewOriginalMaxMiB: 1 };
  expect(allowPreviewAutoOriginal(true, mib, true, 5, saver1MiB)).toBe(true);
  expect(allowPreviewAutoOriginal(true, mib + 1, true, 5, saver1MiB)).toBe(false);
  expect(allowPreviewAutoOriginal(true, undefined, true, 5, saver1MiB)).toBe(false);
  expect(allowPreviewAutoOriginal(false, undefined, true, 5, saver1MiB)).toBe(true);
  expect(
    allowPreviewAutoOriginal(true, undefined, true, 0, {
      dataSaverPreviewOriginal: true,
      dataSaverPreviewOriginalMaxMiB: 0,
    }),
  ).toBe(true);
});

it.each([
  ['avatar', 'dataSaverAvatars'],
  ['video-cover', 'dataSaverVideoCovers'],
  ['emoji', 'dataSaverEmoji'],
  ['dress', 'dataSaverDress'],
  ['link-preview', 'dataSaverLinkPreviews'],
] as const)('%s 自动联网分别服从自己的开关，不受预取开关替代', (resource, key) => {
  expect(
    allowNetwork(true, 'prefetch', { ...dataSaverBehaviorDefaults, [key]: true }, resource),
  ).toBe(true);
  expect(
    allowNetwork(
      true,
      'thumbnail',
      { ...dataSaverBehaviorDefaults, [key]: false, dataSaverPrefetch: true },
      resource,
    ),
  ).toBe(false);
  expect(
    allowNetwork(true, 'interactive', { ...dataSaverBehaviorDefaults, [key]: false }, resource),
  ).toBe(true);
  expect(
    allowNetwork(false, 'prefetch', { ...dataSaverBehaviorDefaults, [key]: false }, resource),
  ).toBe(true);
});

it('图片三档、预取及批量任务各自独立，关闭省流量时不限制', () => {
  for (const dataSaverImageLoading of ['none', 'thumbnail', 'original'] as const)
    expect(
      allowNetwork(
        true,
        'thumbnail',
        { ...dataSaverBehaviorDefaults, dataSaverImageLoading },
        'image',
      ),
    ).toBe(dataSaverImageLoading !== 'none');
  expect(allowNetwork(true, 'prefetch')).toBe(false);
  expect(
    allowNetwork(true, 'prefetch', { ...dataSaverBehaviorDefaults, dataSaverPrefetch: true }),
  ).toBe(true);
  expect(
    allowNetwork(true, 'batch', { ...dataSaverBehaviorDefaults, dataSaverPauseBatch: false }),
  ).toBe(true);
  expect(allowNetwork(false, 'batch')).toBe(true);
});

it('后台和客户端请求读取同一份共享策略，并保留明确的主动操作', () => {
  updateTransferPolicy('always', UNKNOWN_NETWORK, {
    dataSaverDress: true,
    dataSaverAvatars: false,
  });
  expect(scopedNetworkAllowed('dress')).toBe(true);
  expect(scopedNetworkAllowed('avatar')).toBe(false);
  expect(
    networkScope.run({ restricted: true, intent: 'thumbnail', resource: 'avatar' }, () =>
      scopedNetworkAllowed(),
    ),
  ).toBe(false);
  expect(
    networkScope.run({ restricted: true, intent: 'interactive', resource: 'avatar' }, () =>
      scopedNetworkAllowed(),
    ),
  ).toBe(true);
});

it('大文件阈值和批量暂停独立，未知大小按实际接收量判断', () => {
  const behavior = {
    ...dataSaverBehaviorDefaults,
    dataSaverLargeMiB: 2,
    dataSaverPauseBatch: false,
  };
  expect(shouldPauseTransfer(true, true, 0, 0, behavior)).toBe(false);
  expect(shouldPauseTransfer(true, false, 2 * 1024 * 1024 - 1, 0, behavior)).toBe(false);
  expect(shouldPauseTransfer(true, false, 0, 2 * 1024 * 1024, behavior)).toBe(true);
  expect(
    shouldPauseTransfer(true, false, 100 * 1024 * 1024, 0, {
      ...behavior,
      dataSaverPauseLarge: false,
    }),
  ).toBe(false);
  expect(
    shouldPauseTransfer(true, true, 0, 0, {
      ...behavior,
      dataSaverPauseBatch: true,
      dataSaverPauseLarge: false,
    }),
  ).toBe(true);
});

it('关闭自动继续后网络恢复仍保持暂停，手动继续不改变共享设置', async () => {
  const states: Array<{ paused: boolean; reasons: string[] }> = [];
  updateTransferPolicy('auto', networkCost(true, false, 'fixture'), { dataSaverAutoResume: false });
  const transfer = new ManagedDownload({ batch: true, state: (state) => states.push(state) });
  const response = transfer.response(new Response('ok'));
  const done = vi.fn();
  const reading = response.text().then(done);
  await vi.waitFor(() => expect(states.at(-1)?.paused).toBe(true));
  updateTransferPolicy('auto', networkCost(false, false, 'fixture'), {
    dataSaverAutoResume: false,
  });
  await Promise.resolve();
  expect(done).not.toHaveBeenCalled();
  expect(states.at(-1)).toMatchObject({ paused: true, reasons: ['resume-required'] });
  transfer.continue();
  await reading;
  expect(done).toHaveBeenCalledWith('ok');
});

it('禁用大文件暂停后已等待的下载可继续，用户手动暂停仍保留', async () => {
  updateTransferPolicy('always', UNKNOWN_NETWORK, { dataSaverLargeMiB: 1 });
  const transfer = new ManagedDownload();
  const response = transfer.response(
    new Response('ok', { headers: { 'Content-Length': String(1024 * 1024) } }),
  );
  const done = vi.fn();
  const reading = response.text().then(done);
  await Promise.resolve();
  transfer.pause();
  updateTransferPolicy('always', UNKNOWN_NETWORK, { dataSaverPauseLarge: false });
  await Promise.resolve();
  expect(done).not.toHaveBeenCalled();
  transfer.continue();
  await reading;
  expect(done).toHaveBeenCalledWith('ok');
});
