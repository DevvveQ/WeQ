// 独立步骤，只读取最终产物，不启动打包程序、业务代码或待签程序。
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signHost, verifyHost } from './host-proof.mjs';
import { bindingFileSha256, verifyHostBindingFiles } from './weqbot-host-binding.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const role = process.argv[2];
const key = process.env.WEQ_RELEASE_SIGNING_KEY;
let directory;
let botDirectory;
let manifest;

if (role === 'web') {
  directory = resolve(root, 'apps/web/dist');
} else if (role === 'desktop') {
  ({ default: manifest } = await import('../apps/desktop/package.json', {
    with: { type: 'json' },
  }));
  const out = resolve(root, 'apps/desktop/release', manifest.version);
  const dirs = readdirSync(out).filter((entry) => /^(win|linux(-arm64)?)-unpacked$/.test(entry));
  if (dirs.length !== 1) throw new Error('需要唯一的桌面打包目录');
  directory = resolve(out, dirs[0]);
  botDirectory = join(directory, 'resources', 'resources', 'weqbot');
  const host = join(botDirectory, process.platform === 'win32' ? 'weq-bot.exe' : 'weq-bot');
  if (!existsSync(host)) throw new Error(`桌面打包目录缺少固定 Bot 宿主：${host}`);
  const bindingEnv = process.env.WEQ_WEQBOT_BINDING;
  if (bindingEnv) {
    const bytes = readFileSync(bindingEnv);
    const expectedHash = process.env.WEQ_WEQBOT_BINDING_SHA256;
    if (!expectedHash || bindingFileSha256(bytes) !== expectedHash.toLowerCase())
      throw new Error('WeqBot 宿主绑定文件摘要与受控审核值不符');
    const binding = JSON.parse(bytes.toString('utf8'));
    verifyHostBindingFiles({
      appRoot: directory,
      platform: process.platform,
      binding,
      expected: {
        version: process.env.WEQ_VERSION ?? manifest.version,
        sourceCommit: process.env.WEQ_SOURCE_COMMIT ?? process.env.GITHUB_SHA,
      },
    });
  }
} else if (role === 'bot') {
  botDirectory = process.argv[3] ? resolve(process.argv[3]) : resolve(root, 'resources/weqbot');
} else {
  throw new Error('请指定 web、desktop 或 bot');
}

if (role === 'desktop') {
  signHost(directory, 'desktop', key);
  signHost(botDirectory, 'bot', key);
  verifyHost(botDirectory, 'bot');
} else if (role === 'web') {
  signHost(directory, 'web', key);
} else {
  signHost(botDirectory, 'bot', key);
  verifyHost(botDirectory, 'bot');
}
if (role === 'desktop' && process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `directory=${directory}\n`);
}
