import { Worker } from 'node:worker_threads';
import type {
  ClientClusterTally,
  GroupInteractionTally,
  RawC2cClientClusterRow,
  RawGroupClientClusterRow,
  RawInteractionRow,
  RawSentSpeechRow,
} from '@weq/db';
import {
  buildConversationGraph,
  type ConversationGraphResult,
  type ConversationMessage,
} from '../conversation_graph';
import { getJiebaDictDirs, segmentWords } from '../text_segment';
import type { MateOverlapInput } from './pages/mate/aggregate';
import type { MatePageData } from './pages/mate/types';
import type { SparkTallyInput, SparkTallySummary } from './pages/spark/aggregate';
import type { VoiceAggregateSummary } from './pages/voice/aggregate';
import type { WordTallyResult } from './worker_handler';

const IDLE_TERMINATE_MS = 30_000;
/** 主线程最多领先 Worker 2 个批次，兼顾 SQLite I/O 与解码流水线并行和内存上限。 */
const MAX_IN_FLIGHT_BATCHES = 2;
const WORD_BATCH_SIZE = 512;
const GRAPH_BATCH_SIZE = 2048;

export interface WordTallySessionOptions {
  limit: number;
  splitLimits?: { self: number; peer: number };
  lookupWords?: readonly string[];
  signal?: AbortSignal;
  worker?: AnnualReportWorkerClient;
}

export interface WordTallySession {
  add(text: string, side?: 'self' | 'peer'): Promise<void>;
  finish(): Promise<WordTallyResult>;
  abort(): void;
}

export interface ConversationGraphSessionOptions {
  windowSeconds: number;
  maxEdges: number;
  signal?: AbortSignal;
  worker?: AnnualReportWorkerClient;
}

export interface ConversationGraphSession {
  add(senderUid: string, sendTime: number): Promise<void>;
  finish(): Promise<ConversationGraphResult>;
  abort(): void;
}

function rankWordsLocal(
  counts: Map<string, number>,
  limit: number,
): Array<{ word: string; count: number }> {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([word, count]) => ({ word, count }));
}

export class AnnualReportWorkerClient {
  private worker: Worker | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private nextMsgId = 1;
  private nextJobId = 1;
  private disposed = false;
  private pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();

  constructor(private readonly workerPath: string | URL) {}

