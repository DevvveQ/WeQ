/**
 * ChatLab exporter — emit a conversation in the ChatLab interchange format
 * (https://github.com/openchatlab/chatlab), spec v0.0.2.
 *
 * Streams message batches to the on-demand compute worker (with bounded
 * in-flight backpressure) for content rendering, JSON serialization, and disk
 * writes while keeping QQ DB reads on the main thread.
 */

import { isPlaceholderForwardSender } from '@weq/codec';
import { getComputeWorkerClient } from '../../common/compute_worker';
import type { MsgService } from '../msg';
import {
  createChatlabWriteSession,
  type ChatlabRenderItem,
  type ChatlabWriteSessionInit,
} from './chatlab_render';
import type { ChatlabHeader } from './chatlab_types';
import { collectFaceIds } from './element_text';
import { expandForwards } from './forward_expand';
import { MessageAudit } from './message_audit';
import { toExportedMessage, type RoamMessageSource } from './message_source';
import {
  fallbackSender,
  iterateConv,
  resolveC2cSenders,
  resolveGroupSenders,
  withRecordedSenderName,
  type ResolvedGroupMember,
  type ResolvedSender,
  type SenderResolveDeps,
} from './sender_resolve';
import type { ConvKind, ExportResult, ExportTimeRange, ProgressCallback } from './types';

/** ChatLab spec version this exporter targets. */
const CHATLAB_VERSION = '0.0.2';
const GENERATOR = 'WeQ';
const PLATFORM = 'qq';

const CHATLAB_BATCH_SIZE = 256;
const MAX_IN_FLIGHT_BATCHES = 2;

export type ChatlabGroupMember = ResolvedGroupMember;
export type ChatlabDeps = SenderResolveDeps;

export interface ChatlabExportOptions {
  useRecordedSenderName?: boolean;
  kind: ConvKind;
  /** Group code (群号) or peer uid. */
  conv: string;
  /** Display name for the meta block (the conversation name the user picked). */
  name: string;
  format: 'json' | 'jsonl';
  outputPath: string;
  range?: ExportTimeRange;
  /** 漫游补全消息（导出「消息补全」拉回缓存后，消息流按 sendTime 合并）。 */
  roam?: RoamMessageSource;
  onProgress?: ProgressCallback;
  progressEvery?: number;
  /** When provided, each message's sender uin is collected (for avatar export). */
  collectSenders?: Set<string>;
  /** 收集 QQ 系统表情 faceId（sysface 导出阶段用）。 */
  collectFaces?: Set<string>;
}

/**
 * Export a conversation to a ChatLab JSON or JSONL file. Members are resolved
 * and written first; messages stream afterwards with backpressure.
 */
