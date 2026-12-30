import prepareRemoteNetwork from './package-remote-network.mjs';
import { prepareEnhancementEngines } from './prepare-enhancement-engines.mjs';
import { buildWeqbotHost } from './build-weqbot-daemon.mjs';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyPrebuiltHostBinding } from './weqbot-host-binding.mjs';

const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { Arch } = require('electron-builder');
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const hostBuilds = new Map();

/** 与 Native 固定 worker 白名单一致；这些入口必须同时在 app.asar 与 resources/out/main。 */
export const FIXED_WORKERS = [
  'attachWorker.mjs',
  'backupProbeWorker.mjs',
  'captureWorker.mjs',
  'clientMetadataWorker.mjs',
  'dbCheckupWorker.mjs',
  'dbDecryptWorker.mjs',
  'dbMaintenanceLockWorker.mjs',
  'dbMaintenanceWorker.mjs',
  'keyScanWorker.mjs',
  'maintenancePrecheckWorker.mjs',
  'sourceSearchRetirementWorker.mjs',
  'sourceSearchWorker.mjs',
];

/**
 * electron-builder 会把 extraResources 的源文件从 app.asar 排除；固定 worker
 * 需要同时在 asar 内（受签名单字节比对）与 asar 外（实际执行）存在，因此先把
 * 它们复制到独立暂存目录，让 extraResources 从暂存目录复制，不触及 out/main。
 */
export function stageFixedDesktopWorkers(root = repoRoot) {
  const source = join(
    resolve(process.env.WEQ_DESKTOP_OUT ?? join(root, 'apps/desktop/out')),
    'main',
  );
  if (!existsSync(source)) return;
  const directory = join(root, 'apps/desktop/.artifacts/desktop-workers');
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  for (const name of FIXED_WORKERS) {
    const file = join(source, name);
    if (!existsSync(file)) throw new Error(`缺少固定 worker 构建产物：${file}`);
    copyFileSync(file, join(directory, name));
  }
}

export function preparedHostPath(platform, root = repoRoot) {
  return join(root, 'resources', 'weqbot', platform === 'win32' ? 'weq-bot.exe' : 'weq-bot');
}

/** beforePack 阶段准备固定宿主；支持由 Node 26 预构建步骤复用成品。 */
export default async function prepareDesktopPackage(context, deps = {}) {
  const root = deps.root ?? repoRoot;
  const platform = context.electronPlatformName === 'win' ? 'win32' : context.electronPlatformName;
  const arch = Arch[context.arch];
  if (!arch) throw new Error(`未知打包架构：${context.arch}`);
  if (process.env.WEQ_WEQBOT_HOST_PREBUILT === '1') {
    const host = preparedHostPath(platform, root);
    if (!existsSync(host)) {
      throw new Error(`WEQ_WEQBOT_HOST_PREBUILT=1 但缺少预构建固定宿主：${host}`);
    }
    verifyPrebuiltHostBinding({
      root,
      platform,
      arch,
      ...(deps.bindingFile ? { bindingFile: deps.bindingFile } : {}),
    });
  } else {
    const build = deps.buildWeqbotHost ?? buildWeqbotHost;
    const key = `${platform}-${arch}`;
    if (deps.buildWeqbotHost) await build({ platform, arch });
    else {
      if (!hostBuilds.has(key))
        hostBuilds.set(
          key,
          build({
            platform,
            arch,
            ...(process.env.WEQ_SEA_NODE ? { seaNode: process.env.WEQ_SEA_NODE } : {}),
          }),
        );
      await hostBuilds.get(key);
    }
  }
  await (deps.prepareRemoteNetwork ?? prepareRemoteNetwork)(context);
  await (deps.prepareEnhancementEngines ?? prepareEnhancementEngines)({
    platform: context.electronPlatformName,
    arch,
  });
  (deps.stageDesktopWorkers ?? stageFixedDesktopWorkers)(root);
}
