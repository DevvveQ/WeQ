// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuxSqliteWorkerClient,
  getAuxSqliteWorkerClient,
  shutdownAuxSqliteWorker,
  type StorageOptimizationEvent,
} from '@weq/db/aux-sqlite';
import { ensureDesktopAuxSqliteWorkerRegistered } from '../src/main/aux_sqlite_client';
import { MessageDeviceSourceStore } from '../src/main/message_device_sources';
import { OverviewStatistics } from '../src/main/overview_statistics';
import { ReactionEventStore } from '../src/main/reaction_events';

const requireHere = createRequire(import.meta.url);
const { DatabaseSync } = requireHere('node:sqlite') as typeof import('node:sqlite');

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('共享 WeQ 辅助 SQLite Worker 生命周期、并发排队、离线压缩与轻量库加固', () => {
  it('多个重型辅助库共用同一 Worker 线程，且运行于非主线程', async () => {
    ensureDesktopAuxSqliteWorkerRegistered();
    const dir = makeTempDir('weq-aux-shared-');
    const client = getAuxSqliteWorkerClient();

    const pingBefore = await client.call<{ ok: boolean; threadId: number; isMainThread: boolean }>(
      'aux:ping',
    );
    expect(pingBefore.ok).toBe(true);
    expect(pingBefore.isMainThread).toBe(false);
    expect(pingBefore.threadId).toBeGreaterThan(0);

    const deviceStore = new MessageDeviceSourceStore(join(dir, 'device.sqlite'));
    const reactionStore = new ReactionEventStore(join(dir, 'reaction.sqlite'));
    const overview = new OverviewStatistics(join(dir, 'stats'));
    try {
      await Promise.all([
        deviceStore.recordBatch([
          {
            kind: 'group',
            conv: '10001',
            msgSeq: '1',
            fromAppId: 1001,
            fromInstId: 537410832,
            capturedAt: Date.now(),
          },
        ]),
        reactionStore.record({
          groupCode: '10001',
          targetSeq: '1',
          emojiCode: '66',
          operatorUid: 'u_alice',
          added: true,
          eventTime: 1760000001,
        }),
        overview.snapshot('acc-1'),
      ]);

      const pingAfter = await client.call<{ ok: boolean; threadId: number; isMainThread: boolean }>(
        'aux:ping',
      );
      expect(pingAfter.threadId).toBe(pingBefore.threadId);
    } finally {
      await Promise.all([deviceStore.dispose(), reactionStore.dispose(), overview.close()]);
    }
  });

  it('高并发交错读写同一与多份 SQLite 文件零 SQLITE_BUSY，且 zstd 编解码往返一致', async () => {
    ensureDesktopAuxSqliteWorkerRegistered();
    const dir = makeTempDir('weq-aux-concurrent-');
    const deviceStore = new MessageDeviceSourceStore(join(dir, 'device.sqlite'));
    const reactionStore = new ReactionEventStore(join(dir, 'reaction.sqlite'));
    const overview = new OverviewStatistics(join(dir, 'stats'));
    const now = Date.now();
    try {
      const jobs: Array<Promise<unknown>> = [];
      for (let i = 1; i <= 25; i++) {
        jobs.push(
          deviceStore.recordBatch([
            {
              kind: 'group',
              conv: '50001',
              msgSeq: String(i),
              fromAppId: 1001,
              fromInstId: 537410832,
              capturedAt: now + i * 100,
            },
          ]),
          reactionStore.record({
            groupCode: '50001',
            targetSeq: String(i),
            emojiCode: '76',
            operatorUid: `u_${i % 5}`,
            added: true,
            eventTime: 1760000000 + i,
          }),
        );
        overview.send('acc-concurrent', `sent-${i}`, now + i);
      }
      await Promise.all(jobs);
      const [lookup, reactions, snap, compressed] = await Promise.all([
        deviceStore.lookupBatch(
          'group',
          '50001',
          Array.from({ length: 25 }, (_, i) => String(i + 1)),
        ),
        reactionStore.listInRange('50001', 1760000000, 1760000100),
        overview.snapshot('acc-concurrent'),
        getAuxSqliteWorkerClient().call<Uint8Array>('zstd:compressJson', ['hello', 'world']),
      ]);
      expect(lookup.size).toBe(25);
      expect(reactions).toHaveLength(25);
      expect(snap.messages?.sent).toBe(25);
      const decoded = await getAuxSqliteWorkerClient().call<string[]>(
        'zstd:decompressJson',
        compressed,
      );
      expect(decoded).toEqual(['hello', 'world']);
    } finally {
      await Promise.all([deviceStore.dispose(), reactionStore.dispose(), overview.close()]);
    }
  });

  it('Worker 空闲自动回收、错误隔离、AbortSignal 与优雅关闭后自动重建', async () => {
    ensureDesktopAuxSqliteWorkerRegistered();
    const isolated = new AuxSqliteWorkerClient(60);
    expect(isolated.isRunning()).toBe(false);

    // 1) 已取消的 signal 不拉起 Worker
    const aborted = new AbortController();
    aborted.abort(new Error('cancelled'));
    await expect(isolated.call('aux:ping', undefined, { signal: aborted.signal })).rejects.toThrow(
      'cancelled',
    );
    expect(isolated.isRunning()).toBe(false);

    // 2) 首次调用启动 Worker，未知 op 报错不导致线程崩溃
    const first = await isolated.call<{ threadId: number }>('aux:ping');
    expect(isolated.isRunning()).toBe(true);
    await expect(isolated.call('nonexistent:op')).rejects.toThrow(/未知的辅助 SQLite 操作/);
    const stillAlive = await isolated.call<{ threadId: number }>('aux:ping');
    expect(stillAlive.threadId).toBe(first.threadId);

    // 3) 无打开句柄时超过空闲阈值自动回收，释放线程
    await new Promise((done) => setTimeout(done, 120));
    expect(isolated.isRunning()).toBe(false);

    // 4) 再次调用自动重建新 Worker，随后支持显式 shutdown
    const respawned = await isolated.call<{ threadId: number }>('aux:ping');
    expect(respawned.threadId).not.toBe(first.threadId);
    expect(isolated.isRunning()).toBe(true);
    await isolated.shutdown();
    expect(isolated.isRunning()).toBe(false);
  });

  it('Worker 意外崩溃重建并复用已有句柄后，空闲定时器不误杀活连接，dispose 后正常回收', async () => {
    ensureDesktopAuxSqliteWorkerRegistered();
    const dir = makeTempDir('weq-aux-crash-');
    const dbPath = join(dir, 'device-crash.sqlite');
    const isolated = new AuxSqliteWorkerClient(60);

    try {
      // 1) 在独立客户端内打开 SQLite 句柄并写入数据
      await isolated.call('deviceSources:recordBatch', {
        path: dbPath,
        entries: [
          {
            kind: 'group',
            conv: '88001',
            msgSeq: '1',
            fromAppId: 1001,
            fromInstId: 537410832,
            capturedAt: Date.now(),
          },
        ],
      });
      expect(isolated.isRunning()).toBe(true);
      expect(isolated.openHandleCount()).toBe(1);

      // 2) 模拟 Worker 意外崩溃（绕过 shutdown 直接终止线程，触发 failAll 清空客户端本地句柄表）
      const rawWorker = (isolated as unknown as { worker: { terminate(): Promise<number> } | null })
        .worker;
      expect(rawWorker).not.toBeNull();
      await rawWorker!.terminate();
      expect(isolated.isRunning()).toBe(false);
      expect(isolated.openHandleCount()).toBe(0);

      // 3) 模拟已打开包装类（不重复调用 trackHandle）在崩溃后继续访问同一库：自动重建并通过 worker 权威计数保活
      const entries = await isolated.call<Array<[string, unknown]>>(
        'deviceSources:lookupBatchEntries',
        {
          path: dbPath,
          kind: 'group',
          conv: '88001',
          seqs: ['1'],
        },
      );
      expect(entries).toHaveLength(1);
      expect(isolated.openHandleCount()).toBe(1);

      // 超过 60ms 空闲阈值仍不得强杀持有打开句柄的 Worker
      await new Promise((done) => setTimeout(done, 120));
      expect(isolated.isRunning()).toBe(true);
      expect(isolated.openHandleCount()).toBe(1);

      // 4) 显式 dispose 关闭句柄后，权威句柄数归零并在空闲阈值后回收线程
      await isolated.call('deviceSources:dispose', { path: dbPath });
      expect(isolated.openHandleCount()).toBe(0);
      await new Promise((done) => setTimeout(done, 120));
      expect(isolated.isRunning()).toBe(false);
    } finally {
      await isolated.shutdown();
    }

    // 同时验证桌面端真实包装类（MessageDeviceSourceStore / ReactionEventStore / OverviewStatistics）在全局 Worker 崩溃后复用仍准确同步句柄计数
    const shared = getAuxSqliteWorkerClient();
    const deviceStore = new MessageDeviceSourceStore(join(dir, 'shared-device.sqlite'));
    const reactionStore = new ReactionEventStore(join(dir, 'shared-reaction.sqlite'));
    const overview = new OverviewStatistics(join(dir, 'shared-stats'));
    try {
      await Promise.all([
        deviceStore.recordBatch([
          {
            kind: 'group',
            conv: '88002',
            msgSeq: '1',
            fromAppId: 1001,
            fromInstId: 537410832,
            capturedAt: Date.now(),
          },
        ]),
        reactionStore.record({
          groupCode: '88002',
          targetSeq: '1',
          emojiCode: '66',
          operatorUid: 'u_crash',
          added: true,
          eventTime: 1760000010,
        }),
        overview.ready(),
      ]);
      const sharedWorker = (
        shared as unknown as { worker: { terminate(): Promise<number> } | null }
      ).worker;
      expect(sharedWorker).not.toBeNull();
      await sharedWorker!.terminate();
      expect(shared.openHandleCount()).toBe(0);

      const [found, reactions, snap] = await Promise.all([
        deviceStore.lookupBatch('group', '88002', ['1']),
        reactionStore.listInRange('88002', 1760000000, 1760000100),
        overview.snapshot('acc-crash'),
      ]);
      expect(found.size).toBe(1);
      expect(reactions).toHaveLength(1);
      expect(snap.runtime.totalSeconds).toBeGreaterThanOrEqual(0);
      expect(shared.openHandleCount()).toBeGreaterThanOrEqual(3);
    } finally {
      await Promise.all([deviceStore.dispose(), reactionStore.dispose(), overview.close()]);
    }
    expect(shared.openHandleCount()).toBe(0);
  });

  it('独立 sqlite:reclaimDiskSpace 在 Worker 线程中回收死页并转发优化事件', async () => {
    ensureDesktopAuxSqliteWorkerRegistered();
    const dir = makeTempDir('weq-aux-reclaim-');
    const dbPath = join(dir, 'reclaim.sqlite');
    const seed = new DatabaseSync(dbPath);
    seed.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, body TEXT);');
    const ins = seed.prepare('INSERT INTO t(body) VALUES (?)');
    const payload = 'x'.repeat(2048);
    seed.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < 60; i++) ins.run(payload);
    seed.exec('COMMIT');
    seed.exec('DELETE FROM t WHERE id > 5;');
    seed.close();

    const events: StorageOptimizationEvent[] = [];
    await getAuxSqliteWorkerClient().call(
      'sqlite:reclaimDiskSpace',
      { dbPath, forceReclaim: true, emitStandalone: true },
      { onEvent: (ev) => events.push(ev) },
    );
    expect(events.map((e) => e.type)).toEqual(['start', 'complete']);

    const verify = new DatabaseSync(dbPath);
    expect(
      (verify.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
    ).toBe(2);
    verify.close();

    // 验证全局 shutdown 后可重新使用
    await shutdownAuxSqliteWorker();
    expect(getAuxSqliteWorkerClient().isRunning()).toBe(false);
    const afterShutdown = await getAuxSqliteWorkerClient().call<{ ok: boolean }>('aux:ping');
    expect(afterShutdown.ok).toBe(true);
  });

  it('打包配置均注册 auxSqliteWorker.mjs，且工作线程不引入 nt_helper 或 electron', () => {
    const repoRoot = resolve(import.meta.dirname, '../../..');
    const viteCfg = readFileSync(join(repoRoot, 'apps/desktop/electron.vite.config.ts'), 'utf8');
    const builderCfg = readFileSync(join(repoRoot, 'apps/desktop/electron-builder.yml'), 'utf8');
    const webBuild = readFileSync(join(repoRoot, 'apps/web/scripts/build-server.mjs'), 'utf8');
    const webPack = readFileSync(join(repoRoot, 'apps/web/scripts/pack-release.mjs'), 'utf8');
    const workerSrc = readFileSync(
      join(repoRoot, 'apps/desktop/src/main/aux_sqlite_worker.ts'),
      'utf8',
    );

    expect(viteCfg).toContain('auxSqliteWorker:');
    expect(viteCfg).toContain("chunk.name === 'auxSqliteWorker'");
    expect(builderCfg).toContain('from: out/main/auxSqliteWorker.mjs');
    expect(webBuild).toContain('auxSqliteWorker:');
    expect(webPack).toContain("'auxSqliteWorker.mjs'");
    expect(workerSrc).not.toMatch(/nt_helper|@weq\/native|from\s+['"]electron['"]/);
  });

  it('5 个轻量同步 DatabaseSync 存储已加固短 busy_timeout 且无主线程 VACUUM/wal_checkpoint(TRUNCATE)', () => {
    const repoRoot = resolve(import.meta.dirname, '../../..');
    const stores: Array<{ rel: string; maxBusyTimeoutMs: number }> = [
      { rel: 'packages/service/src/account/group_invitation_store.ts', maxBusyTimeoutMs: 250 },
      { rel: 'packages/service/src/account/agentlab_usage.ts', maxBusyTimeoutMs: 250 },
      { rel: 'apps/desktop/src/main/input_status.ts', maxBusyTimeoutMs: 250 },
      { rel: 'apps/desktop/src/main/task_archive.ts', maxBusyTimeoutMs: 250 },
      { rel: 'apps/desktop/src/main/announcement_receipts.ts', maxBusyTimeoutMs: 250 },
    ];
    for (const { rel, maxBusyTimeoutMs } of stores) {
      const src = readFileSync(join(repoRoot, rel), 'utf8');
      const match = /PRAGMA\s+busy_timeout\s*=\s*(\d+)/i.exec(src);
      expect(match, `${rel} 缺少 PRAGMA busy_timeout`).not.toBeNull();
      const timeout = Number(match![1]);
      expect(timeout, `${rel} busy_timeout=${timeout} 过大`).toBeGreaterThan(0);
      expect(timeout, `${rel} busy_timeout=${timeout} 过大`).toBeLessThanOrEqual(maxBusyTimeoutMs);
      expect(src, `${rel} 不应在主线程同步执行 VACUUM`).not.toMatch(/\bVACUUM\b/i);
      expect(src, `${rel} 不应在主线程同步执行 wal_checkpoint(TRUNCATE)`).not.toMatch(
        /wal_checkpoint\s*\(\s*TRUNCATE\s*\)/i,
      );
    }
  });
});
