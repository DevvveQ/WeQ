// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { buildGhEnvironment, resolveGhCommand, runGh } from '../src/main/ipc/routers/help';

describe('gh CLI 路径探测与环境补齐', () => {
  it('macOS GUI 精简 PATH 下可探测到 /opt/homebrew/bin/gh 并补齐子进程 PATH', () => {
    const resolved = resolveGhCommand({
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      home: '/Users/tester',
      isExecutable: (filePath) => filePath === '/opt/homebrew/bin/gh',
    });
    expect(resolved.command).toBe('/opt/homebrew/bin/gh');
    expect(resolved.env.PATH?.split(':')).toEqual([
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/opt/local/bin',
      '/Users/tester/.local/bin',
    ]);
  });

  it('macOS 下优先保留已有 PATH 顺序，不覆盖自定义目录', () => {
    const resolved = resolveGhCommand({
      platform: 'darwin',
      env: { PATH: '/custom/bin:/usr/bin' },
      home: '/Users/tester',
      isExecutable: (filePath) =>
        filePath === '/custom/bin/gh' || filePath === '/opt/homebrew/bin/gh',
    });
    expect(resolved.command).toBe('/custom/bin/gh');
  });

  it('Linux 下补齐 /usr/local/bin 与 ~/.local/bin 且不重复追加', () => {
    const { env, dirs } = buildGhEnvironment({
      platform: 'linux',
      env: { PATH: '/usr/local/bin:/usr/bin' },
      home: '/home/tester',
    });
    expect(dirs).toEqual(['/usr/local/bin', '/usr/bin', '/home/tester/.local/bin']);
    expect(env.PATH).toBe('/usr/local/bin:/usr/bin:/home/tester/.local/bin');
  });

  it('Windows 下保持 Path 键名并能探测 Program Files 下的 gh.exe', () => {
    const resolved = resolveGhCommand({
      platform: 'win32',
      env: { Path: 'C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files' },
      home: 'C:\\Users\\tester',
      isExecutable: (filePath) => filePath === 'C:\\Program Files\\GitHub CLI\\gh.exe',
    });
    expect(resolved.command).toBe('C:\\Program Files\\GitHub CLI\\gh.exe');
    expect(resolved.env.Path).toContain('C:\\Program Files\\GitHub CLI');
    expect('PATH' in resolved.env).toBe(false);
  });

  it('runGh 将解析出的绝对路径和补齐后的 env 异步传给 execFile 并正确处理 ENOENT', async () => {
    const execFile = vi.fn(async () => ({
      stdout: 'gh version 2.60.0\n',
      stderr: '',
    })) as unknown as NonNullable<Parameters<typeof runGh>[1]>['execFile'];

    const ok = await runGh(['--version'], {
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      home: '/Users/tester',
      isExecutable: (filePath) => filePath === '/usr/local/bin/gh',
      execFile,
    });
    expect(ok).toEqual({ ok: true, stdout: 'gh version 2.60.0\n' });
    expect(execFile).toHaveBeenCalledWith(
      '/usr/local/bin/gh',
      ['--version'],
      expect.objectContaining({
        encoding: 'utf8',
        windowsHide: true,
        env: expect.objectContaining({
          PATH: expect.stringContaining('/usr/local/bin'),
        }),
      }),
    );

    const missingExec = vi.fn(async () => {
      throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    }) as unknown as NonNullable<Parameters<typeof runGh>[1]>['execFile'];
    const missing = await runGh(['--version'], {
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      home: '/Users/tester',
      isExecutable: () => false,
      execFile: missingExec,
    });
    expect(missing).toEqual({
      ok: false,
      error: '未找到 gh 命令行工具，请先安装 GitHub CLI',
    });

    const failedExec = vi.fn(async () => {
      throw Object.assign(new Error('Command failed'), {
        code: 1,
        stderr: 'not logged in\n',
        stdout: '',
      });
    }) as unknown as NonNullable<Parameters<typeof runGh>[1]>['execFile'];
    const failed = await runGh(['auth', 'status'], {
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      home: '/Users/tester',
      isExecutable: () => false,
      execFile: failedExec,
    });
    expect(failed).toEqual({ ok: false, error: 'not logged in' });
  });
});
