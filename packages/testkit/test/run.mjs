import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(testDir, '..');
const repoRoot = path.resolve(pkgDir, '../..');
const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

if (!existsSync(tsxCli)) {
  console.error(`[@weq/testkit] 未找到 tsx CLI：${tsxCli}`);
  process.exit(1);
}

// 兼容 `pnpm -r test --maxWorkers=2 --minWorkers=1` 透传的 Vitest 参数：仅保留显式测试文件路径。
const rawArgs = process.argv.slice(2);
const requestedFiles = rawArgs.filter((arg) => !arg.startsWith('-') && arg.endsWith('.test.ts'));
const testFiles =
  requestedFiles.length > 0
    ? requestedFiles.map((f) => path.resolve(pkgDir, f))
    : readdirSync(testDir)
        .filter((name) => name.endsWith('.test.ts'))
        .sort()
        .map((name) => path.join(testDir, name));

const result = spawnSync(process.execPath, [tsxCli, '--test', ...testFiles], {
  cwd: pkgDir,
  stdio: 'inherit',
});
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
if (result.signal) {
  process.kill(process.pid, result.signal);
}
process.exit(result.status ?? 1);
