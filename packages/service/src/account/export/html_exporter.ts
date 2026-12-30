/**
 * HTML exporter — render a conversation as a self-contained web page of chat
 * bubbles (QQ / WeChat style), streamed to disk via the on-demand compute worker
 * (with bounded in-flight batch backpressure) or in-process fallback.
 */

import { isPlaceholderForwardSender, type MsgDecoration } from '@weq/codec';
import { getComputeWorkerClient } from '../../common/compute_worker';
import { displayGroupName } from '../../common/display_name';
import type { MsgService } from '../msg';
import type { DressExportKinds, DressExportManifest } from './dress_export';
import { annotateExportPaths } from './element_text';
import { expandForwards } from './forward_expand';
import {
  createHtmlWriteSession,
  type HtmlRenderItem,
  type HtmlWriteSessionInit,
} from './html_render';
import { MessageAudit } from './message_audit';
import { toExportedMessage, type RoamMessageSource } from './message_source';
import {
  fallbackSender,
  iterateConv,
  resolveC2cSenders,
  resolveGroupSenders,
  withRecordedSenderName,
  type ResolvedSender,
  type SenderResolveDeps,
} from './sender_resolve';
import type { ConvKind, ExportResult, ExportTimeRange, ProgressCallback } from './types';

export interface HtmlExportOptions {
  useRecordedSenderName?: boolean;
  kind: ConvKind;
  /** Group code (群号) or peer uid. */
  conv: string;
  /** Display name for the page header (the conversation name the user picked). */
  name: string;
  outputPath: string;
  range?: ExportTimeRange;
  /** 漫游补全消息（导出「消息补全」拉回缓存后，消息流按 sendTime 合并）。 */
  roam?: RoamMessageSource;
  onProgress?: ProgressCallback;
  progressEvery?: number;
  /** When provided, each message's sender uin is collected (for avatar export). */
  collectSenders?: Set<string>;
  /**
   * When provided, every built-in system-emoji (小黄脸) face id referenced by the
   * conversation is collected here, so a later stage can copy those images into
   * the bundle's `media/face/`.
   */
  collectFaces?: Set<string>;
  /** Stamp media elements with their bundle relative path (so `<img>` resolves). */
  withMediaPaths?: boolean;
  /**
   * 图片下方渲染一行文件名小字（`<small class="cap">名字</small>`），供批量 OCR
   * 跑完后把文件名回写成识别出的文字（见 `ocr_rewrite`）。
   */
  ocrAnchors?: boolean;
  /** 导出装扮：勾选的类别（null/undefined = 不导出装扮）。 */
  dress?: DressExportKinds;
  /** 导出装扮：dress 阶段预扫描得到的 msgId → decoration。 */
  dressLookup?: (msgId: string) => MsgDecoration | undefined;
  /** 导出装扮：dress 阶段写出的资源清单（气泡 slice / 字体 family / 挂件路径）。 */
  dressManifest?: DressExportManifest | null;
}

const HTML_BATCH_SIZE = 128;
const MAX_IN_FLIGHT_BATCHES = 2;

/**
 * Export a conversation to a single self-contained HTML page. Members are
 * resolved first on the main thread, then message batches stream to the
 * compute worker (with backpressure) for HTML/Markdown rendering and disk write.
 */
