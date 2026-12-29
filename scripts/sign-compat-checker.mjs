#!/usr/bin/env node
/**
 * 独立签名步骤：只读取审核过的固定 checker 成品与 build-meta，不构建、不执行产物。
 * 私钥仅从发布环境的 WEQ_RELEASE_SIGNING_KEY 读取，不打印、不落盘。
 *
 * 用法：
 *   node scripts/sign-compat-checker.mjs --target <target> --input <dir>
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPAT_CHECKER_ANCHOR,
  COMPAT_PROOF_FILE,
  COMPAT_TARGETS,
  compatHostName,
  isSha256Hex,
} from './compat-contract.mjs';
import { signHost, verifyHost } from './compat-host.mjs';
import keys from '../packages/network/src/release_keys.json' with { type: 'json' };

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!['--target', '--input'].includes(flag) || !value || options[flag])
      throw new Error(`未知或重复参数：${flag ?? ''}`);
    options[flag] = value;
  }
  if (!options['--target'] || !options['--input']) throw new Error('需要 --target 与 --input');
  return options;
}

function assertRegular(file, label) {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`${label}缺失`);
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label}必须是普通文件`);
  return stat;
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = args['--target'];
  const spec = COMPAT_TARGETS[target];
  if (!spec) throw new Error(`未知目标：${target}`);
  const anchor = JSON.parse(readFileSync(join(repoRoot, COMPAT_CHECKER_ANCHOR), 'utf8'));
  if (typeof anchor.checkerVersion !== 'string' || !anchor.checkerVersion)
    throw new Error('compat 版本锚缺少 checkerVersion');
  const sourceCommit = (process.env.SOURCE_COMMIT ?? '').trim();
  if (!/^[a-f0-9]{40}$/i.test(sourceCommit))
    throw new Error('签名步骤需要明确的 40 位 SOURCE_COMMIT（已审阅的 main 提交）');
  const input = resolve(args['--input']);
  const metaPath = join(input, 'build-meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  if (
    meta?.schemaVersion !== 1 ||
    meta.target !== target ||
    meta.checkerVersion !== anchor.checkerVersion ||
    meta.executable !== compatHostName(target) ||
    String(meta.sourceCommit).toLowerCase() !== sourceCommit.toLowerCase() ||
    !isSha256Hex(meta.sha256) ||
    !Number.isInteger(meta.size) ||
    meta.size <= 0
  )
    throw new Error('build-meta 与版本锚或目标不一致');
  const executable = join(input, meta.executable);
  const stat = assertRegular(executable, 'checker 可执行文件');
  if (stat.size !== meta.size || sha256File(executable) !== meta.sha256.toLowerCase())
    throw new Error('checker 成品与 build-meta 摘要不符');
  const privateKey = process.env.WEQ_RELEASE_SIGNING_KEY;
  if (!privateKey) throw new Error('缺少 WEQ_RELEASE_SIGNING_KEY');
  // signHost 只读成品字节，写固定 proof 文件；不启动或加载待签程序。
  const staleProof = join(input, COMPAT_PROOF_FILE);
  if (existsSync(staleProof)) rmSync(staleProof, { force: true });
  signHost(input, 'compat', privateKey, keys, target);
  verifyHost(input, 'compat', keys, target);
  const proofPath = join(input, COMPAT_PROOF_FILE);
  const proof = assertRegular(proofPath, 'checker 证明文件');
  if (proof.size !== 64) throw new Error('checker 证明长度异常');
  const artifactMeta = {
    schemaVersion: 1,
    checkerVersion: anchor.checkerVersion,
    target,
    executable: meta.executable,
    proof: basename(COMPAT_PROOF_FILE),
    sha256: meta.sha256.toLowerCase(),
    proofSha256: sha256File(proofPath),
    sourceCommit: sourceCommit.toLowerCase(),
    releaseAsset: spec.releaseAsset,
    proofAsset: spec.proofAsset,
  };
  writeFileSync(join(input, 'artifact-meta.json'), `${JSON.stringify(artifactMeta, null, 2)}\n`);
  console.log(
    `signed target=${target} version=${artifactMeta.checkerVersion} sha256=${artifactMeta.sha256} proof=${artifactMeta.proofSha256}`,
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
