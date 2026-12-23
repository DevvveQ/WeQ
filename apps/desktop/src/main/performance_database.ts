import { databasePerformance } from '@weq/db';
import { getAppContext } from './context/app_context';

/** 完整采样保留脱敏统计与长任务来源，不带账号、SQL 或诊断调用栈。 */
export function performanceDatabaseDetails(): Record<string, unknown> {
  const { account: session, services } = getAppContext();
  if (!session) return { database: null };
  const data = databasePerformance(session.msgDbPath, { sampleSlowJobs: true });
  return {
    database: {
      queued: data.queued,
      inFlight: data.inFlight,
      oldestWaitMs: data.oldestWaitMs,
      ...(data.oldestQueued && { oldestQueued: data.oldestQueued }),
      ...(data.oldestRunning && { oldestRunning: data.oldestRunning }),
      configuredReadConcurrency: data.configuredReadConcurrency,
      peakQueued: data.peakQueued,
      failed: data.failed,
      cancelled: data.cancelled,
      timedOut: data.timedOut,
      budgetTimedOut: data.budgetTimedOut,
      failureKinds: data.failureKinds,
      recallTimeIndexed: services?.antiRecall.recallTimeIndexed,
      nativeQueueMs: data.nativeQueueMs,
      connectionWait: data.connectionWait,
      connectionOpen: data.connectionOpen,
      nativeExecutionMs: data.nativeExecutionMs,
      returnedRows: data.returnedRows,
      jsQueueWait: data.jsQueueWait,
      nativePromiseAwait: data.nativePromiseAwait,
    },
  };
}
