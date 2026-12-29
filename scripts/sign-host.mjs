// 独立步骤，只读取最终产物，不启动打包程序、业务代码或待签程序。
import { appendFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signHost, verifyHost } from './host-proof.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const role = process.argv[2];
const key = process.env.WEQ_RELEASE_SIGNING_KEY;
let directory;
let botDirectory;
if (role === 'web') {
  directory = resolve(root, 'apps/web/dist');
} else if (role === 'desktop') {
  const { default: manifest } = await import('../apps/desktop/package.json', {
    with: { type: 'json' },
  });
  const out = resolve(root, 'apps/desktop/release', manifest.version);
  const dirs = (await import('node:fs'))
    .readdirSync(out)
    .filter((entry) => /^(win|linux(-arm64)?)-unpacked$/.test(entry));
  if (dirs.length !== 1) throw new Error('需要唯一的桌面打包目录');
  directory = resolve(out, dirs[0]);
  botDirectory = join(directory, 'resources', 'resources', 'weqbot');
} else if (role === 'bot') {
  botDirectory = process.argv[3] ? resolve(process.argv[3]) : resolve(root, 'resources/weqbot');
} else {
  throw new Error('请指定 web、desktop 或 bot');
}
signHost(
  directory ?? botDirectory,
  role === 'desktop' ? 'desktop' : role === 'web' ? 'web' : 'bot',
  key,
);
if (role === 'desktop') {
  const host = join(botDirectory, process.platform === 'win32' ? 'weq-bot.exe' : 'weq-bot');
  if (!existsSync(host)) throw new Error(`桌面打包目录缺少固定 Bot 宿主：${host}`);
  signHost(botDirectory, 'bot', key);
  verifyHost(botDirectory, 'bot');
}
if (role === 'bot') {
  verifyHost(botDirectory, 'bot');
}
if (role === 'desktop' && process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `directory=${directory}\n`);
}