export async function exportToHtml(
  msgs: MsgService,
  opts: HtmlExportOptions,
  deps: SenderResolveDeps = {},
): Promise<ExportResult> {
  const start = Date.now();
  const progressEvery = opts.progressEvery ?? 1000;
  const dressOn = Boolean(opts.dress && opts.dressManifest);

  // ---- resolve self (for right-aligning own messages) + members ----
  const self = deps.self ? await deps.self().catch(() => null) : null;
  let selfId = self ? (self.uin && self.uin !== '0' ? self.uin : self.uid) : undefined;

  let senders: Map<string, ResolvedSender>;
  let convName = opts.name;
  if (opts.kind === 'group') {
    const meta = deps.groupMeta ? await deps.groupMeta(opts.conv).catch(() => null) : null;
    if (meta) convName = opts.name || displayGroupName(meta, opts.conv);
    opts.onProgress?.({ current: 0, message: '解析成员…' });
    senders = await resolveGroupSenders(
      msgs,
      opts.conv,
      opts.range,
      deps,
      meta?.ownerUid ?? '',
      opts.roam,
    );
  } else {
    const r = await resolveC2cSenders(opts.conv, deps, {
      msgs,
      kind: opts.kind,
      range: opts.range,
      roam: opts.roam,
    });
    senders = r.senders;
    selfId = selfId ?? r.ownerId;
  }

  const init: HtmlWriteSessionInit = {
    outputPath: opts.outputPath,
    convName,
    kind: opts.kind,
    selfId,
    dressOn,
    dressManifest: dressOn ? opts.dressManifest : null,
    ocrAnchors: opts.ocrAnchors,
    collectFaces: Boolean(opts.collectFaces),
  };

  let count = 0;
  const audit = new MessageAudit();
  const client = getComputeWorkerClient();

  if (client.isAvailable()) {
    const sessionId = client.acquireSession();
    const inFlight: Promise<unknown>[] = [];
    let started = false;
    try {
      await client.call('export:html:start', { sessionId, init });
      started = true;
      let batch: HtmlRenderItem[] = [];
      const flushBatch = async (): Promise<void> => {
        if (!batch.length) return;
        const items = batch;
        batch = [];
        const task = client.call('export:html:batch', { sessionId, items });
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
        await expandForwards(msgs, opts.kind, exported);
        audit.observe(exported.elements);
        if (opts.withMediaPaths) annotateExportPaths(exported.elements);
        const sender = withRecordedSenderName(
          (exported.forwardSource ? undefined : senders.get(exported.senderUid)) ??
            fallbackSender(exported),
          exported,
        );
        const dec = exported.forwardSource ? undefined : opts.dressLookup?.(exported.msgId);
        batch.push({ exported, sender, dec });
        count += 1;
        if (batch.length >= HTML_BATCH_SIZE) {
          await flushBatch();
        }
        if (count % progressEvery === 0)
          opts.onProgress?.({ current: count, message: `已导出 ${count} 条` });
      }
      await flushBatch();
      await Promise.all(inFlight);
      const finished = await client.call<{ fileSize: number; collectedFaces: string[] }>(
        'export:html:finish',
        { sessionId },
      );
      if (opts.collectFaces) {
        for (const face of finished.collectedFaces) opts.collectFaces.add(face);
      }
      return {
        coverage: audit.coverage,
        filePath: opts.outputPath,
        format: 'html',
        messageCount: count,
        fileSize: finished.fileSize,
        durationMs: Date.now() - start,
      };
    } catch (error) {
      await Promise.allSettled(inFlight);
      if (started && client.isRunning()) {
        await client.call('export:html:abort', { sessionId }).catch(() => undefined);
      }
      throw error;
    } finally {
      client.releaseSession(sessionId);
    }
  }

  const session = await createHtmlWriteSession(init);
  try {
    let batch: HtmlRenderItem[] = [];
    for await (const raw of iterateConv(msgs, opts.kind, opts.conv, opts.range, opts.roam)) {
      const exported = toExportedMessage(raw, opts.useRecordedSenderName);
      if (
        exported.senderUin &&
        exported.senderUin !== '0' &&
        !isPlaceholderForwardSender(exported.senderUid, exported.senderUin)
      )
        opts.collectSenders?.add(exported.senderUin);
      await expandForwards(msgs, opts.kind, exported);
      audit.observe(exported.elements);
      if (opts.withMediaPaths) annotateExportPaths(exported.elements);
      const sender = withRecordedSenderName(
        (exported.forwardSource ? undefined : senders.get(exported.senderUid)) ??
          fallbackSender(exported),
        exported,
      );
      const dec = exported.forwardSource ? undefined : opts.dressLookup?.(exported.msgId);
      batch.push({ exported, sender, dec });
      count += 1;
      if (batch.length >= HTML_BATCH_SIZE) {
        await session.append(batch);
        batch = [];
      }
      if (count % progressEvery === 0)
        opts.onProgress?.({ current: count, message: `已导出 ${count} 条` });
    }
    if (batch.length) await session.append(batch);
    const finished = await session.finish();
    if (opts.collectFaces) {
      for (const face of finished.collectedFaces) opts.collectFaces.add(face);
    }
    return {
      coverage: audit.coverage,
      filePath: opts.outputPath,
      format: 'html',
      messageCount: count,
      fileSize: finished.fileSize,
      durationMs: Date.now() - start,
    };
  } catch (error) {
    await session.abort();
    throw error;
  }
}
