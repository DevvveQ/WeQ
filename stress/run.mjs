#!/usr/bin/env node
/**
 * 独立大库压力测试入口（`pnpm test:stress`），严格排除在 `pnpm ci:fast` 与常驻单测之外。
 *
 * 用法：
 *   pnpm test:stress                          # 默认 large 规模（240k 消息 + 12k 资料 + FTS）
 *   pnpm test:stress --scale=medium           # 中等规模（80k 消息）
 *   pnpm test:stress --scale=light            # 轻量规模冒烟（4.5k 消息）
 *   pnpm test:stress --seed=20261229          # 指定确定性种子
 *   pnpm test:stress --json=tmp/stress.json   # 输出机器可读 JSON 报告
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const stressDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(stressDir, '..');
const tsxLoader = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs');
const suiteFile = path.join(stressDir, 'large_db.stress.ts');

if (!existsSync(tsxLoader)) {
  console.error(`[test:stress] 未找到 tsx loader：${tsxLoader}，请先运行 pnpm install`);
  process.exit(1);
}

// 直接在单个 Node 进程内启用 `--expose-gc` + `--import tsx`，避免 tsx CLI 二次派生丢失 --expose-gc。
const result = spawnSync(
  process.execPath,
  ['--expose-gc', '--import', tsxLoader, suiteFile, ...process.argv.slice(2)],
  {
    cwd: repoRoot,
    stdio: 'inherit',
  },
);

if (result.error) {
  console.error(result.error);
  process.exit(1);
}
if (result.signal) {
  process.kill(process.pid, result.signal);
}
process.exit(result.status ?? 1);
