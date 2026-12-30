import {
  classifyRawClientClusterGroups,
  createGroupInteractionAggregator,
  decodeBody,
  type RawC2cClientClusterRow,
  type RawGroupClientClusterRow,
  type RawInteractionRow,
  type RawSentSpeechRow,
} from '@weq/db';
import {
  buildConversationGraph,
  type ConversationGraphResult,
  type ConversationMessage,
} from '../conversation_graph';
import { segmentWords, warmJiebaDict } from '../text_segment';
import { createVoiceAggregator } from './pages/voice/aggregate';
import { computeMateOverlap, type MateOverlapInput } from './pages/mate/aggregate';
import {
  extractTopWordsFromBodies,
  summarizeSparkTallies,
  type SparkTallyInput,
} from './pages/spark/aggregate';

export interface WordTallyResult {
  words: Array<{ word: string; count: number }>;
  uniqueCount: number;
  selfWords?: Array<{ word: string; count: number }>;
  peerWords?: Array<{ word: string; count: number }>;
  lookupCounts?: Record<string, number>;
}

export type AnnualReportWorkerRequest =
  | { id: number; kind: 'voice:start'; jobId: number; jiebaDirs: readonly (string | null)[] }
  | { id: number; kind: 'voice:batch'; jobId: number; rows: readonly RawSentSpeechRow[] }
  | { id: number; kind: 'voice:finish'; jobId: number }
  | {
      id: number;
      kind: 'topics:start';
      jobId: number;
      limit: number;
      jiebaDirs: readonly (string | null)[];
    }
  | { id: number; kind: 'topics:batch'; jobId: number; rows: readonly RawSentSpeechRow[] }
  | { id: number; kind: 'topics:finish'; jobId: number }
  | {
      id: number;
      kind: 'interactions:start';
      jobId: number;
      senderUid?: string;
      selfUin?: bigint;
    }
  | {
      id: number;
      kind: 'interactions:group';
      jobId: number;
      groupCode: string;
      rows: readonly RawInteractionRow[];
    }
  | { id: number; kind: 'interactions:finish'; jobId: number }
  | { id: number; kind: 'mate:compute'; input: MateOverlapInput }
  | { id: number; kind: 'spark:tallies'; input: SparkTallyInput }
  | {
      id: number;
      kind: 'spark:topWords';
      bodies: readonly Uint8Array[];
      limit: number;
      jiebaDirs: readonly (string | null)[];
    }
  | {
      id: number;
      kind: 'devices:clusters';
      c2cRows: readonly RawC2cClientClusterRow[];
      groupRows: readonly RawGroupClientClusterRow[];
    }
  | {
      id: number;
      kind: 'wordTally:start';
      jobId: number;
      limit: number;
      jiebaDirs: readonly (string | null)[];
      splitLimits?: { self: number; peer: number };
      lookupWords?: readonly string[];
    }
  | {
      id: number;
      kind: 'wordTally:batch';
      jobId: number;
      texts?: readonly string[];
      selfTexts?: readonly string[];
      peerTexts?: readonly string[];
    }
  | { id: number; kind: 'wordTally:finish'; jobId: number }
  | {
      id: number;
      kind: 'conversationGraph:start';
      jobId: number;
      windowSeconds: number;
      maxEdges: number;
    }
  | {
      id: number;
      kind: 'conversationGraph:batch';
      jobId: number;
      messages: readonly ConversationMessage[];
    }
  | { id: number; kind: 'conversationGraph:finish'; jobId: number }
  | { id: number; kind: 'abort'; jobId: number };

interface WordTallyJob {
  total: Map<string, number>;
  self?: Map<string, number>;
  peer?: Map<string, number>;
  limit: number;
  splitLimits?: { self: number; peer: number };
  lookupWords?: readonly string[];
}

interface ConversationGraphJob {
  messages: ConversationMessage[];
  windowSeconds: number;
  maxEdges: number;
}

function rankWords(
  counts: Map<string, number>,
  limit: number,
): Array<{ word: string; count: number }> {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([word, count]) => ({ word, count }));
}

