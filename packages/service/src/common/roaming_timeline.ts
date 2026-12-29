import { compareMessageOrder } from '@weq/codec';

export interface TimelineRow {
  sourceFormat?: 'native' | 'protocol';
  sendTime?: string;
  msgRandom?: string;
  localSent?: boolean;
  sentFromWeq?: true;
  livePush?: true;
  deviceSource?: object;
  senderUid?: string;
  elements?: readonly unknown[];
  msgId: string;
  msgSeq: string;
  source?: 'roaming';
  ntSeqVerified?: boolean;
  recall?: { revokeUid: string; sameSender: boolean; recallTs: number; retained?: true };
}

export function timelineSeq(value: string): bigint | null {
  try {
    const seq = BigInt(value);
    return seq > 0n ? seq : null;
  } catch {
    return null;
  }
}

function isZeroSeqLocalSent(row: TimelineRow): boolean {
  return row.localSent === true && row.msgSeq === '0' && row.ntSeqVerified === true;
}

function singleFileToken(row: TimelineRow): string | null {
  if (row.elements?.length !== 1) return null;
  const element = row.elements[0] as { type?: string; data?: { fileToken?: unknown } } | null;
  if (element?.type !== 'file') return null;
  const token = typeof element.data?.fileToken === 'string' ? element.data.fileToken.trim() : '';
  return token || null;
}

