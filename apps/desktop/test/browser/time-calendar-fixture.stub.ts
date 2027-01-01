import type { CalendarTarget } from '@weq/service/conversation-calendar';
import { calendarMonthDays } from '@weq/service/conversation-calendar';

/** 脱敏夹具：一组私聊与群聊的 2025/2024 同日记忆，用于真实挂载时光日历。 */
const TARGETS: CalendarTarget[] = [
  {
    kind: 'c2c',
    conv: 'u_lin',
    name: '林同学',
    avatar: null,
    ancestors: [],
  },
  {
    kind: 'group',
    conv: '88888',
    name: '周末徒步群',
    avatar: null,
    ancestors: [],
  },
];

const anchorTime = Date.parse('2025-05-20T18:30:00+08:00') / 1000;
const missingTarget = new URLSearchParams(location.search).get('missing') === '1';

// 1×1 的脱敏占位图，供照片胶囊与照片墙使用，避免触网。
const FIXTURE_PHOTO =
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="420"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7cc4fa"/><stop offset="1" stop-color="#5b8def"/></linearGradient></defs><rect width="640" height="420" fill="url(#g)"/><circle cx="470" cy="110" r="46" fill="#fff" fill-opacity="0.5"/><text x="40" y="360" font-size="44" fill="#fff" font-family="sans-serif">脱敏照片夹具</text></svg>',
  );

function makeSlice(year: number, dateKey: string) {
  return {
    year,
    dateKey,
    yearsAgo: 2026 - year,
    eraLabel: `${2026 - year} 年前`,
    totalMessages: 6,
    c2cMessages: 2,
    groupMessages: 4,
    activeConversations: 2,
    expiredPhotoCount: 0,
    conversations: [
      {
        kind: 'c2c',
        conv: 'u_lin',
        uin: '10002',
        name: '林同学',
        avatarUrl: null,
        messageCount: 2,
        sentCount: 1,
        firstMsgId: '200',
        firstMsgSeq: '20',
        firstSendTime: anchorTime,
        sampleMsgId: '205',
        sampleMsgSeq: '25',
        sampleSendTime: anchorTime,
      },
    ],
    photos: [
      {
        id: `photo-${year}-1`,
        anchorId: `photo-${year}-1`,
        fileName: 'fixture-photo.svg',
        fileToken: 'fixture',
        thumbnailUrl: FIXTURE_PHOTO,
        localPath: FIXTURE_PHOTO,
        directUrl: FIXTURE_PHOTO,
        imgWidth: 640,
        imgHeight: 420,
        fileSize: 1024,
        kind: 'c2c',
        conv: 'u_lin',
        convName: '林同学',
        senderName: '林同学',
        senderUid: 'u_lin',
        senderUin: '10002',
        msgId: '207',
        msgSeq: '27',
        sendTime: anchorTime + 60,
        timeText: '18:31',
      },
    ],
    highlights: [
      {
        id: `group:88888:205`,
        anchorId: `highlight-${year}-205`,
        kind: 'group',
        conv: '88888',
        convName: '周末徒步群',
        convUin: '88888',
        msgId: '205',
        msgSeq: '25',
        sendTime: anchorTime,
        senderName: '我',
        senderUid: 'u_self',
        text: `这是 ${year} 年的精选回忆，那天我们聊到很晚。`,
        timeText: '18:30',
        contextBefore: [{ senderName: '我', isSelf: true, text: '今天天气超好' }],
        contextAfter: [{ senderName: '林同学', isSelf: false, text: '好呀，六点见' }],
      },
    ],
    recalledMessages: [
      {
        id: `egg-recall-${year}`,
        senderName: '林同学',
        text: '这是一条默认折叠的撤回彩蛋',
        timeText: '18:31',
      },
    ],
    firstSeenMemes: [
      {
        id: `meme-${year}-1`,
        label: '新表情第一次出现',
        firstConvType: 'c2c',
        firstConvId: 'u_lin',
        firstConvName: '林同学',
        firstSenderName: '我',
        firstTime: anchorTime,
        firstMsgId: '206',
        firstMsgSeq: '26',
        text: `这是 ${year} 年第一次出现的表情`,
        timeText: '18:32',
      },
    ],
  };
}

const memoryByDate = new Map<string, ReturnType<typeof makeMemoryResponse>>();

