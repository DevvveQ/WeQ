// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveDaemonPaths } from '../src/main/bot_runtime/paths';

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
  vi.unstubAllEnvs();
});

it('打包态只接受固定宿主，缺证明/入口直接报安装不完整', () => {
  root = mkdtempSync(join(tmpdir(), 'weq-bot-paths-'));
  const resources = join(root, 'resources');
  mkdirSync(resources, { recursive: true });
  writeFileSync(join(resources, 'app.asar'), 'fixture');
  // app.asar 存在即进入正式打包态；host 缺失时必须拒绝。
  const nativeDir = join(root, 'native', process.platform, process.arch);
  mkdirSync(nativeDir, { recursive: true });
  writeFileSync(join(nativeDir, 'nt_helper.node'), 'fixture');
  expect(() => resolveDaemonPaths({ uin: '10002', resourcesPath: resources, nativeDir })).toThrow(
    /固定 WeqBot daemon 宿主不完整/,
  );

  const hostRoot = join(resources, 'resources', 'weqbot');
  mkdirSync(join(hostRoot, 'packages', 'node', 'src'), { recursive: true });
  const hostName = process.platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';
  writeFileSync(join(hostRoot, hostName), 'fixture');
  writeFileSync(join(hostRoot, 'weq-bot.sig'), Buffer.alloc(64));
  writeFileSync(join(hostRoot, 'packages', 'node', 'src', 'daemon.mjs'), 'export {};\n');
  const paths = resolveDaemonPaths({ uin: '10002', resourcesPath: resources, nativeDir });
  expect(paths.fixedHost).toBe(true);
  expect(paths.node).toBe(join(hostRoot, hostName));
  expect(paths.nodeArgs).toEqual([]);
  expect(paths.entry).toBe(join(hostRoot, 'packages', 'node', 'src', 'daemon.mjs'));
  expect(paths.nativeDir).toBe(nativeDir);
});

it('内置 daemon 默认共享 platform.appDataRoot 缓存，支持带空格路径与不同账号', () => {
  root = mkdtempSync(join(tmpdir(), 'weq-bot-paths-'));
  const dataRoot = join(root, 'WeQ Data Root With Spaces');
  vi.stubEnv('WEQ_DEV_DATA_ROOT', dataRoot);
  const nativeDir = join(root, 'native', process.platform, process.arch);
  mkdirSync(nativeDir, { recursive: true });
  writeFileSync(join(nativeDir, 'nt_helper.node'), 'fixture');
  const entry = join(root, 'daemon.mjs');
  writeFileSync(entry, 'export {};\n');
  const first = resolveDaemonPaths({ uin: '10002', entry, nativeDir });
  const second = resolveDaemonPaths({ uin: '10003', entry, nativeDir });
  expect(first.cacheDir).toBe(dataRoot);
  expect(second.cacheDir).toBe(dataRoot);
  expect(first.cacheDir).toBe(second.cacheDir);
});
