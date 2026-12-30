// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaselineCorruptedError } from '../src/main/update/transfer';

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
const fixture = vi.hoisted(() => ({
  app: {
    isPackaged: true,
    getVersion: () => '1.0.0',
    getPath: vi.fn(() => ''),
    once: vi.fn(),
    quit: vi.fn(),
  },
  nativeAutoUpdater: {
    emit: vi.fn(),
  },
  resolveUpdateRelease: vi.fn(),
  selectDownloadMirrors: vi.fn(),
  releaseDownloadBases: vi.fn(),
  macVerifiedArchive: false,
  prepareMacUpdate: vi.fn(),
  installMacUpdate: vi.fn(),
  finishMacUpdate: vi.fn(),
  launchWindowsInstaller: vi.fn(),
  installLinuxAppImage: vi.fn(),
  restricted: false,
  fetchOfficialArchive: vi.fn(),
  verifyOfficialArchive: vi.fn(),
  locateBaseline: vi.fn(),
  ensureDiskSpace: vi.fn(),
  executeDifferentialDownload: vi.fn(),
  executeFullDownload: vi.fn(),
  fetchVerifiedBlockMap: vi.fn(),
  fetchRemoteAppImageTail: vi.fn(),
}));

vi.mock('@weq/service', async () => {
  const [{ withHost }, { OperationError }, { logRequest }] = await Promise.all([
    import('../../../packages/service/src/common/host'),
    import('../../../packages/service/src/common/operation_error'),
    import('../../../packages/service/src/common/request_log'),
  ]);
  return { withHost, OperationError, logRequest };
});
vi.mock('../src/main/data_saver', () => ({
  hostDataSaver: async () => fixture.restricted,
  refreshTransferPolicy: async () => undefined,
}));
vi.mock('electron', () => ({
  app: fixture.app,
  autoUpdater: fixture.nativeAutoUpdater,
}));
vi.mock('../src/main/update/releases', () => ({
  resolveUpdateRelease: fixture.resolveUpdateRelease,
}));
vi.mock('../src/main/update/mirrors', () => ({
  FILE_MIRRORS: ['https://synthetic.invalid/'],
  manifestName: () =>
    process.platform === 'win32'
      ? 'latest.yml'
      : process.platform === 'darwin'
        ? 'latest-mac.yml'
        : 'latest-linux.yml',
  releaseDownloadBases: fixture.releaseDownloadBases,
  selectDownloadMirrors: fixture.selectDownloadMirrors,
}));
vi.mock('../src/main/weq_assistant/update_tweet', () => ({ announceUpdateAvailableSafe: vi.fn() }));
vi.mock('../src/main/update/mac', () => ({
  usesMacVerifiedArchiveUpdater: () => fixture.macVerifiedArchive,
  prepareMacUpdate: fixture.prepareMacUpdate,
  installMacUpdate: fixture.installMacUpdate,
  finishMacUpdate: fixture.finishMacUpdate,
}));
vi.mock('../src/main/update/installers', () => ({
  launchWindowsInstaller: fixture.launchWindowsInstaller,
  installLinuxAppImage: fixture.installLinuxAppImage,
}));
vi.mock('../src/main/update/official_archive', () => ({
  fetchOfficialArchive: fixture.fetchOfficialArchive,
  verifyOfficialArchive: fixture.verifyOfficialArchive,
}));
vi.mock('../src/main/update/baseline', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/update/baseline')>();
  return {
    ...actual,
    locateBaseline: fixture.locateBaseline,
    ensureDiskSpace: fixture.ensureDiskSpace,
  };
});
vi.mock('../src/main/update/transfer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/update/transfer')>();
  return {
    ...actual,
    executeDifferentialDownload: fixture.executeDifferentialDownload,
    executeFullDownload: fixture.executeFullDownload,
    fetchVerifiedBlockMap: fixture.fetchVerifiedBlockMap,
    fetchRemoteAppImageTail: fixture.fetchRemoteAppImageTail,
  };
});