function makeMemoryResponse(month: number, day: number) {
  const y2025 = `2025-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const y2024 = `2024-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return {
    month,
    day,
    todayYear: 2026,
    todayMonth: 5,
    todayDay: 20,
    isToday: month === 5 && day === 20,
    isBlindBox: false,
    totalYears: 2,
    earliestYear: 2024,
    totalMessagesAcrossYears: 12,
    hasAnyHistory: true,
    birthdays: [],
    years: [makeSlice(2025, y2025), makeSlice(2024, y2024)],
  };
}

function memoryFor(month: number, day: number) {
  const key = `${month}-${day}`;
  if (!memoryByDate.has(key)) memoryByDate.set(key, makeMemoryResponse(month, day));
  return memoryByDate.get(key)!;
}

function singleDaySnapshot(dayInput?: string) {
  const now = new Date(Date.now() + 8 * 3600_000);
  const today = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
  const day = dayInput ?? today;
  const month = day.slice(0, 7);
  const anchor = { id: '205', seq: '25', time: anchorTime };
  const kinds = ['c2c', 'group'];
  return {
    enabledKinds: kinds,
    controls: {
      month: { state: 'complete', disabled: false },
      day: { state: 'complete', disabled: false },
    },
    hasPending: false,
    days: calendarMonthDays(month).map(({ day: value }) => ({
      day: value,
      count: value === day ? 6 : 0,
      complete: true,
      errors: [],
    })),
    progress: { completedSources: 2, totalSources: 2, failedSources: 0 },
    dayProgress: { completedSources: 2, totalSources: 2, count: 6 },
    complete: true,
    cancelled: false,
    rows: [
      {
        target: TARGETS[0],
        anchor,
        lastTime: anchorTime,
        count: 6,
      },
    ],
    totalRows: 1,
  };
}

const rawClient = {
  account: {
    calendarOverview: {
      start: { mutate: async () => ({ id: 'fixture-job', background: false }) },
      poll: { query: async (input: { day?: string }) => singleDaySnapshot(input?.day) },
      stop: { mutate: async () => true },
      background: { mutate: async () => ({ taskId: 'fixture-job' }) },
      control: { mutate: async () => true },
      locate: {
        mutate: async () => ({
          target: TARGETS[0],
          anchor: { id: '205', seq: '25', time: anchorTime },
        }),
      },
      personHistory: {
        preview: { query: async () => ({ mode: 'qq', items: [], hasMore: false }) },
      },
      dayPreview: {
        query: async ({ cursor, limit = 50 }: { cursor?: { offset?: number }; limit?: number }) => {
          const offset = cursor?.offset ?? 0;
          const total = 420;
          const items = Array.from(
            { length: Math.min(limit, Math.max(0, total - offset)) },
            (_, idx) => {
              const seq = total - offset - idx;
              return {
                // 目标消息放在最旧的一页，验证自动翻页后能准确滚到它。
                msgId: seq === 25 && !missingTarget ? '205' : String(1000 + seq),
                msgSeq: String(seq),
                sendTime: anchorTime + seq,
                sendName: seq % 2 === 0 ? '我' : '林同学',
                senderName: seq % 2 === 0 ? '我' : '林同学',
                sendMemberName: seq % 2 === 0 ? '我' : '林同学',
                senderUid: seq % 2 === 0 ? 'u_self' : 'u_lin',
                senderUin: seq % 2 === 0 ? '10001' : '10002',
                self: seq % 2 === 0,
                elements: [{ type: 'text', data: { textContent: `第 ${seq} 条脱敏测试消息` } }],
              };
            },
          );
          return {
            mode: 'qq',
            items,
            hasMore: offset + items.length < total,
            nextCursor: offset + items.length < total ? { offset: offset + items.length } : null,
            deletedIds: [],
            hiddenIds: [],
          };
        },
      },
    },
    resolveReplySeq: { query: async () => null },
    onThisDay: {
      getDay: {
        useQuery: (input: { month?: number; day?: number }) => ({
          data: memoryFor(input?.month ?? 5, input?.day ?? 20),
          isLoading: false,
          isError: false,
          error: null,
          isFetching: false,
          refetch: async () => undefined,
        }),
      },
      getMonthMarks: {
        useQuery: () => ({
          data: { year: 2025, month: 5, days: {}, dayList: [] },
          isLoading: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        }),
      },
      getOnlineEnrichment: {
        useQuery: () => ({
          data: null,
          isLoading: false,
          error: null,
          refetch: async () => undefined,
        }),
      },
      availableYears: {
        useQuery: () => ({
          data: [2026, 2025, 2024],
          isLoading: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        }),
      },
      randomDay: {
        useMutation: () => ({
          isLoading: false,
          mutateAsync: async () => makeMemoryResponse(10, 1),
        }),
      },
    },
    analysisPeerDirectory: {
      useQuery: () => ({
        data: [],
        isLoading: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      }),
    },
    analysisGroupDirectory: {
      useQuery: () => ({
        data: [],
        isLoading: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      }),
    },
    listProfiles: {
      useQuery: () => ({
        data: [],
        isLoading: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      }),
    },
  },
};

