// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundTaskRegistry } from '../src/shared/background_task';
import {
  guardStorageOptimizationQuit,
  STORAGE_OPTIMIZATION_DEFERRED_NOTE,
  STORAGE_OPTIMIZATION_RECLAIMING_LABEL,
  STORAGE_OPTIMIZATION_RUNNING_NOTE,
  STORAGE_OPTIMIZATION_TASK_NAME,
  StorageOptimizationTaskCoordinator,
} from '../src/main/storage_optimization_tasks';
import { archiveCompletedBackgroundTask, taskArchiveStore } from '../src/main/task_archive';
import { OverviewStatistics } from '../src/main/overview_statistics';
import { OverviewStatisticsEngine } from '../src/main/overview_statistics_engine';
import { ReactionEventStore } from '../src/main/reaction_events';
import { MessageDeviceSourceStore } from '../src/main/message_device_sources';
import { ContactHistoryService } from '@weq/service';

const requireHere = createRequire(import.meta.url);
const { DatabaseSync } = requireHere('node:sqlite') as typeof import('node:sqlite');

const roots: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function connectionSyncMode(store: { syncMode(): Promise<number | null> }): Promise<number> {
  const mode = await store.syncMode();
  if (mode === null) throw new Error('expected active sqlite connection');
  return mode;
}

