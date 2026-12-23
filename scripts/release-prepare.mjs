#!/usr/bin/env node
/**
 * 正式版发版前准备（方案 1）：
 * 1. 强制确认当前在 `dev` 分支（禁止在 `main` 上单独改版本号）；
 * 2. 校验 `CHANGELOG.md` 已包含目标正式版本章节（可用 `--skip-changelog` 跳过），
 *    并对该章节做非阻断的格式与可读性提示；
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

const INTERNAL_TOKEN_RE =
  /--weq-[\w-]+|\b0x[0-9a-fA-F]{3,}\b|\b(?:apps|packages|scripts|src)\/[\w.-]+|\b[\w-]+\.(?:ts|tsx|mjs|cjs|css|json)\b|\b(?:window|globalThis)\.\w+|:has\(|`[^`\n]*(?:[._/():]|--)[^`\n]*`/;

const MAX_BULLET_PLAIN_LENGTH = 52;
const DENSE_DUN_THRESHOLD = 3;

function snippet(text, max = 24) {
  const clean = text.replace(/^- /, '').replace(/\*\*/g, '').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function recentPublishedBulletCounts(rawChangelog, targetVersion, limit = 5) {
  const normalizedTarget = targetVersion.replace(/^v/i, '').trim();
  const counts = [];
  for (const match of rawChangelog.matchAll(
    /^##[ \t]+v?(\d+\.\d+\.\d+(?:\+[\w.-]+)?)(?=[ \t\r]|$)/gm,
  )) {
    const ver = match[1];
    if (ver === normalizedTarget) continue;
    const section = extractSection(rawChangelog, ver);
    const count = section.split(/\r?\n/).filter((line) => line.startsWith('- ')).length;
    if (count > 0) counts.push(count);
    if (counts.length >= limit) break;
  }
  return counts;
}

/**
 * 对拟发布的 CHANGELOG 章节做非阻断提示检查，不抛错、不拦发版。
 */
export function lintChangelogSection(section, { rawChangelog = '', targetVersion = '' } = {}) {
  const warnings = [];
  const lines = section.split(/\r?\n/);
  const bullets = [];
  let sawBullet = false;
  let blankAfterBullet = false;
  let hasInnerBlankLine = false;

  for (const line of lines) {
    if (line.startsWith('- ')) {
      if (sawBullet && blankAfterBullet) hasInnerBlankLine = true;
      sawBullet = true;
      blankAfterBullet = false;
      bullets.push(line);
      continue;
    }
    if (sawBullet && !line.trim()) {
      blankAfterBullet = true;
    } else if (sawBullet && /^\*\*变更规模\*\*/.test(line)) {
      break;
    }
  }

  if (hasInnerBlankLine) {
    warnings.push('列表条目之间存在空行，建议合并为连续列表。');
  }

  for (const line of bullets) {
    const plain = line.replace(/^- /, '').replace(/\*\*/g, '').trim();
    const label = snippet(line);
    if (!/^- \*\*[^*]+\*\*：/.test(line)) {
      warnings.push(`缺少「- **主题**：」前缀：${label}`);
    }
    if (plain.length > MAX_BULLET_PLAIN_LENGTH) {
      warnings.push(`条目偏长（${plain.length} 字），建议精简或拆分：${label}`);
    }
    if (line.includes('；')) {
      warnings.push(`包含分号拼接多件事，建议改用句号或拆分：${label}`);
    }
    const dunCount = (line.match(/、/g) ?? []).length;
    if (dunCount >= DENSE_DUN_THRESHOLD) {
      warnings.push(`顿号并列较密（${dunCount} 个），可适当概括：${label}`);
    }
    const tokenMatch = INTERNAL_TOKEN_RE.exec(line);
    if (tokenMatch) {
      warnings.push(`含内部实现标识「${tokenMatch[0]}」，建议换成用户可见表述：${label}`);
    }
  }

  if (rawChangelog) {
    const recent = recentPublishedBulletCounts(rawChangelog, targetVersion);
    if (recent.length > 0) {
      const limit = Math.max(30, Math.max(...recent) + 6);
      if (bullets.length > limit) {
        warnings.push(
          `当前共 ${bullets.length} 条，高于近期版本常见范围（近期最高 ${Math.max(...recent)} 条），可按影响再精简。`,
        );
      }
    }
  }

  return warnings;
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
  let changelogWarnings = [];
  if (!skipChangelog) {
    const changelogPath = join(repoRoot, 'CHANGELOG.md');
    const raw = readFileSync(changelogPath, 'utf8');
    const section = extractSection(raw, version);
    if (!section.trim()) {
      throw new Error(
        `CHANGELOG.md 中尚未找到 ${version} 的正式章节。请先整理更新日志，或传 --skip-changelog 先行写入版本号`,
      );
    }
    changelogWarnings = lintChangelogSection(section, {
      rawChangelog: raw,
      targetVersion: version,
    });
  }
  const results = setPackageVersions(repoRoot, version, { dryRun });
  const changed = results.filter((item) => item.changed);
  return { version, results, changed, changelogWarnings };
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
    const { version, results, changed, changelogWarnings } = prepareStableRelease({
      rawVersion,
      dryRun,
      skipChangelog,
    });
    if (changelogWarnings.length > 0) {
      console.warn(`\n更新日志检查建议（不阻断发版，共 ${changelogWarnings.length} 条）：`);
      for (const warning of changelogWarnings) {
        console.warn(`  - ${warning}`);
      }
      console.warn('');
    }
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
