import { parentPort } from 'node:worker_threads';
import {
  classifyRawClientClusterGroups,
  createGroupInteractionAggregator,
  decodeBody,
  type RawC2cClientClusterRow,
  type RawGroupClientClusterRow,
  type RawInteractionRow,
  type RawSentSpeechRow,
} from '@weq/db';
import { segmentWords, warmJiebaDict } from '../text_segment';
import { createVoiceAggregator } from './pages/voice/aggregate';
import { computeMateOverlap, type MateOverlapInput } from './pages/mate/aggregate';
import {
  extractTopWordsFromBodies,
  summarizeSparkTallies,
  type SparkTallyInput,
} from './pages/spark/aggregate';

type RequestMessage =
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
  | { id: number; kind: 'abort'; jobId: number };

const port = parentPort;
if (!port) throw new Error('annualReportWorker must run inside worker_threads');

const voiceJobs = new Map<number, ReturnType<typeof createVoiceAggregator>>();
const topicJobs = new Map<number, { counts: Map<string, number>; limit: number }>();
const interactionJobs = new Map<number, ReturnType<typeof createGroupInteractionAggregator>>();

port.on('message', (msg: RequestMessage) => {
  void handle(msg)
    .then((value) => {
      port.postMessage({ id: msg.id, value });
    })
    .catch((error: unknown) => {
      port.postMessage({
        id: msg.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
});

async function handle(msg: RequestMessage): Promise<unknown> {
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
    case 'abort':
      voiceJobs.delete(msg.jobId);
      topicJobs.delete(msg.jobId);
      interactionJobs.delete(msg.jobId);
      return true;
  }
}