const rawTrpc = {
  useUtils: () => ({
    account: {
      onThisDay: {
        getDay: { invalidate: async () => undefined },
      },
    },
  }),
  account: {
    calendarOverview: {
      personTargets: {
        useQuery: () => ({
          data: { uid: '', uin: '', groups: [] },
          isSuccess: true,
          isLoading: false,
        }),
      },
    },
    analysisPeerDirectory: {
      useQuery: () => ({
        data: [],
        isLoading: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      }),
    },
    listProfiles: {
      useQuery: () => ({
        data: [],
        isLoading: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      }),
    },
    listGroupEssenceSeqs: {
      useQuery: () => ({
        data: [],
        isLoading: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      }),
    },
    getAccountConfig: { useQuery: () => idleResult() },
    intentSense: {
      getStatus: {
        useQuery: () => ({
          data: undefined,
          isLoading: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        }),
      },
    },
    onThisDay: {
      getDay: {
        useQuery: (input: { month?: number; day?: number }) => ({
          data: memoryFor(input?.month ?? 5, input?.day ?? 20),
          isLoading: false,
          isError: false,
          error: null,
          isFetching: false,
          refetch: async () => undefined,
        }),
      },
      getMonthMarks: {
        useQuery: () => ({
          data: { year: 2025, month: 5, days: {}, dayList: [] },
          isLoading: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        }),
      },
      getOnlineEnrichment: {
        useQuery: () => ({
          data: null,
          isLoading: false,
          error: null,
          refetch: async () => undefined,
        }),
      },
      availableYears: {
        useQuery: () => ({
          data: [2026, 2025, 2024],
          isLoading: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        }),
      },
      randomDay: {
        useMutation: () => ({
          isLoading: false,
          mutateAsync: async () => makeMemoryResponse(10, 1),
        }),
      },
    },
  },
};

function idleResult() {
  return {
    data: undefined,
    isLoading: false,
    isError: false,
    error: null,
    refetch: async () => undefined,
  };
}

function looseTrpc(target: Record<string, unknown>): unknown {
  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) {
        const value = obj[prop as string];
        return value && typeof value === 'object' && !Array.isArray(value)
          ? looseTrpc(value as Record<string, unknown>)
          : value;
      }
      if (prop === 'useQuery') return () => idleResult();
      if (prop === 'useMutation')
        return () => ({ isLoading: false, mutateAsync: async () => undefined });
      if (prop === 'useUtils') return () => idleTree();
      if (typeof prop !== 'string') return undefined;
      return looseTrpc({});
    },
  });
}

function idleTree(): unknown {
  const fn: unknown = () => undefined;
  return new Proxy(fn as object, {
    get(_obj, prop) {
      if (prop === 'then') return undefined;
      return idleTree();
    },
    apply() {
      return Promise.resolve(undefined);
    },
  });
}

function looseClient(target: Record<string, unknown>): unknown {
  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) {
        const value = obj[prop as string];
        return value && typeof value === 'object' && !Array.isArray(value)
          ? looseClient(value as Record<string, unknown>)
          : value;
      }
      if (typeof prop !== 'string') return undefined;
      if (prop === 'query' || prop === 'mutate') return async () => undefined;
      return looseClient({});
    },
  });
}

export const client = looseClient(rawClient as Record<string, unknown>);
export const trpc = looseTrpc(rawTrpc as Record<string, unknown>);
export { TARGETS };
