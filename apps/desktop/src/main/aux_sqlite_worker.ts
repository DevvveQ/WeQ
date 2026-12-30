import { resolve } from 'node:path';
import { startAuxSqliteWorker } from '@weq/db/aux-sqlite-worker';
import {
  MessageDeviceSourceEngine,
  type LiveDeviceSourceInput,
  type MessageDeviceSourceEngineOptions,
  type MessageDeviceSourceIdentity,
} from './message_device_sources_engine';
import {
  OverviewStatisticsEngine,
  type OverviewMessageObservation,
} from './overview_statistics_engine';
import {
  ReactionEventEngine,
  type ReactionEventEngineOptions,
  type ReactionEventInput,
} from './reaction_events_engine';

startAuxSqliteWorker((handlers, closers, openHandleCounters) => {
  const deviceStores = new Map<string, MessageDeviceSourceEngine>();
  const reactionStores = new Map<string, ReactionEventEngine>();
  const overviewStores = new Map<string, { engine: OverviewStatisticsEngine; refs: number }>();
  openHandleCounters.push(() => deviceStores.size + reactionStores.size + overviewStores.size);

  const deviceKey = (path: string) => resolve(path);
  const reactionKey = (path: string) => resolve(path);
  const overviewKey = (dir: string) => resolve(dir);

  const getDeviceStore = (path: string, options?: MessageDeviceSourceEngineOptions) => {
    const key = deviceKey(path);
    let store = deviceStores.get(key);
    if (!store) {
      store = new MessageDeviceSourceEngine(path, options);
      deviceStores.set(key, store);
    } else if (options) {
      store.updateOptions(options);
    }
    return store;
  };

  const getReactionStore = (path: string, options?: ReactionEventEngineOptions) => {
    const key = reactionKey(path);
    let store = reactionStores.get(key);
    if (!store) {
      store = new ReactionEventEngine(path, options);
      reactionStores.set(key, store);
    } else if (options) {
      store.updateOptions(options);
    }
    return store;
  };

  const getOverviewStore = (directory: string, incrementRef = false) => {
    const key = overviewKey(directory);
    let entry = overviewStores.get(key);
    if (!entry) {
      entry = { engine: new OverviewStatisticsEngine(directory), refs: 0 };
      overviewStores.set(key, entry);
    }
    if (incrementRef) entry.refs += 1;
    return entry;
  };

  closers.push(() => {
    for (const store of deviceStores.values()) {
      try {
        store.dispose();
      } catch {
        /* ignore */
      }
    }
    deviceStores.clear();

    for (const store of reactionStores.values()) {
      try {
        store.dispose();
      } catch {
        /* ignore */
      }
    }
    reactionStores.clear();

    for (const entry of overviewStores.values()) {
      try {
        entry.engine.close();
      } catch {
        /* ignore */
      }
    }
    overviewStores.clear();
  });

  // ---- MessageDeviceSourceStore ----

  handlers.set('deviceSources:recordBatch', (payload, emit) => {
    const { path, options, entries } = payload as {
      path: string;
      options?: MessageDeviceSourceEngineOptions;
      entries: LiveDeviceSourceInput[];
    };
    return getDeviceStore(path, options).recordBatch(entries, emit);
  });

  handlers.set('deviceSources:lookupBatchEntries', (payload, emit) => {
    const { path, options, kind, conv, seqs } = payload as {
      path: string;
      options?: MessageDeviceSourceEngineOptions;
      kind: 'group' | 'c2c';
      conv: string;
      seqs: string[];
    };
    return getDeviceStore(path, options).lookupBatchEntries(kind, conv, seqs, emit);
  });

  handlers.set('deviceSources:getForMessage', (payload, emit) => {
    const { path, options, kind, conv, msgSeq, identity } = payload as {
      path: string;
      options?: MessageDeviceSourceEngineOptions;
      kind: 'group' | 'c2c';
      conv: string;
      msgSeq: string;
      identity?: MessageDeviceSourceIdentity;
    };
    return getDeviceStore(path, options).getForMessage(kind, conv, msgSeq, identity, emit);
  });

  handlers.set('deviceSources:getCaptureCoverage', (payload, emit) => {
    const { path, options, targetTimeMs } = payload as {
      path: string;
      options?: MessageDeviceSourceEngineOptions;
      targetTimeMs?: number | null;
    };
    return getDeviceStore(path, options).getCaptureCoverage(targetTimeMs, emit);
  });

  handlers.set('deviceSources:recentGroupSources', (payload, emit) => {
    const { path, options, uid } = payload as {
      path: string;
      options?: MessageDeviceSourceEngineOptions;
      uid: string;
    };
    return getDeviceStore(path, options).recentGroupSources(uid, emit);
  });

  handlers.set('deviceSources:summarizeByWindow', (payload, emit) => {
    const { path, options, startSec, endSec } = payload as {
      path: string;
      options?: MessageDeviceSourceEngineOptions;
      startSec: number;
      endSec: number;
    };
    return getDeviceStore(path, options).summarizeByWindow(startSec, endSec, emit);
  });

  handlers.set('deviceSources:archiveCold', (payload, emit) => {
    const { path, options, nowMs, minRows } = payload as {
      path: string;
      options?: MessageDeviceSourceEngineOptions;
      nowMs?: number;
      minRows?: number;
    };
    return getDeviceStore(path, options).archiveCold(nowMs, minRows, emit);
  });

  handlers.set('deviceSources:syncMode', (payload) => {
    const { path } = payload as { path: string };
    return deviceStores.get(deviceKey(path))?.syncMode() ?? null;
  });

  handlers.set('deviceSources:dispose', (payload) => {
    const { path } = payload as { path: string };
    const key = deviceKey(path);
    const store = deviceStores.get(key);
    if (store) {
      deviceStores.delete(key);
      store.dispose();
    }
    return null;
  });

  // ---- ReactionEventStore ----

  handlers.set('reactionEvents:record', (payload, emit) => {
    const { path, options, input } = payload as {
      path: string;
      options?: ReactionEventEngineOptions;
      input: ReactionEventInput;
    };
    return getReactionStore(path, options).record(input, emit);
  });

  handlers.set('reactionEvents:listInRange', (payload, emit) => {
    const { path, options, groupCode, minTime, maxTime, onlySelf, limit } = payload as {
      path: string;
      options?: ReactionEventEngineOptions;
      groupCode: string;
      minTime: number;
      maxTime: number;
      onlySelf?: boolean;
      limit?: number;
    };
    return getReactionStore(path, options).listInRange(
      groupCode,
      minTime,
      maxTime,
      onlySelf,
      limit,
      emit,
    );
  });

  handlers.set('reactionEvents:latestAddedTimes', (payload, emit) => {
    const { path, options, groupCode, targetSeq, emojiCode } = payload as {
      path: string;
      options?: ReactionEventEngineOptions;
      groupCode: string;
      targetSeq: string;
      emojiCode: string;
    };
    return getReactionStore(path, options).latestAddedTimes(groupCode, targetSeq, emojiCode, emit);
  });

  handlers.set('reactionEvents:archiveCold', (payload, emit) => {
    const { path, options, nowSec, minRows } = payload as {
      path: string;
      options?: ReactionEventEngineOptions;
      nowSec?: number;
      minRows?: number;
    };
    return getReactionStore(path, options).archiveCold(nowSec, minRows, emit);
  });

  handlers.set('reactionEvents:syncMode', (payload) => {
    const { path } = payload as { path: string };
    return reactionStores.get(reactionKey(path))?.syncMode() ?? null;
  });

  handlers.set('reactionEvents:dispose', (payload) => {
    const { path } = payload as { path: string };
    const key = reactionKey(path);
    const store = reactionStores.get(key);
    if (store) {
      reactionStores.delete(key);
      store.dispose();
    }
    return null;
  });

  // ---- OverviewStatistics ----

  handlers.set('overviewStats:open', (payload, emit) => {
    const { directory, launchedAt, now, registerRef } = payload as {
      directory: string;
      launchedAt: number;
      now: number;
      registerRef?: boolean;
    };
    const entry = getOverviewStore(directory, Boolean(registerRef));
    entry.engine.open(launchedAt, now, emit);
    return null;
  });

  handlers.set('overviewStats:ensureSource', (payload, emit) => {
    const { directory, launchedAt, source, now } = payload as {
      directory: string;
      launchedAt: number;
      source: string;
      now: number;
    };
    getOverviewStore(directory).engine.ensureSource(launchedAt, source, now, emit);
    return null;
  });

  handlers.set('overviewStats:persistClock', (payload, emit) => {
    const { directory, launchedAt, now, wholeMs } = payload as {
      directory: string;
      launchedAt: number;
      now: number;
      wholeMs: number;
    };
    getOverviewStore(directory).engine.persistClock(launchedAt, now, wholeMs, emit);
    return null;
  });

  handlers.set('overviewStats:flush', (payload, emit) => {
    const { directory, launchedAt, now, observations } = payload as {
      directory: string;
      launchedAt: number;
      now: number;
      observations: OverviewMessageObservation[];
    };
    return getOverviewStore(directory).engine.flush(launchedAt, now, observations, emit);
  });

  handlers.set('overviewStats:snapshot', (payload, emit) => {
    const { directory, launchedAt, now, source, observations, wholeMs } = payload as {
      directory: string;
      launchedAt: number;
      now: number;
      source?: string;
      observations?: OverviewMessageObservation[];
      wholeMs?: number;
    };
    const { engine } = getOverviewStore(directory);
    if (wholeMs) engine.persistClock(launchedAt, now, wholeMs, emit);
    const changed = observations?.length ? engine.flush(launchedAt, now, observations, emit) : [];
    const result = engine.snapshot(launchedAt, now, source, emit);
    return { ...result, changed };
  });

  handlers.set('overviewStats:resumeMaintenance', (payload, emit) => {
    const { directory, launchedAt, now, maxMigrationBatches } = payload as {
      directory: string;
      launchedAt: number;
      now: number;
      maxMigrationBatches?: number;
    };
    getOverviewStore(directory).engine.resumeMaintenance(
      launchedAt,
      now,
      maxMigrationBatches ?? Number.POSITIVE_INFINITY,
      emit,
    );
    return null;
  });

  handlers.set('overviewStats:syncMode', (payload) => {
    const { directory } = payload as { directory: string };
    return overviewStores.get(overviewKey(directory))?.engine.syncMode() ?? null;
  });

  handlers.set('overviewStats:close', (payload, emit) => {
    const { directory, launchedAt, now, observations, wholeMs } = payload as {
      directory: string;
      launchedAt: number;
      now: number;
      observations?: OverviewMessageObservation[];
      wholeMs?: number;
    };
    const key = overviewKey(directory);
    const entry = overviewStores.get(key);
    if (!entry) return null;
    try {
      if (wholeMs) entry.engine.persistClock(launchedAt, now, wholeMs, emit);
      if (observations?.length) entry.engine.flush(launchedAt, now, observations, emit);
    } catch {
      /* 退出收尾忽略写入失败 */
    }
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs === 0) {
      overviewStores.delete(key);
      entry.engine.close();
    }
    return null;
  });
});
