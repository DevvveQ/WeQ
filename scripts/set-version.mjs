/**
 * 一键修改版本号 —— 把 monorepo 里所有 package.json 的 `version` 统一改成目标版本。
 *
 * 用法：
 *   pnpm run version:set 0.5.0            # 实际写入
 *   pnpm run version:set 0.5.0 --dry-run  # 只打印将要修改的文件
 *   （也支持带 v 前缀：pnpm run version:set v0.5.0）
 *
 * 覆盖范围：仓库根 + apps/* + packages/* 的 package.json（跳过 node_modules /
 * dist / target 等产物目录）。pnpm-lock.yaml 不动 —— 下次 `pnpm i` 自然对齐。
 *
 * ## `docs/` 为什么不在覆盖范围
 *
 * 它是 `weq-devs/WeqDocs` 的 submodule。往里面写文件会让 submodule 变脏，主仓
 * 的版本提交里就会多出一个「未提交的 submodule 改动」——那种状态很容易被误提交，
 * 也很容易被 `git checkout` 静默丢掉。文档站的版本号由它自己的 `package.json`
 * 决定，页脚改用 `WEQBOT_VERSION` 之类的构建期注入来对齐发版号。
 *
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { versionInput } from './version-input.mjs';

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 目标 package.json 清单（根 + 一级 workspace 包）。`docs/` 是 submodule，不在此列。 */
export function packageVersionTargets(repoRoot = defaultRepoRoot) {
  const list = [join(repoRoot, 'package.json')];
  for (const scope of ['apps', 'packages']) {
    const dir = join(repoRoot, scope);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      if (!name.isDirectory()) continue;
      const pkg = join(dir, name.name, 'package.json');
      if (existsSync(pkg)) list.push(pkg);
    }
  }
  return list;
}

/** 找出所有 version 与目标版本不一致的 workspace package.json。 */
export function mismatchedPackageVersions(repoRoot, expectedVersion) {
  const mismatches = [];
  for (const pkg of packageVersionTargets(repoRoot)) {
    const json = JSON.parse(readFileSync(pkg, 'utf-8'));
    if (json.version !== expectedVersion) {
      mismatches.push({
        file: relative(repoRoot, pkg).replaceAll('\\', '/'),
        version: json.version ?? '',
      });
    }
  }
  return mismatches;
}

/** 统一把 monorepo 内所有目标 package.json 的 version 修改为目标版本。 */
export function setPackageVersions(repoRoot, version, { dryRun = false } = {}) {
  const results = [];
  for (const pkg of packageVersionTargets(repoRoot)) {
    const rel = relative(repoRoot, pkg).replaceAll('\\', '/');
    const json = JSON.parse(readFileSync(pkg, 'utf-8'));
    if (json.version === version) {
      results.push({ file: rel, oldVersion: json.version, changed: false });
      continue;
    }
    const oldVersion = json.version;
    json.version = version;
    if (!dryRun) {
      writeFileSync(pkg, `${JSON.stringify(json, null, 2)}\n`);
    }
    results.push({ file: rel, oldVersion, changed: true });
  }
  return results;
}

function isMain() {
  return !!process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
}

if (isMain()) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const raw = args.find((a) => !a.startsWith('--'));
  const version = versionInput(raw);

  if (!version) {
    console.error('用法: pnpm run version:set <x.y.z> [--dry-run]');
    process.exit(1);
  }

  const results = setPackageVersions(defaultRepoRoot, version, { dryRun });
  let changed = 0;
  for (const item of results) {
    if (!item.changed) {
      console.log(`  跳过（已是 ${version}）: ${item.file}`);
    } else {
      changed += 1;
      console.log(`  ${item.oldVersion} → ${version}: ${item.file}`);
    }
  }

  console.log(
    dryRun
      ? `[dry-run] 将修改 ${changed} 处版本号 → ${version}`
      : `已把 ${changed} 处版本号统一到 ${version}。记得运行 pnpm i 刷新 lockfile。`,
  );
}