export async function exportToChatlab(
  msgs: MsgService,
  opts: ChatlabExportOptions,
  deps: ChatlabDeps = {},
): Promise<ExportResult> {
  const start = Date.now();
  const progressEvery = opts.progressEvery ?? 1000;

  // ---- resolve meta + members (a pre-pass for groups) ----
  let metaOwnerId: string | undefined;
  let senders: Map<string, ResolvedSender>;
  let groupName = opts.name;

  if (opts.kind === 'group') {
    const meta = deps.groupMeta ? await deps.groupMeta(opts.conv).catch(() => null) : null;
    if (meta?.name) groupName = opts.name || meta.name;
    const ownerUid = meta?.ownerUid ?? '';
    opts.onProgress?.({ current: 0, message: '解析成员…' });
    senders = await resolveGroupSenders(msgs, opts.conv, opts.range, deps, ownerUid, opts.roam);
    if (ownerUid) metaOwnerId = senders.get(ownerUid)?.platformId;
  } else {
    const r = await resolveC2cSenders(opts.conv, deps, {
      msgs,
      kind: opts.kind,
      range: opts.range,
      roam: opts.roam,
    });
    senders = r.senders;
    metaOwnerId = r.ownerId;
  }

  const header: ChatlabHeader = {
    _type: 'header',
    chatlab: {
      version: CHATLAB_VERSION,
      exportedAt: Math.floor(Date.now() / 1000),
      generator: GENERATOR,
    },
    meta: {
      conversationId: opts.conv,
      name: groupName,
      platform: PLATFORM,
      type: opts.kind === 'group' ? 'group' : 'private',
      ...(opts.kind === 'group' ? { groupId: opts.conv } : {}),
      ...(metaOwnerId ? { ownerId: metaOwnerId } : {}),
    },
  };

  const init: ChatlabWriteSessionInit = {
    outputPath: opts.outputPath,
    format: opts.format,
    header,
    members: [...senders.values()],
  };

  let count = 0;
  const audit = new MessageAudit();
  const client = getComputeWorkerClient();

  if (client.isAvailable()) {
    const sessionId = client.acquireSession();
    const inFlight: Promise<unknown>[] = [];
    let started = false;
    try {
      await client.call('export:chatlab:start', { sessionId, init });
      started = true;
      let batch: ChatlabRenderItem[] = [];
      const flushBatch = async (): Promise<void> => {
        if (!batch.length) return;
        const items = batch;
        batch = [];
        const task = client.call('export:chatlab:batch', { sessionId, items });
        void task.catch(() => undefined);
        inFlight.push(task);
        if (inFlight.length >= MAX_IN_FLIGHT_BATCHES) {
          await inFlight.shift();
        }
      };

      for await (const raw of iterateConv(msgs, opts.kind, opts.conv, opts.range, opts.roam)) {
        const exported = toExportedMessage(raw, opts.useRecordedSenderName);
        if (
          exported.senderUin &&
          exported.senderUin !== '0' &&
          !isPlaceholderForwardSender(exported.senderUid, exported.senderUin)
        )
          opts.collectSenders?.add(exported.senderUin);
        if (opts.collectFaces) collectFaceIds(exported.elements, opts.collectFaces);
        await expandForwards(msgs, opts.kind, exported);
        audit.observe(exported.elements);
        const sender = withRecordedSenderName(
          (exported.forwardSource ? undefined : senders.get(exported.senderUid)) ??
            fallbackSender(exported),
          exported,
        );
        batch.push({ exported, sender });
        count += 1;
        if (batch.length >= CHATLAB_BATCH_SIZE) {
          await flushBatch();
        }
        if (count % progressEvery === 0)
          opts.onProgress?.({ current: count, message: `已导出 ${count} 条` });
      }
      await flushBatch();
      await Promise.all(inFlight);
      const finished = await client.call<{ fileSize: number }>('export:chatlab:finish', {
        sessionId,
      });
      return {
        coverage: audit.coverage,
        filePath: opts.outputPath,
        format: opts.format,
        messageCount: count,
        fileSize: finished.fileSize,
        durationMs: Date.now() - start,
      };
    } catch (error) {
      await Promise.allSettled(inFlight);
      if (started && client.isRunning()) {
        await client.call('export:chatlab:abort', { sessionId }).catch(() => undefined);
      }
      throw error;
    } finally {
      client.releaseSession(sessionId);
    }
  }

  const session = await createChatlabWriteSession(init);
  try {
    let batch: ChatlabRenderItem[] = [];
    for await (const raw of iterateConv(msgs, opts.kind, opts.conv, opts.range, opts.roam)) {
      const exported = toExportedMessage(raw, opts.useRecordedSenderName);
      if (
        exported.senderUin &&
        exported.senderUin !== '0' &&
        !isPlaceholderForwardSender(exported.senderUid, exported.senderUin)
      )
        opts.collectSenders?.add(exported.senderUin);
      if (opts.collectFaces) collectFaceIds(exported.elements, opts.collectFaces);
      await expandForwards(msgs, opts.kind, exported);
      audit.observe(exported.elements);
      const sender = withRecordedSenderName(
        (exported.forwardSource ? undefined : senders.get(exported.senderUid)) ??
          fallbackSender(exported),
        exported,
      );
      batch.push({ exported, sender });
      count += 1;
      if (batch.length >= CHATLAB_BATCH_SIZE) {
        await session.append(batch);
        batch = [];
      }
      if (count % progressEvery === 0)
        opts.onProgress?.({ current: count, message: `已导出 ${count} 条` });
    }
    if (batch.length) await session.append(batch);
    const finished = await session.finish();
    return {
      coverage: audit.coverage,
      filePath: opts.outputPath,
      format: opts.format,
      messageCount: count,
      fileSize: finished.fileSize,
      durationMs: Date.now() - start,
    };
  } catch (error) {
    await session.abort();
    throw error;
  }
}