let tempUserData = '';

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  tempUserData = await mkdtemp(join(tmpdir(), 'weq-updater-test-'));
  fixture.app.isPackaged = true;
  fixture.app.getVersion = () => '1.0.0';
  fixture.app.getPath.mockReturnValue(tempUserData);
  fixture.macVerifiedArchive = false;
  fixture.restricted = false;
  fixture.prepareMacUpdate.mockResolvedValue({ version: '1.1.0' });
  fixture.installMacUpdate.mockResolvedValue(undefined);
  fixture.finishMacUpdate.mockResolvedValue(undefined);
  fixture.launchWindowsInstaller.mockResolvedValue(undefined);
  fixture.installLinuxAppImage.mockResolvedValue({ destination: '/tmp/weQ.AppImage' });
  fixture.fetchOfficialArchive.mockResolvedValue({ sha256: 'a'.repeat(64), size: 100 });
  // 首次检查已落盘缓存文件未命中（还未下载），下载完后第二次调用通过。
  fixture.verifyOfficialArchive.mockImplementation(async (filePath: string) => {
    const { existsSync } = await import('node:fs');
    if (!existsSync(filePath)) throw new Error('not downloaded yet');
  });
  fixture.locateBaseline.mockResolvedValue(null);
  fixture.ensureDiskSpace.mockResolvedValue(undefined);
  fixture.fetchVerifiedBlockMap.mockRejectedValue(new Error('no blockmap in default test'));
  fixture.fetchRemoteAppImageTail.mockRejectedValue(new Error('no tail in default test'));
  fixture.releaseDownloadBases.mockReturnValue(['https://synthetic.invalid']);
  fixture.selectDownloadMirrors.mockImplementation(async ({ bases }: { bases?: string[] }) =>
    bases?.length ? bases : ['https://synthetic.invalid'],
  );
  fixture.executeFullDownload.mockImplementation(
    async (options: { targetPath: string; bases: string[] }) => {
      await writeFile(options.targetPath, 'synthetic-installer');
      return { base: options.bases[0] ?? 'https://synthetic.invalid' };
    },
  );
  fixture.executeDifferentialDownload.mockImplementation(
    async (options: { targetPath: string; bases: string[] }) => {
      await writeFile(options.targetPath, 'synthetic-diff-installer');
      return { base: options.bases[0] ?? 'https://synthetic.invalid' };
    },
  );
});

afterEach(async () => {
  vi.useRealTimers();
  delete process.env.APPIMAGE;
  delete process.env.WEQ_PACKAGE_MANAGED;
  Object.defineProperty(process, 'platform', platformDescriptor);
  if (tempUserData) await rm(tempUserData, { recursive: true, force: true });
});

it('账号和登录窗口接收同一更新，关闭共享，下载完成可再次提醒', async () => {
  const { updateRouter } = await import('../src/main/ipc/routers/update');
  const { updateBus } = await import('../src/main/update/state');
  const account = updateRouter.createCaller({});
  const login = updateRouter.createCaller({});
  const first = vi.fn();
  const second = vi.fn();
  const active = (await account.onBanner()).subscribe({ next: first });
  const available = { kind: 'available', latest: '1.1.0' } as const;
  const downloaded = { ...available, kind: 'downloaded' } as const;
  updateBus.emit('event', available);
  const picker = (await login.onBanner()).subscribe({ next: second });
  try {
    expect(first).toHaveBeenLastCalledWith(available);
    expect(second).toHaveBeenLastCalledWith(available);
    await login.dismissBanner(available);
    expect(first).toHaveBeenLastCalledWith(null);
    expect(second).toHaveBeenLastCalledWith(null);
    updateBus.emit('event', available);
    expect(second).toHaveBeenLastCalledWith(null);
    updateBus.emit('event', downloaded);
    expect(first).toHaveBeenLastCalledWith(downloaded);
    await login.dismissBanner(available);
    expect(first).toHaveBeenLastCalledWith(downloaded);
    await account.dismissBanner(downloaded);
    expect(second).toHaveBeenLastCalledWith(null);
  } finally {
    picker.unsubscribe();
    active.unsubscribe();
  }
});

async function ready() {
  const state = await import('../src/main/update/state');
  const updater = await import('../src/main/update/updater');
  const events: unknown[] = [];
  state.setUpdateState({
    current: '1.0.0',
    latest: '1.1.0',
    tag: 'v1.1.0',
    channel: 'latest',
    hasUpdate: true,
    base: null,
    ranked: [],
  });
  state.updateBus.on('event', (event) => events.push(event));
  return { updater, events };
}

it('软件更新订阅先回放缓存可用状态，切换检查渠道后清除', async () => {
  const { updater } = await ready();
  const { updateRouter } = await import('../src/main/ipc/routers/update');
  const stream = await updateRouter.createCaller({}).onEvent();
  const seen: boolean[] = [];
  const subscription = stream.subscribe({
    next: (event) => {
      if (event.kind === 'availability') seen.push(event.available);
    },
  });
  try {
    expect(seen).toEqual([true]);
    updater.setCheckPrerelease(true);
    expect(seen).toEqual([true, false]);
  } finally {
    subscription.unsubscribe();
  }
});

