import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { backgroundTasks, runBackgroundTask } from '../src/main/background_tasks';
import { updateFavoriteImportTask } from '../src/main/favorite_import_task';
import { backgroundTasksRouter } from '../src/main/ipc/routers/background_tasks';
import { taskArchiveRouter } from '../src/main/ipc/routers/task_archive';
import { backgroundResult } from '../src/shared/task_archive';
import type { FavoriteEmojiImportPreview } from '@weq/service';

const fixture = vi.hoisted(() => ({ root: '', scope: { uin: 'synthetic', configId: 'live' } }));
vi.mock('../src/main/context/app_context', () => ({
  accountEventBus: new EventEmitter(),
  accountRuntimeCacheRoot: () => undefined,
  getAppContext: () => ({
    account: { context: { uin: fixture.scope.uin } },
    services: { accountConfig: { getRecord: () => fixture.scope } },
  }),
  requirePlatform: () => ({ appDataRoot: () => fixture.root }),
}));
vi.mock(import('../src/main/ipc/routers/analysis_reports'), async (original) => ({
  ...(await original()),
  restoreAnalysisReportTasks: vi.fn(),
}));

afterEach(() => {
  if (fixture.root) {
    rmSync(fixture.root, { recursive: true, force: true });
    fixture.root = '';
  }
  for (const task of backgroundTasks.snapshot()) {
    backgroundTasks.finish(task.id, 'cancelled');
    backgroundTasks.remove(task.id);
  }
});

