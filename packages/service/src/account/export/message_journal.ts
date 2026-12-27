import {
  createReadStream,
  existsSync,
  openSync,
  closeSync,
  writeSync,
  fsyncSync,
  truncateSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { sequenceCoverage } from './sequence_coverage';
import type { RenderGroupMsg, RenderC2cMsg } from '../msg';
import { messageSelectionKey } from '../message_filter';

type Message = RenderGroupMsg | RenderC2cMsg;
const transient = new Set(['elementId', 'isSender', 'localPath', 'exportPath', 'forwardMessages']);
function normalized(value: unknown): unknown {
  if (typeof value === 'bigint') return String(value);
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(normalized);
  if (ArrayBuffer.isView(value))
    return Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  const record = value as Record<string, unknown>;
  if (record.type === 'Buffer' && Array.isArray(record.data)) return record.data;
  return Object.fromEntries(
    Object.keys(record)
      .filter((key) => !transient.has(key))
      .sort()
      .map((key) => [key, normalized(record[key])]),
  );
}
function contentHash(row: Message): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        sendTime: String(row.sendTime),
        senderUin: String(row.senderUin),
        senderUid: row.senderUid,
        elements: normalized(row.elements),
      }),
    )
    .digest('hex');
}

/** 消息确认写入后才交给格式器；正文格式可重建，消息断点不依赖源库的 mtime。 */
export class MessageJournal {
  sealed = false;
  count = 0;
  readonly conflicts = { count: 0, messageIds: [] as string[] };
  sourceCompared = false;
  private sequences = new Set<bigint>();

  mergeWarnings(kind: 'group' | 'c2c', conv: string) {
    const coverage = sequenceCoverage(
      { seqs: [...this.sequences], below: null, above: null },
      [],
      kind,
      conv,
    );
    return {
      conflictingMessages: this.conflicts.count,
      conflictMessageIds: this.conflicts.messageIds,
      sequenceGapCount: coverage.rangeCount,
      sequenceGaps: coverage.ranges,
      basis: coverage.basis,
      ...(this.sourceCompared
        ? {
            contentComparisonScope:
              'logical message time, sender and render body; excludes cache-only forward expansion, local paths and element identifiers',
          }
        : {}),
    };
  }

  async inspectWarnings(kind: 'group' | 'c2c', conv: string) {
    if (this.count === 0)
      for await (const row of this.replay<Message>())
        if (row.msgSeq > 0n) this.sequences.add(row.msgSeq);
    return this.mergeWarnings(kind, conv);
  }

  constructor(
    readonly path: string,
    private readonly signal?: AbortSignal,
    private readonly exactSelection = false,
  ) {}

  async *replay<T extends Message>(onCommitted?: (bytes: number) => void): AsyncGenerator<T> {
    let bytes = 0;
    onCommitted?.(0);
    if (!existsSync(this.path)) return;
    const stream = createReadStream(this.path);
    const pending: Buffer[] = [];
    let pendingBytes = 0;
    const parseLine = (raw: Buffer): T =>
      JSON.parse(raw.toString('utf8'), (_key, value) =>
        value && typeof value === 'object' && typeof value.$weqBigInt === 'string'
          ? BigInt(value.$weqBigInt)
          : value,
      ) as T;
    try {
      for await (const rawChunk of stream) {
        this.signal?.throwIfAborted();
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        let start = 0;
        let newline = chunk.indexOf(0x0a, start);
        if (newline === -1) {
          pending.push(chunk);
          pendingBytes += chunk.length;
          continue;
        }
        while (newline !== -1) {
          this.signal?.throwIfAborted();
          // 仅以 0x0a ('\n') 切分已提交记录：Node readline 会把 U+2028/U+2029 也当作换行，
          // 从而把合法 JSON 字符串拦腰截断；断电留下的无换行尾段留在 pending 自动丢弃。
          const slice = chunk.subarray(start, newline);
          let rawLine: Buffer;
          let lineBytes: number;
          if (pending.length > 0) {
            pending.push(slice);
            rawLine = Buffer.concat(pending, pendingBytes + slice.length);
            lineBytes = rawLine.length + 1;
            pending.length = 0;
            pendingBytes = 0;
          } else {
            rawLine = slice;
            lineBytes = slice.length + 1;
          }
          const row = parseLine(rawLine);
          bytes += lineBytes;
          onCommitted?.(bytes);
          start = newline + 1;
          yield row;
          newline = chunk.indexOf(0x0a, start);
        }
        if (start < chunk.length) {
          const tail = Buffer.from(chunk.subarray(start));
          pending.push(tail);
          pendingBytes = tail.length;
        }
      }
    } finally {
      stream.destroy();
    }
  }

  async *capture<T extends Message>(
    source: AsyncGenerator<T>,
    prepare?: (row: T) => Promise<void>,
  ): AsyncGenerator<T> {
    const seen = new Map<string, string>();
    const replayOnly = this.sealed;
    const collectSequences = !replayOnly || this.sequences.size === 0;
    let committed = 0;
    this.count = 0;
    for await (const row of this.replay<T>((bytes) => {
      committed = bytes;
    })) {
      if (!replayOnly) seen.set(this.identity(row), contentHash(row));
      if (collectSequences && row.msgSeq > 0n) this.sequences.add(row.msgSeq);
      this.count++;
      yield row;
    }
    if (replayOnly) return;
    if (existsSync(this.path)) truncateSync(this.path, committed);
    const fd = openSync(this.path, 'a');
    try {
      this.sourceCompared = true;
      for await (const row of source) {
        this.signal?.throwIfAborted();
        const key = this.identity(row);
        const digest = contentHash(row);
        const existing = seen.get(key);
        if (existing) {
          if (existing !== digest) {
            this.conflicts.count++;
            if (this.conflicts.messageIds.length < 50)
              this.conflicts.messageIds.push(String(row.msgId));
          }
          continue;
        }
        await prepare?.(row);
        const bytes = Buffer.from(this.serialize(row));
        for (let offset = 0; offset < bytes.length; ) {
          const written = writeSync(fd, bytes, offset, bytes.length - offset);
          if (!written) throw new Error('消息断点写入未取得进展。');
          offset += written;
        }
        seen.set(key, digest);
        if (row.msgSeq > 0n) this.sequences.add(row.msgSeq);
        this.count++;
        yield row;
      }
      this.sealed = true;
    } finally {
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      await source.return(undefined);
    }
  }

  private serialize(row: Message): string {
    return `${JSON.stringify(row, (_key, value) =>
      typeof value === 'bigint' ? { $weqBigInt: String(value) } : value,
    )
      .replaceAll('\u2028', '\\u2028')
      .replaceAll('\u2029', '\\u2029')}\n`;
  }

  private identity(row: Message): string {
    return (this.exactSelection ? messageSelectionKey(row) : null) ?? row.msgId.toString();
  }
}