  private ensureWorker(): Worker {
    if (this.disposed) throw new Error('年度报告计算线程已关闭');
    this.clearIdleTimer();
    if (this.worker) return this.worker;
    const worker = new Worker(this.workerPath, { execArgv: [] });
    worker.unref();
    worker.on('message', (reply: { id: number; value?: unknown; error?: string }) => {
      const req = this.pending.get(reply.id);
      if (!req) return;
      this.pending.delete(reply.id);
      if (reply.error) req.reject(new Error(reply.error));
      else req.resolve(reply.value);
      this.scheduleIdle();
    });
    const failAll = (error: Error) => {
      if (this.worker === worker) this.worker = null;
      this.clearIdleTimer();
      for (const req of this.pending.values()) req.reject(error);
      this.pending.clear();
    };
    worker.on('error', failAll);
    worker.on('exit', (code) => {
      if (this.worker === worker) {
        failAll(new Error(`年度报告计算线程已退出：${code}`));
      }
    });
    this.worker = worker;
    return worker;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdle(): void {
    if (this.pending.size > 0 || !this.worker) return;
    this.worker.unref();
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0 && this.worker) {
        const target = this.worker;
        this.worker = null;
        void target.terminate();
      }
    }, IDLE_TERMINATE_MS);
    this.idleTimer.unref();
  }

  private call<T>(payload: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const worker = this.ensureWorker();
    const id = this.nextMsgId++;
    worker.ref();
    const pending = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ ...payload, id });
    });
    if (!signal) return pending;
    return new Promise<T>((resolve, reject) => {
      const finish = (run: () => void) => {
        signal.removeEventListener('abort', onAbort);
        run();
      };
      const onAbort = () => finish(() => reject(signal.reason));
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
    });
  }

  async runVoice(
    batches: AsyncIterable<RawSentSpeechRow[]>,
    signal?: AbortSignal,
  ): Promise<VoiceAggregateSummary> {
    const jobId = this.nextJobId++;
    signal?.throwIfAborted();
    await this.call({ kind: 'voice:start', jobId, jiebaDirs: getJiebaDictDirs() }, signal);
    const inFlight: Promise<unknown>[] = [];
    try {
      for await (const rows of batches) {
        signal?.throwIfAborted();
        const task = this.call({ kind: 'voice:batch', jobId, rows }, signal);
        task.catch(() => undefined);
        inFlight.push(task);
        if (inFlight.length >= MAX_IN_FLIGHT_BATCHES) {
          await inFlight.shift();
        }
      }
      await Promise.all(inFlight);
      signal?.throwIfAborted();
      return await this.call<VoiceAggregateSummary>({ kind: 'voice:finish', jobId }, signal);
    } catch (error) {
      await Promise.allSettled(inFlight);
      if (!this.disposed && this.worker) {
        void this.call({ kind: 'abort', jobId }).catch(() => undefined);
      }
      throw error;
    }
  }

  async runGroupTopics(
    batches: AsyncIterable<RawSentSpeechRow[]>,
    limit: number,
    signal?: AbortSignal,
  ): Promise<Array<{ word: string; count: number }>> {
    const jobId = this.nextJobId++;
    signal?.throwIfAborted();
    await this.call({ kind: 'topics:start', jobId, limit, jiebaDirs: getJiebaDictDirs() }, signal);
    const inFlight: Promise<unknown>[] = [];
    try {
      for await (const rows of batches) {
        signal?.throwIfAborted();
        const task = this.call({ kind: 'topics:batch', jobId, rows }, signal);
        task.catch(() => undefined);
        inFlight.push(task);
        if (inFlight.length >= MAX_IN_FLIGHT_BATCHES) {
          await inFlight.shift();
        }
      }
      await Promise.all(inFlight);
      signal?.throwIfAborted();
      return await this.call<Array<{ word: string; count: number }>>(
        { kind: 'topics:finish', jobId },
        signal,
      );
    } catch (error) {
      await Promise.allSettled(inFlight);
      if (!this.disposed && this.worker) {
        void this.call({ kind: 'abort', jobId }).catch(() => undefined);
      }
      throw error;
    }
  }

  async runInteractions(
    groups: AsyncIterable<{ groupCode: string; rows: RawInteractionRow[] }>,
    opts: { senderUid?: string; selfUin?: bigint },
    signal?: AbortSignal,
  ): Promise<GroupInteractionTally> {
    const jobId = this.nextJobId++;
    signal?.throwIfAborted();
    await this.call(
      {
        kind: 'interactions:start',
        jobId,
        senderUid: opts.senderUid,
        selfUin: opts.selfUin,
      },
      signal,
    );
    const inFlight: Promise<unknown>[] = [];
    try {
      for await (const { groupCode, rows } of groups) {
        signal?.throwIfAborted();
        const task = this.call({ kind: 'interactions:group', jobId, groupCode, rows }, signal);
        task.catch(() => undefined);
        inFlight.push(task);
        if (inFlight.length >= MAX_IN_FLIGHT_BATCHES) {
          await inFlight.shift();
        }
      }
      await Promise.all(inFlight);
      signal?.throwIfAborted();
      return await this.call<GroupInteractionTally>({ kind: 'interactions:finish', jobId }, signal);
    } catch (error) {
      await Promise.allSettled(inFlight);
      if (!this.disposed && this.worker) {
        void this.call({ kind: 'abort', jobId }).catch(() => undefined);
      }
      throw error;
    }
  }

  async runMateOverlap(input: MateOverlapInput, signal?: AbortSignal): Promise<MatePageData> {
    signal?.throwIfAborted();
    const result = await this.call<MatePageData>({ kind: 'mate:compute', input }, signal);
    signal?.throwIfAborted();
    return result;
  }

  async runSparkTallies(input: SparkTallyInput, signal?: AbortSignal): Promise<SparkTallySummary> {
    signal?.throwIfAborted();
    const result = await this.call<SparkTallySummary>({ kind: 'spark:tallies', input }, signal);
    signal?.throwIfAborted();
    return result;
  }

  async runTopWords(
    bodies: readonly Uint8Array[],
    limit: number,
    signal?: AbortSignal,
  ): Promise<string[]> {
    signal?.throwIfAborted();
    const result = await this.call<string[]>(
      {
        kind: 'spark:topWords',
        bodies,
        limit,
        jiebaDirs: getJiebaDictDirs(),
      },
      signal,
    );
    signal?.throwIfAborted();
    return result;
  }

  async runDeviceClusters(
    c2cRows: readonly RawC2cClientClusterRow[],
    groupRows: readonly RawGroupClientClusterRow[],
    signal?: AbortSignal,
  ): Promise<{ c2c: ClientClusterTally; group: ClientClusterTally }> {
    signal?.throwIfAborted();
    const result = await this.call<{ c2c: ClientClusterTally; group: ClientClusterTally }>(
      {
        kind: 'devices:clusters',
        c2cRows,
        groupRows,
      },
      signal,
    );
    signal?.throwIfAborted();
    return result;
  }

  startWordTally(opts: Omit<WordTallySessionOptions, 'worker'>): WordTallySession {
    const client = this;
    const jobId = this.nextJobId++;
    const { limit, splitLimits, lookupWords, signal } = opts;
    let started = false;
    let settled = false;
    let texts: string[] = [];
    let selfTexts: string[] = [];
    let peerTexts: string[] = [];
    const inFlight: Promise<unknown>[] = [];

    const ensureStarted = async () => {
      if (started) return;
      started = true;
      await this.call(
        {
          kind: 'wordTally:start',
          jobId,
          limit,
          jiebaDirs: getJiebaDictDirs(),
          splitLimits,
          lookupWords,
        },
        signal,
      );
    };

    const flush = async () => {
      if (texts.length === 0 && selfTexts.length === 0 && peerTexts.length === 0) return;
      signal?.throwIfAborted();
      const batchTexts = texts;
      const batchSelf = selfTexts;
      const batchPeer = peerTexts;
      texts = [];
      selfTexts = [];
      peerTexts = [];
      await ensureStarted();
      const task = this.call(
        {
          kind: 'wordTally:batch',
          jobId,
          ...(batchTexts.length > 0 ? { texts: batchTexts } : {}),
          ...(batchSelf.length > 0 ? { selfTexts: batchSelf } : {}),
          ...(batchPeer.length > 0 ? { peerTexts: batchPeer } : {}),
        },
        signal,
      );
      task.catch(() => undefined);
      inFlight.push(task);
      if (inFlight.length >= MAX_IN_FLIGHT_BATCHES) {
        await inFlight.shift();
      }
    };

    const abort = () => {
      texts = [];
      selfTexts = [];
      peerTexts = [];
      if (!started || settled) return;
      settled = true;
      void Promise.allSettled(inFlight);
      if (!this.disposed && this.worker) {
        void this.call({ kind: 'abort', jobId }).catch(() => undefined);
      }
    };

    return {
      async add(text: string, side?: 'self' | 'peer'): Promise<void> {
        if (!text) return;
        if (side === 'self') selfTexts.push(text);
        else if (side === 'peer') peerTexts.push(text);
        else texts.push(text);
        if (texts.length + selfTexts.length + peerTexts.length >= WORD_BATCH_SIZE) {
          await flush();
        }
      },
      async finish(): Promise<WordTallyResult> {
        if (!started && texts.length === 0 && selfTexts.length === 0 && peerTexts.length === 0) {
          settled = true;
          const empty: WordTallyResult = { words: [], uniqueCount: 0 };
          if (splitLimits) {
            empty.selfWords = [];
            empty.peerWords = [];
          }
          if (lookupWords) {
            const lookupCounts: Record<string, number> = {};
            for (const word of lookupWords) lookupCounts[word] = 0;
            empty.lookupCounts = lookupCounts;
          }
          return empty;
        }
        try {
          await flush();
          await Promise.all(inFlight);
          signal?.throwIfAborted();
          settled = true;
          return await client.call<WordTallyResult>({ kind: 'wordTally:finish', jobId }, signal);
        } catch (error) {
          abort();
          throw error;
        }
      },
      abort,
    };
  }

  startConversationGraph(
    opts: Omit<ConversationGraphSessionOptions, 'worker'>,
  ): ConversationGraphSession {
    const client = this;
    const jobId = this.nextJobId++;
    const { windowSeconds, maxEdges, signal } = opts;
    let started = false;
    let settled = false;
    let batch: ConversationMessage[] = [];
    const inFlight: Promise<unknown>[] = [];

    const ensureStarted = async () => {
      if (started) return;
      started = true;
      await this.call({ kind: 'conversationGraph:start', jobId, windowSeconds, maxEdges }, signal);
    };

    const flush = async () => {
      if (batch.length === 0) return;
      signal?.throwIfAborted();
      const outgoing = batch;
      batch = [];
      await ensureStarted();
      const task = this.call(
        { kind: 'conversationGraph:batch', jobId, messages: outgoing },
        signal,
      );
      task.catch(() => undefined);
      inFlight.push(task);
      if (inFlight.length >= MAX_IN_FLIGHT_BATCHES) {
        await inFlight.shift();
      }
    };

    const abort = () => {
      batch = [];
      if (!started || settled) return;
      settled = true;
      void Promise.allSettled(inFlight);
      if (!this.disposed && this.worker) {
        void this.call({ kind: 'abort', jobId }).catch(() => undefined);
      }
    };

    return {
      async add(senderUid: string, sendTime: number): Promise<void> {
        if (!senderUid || !(sendTime > 0)) return;
        batch.push({ senderUid, sendTime });
        if (batch.length >= GRAPH_BATCH_SIZE) {
          await flush();
        }
      },
      async finish(): Promise<ConversationGraphResult> {
        if (!started && batch.length === 0) {
          settled = true;
          return {
            windowSeconds: Math.max(1, windowSeconds),
            conversationCount: 0,
            messageCount: 0,
            nodes: [],
            edges: [],
            totalPairs: 0,
          };
        }
        try {
          await flush();
          await Promise.all(inFlight);
          signal?.throwIfAborted();
          settled = true;
          return await client.call<ConversationGraphResult>(
            { kind: 'conversationGraph:finish', jobId },
            signal,
          );
        } catch (error) {
          abort();
          throw error;
        }
      },
      abort,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.clearIdleTimer();
    const worker = this.worker;
    this.worker = null;
    for (const req of this.pending.values()) req.reject(new Error('年度报告计算线程已关闭'));
    this.pending.clear();
    if (worker) void worker.terminate();
  }
}

