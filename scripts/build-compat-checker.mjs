#!/usr/bin/env node
/**
 * 受控构建固定 compat checker（Node SEA）。构建步骤不接触签名私钥，也不执行待签产物。
 *
 * 用法：
 *   node scripts/build-compat-checker.mjs --target <target> --out <dir>
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  COMPAT_CHECKER_ANCHOR,
  COMPAT_TARGETS,
  compatHostName,
  compatTargetForRuntime,
} from './compat-contract.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (
      !['--target', '--out', '--version', '--source-commit'].includes(flag) ||
      !value ||
      options[flag]
    )
      throw new Error(`未知或重复参数：${flag ?? ''}`);
    options[flag] = value;
  }
  return options;
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

async function main() {
  if (process.env.WEQ_RELEASE_SIGNING_KEY)
    throw new Error('构建步骤不得注入 WEQ_RELEASE_SIGNING_KEY，签名应由独立步骤执行');
  const args = parseArgs(process.argv.slice(2));
  const anchorPath = join(repoRoot, COMPAT_CHECKER_ANCHOR);
  const anchor = JSON.parse(readFileSync(anchorPath, 'utf8'));
  const runtimeTarget = compatTargetForRuntime(process.platform, process.arch);
  const target = args['--target'] ?? runtimeTarget;
  if (!COMPAT_TARGETS[target]) throw new Error(`未知目标：${target}`);
  if (target !== runtimeTarget)
    throw new Error(`固定 checker 必须在目标本机构建：需要 ${target}，当前 ${runtimeTarget}`);
  if (typeof anchor.checkerVersion !== 'string' || !anchor.checkerVersion)
    throw new Error('compat 版本锚缺少 checkerVersion');
  if (args['--version'] && args['--version'] !== anchor.checkerVersion)
    throw new Error('构建版本必须与 compat/checker.json 一致');
  if (!args['--out']) throw new Error('缺少 --out 输出目录');

  const rawSourceCommit =
    args['--source-commit'] ?? process.env.SOURCE_COMMIT ?? process.env.GITHUB_SHA ?? '';
  if (rawSourceCommit && !/^[a-f0-9]{40}$/i.test(rawSourceCommit))
    throw new Error('--source-commit 必须是 40 位提交 SHA');
  const sourceCommit = rawSourceCommit ? rawSourceCommit.toLowerCase() : null;
  const out = resolve(args['--out']);
  mkdirSync(out, { recursive: true });
  const temp = mkdtempSync(join(tmpdir(), 'weq-compat-build-'));
  try {
    const entry = join(repoRoot, 'scripts/compat-checker-entry.mjs');
    const bundled = join(temp, 'entry.cjs');
    await build({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      outfile: bundled,
      sourcemap: false,
      minify: false,
      legalComments: 'none',
      logLevel: 'warning',
    });
    const descriptorPath = join(temp, 'checker.json');
    writeFileSync(
      descriptorPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          checkerVersion: anchor.checkerVersion,
          target,
        },
        null,
        2,
      )}\n`,
    );
    const executable = compatHostName(target);
    const output = join(out, executable);
    const seaConfig = join(temp, 'sea.json');
    writeFileSync(
      seaConfig,
      JSON.stringify({
        main: bundled,
        mainFormat: 'commonjs',
        output,
        execArgvExtension: 'none',
        execArgv: ['--no-global-search-paths'],
        disableExperimentalSEAWarning: true,
        assets: { 'checker.json': descriptorPath },
      }),
    );
    execFileSync(process.execPath, ['--build-sea', seaConfig], { stdio: 'inherit' });
    if (process.platform === 'darwin')
      execFileSync('codesign', ['--force', '--sign', '-', output], { stdio: 'inherit' });
    else if (process.platform !== 'win32') chmodSync(output, 0o755);
    const stat = lstatSync(output);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('构建产物不是普通文件');
    const meta = {
      schemaVersion: 1,
      checkerVersion: anchor.checkerVersion,
      target,
      executable,
      sha256: sha256File(output),
      size: statSync(output).size,
      sourceCommit,
      entry: 'scripts/compat-checker-entry.mjs',
      writtenAt: new Date().toISOString(),
    };
    writeFileSync(join(out, 'build-meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    if (!existsSync(output)) throw new Error('SEA 构建未产出可执行文件');
    console.log(
      `built ${executable} target=${target} version=${anchor.checkerVersion} sha256=${meta.sha256}`,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