function numericSendTime(row: TimelineRow): number | null {
  const value = Number(row.sendTime);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Server history IDs can be client randoms, not local snowflake IDs. */
export function timelineRowKey(row: TimelineRow): string {
  return row.source === 'roaming'
    ? `roaming:${row.sourceFormat ? `${row.sourceFormat}:` : ''}${row.msgSeq}:${row.msgId}`
    : row.msgId;
}

export function timelineMessageIdentity(row: TimelineRow): string | null {
  return row.msgRandom && row.msgRandom !== '0' && row.senderUid
    ? `${row.msgSeq}:${row.msgRandom}:${row.senderUid}`
    : null;
}

// 同一个 32 位随机数在本地和协议中可能分别按有符号、无符号整数保存。
function groupRandom(value: string) {
  if (!value.startsWith('-')) return value;
  const number = Number(value);
  return Number.isInteger(number) && number >= -0x80000000 && number < 0
    ? String(number + 0x100000000)
    : value;
}

function copyIdentity(kind: 'c2c' | 'group', row: TimelineRow) {
  const random = row.msgRandom;
  return kind === 'group' && random?.startsWith('-') && row.senderUid
    ? `${row.msgSeq}:${groupRandom(random)}:${row.senderUid}`
    : timelineMessageIdentity(row);
}

/** 漫游的 ID 可能是客户端随机数，不能覆盖另一群序号或另一发送者的本地记录。 */
function compatibleGroupCopy(local: TimelineRow, cached: TimelineRow): boolean {
  if (local.msgSeq !== cached.msgSeq) return false;
  // 群撤回占位行的发送者可能为空或群号，只有两端均提供个人 UID 时才可判定冲突。
  if (
    local.senderUid &&
    cached.senderUid &&
    local.senderUid !== cached.senderUid &&
    !/^\d/.test(local.senderUid) &&
    !/^\d/.test(cached.senderUid)
  )
    return false;
  const a = local.msgRandom;
  const b = cached.msgRandom;
  return !a || !b || a === '0' || b === '0' || groupRandom(a) === groupRandom(b);
}

export function verifiedTimelineIdentity(kind: 'c2c' | 'group', row: TimelineRow): string | null {
  return (kind === 'group' || row.ntSeqVerified === true) && timelineSeq(row.msgSeq) !== null
    ? copyIdentity(kind, row)
    : null;
}

export function voiceFileHash(data: {
  fileName?: unknown;
  md5?: unknown;
  md5Bytes?: unknown;
}): string {
  for (const hash of [data.md5, data.md5Bytes]) {
    if (typeof hash === 'string' && /^[a-f0-9]{32}$/i.test(hash)) return hash.toLowerCase();
  }
  return /^([a-f0-9]{32})\.amr$/i.exec(String(data.fileName ?? ''))?.[1]?.toLowerCase() ?? '';
}

/** 旧版语音转写可能改过 QQ 的 random，用原音频核对这类发送缓存。 */
export function sentVoiceIdentity(row: TimelineRow): string | null {
  if (!row.senderUid || !row.sendTime || row.elements?.length !== 1) return null;
  const element = row.elements[0] as { type?: string; data?: Record<string, unknown> } | null;
  if (element?.type !== 'ptt' || !element.data) return null;
  const hash = voiceFileHash(element.data);
  return hash ? `${row.msgSeq}:${row.sendTime}:${row.senderUid}:${hash}` : null;
}

/** Fill the currently loaded window without extending it or re-anchoring history to latest. */
export function mergeRoamingWindow<T extends TimelineRow>(
  kind: 'c2c' | 'group',
  local: T[],
  cached: T[],
  options: { allowZeroSeq?: boolean } = {},
): T[] {
  if (options.allowZeroSeq) {
    const times = local.map(numericSendTime).filter((time): time is number => time !== null);
    const minTime = times.length ? Math.min(...times) : undefined;
    const maxTime = times.length ? Math.max(...times) : undefined;
    const incoming = cached.filter((row) => {
      if (!isZeroSeqLocalSent(row)) return false;
      if (minTime === undefined || maxTime === undefined) return false;
      const time = numericSendTime(row);
      return time !== null && time >= minTime && time <= maxTime;
    });
    return incoming.length
      ? mergeRoamingTimeline(kind, local, incoming, { allowZeroSeq: true })
      : local;
  }
  const first = local.find((row) => timelineSeq(row.msgSeq) !== null);
  const last = local.findLast((row) => timelineSeq(row.msgSeq) !== null);
  if (!first || !last) return local;
  const incoming = cached.filter((row) => {
    const seq = timelineSeq(row.msgSeq);
    return seq !== null && seq >= BigInt(first.msgSeq) && seq <= BigInt(last.msgSeq);
  });
  return incoming.length ? mergeRoamingTimeline(kind, local, incoming) : local;
}

function uniqueBodies<T extends TimelineRow>(rows: T[], seqs: ReadonlySet<string>) {
  const unique = new Map<string, T | null>();
  for (const row of rows) {
    if (!seqs.has(row.msgSeq) || !row.elements?.length) continue;
    if (
      row.elements.some((element) => {
        const type = (element as { type?: unknown } | null)?.type;
        return typeof type === 'string' && type.startsWith('grayTip');
      })
    )
      continue;
    const keys = row.senderUid ? [row.msgSeq, `${row.msgSeq}:${row.senderUid}`] : [row.msgSeq];
    for (const key of keys) {
      if (!unique.has(key)) unique.set(key, row);
      else if (unique.get(key)?.msgId !== row.msgId) unique.set(key, null);
    }
  }
  return unique;
}

/** 同序号多条正文时先按发送者消歧，双边各只有一条时允许发送者缺失。 */
function matchUniqueBody<T extends TimelineRow>(
  row: T,
  own: ReadonlyMap<string, T | null>,
  other: ReadonlyMap<string, T | null>,
): T | undefined {
  if (row.senderUid) {
    const key = `${row.msgSeq}:${row.senderUid}`;
    const match = other.get(key);
    if (match && own.get(key)?.msgId === row.msgId) return match;
  }
  const match = other.get(row.msgSeq);
  if (
    match &&
    own.get(row.msgSeq)?.msgId === row.msgId &&
    (!row.senderUid || !match.senderUid || row.senderUid === match.senderUid)
  )
    return match;
}

function mergeTimelineDeviceSource<D extends object>(
  existing: D | undefined,
  extra: D | undefined,
): D | undefined {
  if (!extra) return existing;
  if (!existing) return extra;
  const current = existing as Record<string, unknown>;
  let merged: Record<string, unknown> | null = null;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined || current[key] !== undefined) continue;
    if (!merged) merged = { ...current };
    merged[key] = value;
  }
  return (merged as D | null) ?? existing;
}

export interface RoamingTimelineMergeOptions {
  descending?: boolean;
  limit?: number;
  min?: bigint;
  max?: bigint;
  allowZeroSeq?: boolean;
}

export interface RoamingTimelineMergeResult<T extends TimelineRow> {
  rows: T[];
  /** 与已有本地行重复而被去重的漫游副本；有多个相符本地行时 `local` 为 `null`。 */
  duplicates: Array<{ local: T | null; cached: T }>;
  /** 被防撤回原文接替的本地行与最终采用的副本。 */
  replacements: Array<{ local: T; cached: T }>;
}