let sharedWorkerPath: string | URL | undefined;
let sharedWorkerClient: AnnualReportWorkerClient | undefined;

function sameWorkerPath(a: string | URL | undefined, b: string | URL | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return String(a) === String(b);
}

/** 登记复用的分析 Worker 入口（annualReportWorker.mjs），按需懒启且空闲自动退出。 */
export function configureAnalyticsWorkerPath(workerPath: string | URL | undefined): void {
  if (sameWorkerPath(sharedWorkerPath, workerPath)) return;
  sharedWorkerPath = workerPath;
  if (sharedWorkerClient) {
    sharedWorkerClient.dispose();
    sharedWorkerClient = undefined;
  }
}

export function getSharedAnalyticsWorker(): AnnualReportWorkerClient | undefined {
  if (!sharedWorkerPath) return undefined;
  if (!sharedWorkerClient) {
    sharedWorkerClient = new AnnualReportWorkerClient(sharedWorkerPath);
  }
  return sharedWorkerClient;
}

export function getSharedAnalyticsWorkerForPath(
  workerPath: string | URL,
): AnnualReportWorkerClient | undefined {
  return sameWorkerPath(sharedWorkerPath, workerPath) ? getSharedAnalyticsWorker() : undefined;
}

export function disposeSharedAnalyticsWorker(): void {
  if (sharedWorkerClient) {
    sharedWorkerClient.dispose();
    sharedWorkerClient = undefined;
  }
}

