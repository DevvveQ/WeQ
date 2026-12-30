/**
 * JSONL exporter — streams one {@link ExportedMessage} as compact JSON per line
 * (newline-delimited). Naturally streaming, low-memory, and trivially
 * line-by-line consumable by downstream tools; no array framing to track.
 */

import { isPlaceholderForwardSender } from '@weq/codec';
import type { MsgService } from '../msg';
import { runGroupExport } from './run_export';
import { exportJsonConversation } from './json_meta_exporter';
import { isSyntheticForwardSenderKey, type SenderResolveDeps } from './sender_resolve';
import { bigintReplacer } from './serialize';
import type { ExportedMessage, ExportResult, GroupExportOptions } from './types';

function sanitizeLegacyExportedMessage(m: ExportedMessage): ExportedMessage {
  const safeSenderUid =
    isSyntheticForwardSenderKey(m.senderUid) || isPlaceholderForwardSender(m.senderUid, m.senderUin)
      ? ''
      : m.senderUid;
  const safeSenderUin = isPlaceholderForwardSender(m.senderUid, m.senderUin) ? '' : m.senderUin;
  if (safeSenderUid === m.senderUid && safeSenderUin === m.senderUin) return m;
  return { ...m, senderUid: safeSenderUid, senderUin: safeSenderUin };
}

/**
 * Export all messages of `groupCode` to `outputPath` as JSONL (one per line).
 * With sender-resolve deps the file starts with a header + member lines and
 * each message line carries the sender name; without deps it stays the legacy
 * bare message-per-line format.
 */
export async function exportGroupToJsonl(
  msgs: MsgService,
  opts: GroupExportOptions,
  deps?: SenderResolveDeps,
): Promise<ExportResult> {
  if (deps || !opts.legacyFormat) {
    return exportJsonConversation(
      msgs,
      {
        kind: 'group',
        useRecordedSenderName: opts.useRecordedSenderName,
        conv: opts.groupCode,
        name: opts.name,
        outputPath: opts.outputPath,
        format: 'jsonl',
        legacyFormat: opts.legacyFormat,
        archive: opts.archive,
        range: opts.range,
        progressEvery: opts.progressEvery,
        onProgress: opts.onProgress,
        collectSenders: opts.collectSenders,
        collectFaces: opts.collectFaces,
        withMediaPaths: opts.withMediaPaths,
        roam: opts.roam,
        dressLookup: opts.dressLookup,
      },
      deps,
    );
  }
  return runGroupExport(
    msgs,
    opts,
    'jsonl',
    { head: '', between: '', tail: '' },
    (m) => `${JSON.stringify(sanitizeLegacyExportedMessage(m), bigintReplacer)}\n`,
  );
}
