import { client } from '../../trpc/client';
import { dateKeyToDayBounds, todayBeijingDateKey } from '../../state/timeMachine';
import type {
  TimeMachineAccountBinding,
  TimeMachineCollectionItem,
  TimeMachineCollectionsResult,
  TimeMachineConvKind,
  TimeMachineConversationItem,
  TimeMachineDayEvent,
  TimeMachineDayTimeline,
  TimeMachineFidelity,
  TimeMachineMessageItem,
  TimeMachineMessagesPage,
  TimeMachineProfileFieldValue,
  TimeMachineProfileSnapshot,
  TimeMachineQzonePost,
  TimeMachineQzoneResult,
} from './types';

type AnyRecord = Record<string, unknown>;

interface TimeMachineProcedureClient {
  listConversationsAsOf?: {
    query: (
      input: {
        asOfSec: number;
        limit?: number;
        includeDataline?: boolean;
        hiddenConvs?: string[];
        deletedConvs?: string[];
      } & TimeMachineAccountBinding,
    ) => Promise<unknown>;
  };
  getDayTimeline?: {
    query: (
      input: {
        dateKey: string;
        baseLimit?: number;
        maxEvents?: number;
        includeDataline?: boolean;
        hiddenConvs?: string[];
        deletedConvs?: string[];
      } & TimeMachineAccountBinding,
    ) => Promise<unknown>;
  };
  getMessagesAsOf?: {
    query: (
      input: {
        kind: TimeMachineConvKind;
        conv: string;
        asOfSec: number;
        beforeSendTime?: number;
        beforeMsgId?: string;
        limit?: number;
      } & TimeMachineAccountBinding,
    ) => Promise<unknown>;
  };
  getCollectionsAsOf?: {
    query: (
      input: {
        asOfSec: number;
        limit?: number;
        offset?: number;
      } & TimeMachineAccountBinding,
    ) => Promise<unknown>;
  };
  getProfileSnapshotAsOf?: {
    query: (
      input: {
        asOfSec: number;
        targetUin?: string;
        targetUid?: string;
        allowOnlineCache?: boolean;
      } & TimeMachineAccountBinding,
    ) => Promise<unknown>;
  };
  getQzoneAsOf?: {
    query: (
      input: {
        dateKey: string;
        allowOnline?: boolean;
        maxPages?: number;
      } & TimeMachineAccountBinding,
    ) => Promise<unknown>;
  };
}

function getTimeMachineClient(): TimeMachineProcedureClient | null {
  const account = (client as unknown as { account?: { timeMachine?: TimeMachineProcedureClient } })
    ?.account;
  return account?.timeMachine ?? null;
}

function normalizeConvKind(raw: unknown): TimeMachineConvKind {
  return raw === 'group' || raw === 'dataline' ? raw : 'c2c';
}

function normalizeFidelity(raw: unknown): TimeMachineFidelity {
  return raw === 'exact' || raw === 'fallback' || raw === 'unavailable' ? raw : 'unavailable';
}

function normalizeConvItem(raw: AnyRecord): TimeMachineConversationItem {
  return {
    kind: normalizeConvKind(raw.kind),
    conv: String(raw.conv ?? ''),
    name: String(raw.name ?? raw.convName ?? raw.conv ?? ''),
    uin: typeof raw.uin === 'string' ? raw.uin : '',
    avatarUrl: typeof raw.avatarUrl === 'string' ? raw.avatarUrl : null,
    lastSendTime: Number(raw.lastSendTime ?? 0),
    lastMsgId: String(raw.lastMsgId ?? ''),
    lastMsgSeq: String(raw.lastMsgSeq ?? '0'),
    lastSenderUid: String(raw.lastSenderUid ?? ''),
    lastSenderName: String(raw.lastSenderName ?? ''),
    lastPreviewText: String(raw.lastPreviewText ?? ''),
    dayMessageCount: Number(raw.dayMessageCount ?? 0),
  };
}

function normalizeProfileField(raw: unknown): TimeMachineProfileFieldValue {
  if (raw && typeof raw === 'object') {
    const obj = raw as AnyRecord;
    return {
      value: typeof obj.value === 'string' ? obj.value : null,
      fidelity: normalizeFidelity(obj.fidelity),
      recordedAt: typeof obj.recordedAt === 'number' ? obj.recordedAt : null,
      note: typeof obj.note === 'string' ? obj.note : '',
    };
  }
  return {
    value: typeof raw === 'string' ? raw : null,
    fidelity: 'unavailable',
    recordedAt: null,
    note: '',
  };
}

