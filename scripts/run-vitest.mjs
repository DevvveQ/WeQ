import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const separatorIndex = args.indexOf('--');
if (separatorIndex >= 0) {
  const pkg = process.env.npm_package_name || '<pkg>';
  const tail = args.slice(separatorIndex + 1).join(' ') || '<test-file>';
  console.error(
    [
      '已阻止：不要在 `pnpm ... test` 后传 `--`。',
      'pnpm 会把 `--` 原样透传给 vitest，导致后面的路径过滤被静默忽略并运行全套测试。',
      `请改用：pnpm --filter ${pkg} exec vitest run ${tail}（或直接去掉 \`--\`）。`,
    ].join('\n'),
  );
  process.exit(1);
}

const entry = join(process.cwd(), 'node_modules', 'vitest', 'vitest.mjs');
if (!existsSync(entry)) {
  console.error(`未找到 vitest 入口：${entry}`);
  process.exit(1);
}

const result = spawnSync(process.execPath, [entry, 'run', ...args], {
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