describe('真实后台状态接入', () => {
  it('返回业务失败不能因 Promise 正常返回而显示完成', async () => {
    await runBackgroundTask(
      { kind: 'database', name: '修复' },
      () => ({ ok: false, error: '空间不足' }),
      (result) => ({ status: result.ok ? 'completed' : 'failed', note: result.error }),
    );
    expect(backgroundTasks.snapshot()[0]).toMatchObject({ status: 'failed', note: '空间不足' });
  });

  it('收藏导入保留部分失败和未确认，不把已发送视为成功', () => {
    const id = backgroundTasks.start({ kind: 'favorite-import', name: '导入' });
    const view: FavoriteEmojiImportPreview = {
      token: 'synthetic',
      phase: 'running',
      expiresAt: 0,
      cancelling: false,
      error: null,
      items: [],
      result: {
        stopped: null,
        items: [
          {
            key: 'a',
            emojiId: null,
            state: 'confirmed',
            description: 'confirmed',
            order: 'confirmed',
            issue: null,
          },
          {
            key: 'b',
            emojiId: null,
            state: 'unconfirmed',
            description: 'not-run',
            order: 'not-run',
            issue: '读回失败',
          },
        ],
      },
    };
    updateFavoriteImportTask(id, view);
    expect(backgroundTasks.snapshot()[0]).toMatchObject({ status: 'running' });
    updateFavoriteImportTask(id, { ...view, phase: 'finished' });
    expect(backgroundTasks.snapshot()[0]).toMatchObject({
      status: 'paused',
      statusLabel: '部分结果待核对',
    });
    expect(backgroundTasks.snapshot()[0]?.details?.join('')).toContain('读回失败');
    const stopped = backgroundTasks.start({ kind: 'favorite-import', name: '停止导入' });
    updateFavoriteImportTask(stopped, { ...view, phase: 'finished', cancelling: true });
    expect(backgroundTasks.snapshot().at(-1)?.status).toBe('cancelled');
    const done = backgroundTasks.start({ kind: 'favorite-import', name: '完整导入' });
    updateFavoriteImportTask(done, {
      ...view,
      phase: 'finished',
      result: { stopped: null, items: view.result!.items.slice(0, 1) },
    });
    expect(backgroundTasks.snapshot().at(-1)?.status).toBe('completed');
  });

  it('任务 RPC 按账号配置筛选，清除核对回执版本，远端不能借桌面任务定位文件', async () => {
    const { scope } = fixture;
    fixture.root = mkdtempSync(join(tmpdir(), 'weq-background-archive-'));
    const id = backgroundTasks.start({ kind: 'database', name: '体检', scope });
    backgroundTasks.update(id, { details: ['合成失败明细'] });
    const open = vi.fn();
    backgroundTasks.setActions(id, [{ id: 'open', label: '定位报告', run: open }]);
    const authorize = vi.fn();
    const remote = backgroundTasksRouter.createCaller({ authorize });
    expect(await remote.list({ ...scope, configId: 'static' })).toEqual([]);
    expect((await remote.list(scope))[0]).not.toHaveProperty('details');
    expect(await remote.details({ id, scope, updatedAt: 0 })).toEqual(['合成失败明细']);
    await expect(
      remote.details({ id, scope: { ...scope, configId: 'static' }, updatedAt: 0 }),
    ).rejects.toThrow('失效');
    await expect(remote.act({ id, scope, action: 'open' })).rejects.toThrow('桌面端');
    expect(open).not.toHaveBeenCalled();
    expect(authorize).toHaveBeenCalled();
    const desktop = backgroundTasksRouter.createCaller({});
    await desktop.act({ id, scope, action: 'open' });
    expect(open).toHaveBeenCalledOnce();
    const archive = taskArchiveRouter.createCaller({});
    const binding = { expectedAccountUin: scope.uin, expectedAccountConfigId: scope.configId };
    const taskRef = () => ({
      id: `background:host:${id}`,
      result: backgroundResult(backgroundTasks.snapshot().find((task) => task.id === id)!),
    });
    const running = taskRef();
    expect(
      (await archive.change({ ...binding, action: 'archive', tasks: [running] })).changed,
    ).toBe(0);
    backgroundTasks.finish(id, 'completed');
    const completed = taskRef();
    expect(
      (await archive.change({ ...binding, action: 'archive', tasks: [completed] })).changed,
    ).toBe(1);
    expect(await archive.remove({ ...binding, task: running })).toBe(false);
    expect(await archive.remove({ ...binding, task: completed })).toBe(true);
    expect(backgroundTasks.snapshot()).toEqual([]);
  });

  it('后台任务变更订阅按账号过滤、忽略高频进度并合并同轮新建与动作', async () => {
    const { scope } = fixture;
    const caller = backgroundTasksRouter.createCaller({});
    const events: number[] = [];
    const stream = await caller.changes(scope);
    const subscription = stream.subscribe({ next: (revision) => events.push(revision) });
    const flush = () => new Promise<void>((resolve) => queueMicrotask(() => resolve()));
    try {
      // 其他账号或前台任务不触发当前账号通知。
      backgroundTasks.start({
        kind: 'contacts',
        name: '其他账号',
        scope: { ...scope, configId: 'other' },
      });
      const fg = backgroundTasks.start({
        kind: 'contacts',
        name: '前台任务',
        scope,
        foreground: true,
      });
      await flush();
      expect(events).toEqual([]);

      // 同一同步轮内创建任务并挂载操作只推送一次。
      const id = backgroundTasks.start({ kind: 'contacts', name: '更新好友/群信息缓存', scope });
      backgroundTasks.setActions(id, [{ id: 'pause', label: '暂停', run: () => {} }]);
      await flush();
      expect(events).toEqual([1]);

      // 高频进度与日志更新不触发额外推送，仍由活跃轮询跟进。
      backgroundTasks.update(id, { progress: 25, note: '已处理 10/40 项' });
      backgroundTasks.update(id, { progress: 50, note: '已处理 20/40 项' });
      await flush();
      expect(events).toEqual([1]);

      // 前台任务转后台、任务结束与移除均立即推送。
      backgroundTasks.setForeground(fg, false);
      await flush();
      expect(events).toEqual([1, 2]);

      backgroundTasks.finish(id, 'completed');
      await flush();
      expect(events).toEqual([1, 2, 3]);

      backgroundTasks.remove(id);
      await flush();
      expect(events).toEqual([1, 2, 3, 4]);
    } finally {
      subscription.unsubscribe();
    }
  });
});