export async function fetchTimeMachineDayTimeline(
  input: {
    dateKey: string;
    baseLimit?: number;
    maxEvents?: number;
    includeDataline?: boolean;
    hiddenConvs?: string[];
    deletedConvs?: string[];
  } & TimeMachineAccountBinding,
): Promise<TimeMachineDayTimeline> {
  const bounds = dateKeyToDayBounds(input.dateKey);
  const emptySummary = {
    totalMessages: 0,
    c2cMessages: 0,
    groupMessages: 0,
    datalineMessages: 0,
    activeConversations: 0,
    hourlyCounts: new Array<number>(24).fill(0),
    quarterHourCounts: new Array<number>(96).fill(0),
  };
  const api = getTimeMachineClient();
  if (!api?.getDayTimeline) {
    return {
      dateKey: input.dateKey,
      dayStartSec: bounds.dayStartSec,
      dayEndSec: bounds.dayEndSec,
      baseConversations: [],
      events: [],
      truncated: false,
      summary: emptySummary,
    };
  }

  const raw = (await api.getDayTimeline.query(input)) as AnyRecord | null | undefined;
  const baseRaw = Array.isArray(raw?.baseConversations)
    ? (raw.baseConversations as AnyRecord[])
    : [];
  const eventsRaw = Array.isArray(raw?.events) ? (raw.events as AnyRecord[]) : [];
  const events: TimeMachineDayEvent[] = eventsRaw
    .map((ev) => ({
      sendTime: Number(ev.sendTime ?? 0),
      timeText: typeof ev.timeText === 'string' ? ev.timeText : '',
      kind: normalizeConvKind(ev.kind),
      conv: String(ev.conv ?? ''),
      convName: String(ev.convName ?? ev.conv ?? ''),
      convUin: typeof ev.convUin === 'string' ? ev.convUin : '',
      convAvatarUrl: typeof ev.convAvatarUrl === 'string' ? ev.convAvatarUrl : null,
      msgId: String(ev.msgId ?? ''),
      msgSeq: String(ev.msgSeq ?? '0'),
      senderUid: String(ev.senderUid ?? ''),
      senderUin: String(ev.senderUin ?? ''),
      senderName: String(ev.senderName ?? ''),
      isSelf: Boolean(ev.isSelf),
      previewText: String(ev.previewText ?? ''),
    }))
    .sort((a, b) =>
      a.sendTime !== b.sendTime ? a.sendTime - b.sendTime : a.msgId.localeCompare(b.msgId),
    );

  const rawSummary =
    raw?.summary && typeof raw.summary === 'object' ? (raw.summary as AnyRecord) : null;
  const hourlyCounts =
    Array.isArray(rawSummary?.hourlyCounts) && rawSummary.hourlyCounts.length === 24
      ? rawSummary.hourlyCounts.map((n) => Number(n) || 0)
      : emptySummary.hourlyCounts;
  const quarterHourCounts =
    Array.isArray(rawSummary?.quarterHourCounts) && rawSummary.quarterHourCounts.length === 96
      ? rawSummary.quarterHourCounts.map((n) => Number(n) || 0)
      : emptySummary.quarterHourCounts;

  return {
    dateKey: typeof raw?.dateKey === 'string' ? raw.dateKey : input.dateKey,
    dayStartSec: Number(raw?.dayStartSec ?? bounds.dayStartSec),
    dayEndSec: Number(raw?.dayEndSec ?? bounds.dayEndSec),
    baseConversations: baseRaw.map(normalizeConvItem),
    events,
    truncated: Boolean(raw?.truncated),
    summary: {
      totalMessages: Number(rawSummary?.totalMessages ?? events.length),
      c2cMessages: Number(rawSummary?.c2cMessages ?? 0),
      groupMessages: Number(rawSummary?.groupMessages ?? 0),
      datalineMessages: Number(rawSummary?.datalineMessages ?? 0),
      activeConversations: Number(rawSummary?.activeConversations ?? 0),
      hourlyCounts,
      quarterHourCounts,
    },
  };
}

export async function fetchTimeMachineConversationsAsOf(
  input: {
    asOfSec: number;
    limit?: number;
    includeDataline?: boolean;
    hiddenConvs?: string[];
    deletedConvs?: string[];
  } & TimeMachineAccountBinding,
): Promise<TimeMachineConversationItem[]> {
  const api = getTimeMachineClient();
  if (!api?.listConversationsAsOf) return [];
  const raw = (await api.listConversationsAsOf.query(input)) as
    | AnyRecord
    | unknown[]
    | null
    | undefined;
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.conversations)
      ? raw.conversations
      : Array.isArray(raw?.items)
        ? raw.items
        : [];
  return items
    .map((item) => normalizeConvItem(item as AnyRecord))
    .filter((item) => item.lastSendTime <= input.asOfSec);
}

