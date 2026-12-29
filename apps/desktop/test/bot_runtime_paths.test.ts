// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { resolveDaemonPaths } from '../src/main/bot_runtime/paths';

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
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
