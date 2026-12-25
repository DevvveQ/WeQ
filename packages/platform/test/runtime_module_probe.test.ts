import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  createQqRuntimeModuleProbe,
  parseQqRuntimeModules,
} from '../src/darwin/runtime_module_probe';
import { QqRuntimeModulesMissingError } from '../src/runtime_modules';

const row = (pid: number, paths: string[]) =>
  `p${pid}\0${paths.map((path) => `ftxt\0n${path}\0`).join('')}\n`;
const first = ['/fixture/hot-update/wrapper.node', '/fixture/hot-update/major.node'];

it('目标 PID 的同一组映射去重，Unicode 路径不按行或空格拆分', () => {
  const paths = ['/fixture/中文 路径/wrapper.node', '/fixture/中文 路径/major.node'];
  expect(parseQqRuntimeModules(row(42, [...paths, paths[0]!]), 42, (path) => path)).toEqual({
    wrapperPath: paths[0],
    majorPath: paths[1],
  });
});

it('其他 PID、竞争版本、不完整或无法 canonicalize 的映射不混用安装文件', () => {
  for (const data of [
    row(43, first),
    row(42, [first[0]!]),
    row(42, [...first, '/fixture/other/wrapper.node']),
    row(42, [first[0]!]) + '\n' + row(43, [first[1]!]),
  ])
    expect(() => parseQqRuntimeModules(data, 42, (path) => path)).toThrow('无法确认');
  expect(() =>
    parseQqRuntimeModules(row(42, first), 42, () => {
      throw new Error('missing image');
    }),
  ).toThrow('missing image');
});

it('映射路径因热更新失效（ENOENT）时返回结构化错误，不透传裸 ENOENT', () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-qq-hotupdate-'));
  try {
    mkdirSync(join(root, 'versions'), { recursive: true });
    writeFileSync(
      join(root, 'versions', 'config.json'),
      JSON.stringify({ prevVersion: '7.0.5-55173', curVersion: '7.0.6-55723' }),
    );
    const oldWrapper = join(
      root,
      'versions',
      '7.0.5-55173',
      'QQUpdate.app',
      'Contents',
      'Resources',
      'app',
      'wrapper.node',
    );
    const oldMajor = oldWrapper.replace('wrapper.node', 'major.node');
    const missing = () => {
      const err = new Error(
        `ENOENT: no such file or directory, lstat '${oldWrapper}'`,
      ) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    };
    let caught: unknown;
    try {
      parseQqRuntimeModules(row(42, [oldWrapper, oldMajor]), 42, missing, () => root);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(QqRuntimeModulesMissingError);
    expect((caught as QqRuntimeModulesMissingError).issue).toEqual({
      kind: 'hot-update-restart-required',
      mappedPath: oldWrapper,
      runningVersion: '7.0.5-55173',
      installedVersion: '7.0.6-55723',
    });
    expect((caught as Error).message).toContain('7.0.6-55723');
    expect((caught as Error).message).toContain('7.0.5-55173');

    let withoutConfig: unknown;
    try {
      parseQqRuntimeModules(row(42, [oldWrapper, oldMajor]), 42, missing, () => null);
    } catch (error) {
      withoutConfig = error;
    }
    expect(withoutConfig).toBeInstanceOf(QqRuntimeModulesMissingError);
    expect((withoutConfig as QqRuntimeModulesMissingError).issue).toEqual({
      kind: 'mapped-module-missing',
      mappedPath: oldWrapper,
      runningVersion: '7.0.5-55173',
      installedVersion: null,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('合并同 PID 在途探测，完成或失败后可重新查询', async () => {
  let release!: (value: string) => void;
  const read = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        release = resolve;
      }),
  );
  const probe = createQqRuntimeModuleProbe(read, (path) => path);
  const a = probe(42),
    b = probe(42);
  expect(a).toBe(b);
  await Promise.resolve();
  expect(read).toHaveBeenCalledOnce();
  release(row(42, first));
  await expect(a).resolves.toEqual({ wrapperPath: first[0], majorPath: first[1] });
  read.mockRejectedValueOnce(new Error('probe failed'));
  await expect(probe(42)).rejects.toThrow('probe failed');
  const next = probe(42);
  await Promise.resolve();
  release(row(42, first));
  await next;
});

it('两套完整映射字节级一致时自动折叠，并优先归属当前进程自身副本目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-dup-modules-'));
  try {
    const copyApp = join(root, 'QQ-WeQ.app');
    const origApp = join(root, 'QQ.app');
    const copyRes = join(copyApp, 'Contents', 'Resources', 'app');
    const origRes = join(origApp, 'Contents', 'Resources', 'app');
    mkdirSync(copyRes, { recursive: true });
    mkdirSync(origRes, { recursive: true });
    for (const dir of [copyRes, origRes]) {
      writeFileSync(join(dir, 'wrapper.node'), 'same-wrapper-bytes');
      writeFileSync(join(dir, 'major.node'), 'same-major-bytes');
    }
    const output = row(42, [
      join(copyApp, 'Contents', 'MacOS', 'QQ'),
      join(origRes, 'wrapper.node'),
      join(origRes, 'major.node'),
      join(copyRes, 'wrapper.node'),
      join(copyRes, 'major.node'),
    ]);
    expect(parseQqRuntimeModules(output, 42, (path) => path)).toEqual({
      wrapperPath: join(copyRes, 'wrapper.node'),
      majorPath: join(copyRes, 'major.node'),
    });

    // 若两套模块内容确有差异，无活跃锚点时拒绝猜测，带上活跃 wrapperPath 后精准锚定。
    writeFileSync(join(origRes, 'wrapper.node'), 'different-wrapper-bytes');
    expect(() => parseQqRuntimeModules(output, 42, (path) => path)).toThrow('检测到多份不同版本');
    expect(
      parseQqRuntimeModules(output, 42, (path) => path, undefined, {
        preferredWrapperPath: join(origRes, 'wrapper.node'),
      }),
    ).toEqual({
      wrapperPath: join(origRes, 'wrapper.node'),
      majorPath: join(origRes, 'major.node'),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('rememberActiveWrapper 记住扫描实证的活跃模块后，探测可自动消歧不同版本双映射', async () => {
  const dualOutput = row(42, [
    '/fixture/v1/wrapper.node',
    '/fixture/v1/major.node',
    '/fixture/v2/wrapper.node',
    '/fixture/v2/major.node',
  ]);
  const probe = createQqRuntimeModuleProbe(
    async () => dualOutput,
    (path) => path,
    (path) => (path.includes('/v1/') ? '1:aaa' : '2:bbb'),
  );
  await expect(probe(42)).rejects.toThrow('检测到多份不同版本');
  probe.rememberActiveWrapper(42, '/fixture/v2/wrapper.node');
  await expect(probe(42)).resolves.toEqual({
    wrapperPath: '/fixture/v2/wrapper.node',
    majorPath: '/fixture/v2/major.node',
  });
});
