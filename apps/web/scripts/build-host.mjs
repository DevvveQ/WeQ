// 在对应平台安装完冻结依赖后构建。签名由独立步骤完成，构建过程不接触私钥。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webHostName } from '../../../scripts/host-proof.mjs';
import keys from '../../../packages/network/src/release_keys.json' with { type: 'json' };

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(process.env.WEQ_WEB_DIST ?? join(here, '../dist'));
const temp = mkdtempSync(join(tmpdir(), 'weq-sea-'));
const bin = join(dist, webHostName);
const files = Object.create(null);
function collect(name) {
  const path = join(dist, name);
  const entry = lstatSync(path);
  if (entry.isDirectory()) {
    for (const child of readdirSync(path)) {
      if (name === 'node_modules' && child === '.bin') continue;
      collect(`${name}/${child}`);
    }
  } else if (entry.isFile()) {
    files[name] = createHash('sha256').update(readFileSync(path)).digest('hex');
  } else throw new Error(`Web 包含非常规文件 ${name}`);
}

try {
  const server = join(dist, 'server.mjs');
  const launcher = readFileSync(join(here, 'server-launcher.mjs'), 'utf8').replace(
    '/* WEQ_RELEASE_KEYS */ []',
    JSON.stringify(keys),
  );
  if (!launcher.includes(JSON.stringify(keys)) || !keys.length) {
    throw new Error('未能写入 Web 宿主验签公钥');
  }
  if (readFileSync(server, 'utf8') !== launcher) renameSync(server, join(dist, 'server-main.mjs'));
  writeFileSync(server, launcher);
  const workers = [
    'imageWorker.mjs',
    'coverWorker.mjs',
    'intentSenseWorker.mjs',
    'transcribeWorker.mjs',
  ];
  const stdioWorkers = [
    'attachWorker.mjs',
    'backupProbeWorker.mjs',
    'clientMetadataWorker.mjs',
    'dbDecryptWorker.mjs',
  ];
  for (const name of [...workers, ...stdioWorkers]) {
    if (!existsSync(join(dist, name))) throw new Error(`Web 固定 worker 缺失：${name}`);
  }
  writeFileSync(join(dist, 'web-entry.cjs'), 'module.exports = (target) => import(target);\n');
  const roots = [
    'web-entry.cjs',
    'package.json',
    'node_modules',
    'native',
    ...readdirSync(dist).filter((name) => name.endsWith('.mjs')),
  ];
  for (const name of roots) collect(name);
  const manifest = join(temp, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ files, roots, workers, stdioWorkers }));
  const config = join(temp, 'sea.json');
  writeFileSync(
    config,
    JSON.stringify({
      main: join(here, 'verified-entry.mjs'),
      mainFormat: 'module',
      output: bin,
      execArgvExtension: 'none',
      execArgv: ['--no-global-search-paths'],
      disableExperimentalSEAWarning: true,
      assets: { manifest },
    }),
  );
  execFileSync(process.execPath, ['--build-sea', config], { stdio: 'inherit' });
  if (process.platform === 'darwin')
    execFileSync('codesign', ['--force', '--sign', '-', bin], { stdio: 'inherit' });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
