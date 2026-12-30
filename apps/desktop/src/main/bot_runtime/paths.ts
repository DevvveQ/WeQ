/**
 * daemon 可执行文件与 socket 的路径解析。
 *
 * 两种形态且**不能靠猜**：
 *
 *   - 正式打包（electron-builder）：固定入口 `<resources>/resources/weqbot/weq-bot[.exe]`，
 *     配同目录 `weq-bot.sig` 与 `packages/node/src/daemon.mjs` 清单；必须存在，缺件直接报安装损坏。
 *   - dev（`pnpm dev`）：优先 `resources/weqbot/weqbot-daemon.mjs`，否则
 *     `vendor/weqbot/packages/node/src/daemon-entry.ts`（tsx 直跑），保持原授权条件。
 *
 * native 目录直接复用 `@weq/native` 的解析（`WEQ_NATIVE_DIR` → 打包 → dev 上溯），
 * 正式固定宿主和桌面共用安装包里的同一份 `native/<platform>/<arch>/nt_helper.node`。
 */

import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultControlSocketPath } from '@weqbot/control';
import { weqAppDataRoot } from '@weq/platform';

const here = dirname(fileURLToPath(import.meta.url));
const PACKAGED_HOST_DIR = join('resources', 'weqbot');
const PACKAGED_DAEMON = join('packages', 'node', 'src', 'daemon.mjs');
const fixedHostName = process.platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';

/** Electron 的 `process.resourcesPath`（打包后才存在）。 */
function resourcesPath(): string | undefined {
  return (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
}

export interface DaemonPaths {
  /** 可执行入口：dev 下是 node/Electron；正式打包是固定宿主。 */
  node: string;
  /** 传给 node 的前置参数：dev 下是 `--import tsx`，打包后为空。 */
  nodeArgs: string[];
  /** 入口脚本（`.mjs` 或 `.ts`）；固定宿主下仅用于 buildId 与诊断。 */
  entry: string;
  /** native 目录（`<root>/<platform>/<arch>`）。 */
  nativeDir: string;
  /** 与 WeQ 动态签名策略运行时共享的缓存根（platform.appDataRoot()）。 */
  cacheDir?: string;
  /** 控制通道 socket。 */
  socketPath: string;
  /** 正式打包的固定宿主：spawn 时直接执行 node 且不追加 entry 参数。 */
  fixedHost?: boolean;
}

export interface ResolveDaemonPathsOptions {
  uin: string;
  /** 覆盖入口（测试 / 自定义安装）。 */
  entry?: string;
  socketPath?: string;
  /** 覆盖 native 平台目录（测试）。 */
  nativeDir?: string;
  /** 覆盖 Electron resources 根（测试）。 */
  resourcesPath?: string;
  /** 覆盖共享缓存根（测试）。 */
  cacheDir?: string;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && basename(path).length > 0;
  } catch {
    return false;
  }
}

/**
 * 解析 daemon 的可执行路径。
 *
 * 找不到时抛错而不是「稍后再试」：daemon 起不来意味着这个账号没有 OneBot 面，
 * 用户需要立刻看到「安装包不完整」，而不是一个安静的 1404。
 */
export function resolveDaemonPaths(options: ResolveDaemonPathsOptions): DaemonPaths {
  const socketPath = options.socketPath ?? defaultControlSocketPath(options.uin);
  const nativeDir = options.nativeDir ?? resolveNativePlatformDir(options.resourcesPath);
  const cacheDir = options.cacheDir ?? weqAppDataRoot();

  if (options.entry) {
    return {
      node: process.execPath,
      nodeArgs: options.entry.endsWith('.ts') ? ['--import', 'tsx'] : [],
      entry: options.entry,
      nativeDir,
      cacheDir,
      socketPath,
    };
  }

  const packaged = options.resourcesPath ?? resourcesPath();
  // 真正打包态才强制固定宿主；开发态即使 Electron 给了 resourcesPath 也允许源码入口。
  if (packaged && existsSync(join(packaged, 'app.asar'))) {
    const hostRoot = resolve(packaged, PACKAGED_HOST_DIR);
    const host = join(hostRoot, fixedHostName);
    const proof = join(hostRoot, 'weq-bot.sig');
    const entry = join(hostRoot, PACKAGED_DAEMON);
    if (!isFile(host) || !isFile(proof) || !isFile(entry)) {
      throw new Error(
        `固定 WeqBot daemon 宿主不完整：需要 ${host}、${proof} 与 ${entry}；请重新安装完整安装包。`,
      );
    }
    return { node: host, nodeArgs: [], entry, nativeDir, cacheDir, socketPath, fixedHost: true };
  }

  /** 构建好的单文件产物：dev 在仓库的 `resources/`。 */
  const bundled = (candidate: string): DaemonPaths | null =>
    existsSync(candidate)
      ? { node: process.execPath, nodeArgs: [], entry: candidate, nativeDir, cacheDir, socketPath }
      : null;

  if (packaged) {
    const found = bundled(join(packaged, PACKAGED_HOST_DIR, 'weqbot-daemon.mjs'));
    if (found) return found;
  }

  // dev：优先用 `pnpm build:weqbot-daemon` 的产物（与打包版同一份代码），
  // 没有再退回 tsx 直接跑源码 —— 两种都必须能起，否则「打包挂了但 dev 正常」
  // 这类问题要等到发版才发现。
  let dir = here;
  for (let i = 0; i < 8; i++) {
    const built = bundled(join(dir, 'resources', 'weqbot', 'weqbot-daemon.mjs'));
    if (built) return built;
    const candidate = join(dir, 'vendor', 'weqbot', 'packages', 'node', 'src', 'daemon-entry.ts');
    if (existsSync(candidate)) {
      return {
        node: process.execPath,
        nodeArgs: ['--import', 'tsx'],
        entry: candidate,
        nativeDir,
        cacheDir,
        socketPath,
      };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  throw new Error(
    `找不到 weqbot daemon 入口。打包产物应位于 ${join(packaged ?? '<resources>', PACKAGED_HOST_DIR, fixedHostName)}；` +
      `开发环境应能从 ${here} 上溯到 vendor/weqbot/packages/node/src/daemon-entry.ts。`,
  );
}

/** `native/<platform>/<arch>`；与 `@weq/native` 的解析保持一致。 */
function resolveNativePlatformDir(resourcesOverride?: string): string {
  const override = process.env.WEQ_NATIVE_DIR;
  const candidates: string[] = [];
  if (override) candidates.push(join(override, process.platform, process.arch), override);
  const packaged = resourcesOverride ?? resourcesPath();
  if (packaged) {
    candidates.push(join(dirname(packaged), 'native', process.platform, process.arch));
    candidates.push(join(packaged, 'native', process.platform, process.arch));
  }
  // dev：从当前文件上溯，找带平台子目录的 `native/`。
  let dir = here;
  for (let i = 0; i < 8; i++) {
    candidates.push(join(dir, 'native', process.platform, process.arch));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'nt_helper.node'))) return candidate;
  }
  throw new Error(
    `找不到 native 目录（${process.platform}/${process.arch}）。` +
      `新克隆请先跑 \`pnpm native:fetch\`，或用 WEQ_NATIVE_DIR 指定。`,
  );
}

/** 从 `native/<platform>/<arch>` 反推安装根的 native 目录（日志 / 诊断用）。 */
export function nativeRootOf(nativeDir: string): string {
  return resolve(nativeDir, '..', '..');
}
