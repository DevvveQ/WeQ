#!/usr/bin/env node
/**
 * 正式版发版前准备（方案 1）：
 * 1. 强制确认当前在 `dev` 分支（禁止在 `main` 上单独改版本号）；
 * 2. 校验 `CHANGELOG.md` 已包含目标正式版本章节（可用 `--skip-changelog` 跳过）；
 * 3. 调用统一版本号脚本更新根及所有 workspace `package.json`。
 *
 * 用法：
 *   pnpm release:prepare <x.y.z> [--dry-run] [--skip-changelog]
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extractSection } from './extract-changelog.mjs';
import { setPackageVersions } from './set-version.mjs';
import { versionInput } from './version-input.mjs';

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function currentGitBranch(repoRoot) {
  return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
}

export function prepareStableRelease({
  repoRoot = defaultRepoRoot,
  rawVersion,
  dryRun = false,
  skipChangelog = false,
  branch = currentGitBranch(repoRoot),
} = {}) {
  const version = versionInput(rawVersion);
  if (!version) {
    throw new Error('用法: pnpm release:prepare <x.y.z> [--dry-run] [--skip-changelog]');
  }
  if (version.split('+')[0].includes('-')) {
    throw new Error(
      `预发布版本 ${version} 不需要修改 dev 源码版本号，直接在 dev 推送 v${version} 标签即可`,
    );
  }
  if (branch !== 'dev') {
    throw new Error(
      `正式版版本号只能在 dev 分支修改（当前分支：${branch}），禁止在 main 上单独改版本`,
    );
  }
  if (!skipChangelog) {
    const changelogPath = join(repoRoot, 'CHANGELOG.md');
    const raw = readFileSync(changelogPath, 'utf8');
    const section = extractSection(raw, version);
    if (!section.trim()) {
      throw new Error(
        `CHANGELOG.md 中尚未找到 ${version} 的正式章节。请先整理更新日志，或传 --skip-changelog 先行写入版本号`,
      );
    }
  }
  const results = setPackageVersions(repoRoot, version, { dryRun });
  const changed = results.filter((item) => item.changed);
  return { version, results, changed };
}

function isMain() {
  return !!process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
}

if (isMain()) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const skipChangelog = args.includes('--skip-changelog');
  const rawVersion = args.find((arg) => !arg.startsWith('--'));
  try {
    const { version, results, changed } = prepareStableRelease({
      rawVersion,
      dryRun,
      skipChangelog,
    });
    for (const item of results) {
      if (!item.changed) {
        console.log(`  跳过（已是 ${version}）: ${item.file}`);
      } else {
        console.log(`  ${item.oldVersion} → ${version}: ${item.file}`);
      }
    }
    if (dryRun) {
      console.log(`[dry-run] 预检通过，将修改 ${changed.length} 处版本号 → ${version}`);
    } else {
      console.log(`已把 ${changed.length} 处版本号统一到 ${version}。`);
      console.log(
        `下一步：核对改动后在 dev 提交 chore(release): v${version}，再合入 main 并推送 v${version} 标签。`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
