import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { withDatabaseSignal } from '@weq/db';
import { BuddyAnalyticsService } from '../src/account/buddy_analytics';
import * as conversationGraphModule from '../src/account/conversation_graph';
import { GroupInfoService } from '../src/account/group_info';
import {
  AnnualReportWorkerClient,
  configureAnalyticsWorkerPath,
  disposeSharedAnalyticsWorker,
} from '../src/account/annual_report/worker_client';
import { createAnnualReportWorkerHandler } from '../src/account/annual_report/worker_handler';
import * as textSegment from '../src/account/text_segment';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER_ENTRY = resolve(HERE, '../src/account/annual_report/worker.ts');

const FIXTURE_DICT = [
  '区块链 500 n',
  '密钥 63 n',
  '重启 68 v',
  '的 1000000 uj',
  '这 800000 r',
].join('\n');

describe('分析计算复用 annualReportWorker（结巴分词与小团体力图离主线程）', () => {
  let tempDir = '';
  let bundledWorker = '';
  let fixtureDictDir = '';

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'weq-analytics-worker-'));
    bundledWorker = join(tempDir, 'annualReportWorker.mjs');
    fixtureDictDir = tempDir;
    await writeFile(join(fixtureDictDir, 'jieba_dict.utf8'), FIXTURE_DICT);
    await build({
      entryPoints: [WORKER_ENTRY],
      outfile: bundledWorker,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      banner: {
        js: "import { createRequire as __weqCreateRequire } from 'node:module'; const require = __weqCreateRequire(import.meta.url);",
      },
    });
  }, 30_000);

  afterEach(() => {
    configureAnalyticsWorkerPath(undefined);
    disposeSharedAnalyticsWorker();
    textSegment.__resetJiebaForTest();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    configureAnalyticsWorkerPath(undefined);
    disposeSharedAnalyticsWorker();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it('setJiebaDictDirs 仅登记目录，不在主线程加载结巴词典', () => {
    textSegment.__resetJiebaForTest();
    textSegment.setJiebaDictDirs([fixtureDictDir]);
    expect(textSegment.getJiebaDictDirs()).toEqual([fixtureDictDir]);
    // 主线程未调用 warmJiebaDict，因此本地 segmentWords 不会持有分词器
    expect(textSegment.segmentWords('区块链密钥重启')).toEqual([]);
  });

  it('handler 正确处理词频拆分、定向查询词、小团体力图与 abort 清理', async () => {
    const handle = createAnnualReportWorkerHandler();
    await handle({
      id: 1,
      kind: 'wordTally:start',
      jobId: 11,
      limit: 5,
      jiebaDirs: [fixtureDictDir],
      splitLimits: { self: 2, peer: 2 },
      lookupWords: ['区块链', '不存在词'],
    });
    await handle({
      id: 2,
      kind: 'wordTally:batch',
      jobId: 11,
      selfTexts: ['区块链 密钥', '区块链'],
      peerTexts: ['密钥 重启'],
    });
    const wordResult = (await handle({ id: 3, kind: 'wordTally:finish', jobId: 11 })) as {
      words: Array<{ word: string; count: number }>;
      uniqueCount: number;
      selfWords: Array<{ word: string; count: number }>;
      peerWords: Array<{ word: string; count: number }>;
      lookupCounts: Record<string, number>;
    };
    expect(wordResult.uniqueCount).toBeGreaterThanOrEqual(3);
    expect(wordResult.selfWords[0]).toEqual({ word: '区块链', count: 2 });
    expect(wordResult.peerWords.map((w) => w.word)).toEqual(
      expect.arrayContaining(['密钥', '重启']),
    );
    expect(wordResult.lookupCounts).toEqual({ 区块链: 2, 不存在词: 0 });

    await handle({
      id: 4,
      kind: 'conversationGraph:start',
      jobId: 12,
      windowSeconds: 300,
      maxEdges: 10,
    });
    await handle({
      id: 5,
      kind: 'conversationGraph:batch',
      jobId: 12,
      messages: [
        { senderUid: 'u_a', sendTime: 1000 },
        { senderUid: 'u_b', sendTime: 1010 },
        { senderUid: 'u_a', sendTime: 1020 },
      ],
    });
    const graph = (await handle({
      id: 6,
      kind: 'conversationGraph:finish',
      jobId: 12,
    })) as conversationGraphModule.ConversationGraphResult;
    expect(graph.conversationCount).toBe(1);
    expect(graph.edges).toEqual([{ source: 'u_a', target: 'u_b', pull: 2, conversations: 1 }]);

    // abort 后 job 被清理，finish 应报错
    await handle({
      id: 7,
      kind: 'conversationGraph:start',
      jobId: 13,
      windowSeconds: 300,
      maxEdges: 10,
    });
    await handle({ id: 8, kind: 'abort', jobId: 13 });
    await expect(handle({ id: 9, kind: 'conversationGraph:finish', jobId: 13 })).rejects.toThrow(
      /missing/,
    );
  });

  it('群统计、词云、成员画像、私聊分析与小团体力图全部复用真实 annualReportWorker 线程，主线程零调用', async () => {
    textSegment.__resetJiebaForTest();
    textSegment.setJiebaDictDirs([fixtureDictDir]);
    configureAnalyticsWorkerPath(bundledWorker);

    const segmentSpy = vi.spyOn(textSegment, 'segmentWords');
    const graphSpy = vi.spyOn(conversationGraphModule, 'buildConversationGraph');

    const baseTime = 1_760_000_000;
    const groupRows = [
      {
        msgId: 1n,
        msgSeq: 1n,
        msgRandom: 1,
        sendTime: BigInt(baseTime),
        senderUid: 'u_alice',
        senderUin: 10001n,
        elements: [{ kind: 'text', textContent: '区块链 区块链 密钥' }],
      },
      {
        msgId: 2n,
        msgSeq: 2n,
        msgRandom: 2,
        sendTime: BigInt(baseTime + 30),
        senderUid: 'u_bob',
        senderUin: 10002n,
        elements: [{ kind: 'text', textContent: '密钥 重启' }],
      },
      {
        msgId: 3n,
        msgSeq: 3n,
        msgRandom: 3,
        sendTime: BigInt(baseTime + 60),
        senderUid: 'u_alice',
        senderUin: 10001n,
        elements: [{ kind: 'text', textContent: '重启 密钥' }],
      },
    ];
    const c2cRows = [
      {
        msgId: 11n,
        msgSeq: 11n,
        msgRandom: 11,
        sendTime: BigInt(baseTime),
        senderUid: 'u_self',
        senderUin: 10000n,
        targetUin: 10002n,
        elements: [{ kind: 'text', textContent: '区块链 区块链' }],
      },
      {
        msgId: 12n,
        msgSeq: 12n,
        msgRandom: 12,
        sendTime: BigInt(baseTime + 20),
        senderUid: 'u_bob',
        senderUin: 10002n,
        targetUin: 10000n,
        elements: [{ kind: 'text', textContent: '密钥 重启' }],
      },
    ];

    const session = {
      context: { uin: '10000' },
      selfUid: 'u_self',
      uidMap: { sortNoByUid: () => undefined, uinByUid: () => undefined },
      groupMembers: {
        getMembersByUids: async () => [
          { uid: 'u_alice', uin: 10001n, card: '爱丽丝', nick: 'Alice' },
          { uid: 'u_bob', uin: 10002n, card: '', nick: 'Bob' },
        ],
      },
      profileInfo: { profilesByUids: async () => [] },
      groupMsgs: {
        browse: async (_code: string, _filter: unknown, cursor?: unknown) =>
          cursor
            ? []
            : groupRows.map((message, idx) => ({
                message,
                cursorTime: Number(message.sendTime),
                rowId: idx + 1,
              })),
        browseSenderTimeline: async (_code: string, _filter: unknown, cursor?: unknown) =>
          cursor
            ? []
            : groupRows.map((row, idx) => ({
                uid: row.senderUid,
                sendTime: Number(row.sendTime),
                cursorTime: Number(row.sendTime),
                rowId: idx + 1,
              })),
        listLatest: async () => [groupRows.at(-1)!],
      },
      c2cMsgs: {
        browse: async (_part: unknown, _filter: unknown, cursor?: unknown) =>
          cursor
            ? []
            : c2cRows.map((message, idx) => ({
                message,
                cursorTime: Number(message.sendTime),
                rowId: idx + 1,
              })),
        listLatest: async () => [c2cRows.at(-1)!],
      },
    } as unknown as AccountSession;

    const group = new GroupInfoService(session);
    const buddy = new BuddyAnalyticsService(session);

    const [wordCloud, stats, member, graph, buddyReport] = await Promise.all([
      group.getGroupWordCloud(777n, 10),
      group.getGroupStatsReport(777n),
      group.getGroupMemberAnalytics(777n, 'u_alice'),
      group.getGroupConversationGraph(777n),
      buddy.getBuddyAnalytics('u_bob'),
    ]);

    expect(wordCloud[0]).toEqual({ word: '密钥', count: 3 });
    expect(stats.words[0]).toEqual({ word: '密钥', count: 3 });
    expect(member.commonPhrases.map((p) => p.phrase)).toEqual(
      expect.arrayContaining(['区块链', '密钥']),
    );
    expect(graph.conversationCount).toBe(1);
    expect(graph.edges).toEqual([
      { source: 'u_alice', target: 'u_bob', pull: 2, conversations: 1 },
    ]);
    expect(graph.nodes.map((n) => n.displayName)).toEqual(['爱丽丝', 'Bob']);
    expect(buddyReport.phrasesSelf[0]).toEqual({ phrase: '区块链', count: 2 });
    expect(buddyReport.phrasesPeer.map((p) => p.phrase)).toEqual(
      expect.arrayContaining(['密钥', '重启']),
    );
    expect(buddyReport.wordCloud.map((w) => w.word)).toEqual(
      expect.arrayContaining(['区块链', '密钥', '重启']),
    );

    // 关键断言：主线程完全未调用 segmentWords 或 buildConversationGraph
    expect(segmentSpy).not.toHaveBeenCalled();
    expect(graphSpy).not.toHaveBeenCalled();

    // 支持 databaseRequestSignal 取消传播
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      withDatabaseSignal(controller.signal, () => group.getGroupConversationGraph(777n)),
    ).rejects.toThrow('cancelled');
  });

  it('AnnualReportWorkerClient 支持直接运行流式词频与力图会话', async () => {
    textSegment.setJiebaDictDirs([fixtureDictDir]);
    const client = new AnnualReportWorkerClient(bundledWorker);
    try {
      const tally = client.startWordTally({ limit: 5 });
      await tally.add('区块链 密钥');
      await tally.add('区块链');
      const result = await tally.finish();
      expect(result.words[0]).toEqual({ word: '区块链', count: 2 });

      const graphSession = client.startConversationGraph({ windowSeconds: 300, maxEdges: 10 });
      await graphSession.add('u1', 1000);
      await graphSession.add('u2', 1010);
      const graph = await graphSession.finish();
      expect(graph.edges).toEqual([{ source: 'u1', target: 'u2', pull: 1, conversations: 1 }]);
    } finally {
      client.dispose();
    }
  });

  it('1 批次在途期间取消信号不会产生 UnhandledPromiseRejection，冷启动并发 abort 按序清理', async () => {
    textSegment.setJiebaDictDirs([fixtureDictDir]);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const client = new AnnualReportWorkerClient(bundledWorker);
    try {
      const controller = new AbortController();
      const tally = client.startWordTally({ limit: 5, signal: controller.signal });
      // 填满正好 1 批（512 条），触发一次在途 flush 但不阻塞（MAX_IN_FLIGHT_BATCHES=2）
      for (let i = 0; i < 512; i++) {
        await tally.add('区块链 密钥');
      }
      // 在下一次 flush / finish 之前取消信号，并在事件循环让出两拍检查无未处理拒绝
      controller.abort(new Error('mid-stream-abort'));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
      await expect(tally.finish()).rejects.toThrow('mid-stream-abort');

      // 同样验证 conversationGraph 1 批（2048 条）在途期间取消无未处理拒绝
      const graphController = new AbortController();
      const graphSession = client.startConversationGraph({
        windowSeconds: 300,
        maxEdges: 10,
        signal: graphController.signal,
      });
      for (let i = 0; i < 2048; i++) {
        await graphSession.add(i % 2 === 0 ? 'u1' : 'u2', 1000 + i);
      }
      graphController.abort(new Error('graph-mid-stream-abort'));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
      await expect(graphSession.finish()).rejects.toThrow('graph-mid-stream-abort');

      // abort 后同一 Worker 仍可正常处理新任务
      const followUp = client.startWordTally({ limit: 5 });
      await followUp.add('密钥 重启');
      const result = await followUp.finish();
      expect(result.words.map((w) => w.word)).toEqual(expect.arrayContaining(['密钥', '重启']));
    } finally {
      process.off('unhandledRejection', onUnhandled);
      client.dispose();
    }
  });
});
