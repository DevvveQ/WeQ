// @vitest-environment node
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { resolveChildWorkerPath } from '../src/main/worker_path';

function fixture(run: (root: string, add: (path: string) => void) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'weq-worker-path-'));
  try {
    run(root, (path) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'fixture');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test.each([
  'computeWorker.mjs',
  'imageWorker.mjs',
  'attachWorker.mjs',
  'backupProbeWorker.mjs',
  'clientMetadataWorker.mjs',
  'dbDecryptWorker.mjs',
  'transcribeWorker.mjs',
  'intentSenseWorker.mjs',
  'dbCheckupWorker.mjs',
  'dbMaintenanceWorker.mjs',
  'dbMaintenanceLockWorker.mjs',
  'coverWorker.mjs',
  'sourceSearchWorker.mjs',
  'sourceSearchRetirementWorker.mjs',
  'analysisReportsWorker.mjs',
  'annualReportWorker.mjs',
  'contactHistoryWorker.mjs',
  'auxSqliteWorker.mjs',
])('packaged %s resolves the physical extraResource rather than asar', (name) => {
  fixture((root, add) => {
    const physical = join(root, 'out/main', name);
    const virtualDir = join(root, 'app.asar/out/main');
    add(physical);
    add(join(virtualDir, name));
    assert.equal(resolveChildWorkerPath(name, virtualDir, root), physical);
  });
});

test('development and chunked entry resolve sibling and parent workers', () => {
  fixture((root, add) => {
    const worker = join(root, 'out/main/attachWorker.mjs');
    add(worker);
    assert.equal(resolveChildWorkerPath('attachWorker.mjs', dirname(worker), ''), worker);
    assert.equal(
      resolveChildWorkerPath('attachWorker.mjs', join(dirname(worker), 'chunks'), ''),
      worker,
    );
  });
});

test('an asar-only entry or missing worker fails before elevation', () => {
  fixture((root, add) => {
    const dir = join(root, 'app.asar/out/main');
    add(join(dir, 'attachWorker.mjs'));
    assert.throws(() => resolveChildWorkerPath('attachWorker.mjs', dir, root), /缺少可执行/);
    assert.throws(() => resolveChildWorkerPath('missing.mjs', root, root), /缺少可执行/);
  });
});

test('fixed native workers are copied outside app.asar and emitted as mjs', () => {
  const builder = readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8');
  const vite = readFileSync(new URL('../electron.vite.config.ts', import.meta.url), 'utf8');
  for (const name of [
    'attachWorker.mjs',
    'backupProbeWorker.mjs',
    'captureWorker.mjs',
    'clientMetadataWorker.mjs',
    'dbCheckupWorker.mjs',
    'dbDecryptWorker.mjs',
    'dbMaintenanceLockWorker.mjs',
    'dbMaintenanceWorker.mjs',
    'keyScanWorker.mjs',
    'maintenancePrecheckWorker.mjs',
    'sourceSearchRetirementWorker.mjs',
    'sourceSearchWorker.mjs',
  ]) {
    assert.ok(builder.includes(`to: out/main/${name}`), `${name} missing from extraResources`);
    assert.ok(
      builder.includes(`from: .artifacts/desktop-workers/${name}`),
      `${name} 必须从独立暂存目录复制，避免 electron-builder 将其从 app.asar 排除`,
    );
    assert.ok(!builder.includes(`from: out/main/${name}`), `${name} 不应直接从 out/main 复制`);
    assert.ok(
      vite.includes(`chunk.name === '${name.slice(0, -4)}'`),
      `${name} missing from vite inputs`,
    );
  }
});
