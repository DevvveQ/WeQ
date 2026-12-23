// 独立步骤，只读取最终产物，不启动打包程序、业务代码或待签程序。
import { appendFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signHost } from './host-proof.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const role = process.argv[2];
let directory;
if (role === 'web') {
  directory = resolve(root, 'apps/web/dist');
} else if (role === 'desktop') {
  const { default: manifest } = await import('../apps/desktop/package.json', {
    with: { type: 'json' },
  });
  const out = resolve(root, 'apps/desktop/release', manifest.version);
  const dirs = readdirSync(out).filter((entry) => /^(win|linux(-arm64)?)-unpacked$/.test(entry));
  if (dirs.length !== 1) throw new Error('需要唯一的桌面打包目录');
  directory = resolve(out, dirs[0]);
} else {
  throw new Error('请指定 web 或 desktop');
}
signHost(directory, role, process.env.WEQ_RELEASE_SIGNING_KEY);
if (role === 'desktop' && process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `directory=${directory}\n`);
}
