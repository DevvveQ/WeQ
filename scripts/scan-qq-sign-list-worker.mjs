#!/usr/bin/env node
/**
 * 隔离加载已校验的 pinned nt_helper，执行一次只读 `scanSignList`。
 *
 * 由 `scan-qq-sign-list.mjs` 在清空环境变量的隔离子进程中调用；只把扫描结果写成
 * 文件，避免 native 日志污染 stdout 或把候选文件留在宿主进程里。
 */
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const [nativePath, wrapperPath, target, outputPath] = process.argv.slice(2);

async function main() {
  if (!nativePath || !wrapperPath || !target || !outputPath) {
    throw new Error('缺少扫描参数');
  }
  const addon = createRequire(import.meta.url)(resolve(nativePath));
  if (typeof addon.scanSignList !== 'function') {
    throw new Error('native 缺少 scanSignList 接口');
  }
  const scannerVersion =
    typeof addon.signListScannerVersion === 'function' ? addon.signListScannerVersion() : null;
  const result = await addon.scanSignList(resolve(wrapperPath), target);
  writeFileSync(resolve(outputPath), JSON.stringify({ result, scannerVersion }), { mode: 0o600 });
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