/** 同身份撤回副本优先显示原文，普通缓存补齐缺口，并返回纯结构的去重与替换明细。 */
export function mergeRoamingTimelineWithReport<T extends TimelineRow>(
  kind: 'c2c' | 'group',
  local: T[],
  cached: T[],
  options: RoamingTimelineMergeOptions = {},
): RoamingTimelineMergeResult<T> {
  const duplicates: Array<{ local: T | null; cached: T }> = [];
  const replacements: Array<{ local: T; cached: T }> = [];
  const identity = (row: T) => copyIdentity(kind, row);
  const recordKey = (row: T) => `${row.msgSeq}:${row.msgId}`;
  const allCached = [...local.filter((row) => row.source === 'roaming'), ...cached];
  const recalled = allCached.filter((row) => {
    const seq = timelineSeq(row.msgSeq);
    return (
      row.recall &&
      seq !== null &&
      (kind !== 'c2c' || row.ntSeqVerified === true) &&
      (options.min === undefined || seq >= options.min) &&
      (options.max === undefined || seq <= options.max)
    );
  });
  const retained = recalled.filter((row) => row.recall?.retained);
  const sentCopies = new Map<T, T>();
  const retainedFromWeq = new Set<string>();
  if (retained.length) {
    // 防撤回存档用 QQ 记录 ID，WeQ 发送缓存可能用 random 作 ID。
    const retainedSeqs = new Set(retained.map((row) => row.msgSeq));
    const sent = allCached.filter(
      (row) =>
        row.localSent &&
        !row.recall?.retained &&
        retainedSeqs.has(row.msgSeq) &&
        (kind === 'group' || row.ntSeqVerified === true),
    );
    const retainedByIdentity = new Map(retained.map((row) => [identity(row), row]));
    const retainedBodies = uniqueBodies(retained, retainedSeqs);
    const sentBodies = uniqueBodies(sent, retainedSeqs);
    for (const row of sent) {
      const key = identity(row);
      const match =
        (key && retainedByIdentity.get(key)) || matchUniqueBody(row, sentBodies, retainedBodies);
      if (!match) continue;
      sentCopies.set(row, match);
      retainedFromWeq.add(recordKey(match));
    }
  }
  const cachedRows = sentCopies.size ? allCached.filter((row) => !sentCopies.has(row)) : allCached;
  const protectedRows = sentCopies.size ? recalled.filter((row) => !sentCopies.has(row)) : recalled;
  const protectedIds = new Map<string, T>();
  const protectedKeys = new Map<string | null, T>();
  for (const row of [...protectedRows, ...sentCopies.keys()]) {
    protectedIds.set(recordKey(row), row);
    const key = identity(row);
    if (key) protectedKeys.set(key, row);
  }
  // 本地同一序号、发送者和随机数有多条时，防撤回副本只能覆盖其中记录号相符的一条。
  if (kind === 'group' && protectedKeys.size) {
    const seen = new Set<string>();
    for (const row of local) {
      if (row.source === 'roaming') continue;
      const key = identity(row);
      if (!key || !protectedKeys.has(key)) continue;
      if (seen.has(key)) protectedKeys.delete(key);
      else seen.add(key);
    }
  }
  function keepLocal(row: T, copy: T | undefined) {
    if (!copy) return true;
    replacements.push({ local: row, cached: sentCopies.get(copy) ?? copy });
    return false;
  }
  let result = local.filter((row) => {
    if (row.source === 'roaming') return false;
    const byId = protectedIds.get(recordKey(row));
    const copy =
      byId && (kind !== 'group' || compatibleGroupCopy(row, byId))
        ? byId
        : protectedKeys.get(identity(row));
    return keepLocal(row, copy);
  });
  if (protectedRows.length && result.length) {
    const protectedSeqs = new Set(protectedRows.map((row) => row.msgSeq));
    const localBodies = uniqueBodies(
      local.filter((row) => row.source !== 'roaming'),
      protectedSeqs,
    );
    const protectedBodies = uniqueBodies(protectedRows, protectedSeqs);
    result = result.filter((row) => {
      const copy = matchUniqueBody(row, localBodies, protectedBodies);
      if (copy && kind === 'group' && !compatibleGroupCopy(row, copy)) return true;
      return keepLocal(row, copy);
    });
  }
  const localSeqs = new Map<string, T | null>();
  const localIds = new Map<string, T>();
  const localIdentities = new Map<string, T | null>();
  const legacy = cachedRows.some((row) => !row.sourceFormat);
  function indexUnique(index: Map<string, T | null>, key: string, row: T) {
    if (!index.has(key)) index.set(key, row);
    else if (kind === 'group' && index.get(key)?.msgId !== row.msgId) index.set(key, null);
  }
  for (const row of result) {
    localIds.set(row.msgId, row);
    const key = identity(row);
    if (key) indexUnique(localIdentities, key, row);
    if (!legacy) continue;
    // 旧缓存只能按序号接替，同序号多条时先按发送者消歧，不能借走别人的标记。
    indexUnique(localSeqs, row.msgSeq, row);
    if (kind === 'group' && row.senderUid)
      indexUnique(localSeqs, `${row.msgSeq}:${row.senderUid}`, row);
  }
  function localCopy(row: T, key: string | null) {
    const match = row.sourceFormat === 'protocol' && key ? localIdentities.get(key) : undefined;
    if (match) return match;
    const byId = localIds.get(row.msgId);
    if (byId && (kind === 'group' ? compatibleGroupCopy(byId, row) : row.sourceFormat)) return byId;
    if (row.sourceFormat) return match;
    const senderKey = `${row.msgSeq}:${row.senderUid}`;
    const bySeq = localSeqs.has(senderKey) ? localSeqs.get(senderKey) : localSeqs.get(row.msgSeq);
    if (
      bySeq === null &&
      (!row.senderUid || localSeqs.has(senderKey)) &&
      (!row.msgRandom || row.msgRandom === '0')
    )
      return null;
    if (bySeq && (kind !== 'group' || compatibleGroupCopy(bySeq, row))) return bySeq;
  }
  const localVoices = new Set(result.map(sentVoiceIdentity).filter(Boolean));
  const localFileTokens = new Set(
    result
      .filter((row) => row.source !== 'roaming')
      .flatMap((row) =>
        (row.elements ?? []).flatMap((element) => {
          const el = element as { type?: string; data?: { fileToken?: unknown } } | null;
          return el?.type === 'file' && typeof el.data?.fileToken === 'string' && el.data.fileToken
            ? [el.data.fileToken]
            : [];
        }),
      ),
  );
  const nativeRandoms = new Set(
    [...local, ...cached]
      .filter((row) => row.sourceFormat && row.msgRandom && row.msgRandom !== '0')
      .map((row) => `${row.msgSeq}:${row.msgRandom}:${row.senderUid ?? ''}`),
  );
  const added = new Set<string>();
  const candidates = [...protectedRows, ...cachedRows].filter(
    (row) => row.recall || !protectedKeys.has(identity(row)),
  );
  const sentIdentities = new Set<string>();
  const sentVoiceIdentities = new Set<string>();
  const sentFileIdentities = new Set<string>();
  const sentDeviceSources = new Map<string, object>();
  const sentVoiceDeviceSources = new Map<string, object>();
  const sentFileDeviceSources = new Map<string, object>();
  const rememberDeviceSource = (
    map: Map<string, object>,
    mapKey: string | null,
    deviceSource: object | undefined,
  ) => {
    if (!mapKey || !deviceSource) return;
    const next = mergeTimelineDeviceSource(map.get(mapKey), deviceSource);
    if (next) map.set(mapKey, next);
  };
  const syncedIdentities = new Set<string>();
  const historyIdentities = new Set<string>();
  for (const row of candidates) {
    const isVerified = kind === 'group' || row.ntSeqVerified === true;
    const key = verifiedTimelineIdentity(kind, row);
    const isSent = Boolean(row.localSent || row.sentFromWeq);
    if (key && isSent) {
      sentIdentities.add(key);
      rememberDeviceSource(sentDeviceSources, key, row.deviceSource);
    }
    if (isVerified && isSent) {
      const voiceKey = sentVoiceIdentity(row);
      if (voiceKey) {
        sentVoiceIdentities.add(voiceKey);
        rememberDeviceSource(sentVoiceDeviceSources, voiceKey, row.deviceSource);
      }
      const token = singleFileToken(row);
      if (token && row.senderUid && timelineSeq(row.msgSeq) !== null) {
        const fileKey = `${row.msgSeq}:${token}:${row.senderUid}`;
        sentFileIdentities.add(fileKey);
        rememberDeviceSource(sentFileDeviceSources, fileKey, row.deviceSource);
      }
    }
    if (!key) continue;
    if (row.localSent || !row.sourceFormat) continue;
    syncedIdentities.add(key);
    if (!row.livePush) historyIdentities.add(key);
  }
  const hasSentDeviceSources =
    sentDeviceSources.size > 0 || sentVoiceDeviceSources.size > 0 || sentFileDeviceSources.size > 0;
  const mergeSentDeviceSource = (
    row: T,
    rowKey: string | null,
    voiceKey: string | null,
    fileKey: string | null,
  ) => {
    if (!hasSentDeviceSources) return row.deviceSource;
    let next = row.deviceSource;
    if (rowKey !== null) next = mergeTimelineDeviceSource(next, sentDeviceSources.get(rowKey));
    if (voiceKey !== null)
      next = mergeTimelineDeviceSource(next, sentVoiceDeviceSources.get(voiceKey));
    if (fileKey !== null)
      next = mergeTimelineDeviceSource(next, sentFileDeviceSources.get(fileKey));
    return next;
  };
  if (sentIdentities.size || sentVoiceIdentities.size || sentFileIdentities.size) {
    result = result.map((row) => {
      if (row.localSent || timelineSeq(row.msgSeq) === null) return row;
      const rowKey = identity(row);
      const voiceKey = sentVoiceIdentity(row);
      const token =
        sentFileIdentities.size > 0 || sentFileDeviceSources.size > 0 ? singleFileToken(row) : null;
      const fileKey = token && row.senderUid ? `${row.msgSeq}:${token}:${row.senderUid}` : null;
      const addSentFlag =
        !row.sentFromWeq &&
        ((rowKey !== null && sentIdentities.has(rowKey)) ||
          (voiceKey !== null && sentVoiceIdentities.has(voiceKey)) ||
          (fileKey !== null && sentFileIdentities.has(fileKey)));
      const nextDeviceSource = mergeSentDeviceSource(row, rowKey, voiceKey, fileKey);
      if (!addSentFlag && nextDeviceSource === row.deviceSource) return row;
      return {
        ...row,
        ...(addSentFlag ? { sentFromWeq: true } : {}),
        ...(nextDeviceSource !== row.deviceSource ? { deviceSource: nextDeviceSource } : {}),
      };
    });
  }
  for (const row of candidates) {
    const zeroSeqSent = Boolean(options.allowZeroSeq && isZeroSeqLocalSent(row));
    const seq = zeroSeqSent ? 0n : timelineSeq(row.msgSeq);
    const key = identity(row);
    const addedKey = row.sourceFormat || row.recall?.retained ? recordKey(row) : row.msgSeq;
    const fileToken = zeroSeqSent ? singleFileToken(row) : null;
    if (
      seq === null ||
      (row.localSent && key !== null && syncedIdentities.has(key)) ||
      (row.livePush && key !== null && historyIdentities.has(key)) ||
      (kind === 'c2c' && row.ntSeqVerified !== true) ||
      (options.min !== undefined && seq < options.min) ||
      (options.max !== undefined && seq > options.max)
    )
      continue;
    if (!row.recall) {
      const match = localCopy(row, key);
      if (match !== undefined) {
        duplicates.push({ local: match, cached: row });
        continue;
      }
      if (
        (row.sourceFormat === 'protocol' &&
          ((fileToken !== null && localFileTokens.has(fileToken)) ||
            (row.localSent && localVoices.has(sentVoiceIdentity(row))))) ||
        (!row.sourceFormat &&
          nativeRandoms.has(`${row.msgSeq}:${row.msgRandom || row.msgId}:${row.senderUid ?? ''}`))
      )
        continue;
    }
    if (added.has(addedKey)) continue;
    added.add(addedKey);
    const voiceKey =
      sentVoiceDeviceSources.size > 0 || sentVoiceIdentities.size > 0
        ? sentVoiceIdentity(row)
        : null;
    const fileKey =
      sentFileDeviceSources.size > 0 || sentFileIdentities.size > 0
        ? (() => {
            const token = fileToken ?? singleFileToken(row);
            return token && row.senderUid ? `${row.msgSeq}:${token}:${row.senderUid}` : null;
          })()
        : null;
    const nextDeviceSource =
      !row.localSent && hasSentDeviceSources
        ? mergeSentDeviceSource(row, key, voiceKey, fileKey)
        : row.deviceSource;
    const addSentFlag =
      !row.localSent &&
      !row.sentFromWeq &&
      (retainedFromWeq.has(recordKey(row)) ||
        (key !== null && sentIdentities.has(key)) ||
        (voiceKey !== null && sentVoiceIdentities.has(voiceKey)) ||
        (fileKey !== null && sentFileIdentities.has(fileKey)));
    result.push({
      ...row,
      source: 'roaming',
      ...(addSentFlag ? { sentFromWeq: true } : {}),
      ...(nextDeviceSource !== row.deviceSource ? { deviceSource: nextDeviceSource } : {}),
    });
  }
  result.sort((a, b) => {
    const order = compareMessageOrder(a, b);
    return options.descending ? -order : order;
  });
  return {
    rows: options.limit === undefined ? result : result.slice(0, options.limit),
    duplicates,
    replacements,
  };
}

/** 同身份撤回副本优先显示原文，普通缓存补齐缺口，并保留同序号的其他灰条。 */
export function mergeRoamingTimeline<T extends TimelineRow>(
  kind: 'c2c' | 'group',
  local: T[],
  cached: T[],
  options: RoamingTimelineMergeOptions = {},
): T[] {
  return mergeRoamingTimelineWithReport(kind, local, cached, options).rows;
}