it('检查阶段只查官方发布、不触发镜像测速，真正下载时才测速一次', async () => {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const { updater, events } = await ready();
  const state = await import('../src/main/update/state');
  fixture.resolveUpdateRelease.mockResolvedValue({
    tag: 'v1.1.0',
    version: '1.1.0',
    manifest: 'latest.yml',
    channel: 'latest',
    prerelease: false,
    fileName: 'weQ-1.1.0-setup.exe',
  });
  fixture.releaseDownloadBases.mockReturnValue(['https://slow.invalid', 'https://fast.invalid']);
  fixture.selectDownloadMirrors.mockResolvedValue(['https://fast.invalid', 'https://slow.invalid']);

  const checked = await updater.checkForUpdate(true);
  expect(checked.hasUpdate).toBe(true);
  expect(checked.base).toBeNull();
  expect(fixture.selectDownloadMirrors).not.toHaveBeenCalled();
  expect(events).toContainEqual({ kind: 'checking' });

  // 省流量模式下不测速。
  fixture.restricted = true;
  await updater.startDownload();
  expect(fixture.selectDownloadMirrors).not.toHaveBeenCalled();

  // 非省流量下载（删掉缓存的旧包让其重新走下载流程）时测速一次并更新选中源。
  await rm(join(tempUserData, 'updates', 'pending'), { recursive: true, force: true });
  fixture.restricted = false;
  await updater.startDownload();
  expect(fixture.selectDownloadMirrors).toHaveBeenCalledTimes(1);
  expect(state.getUpdateState()?.base).toBe('https://fast.invalid');
  expect(events).toContainEqual(
    expect.objectContaining({ kind: 'chosen', base: 'https://fast.invalid' }),
  );
});