export async function fetchTimeMachineMessagesAsOf(
  input: {
    kind: TimeMachineConvKind;
    conv: string;
    asOfSec: number;
    beforeSendTime?: number;
    beforeMsgId?: string;
    limit?: number;
  } & TimeMachineAccountBinding,
): Promise<TimeMachineMessagesPage> {
  const api = getTimeMachineClient();
  if (!api?.getMessagesAsOf) {
    return {
      kind: input.kind,
      conv: input.conv,
      asOfSec: input.asOfSec,
      messages: [],
      hasMore: false,
      nextBeforeSendTime: null,
      nextBeforeMsgId: null,
    };
  }
  const raw = (await api.getMessagesAsOf.query(input)) as AnyRecord | null | undefined;
  const list = Array.isArray(raw?.messages)
    ? (raw.messages as AnyRecord[])
    : Array.isArray(raw?.items)
      ? (raw.items as AnyRecord[])
      : [];

  // 严格前端防线：任何晚于 asOfSec 的消息一律拦截，绝不泄漏未来内容。
  const messages: TimeMachineMessageItem[] = list
    .map((row) => {
      const sendTime = Number(row.sendTime ?? 0);
      return {
        kind: normalizeConvKind(row.kind ?? input.kind),
        conv: String(row.conv ?? input.conv),
        msgId: String(row.msgId ?? ''),
        msgSeq: String(row.msgSeq ?? '0'),
        msgRandom: String(row.msgRandom ?? ''),
        clientSeq: typeof row.clientSeq === 'string' ? row.clientSeq : undefined,
        sendTime,
        sendTimeText: typeof row.sendTimeText === 'string' ? row.sendTimeText : String(sendTime),
        senderUid: String(row.senderUid ?? ''),
        senderUin: String(row.senderUin ?? ''),
        senderName: String(row.senderName ?? ''),
        isSelf: Boolean(row.isSelf),
        elements: Array.isArray(row.elements) ? row.elements : [],
        previewText: String(row.previewText ?? ''),
        decoration:
          row.decoration && typeof row.decoration === 'object'
            ? (row.decoration as TimeMachineMessageItem['decoration'])
            : undefined,
        setEmojiList: Array.isArray(row.setEmojiList)
          ? (row.setEmojiList as TimeMachineMessageItem['setEmojiList'])
          : undefined,
        emptyKind: row.emptyKind as TimeMachineMessageItem['emptyKind'],
        sendType: row.sendType != null ? String(row.sendType) : undefined,
      };
    })
    .filter((m) => m.sendTime <= input.asOfSec);

  return {
    kind: normalizeConvKind(raw?.kind ?? input.kind),
    conv: String(raw?.conv ?? input.conv),
    asOfSec: Number(raw?.asOfSec ?? input.asOfSec),
    messages,
    hasMore: Boolean(raw?.hasMore),
    nextBeforeSendTime: typeof raw?.nextBeforeSendTime === 'number' ? raw.nextBeforeSendTime : null,
    nextBeforeMsgId: typeof raw?.nextBeforeMsgId === 'string' ? raw.nextBeforeMsgId : null,
  };
}

