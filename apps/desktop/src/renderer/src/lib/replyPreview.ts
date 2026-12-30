import { isPlaceholderForwardSender } from '@weq/codec';

interface ReplySource {
  msgSeq: string;
  clientSeq?: string;
  senderUin: string;
  senderUid?: string;
  senderAtTime?: { name: string };
  sendTime: string;
  elements: unknown[];
}

/**
 * Compute the best display name for the quoted message's original sender.
 * Tries (in order): the renderer-resolved nick stashed by the host
 * (`origSenderDisplayName`, from MainView's memberMap / self / otherUser
 * resolution), then any other nick-shaped field that might be present, then
 * the QQ uin number, then the uid. Returns null only if nothing is usable.
 */
export function origSenderDisplay(data: Record<string, unknown>): string | null {
  const candidates = [
    data.origSenderDisplayName,
    data.origSenderNick,
    data.origSenderName,
    data.origSenderUin,
    data.origSenderUid,
  ];
  for (const value of candidates) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0 && !isPlaceholderForwardSender(trimmed, trimmed)) {
        return trimmed;
      }
    } else if (typeof value === 'number' && value > 0) {
      const text = String(value);
      if (!isPlaceholderForwardSender(undefined, text)) return text;
    }
  }
  return null;
}

/** 私聊本地记录常把发送方序号放在 origMsgSeq，显式 0 表示没有单列该字段。 */
export function privateReplySequence(data: Record<string, unknown>): number | undefined {
  const client = Number(data.origClientSeq);
  if (Number.isSafeInteger(client) && client > 0) return client;
  const seq = Number(data.origMsgSeq);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : undefined;
}

export function chooseReplySource<T>(
  candidates: readonly T[],
  data: Record<string, unknown>,
  source: (candidate: T) => { senderUid?: string; senderUin?: string; sendTime?: string | number },
  senderLocalSeq = false,
): T | undefined {
  const rawUid = typeof data.origSenderUid === 'string' ? data.origSenderUid : '';
  const rawUin = Number(data.origSenderUin) > 0 ? String(data.origSenderUin) : '';
  const uid = isPlaceholderForwardSender(rawUid, undefined) ? '' : rawUid;
  const uin = isPlaceholderForwardSender(undefined, rawUin) ? '' : rawUin;
  const time = Number(data.origMsgTime) > 0 ? String(data.origMsgTime) : undefined;
  const rowIdentity = (candidate: T) => {
    const row = source(candidate);
    return {
      row,
      uid: isPlaceholderForwardSender(row.senderUid, undefined) ? '' : (row.senderUid ?? ''),
      uin: isPlaceholderForwardSender(undefined, row.senderUin) ? '' : (row.senderUin ?? ''),
    };
  };
  const viable = candidates.filter((candidate) => {
    const { row, uid: rowUid, uin: rowUin } = rowIdentity(candidate);
    // 同一 UID 不能覆盖明确冲突的号码，避免把另一人的历史称谓、正文补入引用。
    if (uid && rowUid && uid !== rowUid) return false;
    if (uin && rowUin && rowUin !== '0') return rowUin === uin;
    if (uid && rowUid) return true;
    return (
      !senderLocalSeq || (!uid && !uin) || (time !== undefined && String(row.sendTime) === time)
    );
  });
  if (viable.length === 1) return viable[0];
  const bySender = viable.filter((candidate) => {
    const { uid: rowUid, uin: rowUin } = rowIdentity(candidate);
    return uid && rowUid ? uid === rowUid : Boolean(uin && rowUin === uin);
  });
  if (bySender.length === 1) return bySender[0];
  if (time === undefined) return;
  const byTime = (bySender.length ? bySender : viable).filter(
    (row) => String(source(row).sendTime) === time,
  );
  return byTime.length === 1 ? byTime[0] : undefined;
}

export interface ReplyPreviewIndex {
  bySeq: Map<string, ReplySource[]>;
  byClientSeq: Map<string, ReplySource[]>;
}

/** 每轮窗口建一次索引；保留重号候选，由引用的发送者和时间消歧。 */
export function createReplyPreviewIndex(sources: ReplySource[]): ReplyPreviewIndex {
  const bySeq = new Map<string, ReplySource[]>();
  const byClientSeq = new Map<string, ReplySource[]>();
  for (const row of sources) {
    for (const [map, key] of [
      [bySeq, row.msgSeq],
      [byClientSeq, row.clientSeq],
    ] as const) {
      if (!key) continue;
      const matches = map.get(key);
      if (matches) matches.push(row);
      else map.set(key, [row]);
    }
  }
  return { bySeq, byClientSeq };
}

/** 只在唯一匹配时补齐旧引用摘要，不把重号或上一层引用混进来。 */
export function findReplySource(
  kind: 'group' | 'c2c',
  data: Record<string, unknown>,
  sources: ReplySource[] | ReplyPreviewIndex,
): ReplySource | undefined {
  const pointer = Number(kind === 'group' ? data.origMsgSeq : data.origMsgIndex);
  const clientSeq = kind === 'c2c' ? privateReplySequence(data) : undefined;
  const candidates = Array.isArray(sources)
    ? sources
    : ((pointer > 0
        ? sources.bySeq.get(String(pointer))
        : clientSeq !== undefined
          ? sources.byClientSeq.get(String(clientSeq))
          : undefined) ?? []);
  const viable = candidates.filter(
    (row) =>
      (pointer > 0
        ? row.msgSeq === String(pointer) &&
          (!clientSeq || !Number(row.clientSeq) || row.clientSeq === String(clientSeq))
        : clientSeq !== undefined && row.clientSeq === String(clientSeq)) &&
      row.elements.some((item) => !(item as { type?: string } | null)?.type?.startsWith('grayTip')),
  );
  return chooseReplySource(viable, data, (row) => row, pointer <= 0 || !Number.isFinite(pointer));
}

export function findReplyPreview(
  kind: 'group' | 'c2c',
  data: Record<string, unknown>,
  sources: ReplySource[] | ReplyPreviewIndex,
): unknown[] | undefined {
  return findReplySource(kind, data, sources)?.elements.filter(
    (item) => (item as { type?: string } | null)?.type !== 'reply',
  );
}
