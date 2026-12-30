#!/usr/bin/env node
/** 用 Node 26 SEA 构建桌面固定 Bot 宿主，并写出源码/摘要绑定记录。 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildWeqbotHost } from './build-weqbot-daemon.mjs';
import { bindingFileSha256, bindingPathFor, createHostBinding } from './weqbot-host-binding.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const require = createRequire(new URL('../apps/desktop/package.json', import.meta.url));

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function sourceCommit() {
  const commit = option('--source-commit') ?? process.env.GITHUB_SHA;
  if (commit) return commit.trim().toLowerCase();
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    throw new Error('需要 --source-commit 或 GITHUB_SHA');
  }
}

export async function buildWeqbotHostWithBinding({
  platform = process.platform,
  arch = process.arch,
  version,
  commit = sourceCommit(),
  stageDir = resolve(root, 'resources', 'weqbot'),
  bindingFile = bindingPathFor(root, `${platform}-${arch}`),
  webuiDist,
  seaNode,
  allowUnsealedHost = false,
} = {}) {
  const result = await buildWeqbotHost({
    platform,
    arch,
    version,
    stageDir,
    ...(webuiDist ? { webuiDist } : {}),
    ...(seaNode ? { seaNode } : {}),
    allowUnsealedHost,
  });
  const binding = createHostBinding({
    stageDir,
    platform,
    arch,
    version: version ?? result.manifest.version,
    sourceCommit: commit,
    manifest: result.manifest,
  });
  mkdirSync(dirname(bindingFile), { recursive: true });
  const bytes = Buffer.from(`${JSON.stringify(binding, null, 2)}\n`);
  writeFileSync(bindingFile, bytes);
  return { ...result, binding, bindingFile, bindingSha256: bindingFileSha256(bytes) };
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const platform = option('--platform') ?? process.platform;
    const arch = option('--arch') ?? process.arch;
    const version = option('--version') ?? require('../../package.json').version;
    const result = await buildWeqbotHostWithBinding({
      platform,
      arch,
      version,
      commit: sourceCommit(),
      ...(option('--stage-dir') ? { stageDir: resolve(option('--stage-dir')) } : {}),
      ...(option('--binding') ? { bindingFile: resolve(option('--binding')) } : {}),
      ...(option('--sea-node') ? { seaNode: resolve(option('--sea-node')) } : {}),
      allowUnsealedHost: process.argv.includes('--allow-unsealed-test-host'),
    });
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `binding_file=${result.bindingFile}\nbinding_sha256=${result.bindingSha256}\nhost_path=${result.hostPath}\n`,
      );
    }
    process.stdout.write(
      `${JSON.stringify({ hostPath: result.hostPath, bindingFile: result.bindingFile, bindingSha256: result.bindingSha256, files: Object.keys(result.files).length })}\n`,
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