export async function fetchTimeMachineCollectionsAsOf(
  input: {
    asOfSec: number;
    limit?: number;
    offset?: number;
  } & TimeMachineAccountBinding,
): Promise<TimeMachineCollectionsResult> {
  const api = getTimeMachineClient();
  if (!api?.getCollectionsAsOf) {
    return { asOfSec: input.asOfSec, items: [], total: 0, hasMore: false, available: false };
  }
  const raw = (await api.getCollectionsAsOf.query(input)) as AnyRecord | null | undefined;
  const list = Array.isArray(raw?.items) ? (raw.items as AnyRecord[]) : [];
  const items: TimeMachineCollectionItem[] = list
    .map((row) => {
      const createTimeSec = Number(row.createTimeSec ?? row.createTime ?? 0);
      const collectTimeSec = Number(row.collectTimeSec ?? row.collectTime ?? createTimeSec);
      const effectiveTimeSec = Number(row.effectiveTimeSec ?? collectTimeSec ?? createTimeSec);
      return {
        cid: String(row.cid ?? ''),
        type: Number(row.type ?? 0),
        kind: String(row.kind ?? 'text'),
        createTimeSec,
        collectTimeSec,
        effectiveTimeSec,
        authorName: String(row.authorName ?? ''),
        authorUin: String(row.authorUin ?? ''),
        groupName: String(row.groupName ?? ''),
        title: String(row.title ?? ''),
        previewText: String(row.previewText ?? row.text ?? row.summary ?? ''),
        text: String(row.text ?? ''),
        link: (row.link as TimeMachineCollectionItem['link']) ?? null,
        gallery: (row.gallery as TimeMachineCollectionItem['gallery']) ?? null,
        audio: (row.audio as TimeMachineCollectionItem['audio']) ?? null,
        video: (row.video as TimeMachineCollectionItem['video']) ?? null,
        file: (row.file as TimeMachineCollectionItem['file']) ?? null,
        location: (row.location as TimeMachineCollectionItem['location']) ?? null,
        richMedia: (row.richMedia as TimeMachineCollectionItem['richMedia']) ?? null,
      };
    })
    .filter((item) => item.effectiveTimeSec <= 0 || item.effectiveTimeSec <= input.asOfSec);

  return {
    asOfSec: Number(raw?.asOfSec ?? input.asOfSec),
    items,
    total: Number(raw?.total ?? items.length),
    hasMore: Boolean(raw?.hasMore),
    available: raw?.available !== false,
  };
}

export async function fetchTimeMachineProfileSnapshotAsOf(
  input: {
    asOfSec: number;
    targetUin?: string;
    targetUid?: string;
    allowOnlineCache?: boolean;
  } & TimeMachineAccountBinding,
): Promise<TimeMachineProfileSnapshot> {
  const fallbackField: TimeMachineProfileFieldValue = {
    value: null,
    fidelity: 'unavailable',
    recordedAt: null,
    note: '',
  };
  const api = getTimeMachineClient();
  if (!api?.getProfileSnapshotAsOf) {
    return {
      asOfSec: input.asOfSec,
      dateKey: todayBeijingDateKey(input.asOfSec * 1000),
      isSelf: !input.targetUin && !input.targetUid,
      targetUin: input.targetUin ?? '',
      targetUid: input.targetUid ?? '',
      fidelity: 'unavailable',
      note: '本地未检测到该日期的资料快照记录',
      nick: fallbackField,
      remark: fallbackField,
      avatarUrl: fallbackField,
      signature: fallbackField,
      observedChanges: [],
    };
  }

  const raw = (await api.getProfileSnapshotAsOf.query(input)) as AnyRecord | null | undefined;
  const changesRaw = Array.isArray(raw?.observedChanges)
    ? (raw.observedChanges as AnyRecord[])
    : [];

  return {
    asOfSec: Number(raw?.asOfSec ?? input.asOfSec),
    dateKey:
      typeof raw?.dateKey === 'string' ? raw.dateKey : todayBeijingDateKey(input.asOfSec * 1000),
    isSelf: Boolean(raw?.isSelf ?? (!input.targetUin && !input.targetUid)),
    targetUin: String(raw?.targetUin ?? input.targetUin ?? ''),
    targetUid: String(raw?.targetUid ?? input.targetUid ?? ''),
    fidelity: normalizeFidelity(raw?.fidelity),
    note: typeof raw?.note === 'string' ? raw.note : '',
    nick: normalizeProfileField(raw?.nick),
    remark: normalizeProfileField(raw?.remark),
    avatarUrl: normalizeProfileField(raw?.avatarUrl),
    signature: normalizeProfileField(raw?.signature),
    observedChanges: changesRaw
      .map((c) => ({
        field: String(c.field ?? ''),
        value: String(c.value ?? ''),
        observedAt: Number(c.observedAt ?? 0),
      }))
      .filter((c) => c.observedAt <= input.asOfSec),
    cacheStatus:
      raw?.cacheStatus && typeof raw.cacheStatus === 'object'
        ? {
            avatarTimelineCached: Boolean((raw.cacheStatus as AnyRecord).avatarTimelineCached),
            signatureTimelineCached: Boolean(
              (raw.cacheStatus as AnyRecord).signatureTimelineCached,
            ),
            refreshedOnline: Boolean((raw.cacheStatus as AnyRecord).refreshedOnline),
          }
        : undefined,
  };
}