it('下载失败后先推送可重试任务再发 error，且失败重启后点重试不重新检查更新', async () => {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const root = await mkdtemp(join(tmpdir(), 'weq-retry-no-recheck-'));
  const options = { dataRoot: root, get: () => false, set: () => {} };
  try {
    const { updater, events } = await ready();
    updater.installUpdateActions(options);
    fixture.executeFullDownload.mockRejectedValueOnce(new Error('镜像超时'));

    await expect(updater.startDownload()).rejects.toThrow('镜像超时');

    // 验证事件顺序：download-task(failed + retry) 先于 error 发出。
    const failTaskIdx = events.findIndex(
      (e) =>
        (e as { kind?: string; task?: { status?: string } }).kind === 'download-task' &&
        (e as { task?: { status?: string } }).task?.status === 'failed',
    );
    const errorIdx = events.findIndex((e) => (e as { kind?: string }).kind === 'error');
    expect(failTaskIdx).toBeGreaterThanOrEqual(0);
    expect(errorIdx).toBeGreaterThan(failTaskIdx);

    // 模拟应用重启：内存里没有 UpdateState，只从持久化记录恢复失败任务。
    vi.resetModules();
    fixture.resolveUpdateRelease.mockClear();
    fixture.executeFullDownload.mockClear();
    const restarted = await import('../src/main/update/updater');
    restarted.installUpdateActions(options);
    const registry = (await import('../src/main/background_tasks')).backgroundTasks;
    const failedTask = registry.snapshot()[0]!;
    expect(failedTask.status).toBe('failed');
    expect(failedTask.actions).toContainEqual({ id: 'retry', label: '重试下载' });

    await registry.act(failedTask.id, 'retry');
    await vi.waitFor(() => expect(registry.snapshot()[0]?.status).toBe('completed'));
    // 关键断言：重试直接复用持久化目标信息，没有重新调用 resolveUpdateRelease 检查更新！
    expect(fixture.resolveUpdateRelease).not.toHaveBeenCalled();
    expect(fixture.executeFullDownload).toHaveBeenCalledOnce();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('存在失败或暂停下载任务时，周期检查器不自动冲进来重查覆盖现场', async () => {
  vi.useFakeTimers();
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const { updater } = await ready();
  const { getUpdateActions } = await import('../src/main/update/state');
  updater.installUpdateActions();
  fixture.executeFullDownload.mockRejectedValueOnce(new Error('断网'));
  await expect(updater.startDownload()).rejects.toThrow('断网');

  fixture.resolveUpdateRelease.mockClear();
  getUpdateActions().setInterval(1);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(fixture.resolveUpdateRelease).not.toHaveBeenCalled();
  getUpdateActions().setInterval(-1);
});

describe.each(['win32', 'linux'] as const)('更新下载、校验与安装（%s）', (platform) => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    if (platform === 'linux') process.env.APPIMAGE = '/tmp/weQ-1.0.0-linux-x86_64.AppImage';
  });

  it('三端统一走官方 SHA-256 核验，失败时拒绝安装；成功后拉起对应原生安装器', async () => {
    const { updater, events } = await ready();
    let finishVerify!: () => void;
    let calls = 0;
    fixture.verifyOfficialArchive.mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          calls++;
          if (calls === 1) {
            reject(new Error('not downloaded yet'));
            return;
          }
          finishVerify = () => resolve();
        }),
    );

    const download = updater.startDownload();
    await vi.waitFor(() => expect(finishVerify).toBeTypeOf('function'));
    expect(events).not.toContainEqual({ kind: 'downloaded', latest: '1.1.0' });
    expect(() => updater.quitAndInstall()).toThrow('下载');

    finishVerify();
    await download;
    expect(events).toContainEqual({ kind: 'downloaded', latest: '1.1.0' });

    updater.quitAndInstall();
    updater.quitAndInstall();
    if (platform === 'win32') {
      await vi.waitFor(() => expect(fixture.launchWindowsInstaller).toHaveBeenCalledOnce());
    } else {
      await vi.waitFor(() => expect(fixture.installLinuxAppImage).toHaveBeenCalledOnce());
    }
    await vi.waitFor(() => expect(fixture.app.quit).toHaveBeenCalledOnce());
  });

  it('差分下载遇本地旧块损坏自动无感切回整包并完成官方校验', async () => {
    const { updater } = await ready();
    const { gzipSync } = await import('node:zlib');
    const blockMap = {
      version: '2' as const,
      files: [{ name: 'file', offset: 0, checksums: ['a', 'b'], sizes: [50, 50] }],
    };
    fixture.locateBaseline.mockResolvedValueOnce(
      platform === 'linux'
        ? { kind: 'appimage', filePath: '/tmp/old.AppImage', blockMap }
        : {
            kind: 'cached',
            filePath: '/tmp/old.exe',
            blockMap,
            meta: {
              version: '1.0.0',
              fileName: 'weQ-1.0.0-setup.exe',
              sha256: 'b'.repeat(64),
              size: 100,
              platform: 'win32',
              arch: 'x64',
            },
          },
    );
    const newBlockMap = {
      version: '2' as const,
      files: [{ name: 'file', offset: 0, checksums: ['a', 'c'], sizes: [50, 50] }],
    };
    if (platform === 'linux') {
      fixture.fetchRemoteAppImageTail.mockResolvedValueOnce({
        blockMap: newBlockMap,
        tailBytes: Buffer.alloc(0),
        base: 'https://synthetic.invalid',
      });
    } else {
      fixture.fetchVerifiedBlockMap.mockResolvedValueOnce({
        blockMap: newBlockMap,
        rawBytes: gzipSync(Buffer.from(JSON.stringify(newBlockMap))),
        base: 'https://synthetic.invalid',
      });
    }
    fixture.executeDifferentialDownload.mockRejectedValueOnce(
      new BaselineCorruptedError('本地旧块损坏'),
    );

    await updater.startDownload();
    expect(fixture.executeDifferentialDownload).toHaveBeenCalledOnce();
    expect(fixture.executeFullDownload).toHaveBeenCalledOnce();
  });

  it('大文件按共享阈值暂停；关闭自动继续后网络恢复仍等待本次继续', async () => {
    const { updater } = await ready();
    const { updateTransferPolicy } = await import('@weq/service/transfer-policy');
    const { UNKNOWN_NETWORK } = await import('@weq/service/data-saver');
    const { backgroundTasks } = await import('../src/main/background_tasks');
    updateTransferPolicy('always', UNKNOWN_NETWORK, {
      dataSaverLargeMiB: 1,
      dataSaverAutoResume: false,
    });
    fixture.fetchOfficialArchive.mockResolvedValueOnce({
      sha256: 'a'.repeat(64),
      size: 2 * 1024 * 1024,
    });

    let waited = false;
    fixture.executeFullDownload.mockImplementationOnce(async (options) => {
      waited = true;
      await options.gate?.wait();
      await writeFile(options.targetPath, 'resumed');
      return { base: options.bases[0] ?? 'https://synthetic.invalid' };
    });

    const work = updater.startDownload();
    await vi.waitFor(() => expect(waited).toBe(true));
    const task = backgroundTasks.snapshot().find((item) => item.name === '下载 WeQ 更新');
    expect(task?.status).toBe('paused');

    updateTransferPolicy('never', UNKNOWN_NETWORK, { dataSaverAutoResume: false });
    await Promise.resolve();
    expect(backgroundTasks.snapshot().find((item) => item.id === task!.id)?.status).toBe('paused');

    await backgroundTasks.act(task!.id, 'continue');
    await work;
    expect(backgroundTasks.snapshot().find((item) => item.id === task!.id)?.status).toBe(
      'completed',
    );
  });

  it('持久配置控制启动和周期检查，保存 -1 后仍可手动检查', async () => {
    vi.useFakeTimers();
    const { updater } = await ready();
    const { getUpdateActions } = await import('../src/main/update/state');
    fixture.resolveUpdateRelease.mockResolvedValue({
      tag: 'v1.0.0',
      version: '1.0.0',
      manifest: 'latest.yml',
      channel: 'latest',
      prerelease: false,
    });
    let minutes = -1;
    updater.installUpdateActions({
      get: () => false,
      set: () => {},
      getInterval: () => minutes,
      setInterval: (value) => {
        minutes = value;
      },
    });
    updater.startAutomaticUpdateChecks();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.resolveUpdateRelease).not.toHaveBeenCalled();
    getUpdateActions().setInterval(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.resolveUpdateRelease).toHaveBeenCalledOnce();
    getUpdateActions().setInterval(-1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fixture.resolveUpdateRelease).toHaveBeenCalledOnce();
    await getUpdateActions().check(true);
    expect(fixture.resolveUpdateRelease).toHaveBeenCalledTimes(2);
  });

  it('开发版不自动检查，测试版开关拒绝旧在途检查并重置状态', async () => {
    const { updater } = await ready();
    const state = await import('../src/main/update/state');
    let complete: ((value: unknown) => void) | undefined;
    fixture.resolveUpdateRelease.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const checking = updater.checkForUpdate(true);
    await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
    updater.setCheckPrerelease(true);
    complete?.({
      tag: 'v1.1.0',
      version: '1.1.0',
      manifest: 'latest.yml',
      channel: 'latest',
      prerelease: false,
    });
    await expect(checking).rejects.toThrow('选项已改变');
    expect(state.getUpdateState()).toBeNull();
  });

  it('Mac 统一使用官方校验安装链，校验完成后才允许安装且失败可重试', async () => {
    fixture.macVerifiedArchive = true;
    const { updater, events } = await ready();
    let finish: ((plan: { version: string }) => void) | undefined;
    fixture.prepareMacUpdate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const download = updater.startDownload();
    await vi.waitFor(() => expect(fixture.prepareMacUpdate).toHaveBeenCalled());
    expect(events).not.toContainEqual({ kind: 'downloaded', latest: '1.1.0' });
    expect(() => updater.quitAndInstall()).toThrow('下载');
    finish?.({ version: '1.1.0' });
    await download;
    expect(events).toContainEqual({ kind: 'downloaded', latest: '1.1.0' });

    fixture.installMacUpdate.mockRejectedValueOnce(new Error('助手启动失败'));
    updater.quitAndInstall();
    await vi.waitFor(() =>
      expect(events).toContainEqual({ kind: 'error', message: '助手启动失败' }),
    );
    updater.quitAndInstall();
    await vi.waitFor(() => expect(fixture.installMacUpdate).toHaveBeenCalledTimes(2));
  });
});

describe('AUR 托管的副本', () => {
  it('拒绝应用内下载，直接给出包管理器指引', async () => {
    const { updater, events } = await ready();
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    process.env.WEQ_PACKAGE_MANAGED = '1';
    await expect(updater.startDownload()).rejects.toThrow('paru -Syu');
    expect(fixture.executeFullDownload).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    expect(() => updater.quitAndInstall()).toThrow('paru -Syu');
  });

  it('检查结果带上托管标记，界面据此切换按钮', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const { updater } = await ready();
    const state = await import('../src/main/update/state');
    fixture.resolveUpdateRelease.mockResolvedValue({
      tag: 'v1.1.0',
      version: '1.1.0',
      manifest: 'latest-linux.yml',
      channel: 'latest',
      prerelease: false,
    });
    process.env.WEQ_PACKAGE_MANAGED = '1';
    expect((await updater.checkForUpdate(true)).managed).toBe(true);
    delete process.env.WEQ_PACKAGE_MANAGED;
    expect((await updater.checkForUpdate(true)).managed).toBe(false);
    expect(state.getUpdateState()?.managed).toBe(false);
  });
});
