import prepareRemoteNetwork from './package-remote-network.mjs';
import { prepareEnhancementEngines } from './prepare-enhancement-engines.mjs';
import { buildWeqbotHost } from './build-weqbot-daemon.mjs';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyPrebuiltHostBinding } from './weqbot-host-binding.mjs';

const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { Arch } = require('electron-builder');
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const hostBuilds = new Map();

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
}