/**
 * 创建流式分词词频统计会话：已配置分析 Worker 时全量移出主线程；
 * 未配置时（如离线单测直接构造服务）回退本地纯计算，保持口径一致。
 */
export function createWordTallySession(opts: WordTallySessionOptions): WordTallySession {
  const worker = opts.worker ?? getSharedAnalyticsWorker();
  if (worker) return worker.startWordTally(opts);

  const total = new Map<string, number>();
  const self = opts.splitLimits ? new Map<string, number>() : undefined;
  const peer = opts.splitLimits ? new Map<string, number>() : undefined;
  return {
    async add(text: string, side?: 'self' | 'peer'): Promise<void> {
      if (!text) return;
      for (const word of segmentWords(text)) {
        total.set(word, (total.get(word) ?? 0) + 1);
        if (side === 'self' && self) self.set(word, (self.get(word) ?? 0) + 1);
        else if (side === 'peer' && peer) peer.set(word, (peer.get(word) ?? 0) + 1);
      }
    },
    async finish(): Promise<WordTallyResult> {
      opts.signal?.throwIfAborted();
      const result: WordTallyResult = {
        words: rankWordsLocal(total, opts.limit),
        uniqueCount: total.size,
      };
      if (opts.splitLimits && self && peer) {
        result.selfWords = rankWordsLocal(self, opts.splitLimits.self);
        result.peerWords = rankWordsLocal(peer, opts.splitLimits.peer);
      }
      if (opts.lookupWords) {
        const lookupCounts: Record<string, number> = {};
        for (const word of opts.lookupWords) lookupCounts[word] = total.get(word) ?? 0;
        result.lookupCounts = lookupCounts;
      }
      return result;
    },
    abort(): void {
      total.clear();
      self?.clear();
      peer?.clear();
    },
  };
}

/**
 * 创建流式小团体力图计算会话：已配置分析 Worker 时将排序、会话切分与两两拉力聚合移出主线程。
 */
export function createConversationGraphSession(
  opts: ConversationGraphSessionOptions,
): ConversationGraphSession {
  const worker = opts.worker ?? getSharedAnalyticsWorker();
  if (worker) return worker.startConversationGraph(opts);

  const messages: ConversationMessage[] = [];
  return {
    async add(senderUid: string, sendTime: number): Promise<void> {
      if (!senderUid || !(sendTime > 0)) return;
      messages.push({ senderUid, sendTime });
    },
    async finish(): Promise<ConversationGraphResult> {
      opts.signal?.throwIfAborted();
      return buildConversationGraph(messages, {
        windowSeconds: opts.windowSeconds,
        maxEdges: opts.maxEdges,
      });
    },
    abort(): void {
      messages.length = 0;
    },
  };
}
