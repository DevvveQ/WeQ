/**
 * JSON exporter — streams a group's messages to a single JSON array file, one
 * {@link ExportedMessage} per element. Thinnest possible format; exercises the
 * fetch + normalize pipeline. Media completion is not wired here yet (output
 * references media by token/path only).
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
 * Export all messages of `groupCode` to `outputPath` as JSON.
 *
 * With sender-resolve deps (the app always supplies them) the output is the
 * enriched shape `{ meta, members, messages }` carrying member nicknames;
 * without deps it degrades to the legacy bare array of messages.
 */
export async function exportGroupToJson(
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
        format: 'json',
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
  return runGroupExport(msgs, opts, 'json', { head: '[\n', between: ',\n', tail: '\n]\n' }, (m) =>
    JSON.stringify(sanitizeLegacyExportedMessage(m), bigintReplacer),
  );
}
