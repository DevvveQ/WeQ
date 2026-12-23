import { observeSlowDatabaseOperations, SLOW_DATABASE_OPERATION_MS } from '@weq/db';
import { configureConsoleLogger, getLogger } from './logger';

let stopSlow: (() => void) | undefined;
export function configureDevelopmentLogging(development: boolean, processName: string): void {
  configureConsoleLogger({
    development,
    processName,
    detailEvents: new Set([
      'logger:init',
      'startup:native-ready',
      'desktop-main:tray-create',
      'desktop-main:create-window',
      'app-context:init-app-context',
      'app-context:open-account-start',
      'app-context:open-static-account-start',
      'app-context:apply-group-keyword',
      'account-monitor:monitor-start',
      'account-monitor:monitor-stop',
    ]),
    ...(processName === 'desktop-main' && process.env.WEQ_DEV_CONSOLE === '1'
      ? {
          startup: {
            startedAt:
              Number.isFinite(Number(process.env.WEQ_DEV_STARTED_AT)) &&
              Number(process.env.WEQ_DEV_STARTED_AT) > 0
                ? Number(process.env.WEQ_DEV_STARTED_AT)
                : Date.now(),
            restarting: process.env.WEQ_DEV_RESTART === '1',
            warning: process.env.WEQ_DEV_STARTUP_WARNING === '1',
          },
        }
      : {}),
    infoScopes: new Set([
      'startup',
      'logger',
      'desktop-main',
      'app-context',
      'account-monitor',
      'mcp-server',
      'web',
      'renderer',
    ]),
  });
  stopSlow?.();
  stopSlow = observeSlowDatabaseOperations((sample) => {
    const timing = sample.nativeTiming;
    const nativeTotalMs = timing
      ? timing.nativeQueueMs +
        timing.connectionWaitMs +
        timing.connectionOpenMs +
        timing.executionMs
      : undefined;
    const hostDelayMs =
      nativeTotalMs === undefined
        ? undefined
        : Math.max(0, sample.nativePromiseAwaitMs - nativeTotalMs);
    const slow = (nativeTotalMs ?? sample.nativePromiseAwaitMs) > SLOW_DATABASE_OPERATION_MS;
    const hostDelay = (hostDelayMs ?? 0) > SLOW_DATABASE_OPERATION_MS;
    if (!slow && !hostDelay && sample.outcome === 'ok') return;
    const event = slow
      ? 'database-slow'
      : sample.outcome === 'failed'
        ? 'database-failed'
        : sample.outcome === 'cancelled'
          ? 'database-cancelled'
          : 'database-host-delay';
    const message = slow
      ? nativeTotalMs === undefined
        ? '数据库等待超过阈值'
        : '数据库慢操作'
      : event === 'database-failed'
        ? '数据库操作失败'
        : event === 'database-cancelled'
          ? '数据库操作已取消'
          : '数据库原生已完成，主线程回调延迟';
    getLogger()[
      sample.outcome === 'cancelled' || event === 'database-host-delay' ? 'debug' : 'warn'
    ](message, {
      scope: 'database',
      event,
      caller: sample.caller,
      nativePromiseAwaitMs: sample.nativePromiseAwaitMs,
      ...(timing ? { nativeTiming: timing, nativeTotalMs, hostDelayMs } : {}),
      ...(sample.affectedQueryCount
        ? { affectedQueryCount: sample.affectedQueryCount, maxBlockedMs: sample.maxBlockedMs }
        : {}),
      jsQueueWaitMs: sample.jsQueueWaitMs,
      priority: sample.priority,
      outcome: sample.outcome,
      fingerprint: sample.fingerprint,
    });
  });
}