export function createAnnualReportWorkerHandler() {
  const voiceJobs = new Map<number, ReturnType<typeof createVoiceAggregator>>();
  const topicJobs = new Map<number, { counts: Map<string, number>; limit: number }>();
  const interactionJobs = new Map<number, ReturnType<typeof createGroupInteractionAggregator>>();
  const wordTallyJobs = new Map<number, WordTallyJob>();
  const conversationGraphJobs = new Map<number, ConversationGraphJob>();

  return async function handle(msg: AnnualReportWorkerRequest): Promise<unknown> {
    switch (msg.kind) {
      case 'voice:start':
        if (msg.jiebaDirs.length > 0) await warmJiebaDict(msg.jiebaDirs);
        voiceJobs.set(msg.jobId, createVoiceAggregator());
        return true;
      case 'voice:batch': {
        const job = voiceJobs.get(msg.jobId);
        if (!job) throw new Error(`voice job ${msg.jobId} missing`);
        job.addRawBatch(msg.rows);
        return true;
      }
      case 'voice:finish': {
        const job = voiceJobs.get(msg.jobId);
        voiceJobs.delete(msg.jobId);
        if (!job) throw new Error(`voice job ${msg.jobId} missing`);
        return job.finish();
      }
      case 'topics:start':
        if (msg.jiebaDirs.length > 0) await warmJiebaDict(msg.jiebaDirs);
        topicJobs.set(msg.jobId, { counts: new Map<string, number>(), limit: msg.limit });
        return true;
      case 'topics:batch': {
        const job = topicJobs.get(msg.jobId);
        if (!job) throw new Error(`topics job ${msg.jobId} missing`);
        for (const row of msg.rows) {
          for (const element of decodeBody(row.body)) {
            if (element.kind === 'text' && element.textContent) {
              for (const word of segmentWords(element.textContent)) {
                job.counts.set(word, (job.counts.get(word) ?? 0) + 1);
              }
            }
          }
        }
        return true;
      }
      case 'topics:finish': {
        const job = topicJobs.get(msg.jobId);
        topicJobs.delete(msg.jobId);
        if (!job) throw new Error(`topics job ${msg.jobId} missing`);
        return [...job.counts.entries()]
          .map(([word, count]) => ({ word, count }))
          .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word, 'zh'))
          .slice(0, job.limit);
      }
      case 'interactions:start':
        interactionJobs.set(
          msg.jobId,
          createGroupInteractionAggregator({ senderUid: msg.senderUid, selfUin: msg.selfUin }),
        );
        return true;
      case 'interactions:group': {
        const job = interactionJobs.get(msg.jobId);
        if (!job) throw new Error(`interaction job ${msg.jobId} missing`);
        job.processGroup(msg.groupCode, msg.rows);
        return true;
      }
      case 'interactions:finish': {
        const job = interactionJobs.get(msg.jobId);
        interactionJobs.delete(msg.jobId);
        if (!job) throw new Error(`interaction job ${msg.jobId} missing`);
        return job.finish();
      }
      case 'mate:compute':
        return computeMateOverlap(msg.input);
      case 'spark:tallies':
        return summarizeSparkTallies(msg.input);
      case 'spark:topWords':
        if (msg.jiebaDirs.length > 0) await warmJiebaDict(msg.jiebaDirs);
        return extractTopWordsFromBodies(msg.bodies, msg.limit);
      case 'devices:clusters':
        return {
          c2c: classifyRawClientClusterGroups('c2c', msg.c2cRows),
          group: classifyRawClientClusterGroups('group', msg.groupRows),
        };
      case 'wordTally:start':
        if (msg.jiebaDirs.length > 0) await warmJiebaDict(msg.jiebaDirs);
        wordTallyJobs.set(msg.jobId, {
          total: new Map<string, number>(),
          ...(msg.splitLimits
            ? { self: new Map<string, number>(), peer: new Map<string, number>() }
            : {}),
          limit: msg.limit,
          splitLimits: msg.splitLimits,
          lookupWords: msg.lookupWords,
        });
        return true;
      case 'wordTally:batch': {
        const job = wordTallyJobs.get(msg.jobId);
        if (!job) throw new Error(`wordTally job ${msg.jobId} missing`);
        if (msg.texts) {
          for (const text of msg.texts) {
            for (const word of segmentWords(text)) {
              job.total.set(word, (job.total.get(word) ?? 0) + 1);
            }
          }
        }
        if (msg.selfTexts) {
          for (const text of msg.selfTexts) {
            for (const word of segmentWords(text)) {
              job.total.set(word, (job.total.get(word) ?? 0) + 1);
              if (job.self) job.self.set(word, (job.self.get(word) ?? 0) + 1);
            }
          }
        }
        if (msg.peerTexts) {
          for (const text of msg.peerTexts) {
            for (const word of segmentWords(text)) {
              job.total.set(word, (job.total.get(word) ?? 0) + 1);
              if (job.peer) job.peer.set(word, (job.peer.get(word) ?? 0) + 1);
            }
          }
        }
        return true;
      }
      case 'wordTally:finish': {
        const job = wordTallyJobs.get(msg.jobId);
        wordTallyJobs.delete(msg.jobId);
        if (!job) throw new Error(`wordTally job ${msg.jobId} missing`);
        const result: WordTallyResult = {
          words: rankWords(job.total, job.limit),
          uniqueCount: job.total.size,
        };
        if (job.splitLimits && job.self && job.peer) {
          result.selfWords = rankWords(job.self, job.splitLimits.self);
          result.peerWords = rankWords(job.peer, job.splitLimits.peer);
        }
        if (job.lookupWords) {
          const lookupCounts: Record<string, number> = {};
          for (const word of job.lookupWords) {
            lookupCounts[word] = job.total.get(word) ?? 0;
          }
          result.lookupCounts = lookupCounts;
        }
        return result;
      }
      case 'conversationGraph:start':
        conversationGraphJobs.set(msg.jobId, {
          messages: [],
          windowSeconds: msg.windowSeconds,
          maxEdges: msg.maxEdges,
        });
        return true;
      case 'conversationGraph:batch': {
        const job = conversationGraphJobs.get(msg.jobId);
        if (!job) throw new Error(`conversationGraph job ${msg.jobId} missing`);
        for (const item of msg.messages) job.messages.push(item);
        return true;
      }
      case 'conversationGraph:finish': {
        const job = conversationGraphJobs.get(msg.jobId);
        conversationGraphJobs.delete(msg.jobId);
        if (!job) throw new Error(`conversationGraph job ${msg.jobId} missing`);
        const graph: ConversationGraphResult = buildConversationGraph(job.messages, {
          windowSeconds: job.windowSeconds,
          maxEdges: job.maxEdges,
        });
        return graph;
      }
      case 'abort':
        voiceJobs.delete(msg.jobId);
        topicJobs.delete(msg.jobId);
        interactionJobs.delete(msg.jobId);
        wordTallyJobs.delete(msg.jobId);
        conversationGraphJobs.delete(msg.jobId);
        return true;
    }
  };
}
