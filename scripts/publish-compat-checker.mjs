#!/usr/bin/env node
/**
 * 发布 job 专用：核对五端签名成品后上传到受控 Release，不修改仓库、不执行 checker。
 * 用法：node scripts/publish-compat-checker.mjs --input <download-dir>
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPAT_CHECKER_ANCHOR,
  COMPAT_PROOF_FILE,
  COMPAT_TARGETS,
  compatHostName,
  isSha256Hex,
} from './compat-contract.mjs';
import { verifyHostBytes } from './compat-host.mjs';
import keys from '../packages/network/src/release_keys.json' with { type: 'json' };

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag !== '--input' || !value || options[flag]) throw new Error('参数只能是 --input <dir>');
    options[flag] = value;
  }
  if (!options['--input']) throw new Error('缺少 --input');
  return options;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function regularFile(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${basename(file)} 不是普通文件`);
  return stat;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const repo = process.env.GITHUB_REPOSITORY || 'DevvveQ/WeQ';
  const token = process.env.GH_TOKEN;
  if (!token) throw new Error('发布 job 缺少 GH_TOKEN');
  const anchor = JSON.parse(readFileSync(join(repoRoot, COMPAT_CHECKER_ANCHOR), 'utf8'));
  const version = anchor.checkerVersion;
  if (typeof version !== 'string' || !version) throw new Error('版本锚缺少 checkerVersion');
  const input = resolve(args['--input']);
  const entries = readdirSync(input, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  );
  const staging = mkdtempSync(join(tmpdir(), 'weq-compat-publish-'));
  try {
    for (const [target, spec] of Object.entries(COMPAT_TARGETS)) {
      const dir = entries.find((entry) => entry.name.endsWith(`-${target}`));
      if (!dir) throw new Error(`缺少 ${target} 的已签名构建产物`);
      const artifactDir = join(input, dir.name);
      const meta = JSON.parse(readFileSync(join(artifactDir, 'artifact-meta.json'), 'utf8'));
      if (
        meta?.schemaVersion !== 1 ||
        meta.target !== target ||
        meta.checkerVersion !== version ||
        meta.executable !== compatHostName(target) ||
        meta.releaseAsset !== spec.releaseAsset ||
        meta.proofAsset !== spec.proofAsset ||
        !isSha256Hex(meta.sha256) ||
        !isSha256Hex(meta.proofSha256)
      )
        throw new Error(`${target} artifact-meta 与版本锚不一致`);
      const executable = join(artifactDir, meta.executable);
      const proof = join(artifactDir, COMPAT_PROOF_FILE);
      regularFile(executable);
      const proofStat = regularFile(proof);
      if (proofStat.size !== 64) throw new Error(`${target} 证明长度异常`);
      const image = readFileSync(executable);
      const proofBytes = readFileSync(proof);
      if (
        sha256(image) !== meta.sha256.toLowerCase() ||
        sha256(proofBytes) !== meta.proofSha256.toLowerCase()
      )
        throw new Error(`${target} 成品或证明摘要不符`);
      if (!verifyHostBytes({ image, proof: proofBytes, publicKeys: keys }))
        throw new Error(`${target} 来源证明验证失败`);
      copyFileSync(executable, join(staging, spec.releaseAsset));
      copyFileSync(proof, join(staging, spec.proofAsset));
    }
    const tag = `compat-checker-v${version}`;
    const gh = (argsList, options = {}) =>
      execFileSync('gh', argsList, {
        encoding: 'utf8',
        env: { ...process.env, GH_TOKEN: token },
        ...options,
      });
    let created = false;
    try {
      gh(['release', 'view', tag, '--repo', repo]);
    } catch {
      gh([
        'release',
        'create',
        tag,
        '--repo',
        repo,
        '--title',
        `Compat checker v${version}`,
        '--notes',
        `Fixed compat checker ${version} signed from reviewed main artifacts.`,
      ]);
      created = true;
    }
    const assets = Object.values(COMPAT_TARGETS).flatMap((spec) => [
      join(staging, spec.releaseAsset),
      join(staging, spec.proofAsset),
    ]);
    gh(['release', 'upload', tag, ...assets, '--repo', repo, '--clobber']);
    console.log(
      JSON.stringify(
        {
          tag,
          checkerVersion: version,
          targets: Object.fromEntries(
            Object.entries(COMPAT_TARGETS).map(([target, spec]) => [
              target,
              {
                asset: spec.releaseAsset,
                proofAsset: spec.proofAsset,
                sha256: sha256(readFileSync(join(staging, spec.releaseAsset))),
                proofSha256: sha256(readFileSync(join(staging, spec.proofAsset))),
              },
            ]),
          ),
          created,
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