export async function fetchTimeMachineQzoneAsOf(
  input: {
    dateKey: string;
    allowOnline?: boolean;
    maxPages?: number;
  } & TimeMachineAccountBinding,
): Promise<TimeMachineQzoneResult> {
  const api = getTimeMachineClient();
  if (!api?.getQzoneAsOf) {
    return {
      dateKey: input.dateKey,
      status: 'offline',
      note: '空间历史接口暂不可用',
      posts: [],
      fromCache: false,
    };
  }
  const raw = (await api.getQzoneAsOf.query(input)) as AnyRecord | null | undefined;
  const status =
    raw?.status === 'loaded' ||
    raw?.status === 'empty' ||
    raw?.status === 'offline' ||
    raw?.status === 'out_of_range'
      ? raw.status
      : 'empty';
  const postsRaw = Array.isArray(raw?.posts) ? (raw.posts as AnyRecord[]) : [];
  const posts: TimeMachineQzonePost[] = postsRaw.map((p) => {
    const rawVideos = Array.isArray(p.videos) ? p.videos : [];
    const videos = rawVideos
      .map((v) => {
        if (typeof v === 'string') return { videoUrl: v };
        if (v && typeof v === 'object') {
          const obj = v as AnyRecord;
          return {
            coverUrl: typeof obj.coverUrl === 'string' ? obj.coverUrl : undefined,
            videoUrl: typeof obj.videoUrl === 'string' ? obj.videoUrl : undefined,
            duration: typeof obj.duration === 'number' ? obj.duration : undefined,
          };
        }
        return null;
      })
      .filter((v): v is NonNullable<typeof v> => v !== null);

    let repost: TimeMachineQzonePost['repost'] = null;
    if (p.repost && typeof p.repost === 'object') {
      const r = p.repost as AnyRecord;
      const nickname =
        typeof r.nickname === 'string'
          ? r.nickname
          : typeof r.authorName === 'string'
            ? r.authorName
            : undefined;
      const uin =
        typeof r.uin === 'string'
          ? r.uin
          : typeof r.authorUin === 'string'
            ? r.authorUin
            : undefined;
      repost = {
        tid: typeof r.tid === 'string' ? r.tid : undefined,
        uin,
        nickname,
        authorName: nickname,
        authorUin: uin,
        content: typeof r.content === 'string' ? r.content : undefined,
        images: Array.isArray(r.images)
          ? r.images.filter((img): img is string => typeof img === 'string')
          : undefined,
      };
    }

    return {
      tid: String(p.tid ?? p.id ?? ''),
      time: Number(p.time ?? p.createdAt ?? 0),
      timeText: typeof p.timeText === 'string' ? p.timeText : '',
      content: String(p.content ?? ''),
      images: Array.isArray(p.images)
        ? p.images.filter((img): img is string => typeof img === 'string')
        : [],
      videos,
      commentNum: typeof p.commentNum === 'number' ? p.commentNum : null,
      forwardNum: typeof p.forwardNum === 'number' ? p.forwardNum : null,
      isPrivate: Boolean(p.isPrivate),
      authorUin: String(p.authorUin ?? ''),
      authorName: String(p.authorName ?? ''),
      source:
        p.source === 'memories' || p.source === 'msglist' || p.source === 'cache'
          ? p.source
          : 'cache',
      repost,
    };
  });

  return {
    dateKey: typeof raw?.dateKey === 'string' ? raw.dateKey : input.dateKey,
    status,
    note: typeof raw?.note === 'string' ? raw.note : '',
    posts,
    fromCache: Boolean(raw?.fromCache),
    scannedThroughSec: typeof raw?.scannedThroughSec === 'number' ? raw.scannedThroughSec : null,
    pagesScanned: typeof raw?.pagesScanned === 'number' ? raw.pagesScanned : undefined,
  };
}

/** 尝试从「那年今日」后端拉取一个有真实历史记录的随机北京日期，失败时返回 null。 */
export async function fetchRandomHistoricalDateKey(): Promise<string | null> {
  try {
    type RandomDayRes = {
      year?: number;
      month?: number;
      day?: number;
      dateKey?: string;
    } | null;
    const account = (
      client as unknown as {
        account?: {
          onThisDay?: {
            randomDay?: {
              mutate?: (input?: Record<string, unknown>) => Promise<RandomDayRes>;
              query?: (input?: Record<string, unknown>) => Promise<RandomDayRes>;
            };
          };
        };
      }
    )?.account;
    const proc = account?.onThisDay?.randomDay;
    const res = proc?.mutate ? await proc.mutate({}) : await proc?.query?.({});
    if (!res) return null;
    if (typeof res.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(res.dateKey)) {
      return res.dateKey;
    }
    if (res.year && res.month && res.day) {
      return `${res.year}-${String(res.month).padStart(2, '0')}-${String(res.day).padStart(2, '0')}`;
    }
    return null;
  } catch {
    return null;
  }
}