function seedLegacyV1ContactHistory(root: string): string {
  mkdirSync(root, { recursive: true });
  const dbPath = join(root, 'history.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE content(hash TEXT PRIMARY KEY, codec INTEGER NOT NULL, data BLOB NOT NULL);
    CREATE TABLE aliases(alias TEXT PRIMARY KEY, entity TEXT NOT NULL);
    CREATE TABLE versions(
      id INTEGER PRIMARY KEY,
      entity TEXT NOT NULL,
      category TEXT NOT NULL,
      source TEXT NOT NULL,
      scope TEXT NOT NULL,
      completeness TEXT NOT NULL,
      hash TEXT NOT NULL,
      first_at REAL NOT NULL,
      last_at REAL NOT NULL,
      effective_hash TEXT
    );
    CREATE TABLE projections(key TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE migrations(path TEXT PRIMARY KEY, hash TEXT NOT NULL);
  `);
  const putContent = db.prepare('INSERT OR IGNORE INTO content(hash, codec, data) VALUES(?, 0, ?)');
  const putVersion = db.prepare(
    'INSERT INTO versions(id, entity, category, source, scope, completeness, hash, first_at, last_at, effective_hash) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  db.exec('BEGIN IMMEDIATE');
  for (let i = 1; i <= 260; i++) {
    const payload = JSON.stringify({
      v: {
        nick: `老朋友_${i}`,
        signature: '这是一段用于测试 V1 迁移压缩体积的历史签名内容'.repeat(8),
        level: i,
      },
    });
    const hash = createHash('sha256').update(payload).digest('hex');
    putContent.run(hash, Buffer.from(payload, 'utf8'));
    putVersion.run(
      i,
      `friend:u_friend_${i % 20}`,
      'profile',
      'local',
      '',
      'complete',
      hash,
      1_700_000_000_000 + i * 1000,
      1_700_000_000_000 + i * 1000,
      null,
    );
  }
  db.exec('COMMIT');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  return dbPath;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('StorageOptimizationTaskCoordinator 与统一后台任务列表集成', () => {
  it('未触发迁移或已迁移库零噪声：仅注册 observer 不产生任何后台任务', () => {
    const registry = new BackgroundTaskRegistry();
    const coordinator = new StorageOptimizationTaskCoordinator({ registry });
    const scope = { uin: '10001', configId: 'cfg-1' };

    coordinator.observer({ label: '表态事件', scope });
    coordinator.observer({ label: '消息设备来源', scope });
    coordinator.observer({ label: '总览统计' });

    expect(registry.snapshot()).toHaveLength(0);
    expect(coordinator.hasActiveOperations()).toBe(false);
  });

  it('同账号多库并发与顺序合并为单条 database 任务并维护真实进度、VACUUM 不确定态与历史归档', () => {
    let clock = 1_700_000_000_000;
    const registry = new BackgroundTaskRegistry();
    const archiveRoot = tempDir('weq-task-archive-');
    const archivedIds: string[] = [];
    const coordinator = new StorageOptimizationTaskCoordinator({
      registry,
      now: () => clock,
      archiveTask: (root, id) => {
        archivedIds.push(`${root ?? ''}:${id}`);
        if (!root) return;
        const task = registry.snapshot().find((entry) => entry.id === id);
        if (task) archiveCompletedBackgroundTask(root, task);
      },
    });
    const scope = { uin: '10001', configId: 'cfg-account-a' };

    const reactionObs = coordinator.observer({ label: '表态事件', scope, archiveRoot });
    const deviceObs = coordinator.observer({ label: '消息设备来源', scope, archiveRoot });
    const roamObs = coordinator.observer({ label: '漫游消息缓存', scope, archiveRoot });
    const globalObs = coordinator.observer({ label: '性能监控历史', archiveRoot });

    // 1) 并发启动 2 个同账号库
    reactionObs({
      type: 'start',
      beforeBytes: 10 * 1024 * 1024,
      totalUnits: 4,
      stage: 'migrating',
    });
    deviceObs({ type: 'start', beforeBytes: 20 * 1024 * 1024, totalUnits: 2, stage: 'migrating' });
    expect(registry.snapshot()).toHaveLength(1);

    let task = registry.snapshot()[0]!;
    expect(task.kind).toBe('database');
    expect(task.name).toBe(STORAGE_OPTIMIZATION_TASK_NAME);
    expect(task.scope).toEqual(scope);
    expect(task.note).toBe(STORAGE_OPTIMIZATION_RUNNING_NOTE);
    expect(task.progress).toBe(0);
    expect(task.subtasks).toEqual([
      { label: '表态事件', done: 0, total: 4, failed: 0 },
      { label: '消息设备来源', done: 0, total: 2, failed: 0 },
    ]);

    // 2) 真实批次推进（表态 2/4 = 0.5，设备 1/2 = 0.5 => 50%）
    reactionObs({ type: 'progress', doneUnits: 2, totalUnits: 4, stage: 'migrating' });
    deviceObs({ type: 'progress', doneUnits: 1, totalUnits: 2, stage: 'migrating' });
    task = registry.snapshot()[0]!;
    expect(task.progress).toBe(50);
    expect(task.subtasks).toEqual([
      { label: '表态事件', done: 2, total: 4, failed: 0 },
      { label: '消息设备来源', done: 1, total: 2, failed: 0 },
    ]);

    // 3) 进入 VACUUM / incremental_vacuum 不确定阶段：不虚构百分比，仅展示清晰阶段文案
    reactionObs({ type: 'progress', stage: 'reclaiming' });
    task = registry.snapshot()[0]!;
    expect(task.progress).toBeUndefined();
    expect(task.statusLabel).toBe(STORAGE_OPTIMIZATION_RECLAIMING_LABEL);
    expect(task.note).toBe(STORAGE_OPTIMIZATION_RUNNING_NOTE);

    // 4) 两个库陆续完成，展示总计与逐库体积明细并归档
    reactionObs({
      type: 'complete',
      beforeBytes: 10 * 1024 * 1024,
      afterBytes: 2 * 1024 * 1024,
      reclaimedBytes: 8 * 1024 * 1024,
    });
    expect(registry.snapshot()[0]!.status).toBe('running');
    expect(coordinator.hasActiveOperations()).toBe(true);

    deviceObs({
      type: 'complete',
      beforeBytes: 20 * 1024 * 1024,
      afterBytes: 5 * 1024 * 1024,
      reclaimedBytes: 15 * 1024 * 1024,
    });
    task = registry.snapshot()[0]!;
    expect(task.status).toBe('completed');
    expect(task.progress).toBe(100);
    expect(task.details?.join('\n')).toContain('总计：30.0 MiB → 7.00 MiB，共释放 23.0 MiB');
    expect(task.details?.join('\n')).toContain('表态事件：10.0 MiB → 2.00 MiB（释放 8.00 MiB）');
    expect(task.details?.join('\n')).toContain(
      '消息设备来源：20.0 MiB → 5.00 MiB（释放 15.0 MiB）',
    );
    expect(archivedIds).toHaveLength(1);
    expect(
      taskArchiveStore(archiveRoot, scope.configId).get(`background:host:${task.id}`),
    ).toBeDefined();

    // 5) 合并窗口内顺序启动第 3 个同账号库：复用同一任务并追加 subtask
    clock += 1000;
    roamObs({ type: 'start', beforeBytes: 4 * 1024 * 1024, stage: 'reclaiming' });
    expect(registry.snapshot()).toHaveLength(1);
    task = registry.snapshot()[0]!;
    expect(task.status).toBe('running');
    expect(task.progress).toBeUndefined();
    expect(task.statusLabel).toBe(STORAGE_OPTIMIZATION_RECLAIMING_LABEL);
    expect(task.subtasks?.map((s) => s.label)).toEqual([
      '表态事件',
      '消息设备来源',
      '漫游消息缓存',
    ]);
    roamObs({
      type: 'complete',
      beforeBytes: 4 * 1024 * 1024,
      afterBytes: 1 * 1024 * 1024,
      reclaimedBytes: 3 * 1024 * 1024,
    });
    task = registry.snapshot()[0]!;
    expect(task.status).toBe('completed');
    expect(task.details?.join('\n')).toContain(
      '漫游消息缓存：4.00 MiB → 1.00 MiB（释放 3.00 MiB）',
    );

    // 6) 全局作用域库（性能监控历史）独立成任务，不与账号任务混淆
    globalObs({ type: 'start', beforeBytes: 6 * 1024 * 1024, totalUnits: 3, stage: 'migrating' });
    expect(registry.snapshot()).toHaveLength(2);
    const globalTask = registry.snapshot()[1]!;
    expect(globalTask.scope).toBeUndefined();
    expect(globalTask.subtasks).toEqual([{ label: '性能监控历史', done: 0, total: 3, failed: 0 }]);
    globalObs({
      type: 'complete',
      beforeBytes: 6 * 1024 * 1024,
      afterBytes: 2 * 1024 * 1024,
      reclaimedBytes: 4 * 1024 * 1024,
    });
    expect(registry.snapshot()[1]!.status).toBe('completed');
    expect(taskArchiveStore(archiveRoot).get(`background:host:${globalTask.id}`)).toBeDefined();
  });

  it('低磁盘或锁竞争暂缓时给出非恐慌提示与具体原因，后续重试可恢复完成', () => {
    const registry = new BackgroundTaskRegistry();
    const coordinator = new StorageOptimizationTaskCoordinator({ registry });
    const scope = { uin: '10002', configId: 'cfg-b' };
    const obs = coordinator.observer({ label: '联系人资料历史', scope });

    obs({
      type: 'deferred',
      reason: '可用磁盘空间不足（需要至少 10 MiB，当前剩余 2 MiB）',
      beforeBytes: 12 * 1024 * 1024,
    });

    let task = registry.snapshot()[0]!;
    expect(task.status).toBe('paused');
    expect(task.statusLabel).toBe('已暂缓');
    expect(task.note).toBe(STORAGE_OPTIMIZATION_DEFERRED_NOTE);
    expect(task.subtasks).toEqual([{ label: '联系人资料历史', done: 0, total: 1, failed: 0 }]);
    expect(task.details?.join('\n')).toContain('可用磁盘空间不足');
    expect(coordinator.hasActiveOperations()).toBe(false);

    // 重试并完成
    obs({ type: 'start', beforeBytes: 12 * 1024 * 1024, totalUnits: 2, stage: 'migrating' });
    expect(registry.snapshot()).toHaveLength(1);
    expect(registry.snapshot()[0]!.status).toBe('running');
    obs({
      type: 'complete',
      beforeBytes: 12 * 1024 * 1024,
      afterBytes: 3 * 1024 * 1024,
      reclaimedBytes: 9 * 1024 * 1024,
    });
    task = registry.snapshot()[0]!;
    expect(task.status).toBe('completed');
    expect(task.progress).toBe(100);
    expect(task.details?.join('\n')).toContain('释放 9.00 MiB');
  });

  it('waitForSafeQuit 与 before-quit 守卫：空闲立即放行、在途等待结束、超时不卡死', async () => {
    const registry = new BackgroundTaskRegistry();
    const coordinator = new StorageOptimizationTaskCoordinator({ registry });
    const obs = coordinator.observer({
      label: '联系人资料历史',
      scope: { uin: '10003', configId: 'cfg-c' },
    });

    // 空闲立即返回
    await expect(coordinator.waitForSafeQuit(500)).resolves.toEqual({
      drained: true,
      remaining: 0,
    });

    // 在途操作：未超时前完成立即唤醒
    obs({ type: 'start', stage: 'swapping' });
    expect(coordinator.hasActiveOperations()).toBe(true);
    const waitPromise = coordinator.waitForSafeQuit(2000);
    setTimeout(() => {
      obs({ type: 'complete', beforeBytes: 1024, afterBytes: 512, reclaimedBytes: 512 });
    }, 30);
    await expect(waitPromise).resolves.toEqual({ drained: true, remaining: 0 });

    // 超时场景：有界退出，永不卡死
    obs({ type: 'start', stage: 'swapping' });
    const timedOut = await coordinator.waitForSafeQuit(40);
    expect(timedOut).toEqual({ drained: false, remaining: 1 });

    // before-quit 守卫集成：拦截一次，等安全窗口结束后重新触发 app.quit()
    const listeners: Array<
      (event: { defaultPrevented?: boolean; preventDefault(): void }) => void
    > = [];
    const fakeApp = {
      on: (
        _event: 'before-quit',
        listener: (e: { defaultPrevented?: boolean; preventDefault(): void }) => void,
      ) => {
        listeners.push(listener);
      },
      quit: vi.fn(),
    };
    guardStorageOptimizationQuit(fakeApp, coordinator, 500);

    let prevented = false;
    listeners[0]!({
      get defaultPrevented() {
        return prevented;
      },
      preventDefault() {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    expect(fakeApp.quit).not.toHaveBeenCalled();

    obs({ type: 'complete', beforeBytes: 1024, afterBytes: 512, reclaimedBytes: 512 });
    await vi.waitFor(() => expect(fakeApp.quit).toHaveBeenCalledTimes(1));

    // 二次 before-quit 不再重复拦截
    let preventedSecond = false;
    listeners[0]!({
      get defaultPrevented() {
        return preventedSecond;
      },
      preventDefault() {
        preventedSecond = true;
      },
    });
    expect(preventedSecond).toBe(false);
  });

  it('真实桌面端库（总览统计 / 表态事件 / 设备来源）：新库与已迁库零任务，旧库迁移上报任务并恢复 synchronous=NORMAL', async () => {
    const dir = tempDir('weq-desktop-real-opt-');
    const registry = new BackgroundTaskRegistry();
    const coordinator = new StorageOptimizationTaskCoordinator({ registry });
    const scope = { uin: '20001', configId: 'cfg-real' };

    // 1) 全新空库：零任务
    const freshOverview = new OverviewStatistics(join(dir, 'fresh-stats'), undefined, {
      onStorageOptimization: coordinator.observer({ label: '总览统计' }),
    });
    cleanups.push(() => freshOverview.close());
    await freshOverview.snapshot('acc-fresh');

    const freshReaction = new ReactionEventStore(join(dir, 'fresh-reaction.sqlite'), {
      onStorageOptimization: coordinator.observer({ label: '表态事件', scope }),
    });
    cleanups.push(() => freshReaction.dispose());
    await freshReaction.record({
      groupCode: '12345',
      targetSeq: '1',
      emojiCode: '66',
      operatorUid: 'u_a',
      added: true,
      eventTime: Math.floor(Date.now() / 1000),
    });

    const freshDevice = new MessageDeviceSourceStore(join(dir, 'fresh-device.sqlite'), {
      onStorageOptimization: coordinator.observer({ label: '消息设备来源', scope }),
    });
    cleanups.push(() => freshDevice.dispose());
    await freshDevice.recordBatch([
      {
        kind: 'group',
        conv: '12345',
        msgSeq: '10',
        fromAppId: 537100000,
        capturedAt: Date.now(),
      },
    ]);
    expect(registry.snapshot()).toHaveLength(0);

    // 2) 构造旧版表态事件库 + 旧版设备来源库 -> 迁移后合并为 1 条任务并恢复 synchronous=NORMAL(1)
    const legacyReactionPath = join(dir, 'legacy-reaction.sqlite');
    {
      const legacy = new DatabaseSync(legacyReactionPath);
      legacy.exec(`
        CREATE TABLE reaction_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          group_code TEXT NOT NULL,
          target_seq INTEGER NOT NULL,
          emoji_code TEXT NOT NULL,
          operator_uid TEXT NOT NULL,
          added INTEGER NOT NULL,
          event_time INTEGER NOT NULL,
          target_sender_uid TEXT NOT NULL DEFAULT '',
          target_sender_uin TEXT NOT NULL DEFAULT '',
          target_is_self INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO reaction_events (group_code, target_seq, emoji_code, operator_uid, added, event_time)
        VALUES ('99001', 100, '66', 'u_op', 1, 1700000000);
      `);
      legacy.close();
    }

    const legacyDevicePath = join(dir, 'legacy-device.sqlite');
    {
      const legacy = new DatabaseSync(legacyDevicePath);
      legacy.exec(`
        CREATE TABLE message_device_sources (
          kind TEXT NOT NULL,
          conv TEXT NOT NULL,
          msg_seq TEXT NOT NULL,
          msg_random TEXT,
          from_app_id INTEGER,
          from_inst_id INTEGER,
          live_cluster TEXT,
          elem_tags TEXT,
          client_seq INTEGER,
          is_self INTEGER NOT NULL DEFAULT 0,
          sent_from_weq INTEGER NOT NULL DEFAULT 0,
          host_platform TEXT,
          send_origin TEXT,
          captured_at INTEGER NOT NULL,
          sender_uid TEXT,
          PRIMARY KEY (kind, conv, msg_seq)
        );
        INSERT INTO message_device_sources (kind, conv, msg_seq, from_app_id, captured_at)
        VALUES ('group', '99001', '100', 537100000, 1700000000000);
      `);
      legacy.close();
    }

    const migratedReaction = new ReactionEventStore(legacyReactionPath, {
      onStorageOptimization: coordinator.observer({ label: '表态事件', scope }),
    });
    cleanups.push(() => migratedReaction.dispose());
    expect(await migratedReaction.listInRange('99001', 0, 2_000_000_000)).toHaveLength(1);

    const migratedDevice = new MessageDeviceSourceStore(legacyDevicePath, {
      onStorageOptimization: coordinator.observer({ label: '消息设备来源', scope }),
    });
    cleanups.push(() => migratedDevice.dispose());
    expect((await migratedDevice.lookupBatch('group', '99001', ['100'])).size).toBe(1);

    expect(registry.snapshot()).toHaveLength(1);
    const mergedTask = registry.snapshot()[0]!;
    expect(mergedTask.status).toBe('completed');
    expect(mergedTask.subtasks?.map((s) => s.label)).toEqual(['表态事件', '消息设备来源']);
    expect(await connectionSyncMode(migratedReaction)).toBe(1);
    expect(await connectionSyncMode(migratedDevice)).toBe(1);

    // 3) 再次打开已迁移库：零新增任务
    await migratedReaction.dispose();
    await migratedDevice.dispose();
    const freshRegistry = new BackgroundTaskRegistry();
    const freshCoord = new StorageOptimizationTaskCoordinator({ registry: freshRegistry });
    const reopenedReaction = new ReactionEventStore(legacyReactionPath, {
      onStorageOptimization: freshCoord.observer({ label: '表态事件', scope }),
    });
    cleanups.push(() => reopenedReaction.dispose());
    await reopenedReaction.listInRange('99001', 0, 2_000_000_000);
    const reopenedDevice = new MessageDeviceSourceStore(legacyDevicePath, {
      onStorageOptimization: freshCoord.observer({ label: '消息设备来源', scope }),
    });
    cleanups.push(() => reopenedDevice.dispose());
    await reopenedDevice.lookupBatch('group', '99001', ['100']);
    expect(freshRegistry.snapshot()).toHaveLength(0);
  });

  it('ContactHistoryService：自动 V1→V2 迁移、手动 reclaimSpace 与低磁盘暂缓均准确接入后台任务', async () => {
    const dir = tempDir('weq-contact-history-task-');
    const v1Dir = join(dir, 'v1');
    const archiveRoot = join(dir, 'archive');
    const registry = new BackgroundTaskRegistry();
    const coordinator = new StorageOptimizationTaskCoordinator({
      registry,
      archiveTask: (root, id) => {
        if (!root) return;
        const task = registry.snapshot().find((entry) => entry.id === id);
        if (task) archiveCompletedBackgroundTask(root, task);
      },
    });
    const scope = { uin: '30001', configId: 'cfg-ch' };
    const autoObs = coordinator.observer({ label: '联系人资料历史', scope, archiveRoot });
    const manualObs = coordinator.observer({
      label: '联系人资料历史',
      scope,
      archiveRoot,
      forceSeparateWhenIdle: true,
    });

    // 1) 构造 V1 历史库并自动升级
    const v1DbPath = seedLegacyV1ContactHistory(v1Dir);
    expect(statSync(v1DbPath).size).toBeGreaterThan(0);

    const history = new ContactHistoryService(v1Dir, {
      minFreeBytesForCompaction: 0,
      onStorageOptimization: ({ source, event }) => {
        if (source === 'reclaim') manualObs(event);
        else autoObs(event);
      },
    });
    cleanups.push(() => history.dispose());
    await history.migration;
    const statusAfterV1 = await history.status();
    expect(statusAfterV1.schemaVersion).toBe(2);

    expect(registry.snapshot()).toHaveLength(1);
    const v1Task = registry.snapshot()[0]!;
    expect(v1Task.kind).toBe('database');
    expect(v1Task.status).toBe('completed');
    expect(v1Task.subtasks?.[0]?.label).toBe('联系人资料历史');
    expect(v1Task.details?.join('\n')).toContain('释放');

    // 2) 手动触发 reclaimSpace('compact')：产生独立任务并完成归档
    const reclaimResult = await history.reclaimSpace('compact', { minFreeBytes: 0 });
    expect(reclaimResult.versions).toBe(260);
    expect(registry.snapshot()).toHaveLength(2);
    const manualTask = registry.snapshot()[1]!;
    expect(manualTask.status).toBe('completed');
    expect(manualTask.subtasks?.[0]?.label).toBe('联系人资料历史');

    // 3) 手动 reclaimSpace 遇低磁盘：进入 paused 非恐慌暂缓态并保留具体原因
    await expect(
      history.reclaimSpace('compact', { minFreeBytes: Number.MAX_SAFE_INTEGER }),
    ).rejects.toThrow(/可用磁盘空间不足/);
    expect(registry.snapshot()).toHaveLength(3);
    const deferredTask = registry.snapshot()[2]!;
    expect(deferredTask.status).toBe('paused');
    expect(deferredTask.statusLabel).toBe('已暂缓');
    expect(deferredTask.note).toBe(STORAGE_OPTIMIZATION_DEFERRED_NOTE);
    expect(deferredTask.details?.join('\n')).toContain('可用磁盘空间不足');

    await history.dispose();

    // 4) 再次打开已升级 V2 库：零新任务
    const cleanRegistry = new BackgroundTaskRegistry();
    const cleanCoordinator = new StorageOptimizationTaskCoordinator({ registry: cleanRegistry });
    const cleanObs = cleanCoordinator.observer({ label: '联系人资料历史', scope });
    const reopened = new ContactHistoryService(v1Dir, {
      onStorageOptimization: ({ event }) => cleanObs(event),
    });
    cleanups.push(() => reopened.dispose());
    await reopened.migration;
    expect((await reopened.status()).schemaVersion).toBe(2);
    expect(cleanRegistry.snapshot()).toHaveLength(0);
  });

  it('重复锁竞争暂缓与独立 VACUUM 不可恢复异常：不泄漏 activeOps，不卡死在 running', async () => {
    const dir = tempDir('weq-repeat-defer-');
    const statsDir = join(dir, 'stats');
    mkdirSync(statsDir, { recursive: true });
    const overviewPath = join(statsDir, 'overview.sqlite');

    // 1) 构造旧版 overview.sqlite 并加外部写锁
    {
      const legacy = new DatabaseSync(overviewPath);
      legacy.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE runtime (
          id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL,
          elapsed_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE message_totals (
          source TEXT PRIMARY KEY, started_at INTEGER NOT NULL,
          received INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0,
          last_received INTEGER
        ) WITHOUT ROWID;
        CREATE TABLE message_observations (
          source TEXT NOT NULL, direction TEXT NOT NULL, identity BLOB NOT NULL,
          observed_at INTEGER NOT NULL,
          PRIMARY KEY (source, direction, identity)
        ) WITHOUT ROWID;
        INSERT INTO runtime VALUES (1, 1700000000000, 1000);
        INSERT INTO message_observations VALUES ('acc-1', 'received', X'0102030405060708090a0b0c0d0e0f10', 1700000000000);
      `);
      legacy.close();
    }

    const blocker = new DatabaseSync(overviewPath);
    blocker.exec('BEGIN IMMEDIATE');
    cleanups.push(() => {
      try {
        blocker.exec('ROLLBACK');
      } catch {
        // ignore
      }
      try {
        blocker.close();
      } catch {
        // ignore
      }
    });

    const registry = new BackgroundTaskRegistry();
    const coordinator = new StorageOptimizationTaskCoordinator({ registry });
    const stats = new OverviewStatistics(statsDir, undefined, {
      onStorageOptimization: coordinator.observer({ label: '总览统计' }),
    });
    cleanups.push(() => stats.close());
    await stats.ready();

    // 首次启动遇锁：进入 paused，activeOps 归零
    expect(registry.snapshot()).toHaveLength(1);
    expect(registry.snapshot()[0]!.status).toBe('paused');
    expect(coordinator.hasActiveOperations()).toBe(false);

    // 持锁期间反复重试：绝不卡在 running，也绝不泄漏 activeOps
    for (let i = 0; i < 2; i++) {
      await expect(stats.resumeMaintenance()).rejects.toThrow();
      expect(registry.snapshot()[0]!.status).toBe('paused');
      expect(coordinator.hasActiveOperations()).toBe(false);
    }

    // 释放锁后重试：恢复并顺利完成
    blocker.exec('ROLLBACK');
    blocker.close();
    await stats.resumeMaintenance();
    expect(registry.snapshot()).toHaveLength(1);
    expect(registry.snapshot()[0]!.status).toBe('completed');
    expect(coordinator.hasActiveOperations()).toBe(false);

    // 2) 独立 VACUUM 抛出非暂缓异常（如 EIO）：必须配对发出 failed 并释放 activeOps
    const vacRegistry = new BackgroundTaskRegistry();
    const vacCoord = new StorageOptimizationTaskCoordinator({ registry: vacRegistry });
    const vacStatsDir = join(dir, 'vac-fail');
    mkdirSync(vacStatsDir, { recursive: true });
    const vacEngine = new OverviewStatisticsEngine(vacStatsDir);
    const fakeDb = {
      prepare: () => ({ get: () => ({ auto_vacuum: 0 }) }),
      exec: (sql: string) => {
        if (sql.includes('VACUUM')) {
          throw Object.assign(new Error('disk I/O error'), { code: 'EIO' });
        }
      },
    };
    vacEngine.ensureIncrementalVacuum(
      fakeDb as unknown as InstanceType<typeof DatabaseSync>,
      false,
      true,
      vacCoord.observer({ label: '总览统计' }),
    );
    expect(vacRegistry.snapshot()).toHaveLength(1);
    expect(vacRegistry.snapshot()[0]!.status).toBe('failed');
    expect(vacRegistry.snapshot()[0]!.details?.join('\n')).toContain('disk I/O error');
    expect(vacCoord.hasActiveOperations()).toBe(false);
  }, 30_000);
});
