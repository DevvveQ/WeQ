import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  allowNetwork,
  allowPreviewAutoOriginal,
  dataSaverBehaviorDefaults,
  dataSaverEnabled,
  DataSaverSession,
  effectivePreviewOriginalLimitMiB,
  LARGE_TRANSFER_BYTES,
  networkCost,
  shouldPauseTransfer,
  TransferGate,
  UNKNOWN_NETWORK,
} from '../src/common/data_saver';
import { preferenceDefaults, validatePreferencePatch } from '../src/common/client_preferences';
import {
  automaticAiRestricted,
  dataSaverSession,
  transferCanResume,
  transferRestricted,
  updateClientNetwork,
  updateTransferPolicy,
} from '../src/common/transfer_policy';
import { networkScope, scopedNetworkAllowed } from '../src/common/network_scope';
import { ManagedDownload } from '../src/common/managed_download';
import { ModelStore } from '../src/common/model_store';

describe('data_saver', () => {
  const roots: string[] = [];
  afterEach(async () => {
    vi.unstubAllGlobals();
    updateTransferPolicy('auto', networkCost(false, false, 'fixture-reset'));
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });
  it('共享偏好仅接受三种模式；未知状态不冒充已检测的不受限', () => {
    for (const dataSaverMode of ['auto', 'always', 'never'])
      expect(() => validatePreferencePatch({ dataSaverMode })).not.toThrow();
    expect(() => validatePreferencePatch({ dataSaverMode: 'wifi' })).toThrow();
    const restricted = networkCost(false, true, 'synthetic');
    expect(dataSaverEnabled('auto', [UNKNOWN_NETWORK])).toBe(false);
    expect(UNKNOWN_NETWORK.state).toBe('unknown');
    expect(dataSaverEnabled('auto', [UNKNOWN_NETWORK, restricted])).toBe(false);
    expect(dataSaverEnabled('auto', [UNKNOWN_NETWORK, restricted], true)).toBe(true);
    expect(dataSaverEnabled('never', [restricted], true)).toBe(false);
    expect(dataSaverEnabled('always', [UNKNOWN_NETWORK])).toBe(true);
  });
  it('客户端状态互不接管；宿主限制与全局设置分别生效', () => {
    updateClientNetwork('phone-a', networkCost(true, false, 'synthetic'));
    updateClientNetwork('phone-b', networkCost(false, false, 'synthetic'));
    expect(transferRestricted('phone-a')).toBe(true);
    expect(transferRestricted('phone-b')).toBe(false);
    expect(transferRestricted()).toBe(false);
    updateTransferPolicy('auto', networkCost(false, true, 'host'), { dataSaverOnMetered: true });
    expect(transferRestricted('phone-b')).toBe(true);
    updateTransferPolicy('never', UNKNOWN_NETWORK);
    expect(transferRestricted('phone-a')).toBe(false);
  });
  it('阈值为至少 10 MiB；批量联网任务暂停，纯本地工作不使用传输门禁', () => {
    expect(shouldPauseTransfer(true, false, LARGE_TRANSFER_BYTES - 1)).toBe(false);
    expect(shouldPauseTransfer(true, false, LARGE_TRANSFER_BYTES)).toBe(true);
    expect(shouldPauseTransfer(true, false, 0, LARGE_TRANSFER_BYTES)).toBe(true);
    expect(shouldPauseTransfer(true, true)).toBe(true);
    expect(shouldPauseTransfer(false, true)).toBe(false);
  });
  it('多来源限制全部解除才恢复；用户暂停不会被网络恢复解除，逐任务继续不更改其他任务', async () => {
    const gate = new TransferGate();
    gate.restrict('host', true);
    gate.restrict('phone', true);
    const resumed = vi.fn();
    const work = gate.wait().then(resumed);
    gate.restrict('host', false);
    await Promise.resolve();
    expect(resumed).not.toHaveBeenCalled();
    gate.pause();
    gate.restrict('phone', false);
    await Promise.resolve();
    expect(resumed).not.toHaveBeenCalled();
    gate.continue();
    await work;
    expect(resumed).toHaveBeenCalledOnce();
    gate.restrict('host', true);
    expect(gate.paused).toBe(false);
    const other = new TransferGate();
    other.restrict('host', true);
    expect(other.paused).toBe(true);
  });
  it('真实取消在途请求并保留分段，恢复时校验 Range 和资源身份后续写', async () => {
    const root = await mkdtemp(join(tmpdir(), 'weq-transfer-'));
    roots.push(root);
    let paused!: () => void;
    const reachedPause = new Promise<void>((resolve) => {
      paused = resolve;
    });
    let aborted = false;
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      if (fetcher.mock.calls.length === 1)
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('ab'));
              init?.signal?.addEventListener(
                'abort',
                () => {
                  aborted = true;
                  controller.error(init.signal?.reason);
                },
                { once: true },
              );
            },
          }),
          { headers: { 'Content-Length': '4', ETag: '"v1"' } },
        );
      expect(new Headers(init?.headers).get('range')).toBe('bytes=2-');
      expect(new Headers(init?.headers).get('if-range')).toBe('"v1"');
      return new Response('cd', {
        status: 206,
        headers: { 'Content-Range': 'bytes 2-3/4', 'Content-Length': '2', ETag: '"v1"' },
      });
    });
    const download = new ManagedDownload({
      batch: true,
      fetcher,
      state: (state) => {
        if (state.paused) paused();
      },
    });
    let switched = false;
    const work = download.file('https://synthetic.invalid/file', join(root, 'file'), {}, () => {
      if (!switched) {
        switched = true;
        updateTransferPolicy('auto', networkCost(true, false, 'test'));
      }
    });
    await reachedPause;
    expect(aborted).toBe(true);
    updateTransferPolicy('auto', UNKNOWN_NETWORK);
    await Promise.resolve();
    expect(fetcher).toHaveBeenCalledOnce();
    updateTransferPolicy('auto', networkCost(false, false, 'test'));
    await work;
    expect(await readFile(join(root, 'file'), 'utf8')).toBe('abcd');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('任务拥有发起客户端身份；受限手机任务不发请求，其他端不受影响', async () => {
    updateTransferPolicy('auto', networkCost(false, false, 'host'), { dataSaverOnMetered: true });
    const root = await mkdtemp(join(tmpdir(), 'weq-transfer-owner-'));
    roots.push(root);
    updateClientNetwork('limited-phone', networkCost(false, true, 'phone'));
    const fetcher = vi.fn<typeof fetch>(async () => new Response('ok'));
    const transfer = networkScope.run(
      { clientId: 'limited-phone', restricted: true, intent: 'interactive' },
      () => new ManagedDownload({ batch: true, fetcher }),
    );
    const work = transfer.file('https://synthetic.invalid/file', join(root, 'file'));
    await Promise.resolve();
    expect(fetcher).not.toHaveBeenCalled();
    transfer.continue();
    await work;
    expect(await readFile(join(root, 'file'), 'utf8')).toBe('ok');
    expect(transferRestricted('limited-phone')).toBe(true);
  });
  it('宿主已有大文件仍暂停到受限客户端的字节传输，单任务继续后正常交付', async () => {
    updateTransferPolicy('auto', networkCost(false, false, 'host'), { dataSaverOnMetered: true });
    updateClientNetwork('stream-phone', networkCost(false, true, 'phone'));
    const transfer = networkScope.run(
      { clientId: 'stream-phone', restricted: true, intent: 'interactive' },
      () => new ManagedDownload(),
    );
    const response = transfer.response(
      new Response('cached bytes', { headers: { 'Content-Length': String(LARGE_TRANSFER_BYTES) } }),
    );
    let completed = false;
    const work = response.text().then((text) => {
      completed = true;
      return text;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(completed).toBe(false);
    transfer.continue();
    expect(await work).toBe('cached bytes');
  });
  it('模型任务真实等待策略解除，用户暂停不会被自动恢复，完整文件可复用', async () => {
    const root = await mkdtemp(join(tmpdir(), 'weq-model-policy-'));
    roots.push(root);
    class FixtureModels extends ModelStore<import('../src/common/model_store').ModelEntry> {
      constructor() {
        super(root, [
          {
            id: 'fixture',
            sizeBytes: 4,
            files: [
              {
                key: 'model',
                name: 'model.bin',
                url: 'https://synthetic.invalid/model',
                weight: 1,
              },
            ],
          },
        ]);
      }
    }
    const store = new FixtureModels();
    const fetcher = vi.fn(async () => new Response('data', { headers: { 'Content-Length': '4' } }));
    vi.stubGlobal('fetch', fetcher);
    updateTransferPolicy('always', UNKNOWN_NETWORK);
    let paused = false;
    store.on('progress', (state) => {
      if (state.paused) paused = true;
    });
    const work = store.downloadModel('fixture');
    await vi.waitFor(() => expect(paused).toBe(true));
    expect(fetcher).not.toHaveBeenCalled();
    store.pauseDownload('fixture');
    updateTransferPolicy('auto', UNKNOWN_NETWORK);
    await Promise.resolve();
    expect(fetcher).not.toHaveBeenCalled();
    store.continueDownload('fixture');
    expect(await work).toEqual({ success: true });
    expect(await readFile(join(root, 'fixture', 'model.bin'), 'utf8')).toBe('data');
    await store.downloadModel('fixture');
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

describe('data_saver_session', () => {
  let session: DataSaverSession;
  const restricted = networkCost(true, false, 'fixture');
  const normal = networkCost(false, false, 'fixture');
  beforeEach(() => {
    vi.useFakeTimers();
    session = new DataSaverSession();
  });
  afterEach(() => {
    session.dispose();
    dataSaverSession.clearTemporary();
    updateTransferPolicy('auto', normal);
    vi.useRealTimers();
  });

  it('基础三态、宿主和本端系统状态分别计算，unknown 不产生虚假退出', () => {
    session.update('auto', normal);
    session.updateClient('phone', restricted);
    expect(session.status().enabled).toBe(false);
    expect(session.status('phone').enabled).toBe(true);
    session.updateClient('phone', UNKNOWN_NETWORK);
    expect(session.status('phone').enabled).toBe(true);
    session.update('auto', restricted);
    session.update('auto', UNKNOWN_NETWORK);
    expect(session.status().host).toEqual(restricted);
    session.update('never', restricted);
    expect(session.status('phone').enabled).toBe(false);
    session.update('always', normal);
    expect(session.status().enabled).toBe(true);
  });
  it('计费网络默认不触发，启用选项后宿主和手机分别生效，系统低数据始终跟随', () => {
    const metered = networkCost(false, true, 'fixture');
    session.update('auto', normal);
    session.updateClient('phone', metered);
    expect(session.status('phone').enabled).toBe(false);
    session.update('auto', normal, true);
    expect(session.status('phone').enabled).toBe(true);
    expect(session.status().enabled).toBe(false);
    session.update('auto', metered, true);
    expect(session.status().enabled).toBe(true);
    session.update('auto', metered, false);
    expect(session.status('phone').enabled).toBe(false);
    session.updateClient('phone', restricted);
    expect(session.status('phone').enabled).toBe(true);
    session.update('never', restricted, true);
    expect(session.status('phone').enabled).toBe(false);
    session.update('always', normal, false);
    expect(session.status().enabled).toBe(true);
  });
  it('关闭计费触发立即解除宿主和客户端任务等待，unknown 不冒充网络恢复', () => {
    const metered = networkCost(false, true, 'fixture');
    updateClientNetwork('metered-toggle', metered);
    updateTransferPolicy('auto', metered, { dataSaverOnMetered: true });
    expect(transferRestricted('metered-toggle')).toBe(true);
    expect(transferCanResume('metered-toggle')).toBe(false);
    updateTransferPolicy('auto', metered, { dataSaverOnMetered: false });
    expect(transferRestricted('metered-toggle')).toBe(false);
    expect(transferCanResume('metered-toggle')).toBe(true);
    expect(transferCanResume()).toBe(true);
    updateClientNetwork('metered-toggle', restricted);
    updateClientNetwork('metered-toggle', UNKNOWN_NETWORK);
    expect(transferRestricted('metered-toggle')).toBe(true);
    expect(transferCanResume('metered-toggle')).toBe(false);
  });
  it('计费选项关闭后真实暂停的传输自动继续，不必等待网络被标记为免费', async () => {
    vi.useRealTimers();
    const cost = networkCost(false, true, 'fixture');
    updateTransferPolicy('auto', cost, { dataSaverOnMetered: true });
    const download = new ManagedDownload({ batch: true });
    const done = vi.fn();
    const reading = download.response(new Response('metered fixture')).text().then(done);
    await Promise.resolve();
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    updateTransferPolicy('auto', cost, { dataSaverOnMetered: false });
    await reading;
    expect(done).toHaveBeenCalledWith('metered fixture');
  });
  it('临时关闭优先于系统限制并由所有端共用，到期恢复当时系统状态', async () => {
    session.update('auto', restricted);
    session.updateClient('phone', restricted);
    session.setTemporary({ enabled: false, duration: 'minutes', minutes: 1 });
    expect(session.status('phone')).toMatchObject({
      mode: 'auto',
      effectiveMode: 'never',
      enabled: false,
      reason: 'temporary',
    });
    await vi.advanceTimersByTimeAsync(60000);
    expect(session.status('phone')).toMatchObject({
      enabled: true,
      temporary: null,
      reason: 'expiry',
    });
  });
  it('临时开启到期自动退出，替换期限取消旧计时器', async () => {
    session.update('never', restricted);
    session.setTemporary({ enabled: true, duration: 'minutes', minutes: 1 });
    session.setTemporary({ enabled: false, duration: 'exit' });
    await vi.advanceTimersByTimeAsync(60000);
    expect(session.status().temporary?.duration).toBe('exit');
    session.clearTemporary();
    session.setTemporary({ enabled: true, duration: 'minutes', minutes: 1 });
    await vi.advanceTimersByTimeAsync(60000);
    expect(session.status()).toMatchObject({ enabled: false, reason: 'expiry', temporary: null });
  });
  it('修改基础设置清除覆盖，系统变化不清除覆盖', () => {
    session.setTemporary({ enabled: true, duration: 'exit' });
    session.update('auto', restricted);
    expect(session.status().temporary).not.toBeNull();
    session.update('never', restricted);
    expect(session.status()).toMatchObject({ enabled: false, temporary: null, reason: 'settings' });
  });
  it('任务期限只允许临时关闭，未知及无任务时拒绝；新增任务继续等待', () => {
    expect(() => session.setTemporary({ enabled: false, duration: 'tasks' })).toThrow('未完成任务');
    session.setPendingTasks(0);
    expect(() => session.setTemporary({ enabled: false, duration: 'tasks' })).toThrow('未完成任务');
    session.update('always', normal);
    session.setPendingTasks(2);
    session.setTemporary({ enabled: false, duration: 'tasks' });
    for (const count of [1, 3, null, 1]) {
      session.setPendingTasks(count);
      session.finishTasks();
      expect(session.status().temporary).not.toBeNull();
    }
    session.setPendingTasks(0);
    session.finishTasks();
    expect(session.status()).toMatchObject({ enabled: true, temporary: null, reason: 'tasks' });
  });
  it.each([0, -1, 1.5, NaN, Infinity, 1441])('无效分钟数 %s 不改变当前覆盖', (minutes) => {
    session.setTemporary({ enabled: true, duration: 'exit' });
    expect(() => session.setTemporary({ enabled: false, duration: 'minutes', minutes })).toThrow(
      '分钟数',
    );
    expect(session.status().temporary?.enabled).toBe(true);
  });
  it('宿主退出丢弃临时覆盖，不向下一进程恢复', () => {
    session.setTemporary({ enabled: true, duration: 'exit' });
    const next = new DataSaverSession();
    expect(next.status().temporary).toBeNull();
    expect(next.status().sessionId).not.toBe(session.status().sessionId);
    next.dispose();
  });
  it('临时覆盖真正接入后台网络与任务恢复判断', () => {
    updateTransferPolicy('auto', restricted, { dataSaverDress: false });
    expect(scopedNetworkAllowed('dress')).toBe(false);
    dataSaverSession.setTemporary({ enabled: false, duration: 'exit' });
    expect(transferRestricted('phone')).toBe(false);
    expect(transferCanResume('phone')).toBe(true);
    expect(scopedNetworkAllowed('dress')).toBe(true);
    dataSaverSession.clearTemporary();
    expect(transferRestricted()).toBe(true);
  });
  it('临时关闭不会解除用户手动暂停，显式继续才读取下载结果', async () => {
    vi.useRealTimers();
    updateTransferPolicy('always', restricted);
    const download = new ManagedDownload({ batch: true });
    download.pause();
    const done = vi.fn();
    const reading = download.response(new Response('fixture')).text().then(done);
    dataSaverSession.setTemporary({ enabled: false, duration: 'exit' });
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    download.continue();
    await reading;
    expect(done).toHaveBeenCalledWith('fixture');
  });
});

describe('data_saver_settings', () => {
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
    updateTransferPolicy('auto', networkCost(true, false, 'fixture'), {
      dataSaverAutoResume: false,
    });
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
});
