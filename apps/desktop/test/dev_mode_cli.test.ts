// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEV_CAPABILITY_MODES,
  parseDevModeArg,
  runDevelopment,
  startDevelopment,
} from '../../../scripts/dev.mjs';
import { acquireProcessLock } from '../../../scripts/dev-prepare.mjs';

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'weq-dev-mode-test-'));
  tempDirs.push(dir);
  await writeFile(join(dir, 'weq.dev.json'), JSON.stringify({ native: { mode: 'release' } }));
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('parseDevModeArg', () => {
  it('解析 --mode <value> 与 --mode=<value> 的全部合法档位并剥离自身参数', () => {
    for (const mode of DEV_CAPABILITY_MODES) {
      expect(parseDevModeArg(['--mode', mode])).toEqual({ mode, restArgs: [] });
      expect(parseDevModeArg([`--mode=${mode}`])).toEqual({ mode, restArgs: [] });
    }

    expect(parseDevModeArg(['--', '--mode', 'read-only', '--enable-dress-tools'])).toEqual({
      mode: 'read-only',
      restArgs: ['--', '--enable-dress-tools'],
    });
    expect(parseDevModeArg(['--fresh', '--mode=online', '--foo=bar'])).toEqual({
      mode: 'online',
      restArgs: ['--fresh', '--foo=bar'],
    });
    expect(parseDevModeArg(['--enable-dress-tools'])).toEqual({
      mode: null,
      restArgs: ['--enable-dress-tools'],
    });
    expect(parseDevModeArg(['--mode', 'local', '--mode=complete'])).toEqual({
      mode: 'complete',
      restArgs: [],
    });
  });

  it('非法值或缺失参数值时抛出明确中文错误', () => {
    expect(() => parseDevModeArg(['--mode'])).toThrow(/缺少 --mode 参数值/);
    expect(() => parseDevModeArg(['--mode', '--fresh'])).toThrow(/缺少 --mode 参数值/);
    expect(() => parseDevModeArg(['--mode', ''])).toThrow(/缺少 --mode 参数值/);
    expect(() => parseDevModeArg(['--mode='])).toThrow(/无效的 --mode 参数/);
    expect(() => parseDevModeArg(['--mode', 'full'])).toThrow(/无效的 --mode 参数「full」/);
    expect(() => parseDevModeArg(['--mode=readonly'])).toThrow(/无效的 --mode 参数「readonly」/);
    expect(() => parseDevModeArg(['--mode', 'bad', '--mode', 'local'])).toThrow(
      /无效的 --mode 参数「bad」/,
    );
  });
});

describe('dev.mjs --mode 启动集成行为', () => {
  it('将合法档位同时通过 CLI 与环境变量透传给 Electron 并记录提示日志', async () => {
    const repo = await makeTempRepo();
    const logs: string[] = [];
    let launched: { args: string[]; env: Record<string, string | undefined> } | undefined;

    await startDevelopment({
      repo,
      args: ['--mode', 'read-only', '--enable-dress-tools'],
      env: {},
      log: (message: string) => logs.push(message),
      dependencies: async () => {},
      electron: async () => '/fake/electron',
      native: async () => ({ fallback: false }),
      network: async () => '/fake/network',
      bot: async () => {},
      weqbotDaemon: async () => {},
      launch: async (args: string[], env: Record<string, string | undefined>) => {
        launched = { args, env };
        return 0;
      },
    });

    expect(launched).toBeDefined();
    expect(launched?.env.WEQ_CAPABILITY_MODE).toBe('read-only');
    expect(launched?.args).toContain('--weq-capability-mode=read-only');
    expect(launched?.args).not.toContain('--mode');
    expect(launched?.args).not.toContain('read-only');
    expect(
      logs.some((line) => line.includes('read-only') && line.includes('不会改写用户配置')),
    ).toBe(true);
  });

  it('非法 --mode 参数在准备阶段前直接失败，不触发 Electron 启动', async () => {
    const repo = await makeTempRepo();
    let prepared = false;
    let launched = false;

    await expect(
      startDevelopment({
        repo,
        args: ['--mode=invalid'],
        env: {},
        log: () => {},
        dependencies: async () => {
          prepared = true;
        },
        launch: async () => {
          launched = true;
          return 0;
        },
      }),
    ).rejects.toThrow(/无效的 --mode 参数「invalid」/);

    expect(prepared).toBe(false);
    expect(launched).toBe(false);
  });

  it('携带 --mode 时不复用已运行的 dev 窗口', async () => {
    const repo = await makeTempRepo();
    const lock = join(repo, '.weq-dev/running');
    const release = await acquireProcessLock(lock, {
      windowSession: '11111111-1111-4111-8111-111111111111',
    });
    try {
      await expect(
        runDevelopment({
          repo,
          args: ['--mode', 'read-only'],
          env: {},
          log: () => {},
        }),
      ).rejects.toThrow(/已在运行/);
    } finally {
      await release();
    }
  });
});
