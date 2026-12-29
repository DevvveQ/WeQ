import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ShowMessageSeqContext,
  ShowMessageTimeContext,
} from '../src/renderer/src/components/MessageProvenance.shared';
import { ChatPane } from '../src/renderer/src/im-template/template/chatPane';
import { ChatMainContent } from '../src/renderer/src/im-template/template/chatMainContent';
import { MessageRow } from '../src/renderer/src/im-template/template/messageRow';
import { defaultConversationPreference } from '../src/renderer/src/im-template/template/preferences';
import { createTemplateDemoData } from './support/templateDemoData';
import { messagePerformanceSnapshot } from '../src/renderer/src/lib/messagePerformance';
import { acceptPreferences } from '../src/renderer/src/lib/clientPreferences';
import { useStableCallback } from '../src/renderer/src/hooks/useStableCallback';
import { mergeRefreshedWindow } from '../src/renderer/src/lib/conversationRefresh';
import {
  messageGroups,
  messageGroupSpans,
  selectedMessageLayout,
  stickyAvatarSpans,
  stickyAvatarTrackBounds,
  visibleMessageGroupSpans,
} from '../src/renderer/src/im-template/template/chatTimelineModel';
import { estimateTimelineRowHeight } from '../src/renderer/src/lib/timelinePreload';
import type { Message } from '../src/renderer/src/im-template/template/types';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => proxy(), {
      get: (_target, key) =>
        key === 'useQuery'
          ? () => ({ data: undefined, isLoading: false })
          : key === 'useMutation'
            ? () => ({ mutate: vi.fn(), isLoading: false })
            : proxy(),
    });
  return { trpc: proxy(), client: proxy() };
});
afterEach(() => vi.unstubAllGlobals());

it('连续分组纳入本地发送占位，仍按身份、时间与时间线分界拆组', () => {
  const row = (seq: number, patch: Partial<Message> = {}): Message => ({
    id: String(seq),
    msgSeq: String(seq),
    conversationId: 'fixture',
    senderId: 'sender-a',
    senderUid: 'uid-a',
    body: '合成消息',
    createdAt: '2026-11-20T23:59:59+08:00',
    ...patch,
  });
  const positions = (messages: Message[]) => [
    ...messageGroups(messages, {
      standalone: (message) => message.id === 'deleted',
      breakBefore: (_previous, message) => message.id === 'unread',
    }),
  ];
  expect(positions([row(1), row(2), row(3)])).toEqual(['first', 'middle', 'last']);
  expect(
    positions([
      row(1),
      row(2, { recall: { revokeUid: 'uid-a', sameSender: true, recallTs: 1795188000 } }),
      row(3),
    ]),
  ).toEqual(['first', 'middle', 'last']);
  expect(
    positions([
      row(1, { qqElements: [{ type: 'reply', data: {} }] }),
      row(2, { qqElements: [{ type: 'file', data: {} }] }),
      row(3, { qqElements: [{ type: 'reply', data: {} }] }),
    ]),
  ).toEqual(['first', 'middle', 'last']);
  expect(
    positions([
      row(1),
      row(2, { msgSeq: '', senderUid: undefined, optimistic: 'sending' }),
      row(3, { msgSeq: '', senderUid: undefined, optimistic: 'queued' }),
    ]),
  ).toEqual(['first', 'middle', 'last']);
  expect(
    positions([
      row(1, { optimistic: 'sent' }),
      row(2, { msgSeq: '', optimistic: 'failed' }),
      row(3, { msgSeq: '', optimistic: 'sent', optimisticRejected: true }),
    ]),
  ).toEqual(['first', 'middle', 'last']);
  expect(
    positions([
      row(1, { historicalSenderName: '旧称呼' }),
      row(2, { optimistic: 'sending' }),
      row(3, { historicalSenderName: '新称呼' }),
    ]),
  ).toEqual(['first', 'last', undefined]);
  for (const separated of [
    [row(1), row(2, { senderUid: 'uid-b' })],
    [row(1, { historicalSenderName: '旧称呼' }), row(2)],
    [row(1), row(2, { createdAt: '2026-11-21T00:00:00+08:00' })],
    [row(1), row(2, { createdAt: '2026-11-20T23:59:58+08:00' })],
    [row(1), row(2, { createdAt: '2026-11-20T23:54:59+08:00', optimistic: 'queued' })],
    [row(1, { createdAt: '2026-11-20T23:54:59+08:00' }), row(2)],
    [row(1), row(2, { id: 'unread' })],
    [row(1), row(2, { id: 'deleted' }), row(3)],
    [row(1), row(2, { qqElements: [{ type: 'grayTipRevoke', data: {} }] }), row(3)],
  ])
    expect(positions(separated)).toEqual(separated.map(() => undefined));
});

it('聊天长图从实际选区重建组首和时间分隔', () => {
  const [first, second, third, fourth] = ['1', '2', '3', '4'].map(
    (id): Message => ({
      id,
      conversationId: 'fixture',
      senderId: 'author',
      body: id,
      createdAt: '2026-11-20T23:59:59+08:00',
    }),
  ) as [Message, Message, Message, Message];
  const layout = (selection: Message[]) =>
    selectedMessageLayout(selection, [first, second, third, fourth], {
      group: true,
      standalone: () => false,
      breakBefore: () => false,
    });

  expect(layout([second, third])).toEqual([
    { groupPosition: 'first', showTime: true },
    { groupPosition: 'last', showTime: false },
  ]);
  expect(layout([second, fourth])).toEqual([
    { groupPosition: undefined, showTime: true },
    { groupPosition: undefined, showTime: true },
  ]);
});

it('屏蔽的群消息保留定位锚点，逐条展开可重新折叠，恢复默认后直接显示正文', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  const { user, conversations } = createTemplateDemoData();
  const group = conversations.find((row) => row.type === 'group')!;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onToggleSelect = vi.fn();
  const render = (
    id: string,
    memberShielded = true,
    senderId = 'u_member',
    selectionMode = false,
    memberShieldScope = 'source-a',
  ) =>
    act(() =>
      root.render(
        h(MessageRow, {
          user,
          conversation: group,
          memberShielded,
          memberShieldScope,
          selectionMode,
          onToggleSelect,
          message: {
            id,
            conversationId: group.id,
            senderId,
            senderUid: senderId,
            body: '本群消息正文',
            createdAt: '2026-11-20T23:59:59+08:00',
          },
        }),
      ),
    );
  try {
    render('1');
    expect(host.textContent).not.toContain('本群消息正文');
    const findToggle = () => host.querySelector<HTMLButtonElement>('.weq-member-shielded button')!;
    expect(findToggle().getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelectorAll('[data-message-id="1"]')).toHaveLength(1);
    act(() => findToggle().click());
    expect(host.textContent).toContain('本群消息正文');
    expect(host.querySelectorAll('[data-message-id="1"]')).toHaveLength(1);
    act(() => findToggle().click());
    expect(host.textContent).not.toContain('本群消息正文');
    render('1', true, 'u_member', true);
    expect(host.textContent).not.toContain('本群消息正文');
    expect(findToggle().getAttribute('data-weq-selection-id')).toBe('1');
    act(() => findToggle().click());
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain('本群消息正文');
    render('1');
    act(() => findToggle().click());
    render('1', true, 'u_other');
    expect(host.textContent).not.toContain('本群消息正文');
    act(() => findToggle().click());
    render('2');
    expect(host.textContent).not.toContain('本群消息正文');
    act(() => findToggle().click());
    render('2', true, 'u_member', false, 'source-b');
    expect(host.textContent).not.toContain('本群消息正文');
    render('2');
    expect(host.textContent).not.toContain('本群消息正文');
    render('2', false);
    expect(host.textContent).toContain('本群消息正文');
    render('3', true, user.id);
    expect(host.textContent).toContain('本群消息正文');
    expect(findToggle()).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('独立消息预览从会话解析实际作者，沿用聊天的时间标签', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  const { user, conversations } = createTemplateDemoData();
  const conversation = conversations.find((row) => row.type === 'direct')!;
  const sender = conversation.otherUser!;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        h(MessageRow, {
          user,
          conversation,
          alwaysShowSenderName: true,
          alwaysShowTime: true,
          message: {
            id: 'm1',
            conversationId: conversation.id,
            senderId: sender.id,
            body: '对方消息',
            createdAt: '2026-11-20T23:59:59+08:00',
          },
        }),
      ),
    );
    expect(host.querySelector('.message-name')?.textContent).toBe(sender.displayName);
    expect(host.querySelector('.weq-message-provenance time')?.textContent).toBe('23:59:59');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each([undefined, '当时的群名片'])(
  '排队消息逐条收到 QQ 回声时，只有组首显示发送者和元数据（历史称呼 %s）',
  (historicalSenderName) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', new Storage());
    vi.stubGlobal('matchMedia', (query: string) =>
      Object.assign(new EventTarget(), { matches: query === '(prefers-reduced-motion: reduce)' }),
    );
    const demo = createTemplateDemoData();
    const conversation = demo.conversations.find((row) => row.type === 'group')!;
    const queued = [1, 2, 3].map(
      (id): Message => ({
        id: `local-${id}`,
        conversationId: conversation.id,
        senderId: demo.user.id,
        body: `消息 ${id}`,
        createdAt: `2026-11-20T23:00:00.${id}00+08:00`,
        optimistic: id === 1 ? 'sending' : 'queued',
      }),
    );
    const confirmed = queued.map(
      (message, index): Message => ({
        ...message,
        id: `qq-${index + 1}`,
        outgoingId: message.id,
        msgSeq: String(index + 11),
        createdAt: `2026-11-20T23:00:0${index + 1}+08:00`,
        optimistic: undefined,
        historicalSenderName,
      }),
    );
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const props = {
      user: demo.user,
      conversation,
      preference: defaultConversationPreference,
      groupConsecutiveMessages: true,
      loading: false,
      draft: '',
      onSend: vi.fn(),
      onDraftChange: vi.fn(),
      onDraftClear: vi.fn(),
      onBack: vi.fn(),
    };
    try {
      for (const messages of [
        queued,
        [confirmed[0]!, ...queued.slice(1)],
        [confirmed[0]!, { ...queued[1]!, optimistic: 'sent' as const, msgSeq: '12' }, queued[2]!],
        [confirmed[0]!, { ...confirmed[1]!, historicalSenderName: undefined }, queued[2]!],
        [...confirmed.slice(0, 2), { ...queued[2]!, optimistic: 'sending' as const }],
        confirmed,
      ]) {
        act(() =>
          root.render(
            h(
              ShowMessageTimeContext.Provider,
              { value: 'always' },
              h(
                ShowMessageSeqContext.Provider,
                { value: 'always' },
                h(ChatPane, { ...props, messages }),
              ),
            ),
          ),
        );
        for (const [index, message] of messages.entries()) {
          const row = host.querySelector(`[data-message-id="${message.id}"]`)!;
          expect(row.textContent).toContain(message.body);
          expect(Boolean(row.querySelector('.message-name')), message.id).toBe(index === 0);
          expect(Boolean(row.querySelector('.weq-message-provenance.is-side')), message.id).toBe(
            true,
          );
          expect(Boolean(row.querySelector('.avatar')), message.id).toBe(index === 0);
        }
      }
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  },
);

it('输入草稿不重画未变消息，编辑和前插只重画变化行', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  const demo = createTemplateDemoData();
  const conversation = demo.conversations.find((row) => row.type === 'direct')!;
  const messages = [1, 2].map((id) => ({
    id: String(id),
    msgId: String(id),
    msgSeq: String(id + 1),
    conversationId: conversation.id,
    senderId: conversation.otherUser.id,
    body: `fixture ${id}`,
    createdAt: '2026-10-25T12:00:00Z',
  }));
  const props = {
    user: demo.user,
    conversation,
    preference: defaultConversationPreference,
    messages,
    draft: '',
    loading: false,
    onSend: vi.fn(),
    onDraftChange: vi.fn(),
    onDraftClear: vi.fn(),
    onBack: vi.fn(),
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => root.render(h(ChatPane, props)));
    const initial = messagePerformanceSnapshot().counters.rowRenders;
    act(() => root.render(h(ChatPane, { ...props, draft: 'new draft' })));
    expect(messagePerformanceSnapshot().counters.rowRenders).toBe(initial);
    const edited = [messages[0]!, { ...messages[1]!, body: 'edited' }];
    act(() =>
      root.render(
        h(ChatPane, {
          ...props,
          draft: 'new draft',
          messages: edited,
        }),
      ),
    );
    expect(messagePerformanceSnapshot().counters.rowRenders).toBe(initial + 1);
    const older = { ...messages[0]!, id: '0', msgId: '0', msgSeq: '1', body: 'older' };
    const prepended = mergeRefreshedWindow(edited, structuredClone([older, ...edited]), 500);
    act(() => root.render(h(ChatPane, { ...props, draft: 'new draft', messages: prepended })));
    expect(messagePerformanceSnapshot().counters.rowRenders).toBe(initial + 2);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('前插同人发言时移动组头像，且只在缺口可见时拆组', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  const demo = createTemplateDemoData();
  const conversation = demo.conversations.find((row) => row.type === 'direct')!;
  const rows = [1, 2, 3].map((id) => ({
    id: String(id),
    msgId: String(id),
    msgSeq: String(id),
    conversationId: conversation.id,
    senderId: conversation.otherUser.id,
    body: `消息 ${id}`,
    createdAt: '2026-11-20T23:00:00+08:00',
  }));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (
    messages: Message[],
    overrides: Partial<Parameters<typeof ChatMainContent>[0]> = {},
  ) =>
    act(() =>
      root.render(
        h(ChatMainContent, {
          view: 'messages',
          user: demo.user,
          activeConversation: conversation,
          messages,
          loadingMessages: false,
          conversationPrefs: {},
          drafts: {},
          onSend: vi.fn(),
          onDraftChange: vi.fn(),
          onDraftClear: vi.fn(),
          onBackContact: vi.fn(),
          onBackGroup: vi.fn(),
          onBackConversation: vi.fn(),
          ...overrides,
        }),
      ),
    );
  const line = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
  const avatar = (id: string) => line(id).querySelector('.avatar');
  try {
    act(() =>
      acceptPreferences(
        { revision: 0, values: { groupConsecutiveMessages: false }, records: {} },
        false,
      ),
    );
    render(rows.slice(1));
    expect(avatar('3')).not.toBeNull();
    act(() =>
      acceptPreferences(
        { revision: 1, values: { groupConsecutiveMessages: true }, records: {} },
        false,
      ),
    );
    const old = line('2');
    expect(avatar('2')).not.toBeNull();
    expect(avatar('3')).toBeNull();
    render(rows);
    expect(line('2')).toBe(old);
    expect(avatar('1')).not.toBeNull();
    expect(avatar('2')).toBeNull();
    expect(avatar('3')).toBeNull();
    expect(line('2').textContent).toContain('消息 2');

    render([rows[0]!, rows[2]!]);
    expect(avatar('3')).toBeNull();
    expect(line('gap:1:3')).toBeNull();

    const jump = { missingJumpSeq: '2', onOpenGapMessages: vi.fn() };
    render([rows[0]!, rows[2]!], jump);
    expect(avatar('3')).not.toBeNull();
    expect(line('gap:1:3')).not.toBeNull();
    render([rows[0]!, rows[2]!], { ...jump, resolvedGapIds: new Set(['gap:1:3']) });
    expect(avatar('3')).toBeNull();
    expect(line('gap:1:3')).toBeNull();

    const multipleMissing = [rows[0]!, { ...rows[2]!, msgSeq: '4' }];
    render(multipleMissing);
    expect(avatar('3')).not.toBeNull();
    expect(line('gap:1:4')).not.toBeNull();
    render(multipleMissing, { resolvedGapIds: new Set(['gap:1:4']) });
    expect(avatar('3')).toBeNull();
    expect(line('gap:1:4')).toBeNull();
    act(() =>
      acceptPreferences(
        { revision: 2, values: { groupConsecutiveMessages: false }, records: {} },
        false,
      ),
    );
    expect(avatar('3')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    acceptPreferences({ revision: 3, values: {}, records: {} }, false);
    host.remove();
  }
});

it('行级回调引用稳定，但事件执行的是最新已提交的实现', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const values: string[] = [],
    callbacks: Array<unknown> = [];
  function Fixture({ name }: { name: string }) {
    const onClick = useStableCallback(() => values.push(name));
    callbacks.push(onClick);
    return h('button', { onClick }, 'event');
  }
  const host = document.createElement('div'),
    root = createRoot(host);
  document.body.append(host);
  try {
    act(() => root.render(h(Fixture, { name: 'first' })));
    act(() => host.querySelector('button')!.click());
    act(() => root.render(h(Fixture, { name: 'second' })));
    act(() => host.querySelector('button')!.click());
    expect(callbacks[0]).toBe(callbacks[1]);
    expect(values).toEqual(['first', 'second']);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('messageGroupSpans 提取跨行连续发言组范围，多图估算按模式切换', () => {
  expect(
    messageGroupSpans([undefined, 'first', 'middle', 'last', undefined, 'first', 'last']),
  ).toEqual([
    { firstRowIndex: 1, lastRowIndex: 3, firstMessageIndex: 1 },
    { firstRowIndex: 5, lastRowIndex: 6, firstMessageIndex: 5 },
  ]);
  const pics: Message = {
    id: 'm-pics',
    conversationId: 'c1',
    senderId: 'u1',
    body: '',
    createdAt: '2026-12-25T12:00:00+08:00',
    qqElements: [
      { type: 'pic', data: { width: 800, height: 800 } },
      { type: 'pic', data: { width: 800, height: 800 } },
      { type: 'pic', data: { width: 800, height: 800 } },
    ],
  };
  const gridHeight = estimateTimelineRowHeight(pics, { multiImageLayout: 'grid' });
  const sequenceHeight = estimateTimelineRowHeight(pics, { multiImageLayout: 'sequence' });
  expect(estimateTimelineRowHeight(pics)).toBe(sequenceHeight);
  expect(sequenceHeight).toBeGreaterThan(gridHeight);
});

it('吸顶头像轨道范围按 scrollMargin/holdOffset 换算到容器局部坐标并按连续区间只挂载相交分组', () => {
  const spans = messageGroupSpans([
    undefined,
    'first',
    'middle',
    'last',
    undefined,
    'first',
    'last',
    undefined,
    'first',
    'middle',
    'middle',
    'last',
  ]);
  expect(visibleMessageGroupSpans(spans, [2, 3, 4, 5, 6])).toEqual([
    { firstRowIndex: 1, lastRowIndex: 3, firstMessageIndex: 1 },
    { firstRowIndex: 5, lastRowIndex: 6, firstMessageIndex: 5 },
  ]);
  // 单个离屏保活行（如播放中的语音在 1，当前视口在 9..10）不会把中间未挂载的分组（5..6）一并挂载。
  expect(visibleMessageGroupSpans(spans, [1, 9, 10])).toEqual([
    { firstRowIndex: 1, lastRowIndex: 3, firstMessageIndex: 1 },
    { firstRowIndex: 8, lastRowIndex: 11, firstMessageIndex: 8 },
  ]);
  expect(visibleMessageGroupSpans(spans, [4])).toEqual([]);

  // measurementsCache 坐标含 scrollMargin（如桌面端 paddingTop=26），换算后轨道底边必须严格止于最后一条消息底边。
  const bounds = stickyAvatarTrackBounds({
    firstRowStart: 126,
    lastRowEnd: 244,
    scrollMargin: 26,
    holdOffset: 10,
    firstLineOffset: 24,
    lastRowSpacing: 18,
  });
  expect(bounds).toEqual({ top: 114, height: 76 });
  expect(bounds.top + bounds.height).toBe(244 - 26 - 10 - 18);

  // 异常估高导致高度非正时收敛为 0，不把轨道撑出最后一条消息之下。
  expect(
    stickyAvatarTrackBounds({
      firstRowStart: 200,
      lastRowEnd: 210,
      scrollMargin: 26,
      firstLineOffset: 12,
      lastRowSpacing: 18,
    }),
  ).toEqual({ top: 186, height: 0 });
});

it('stickyAvatarSpans 同时覆盖单条普通消息与连续发言组并跳过灰条及孤立续行', () => {
  const plain = (id: string): Message => ({
    id,
    conversationId: 'c1',
    senderId: 'u1',
    body: id,
    createdAt: '2026-12-26T01:00:00+08:00',
  });
  const grayTip: Message = {
    id: 'tip',
    conversationId: 'c1',
    senderId: '0',
    body: '',
    createdAt: '2026-12-26T01:00:00+08:00',
    qqElements: [{ type: 'grayTipRevoke', data: { text: '撤回了一条消息' } }],
  };
  const messages = [
    plain('m0'),
    grayTip,
    plain('m2'),
    plain('m3'),
    plain('m4'),
    plain('m5'),
    plain('m6'),
  ];
  // 未开启合并连续发言时，每条普通消息各自成为单行吸顶轨道，灰条跳过。
  expect(stickyAvatarSpans({ messages })).toEqual([
    { firstRowIndex: 0, lastRowIndex: 0, firstMessageIndex: 0 },
    { firstRowIndex: 2, lastRowIndex: 2, firstMessageIndex: 2 },
    { firstRowIndex: 3, lastRowIndex: 3, firstMessageIndex: 3 },
    { firstRowIndex: 4, lastRowIndex: 4, firstMessageIndex: 4 },
    { firstRowIndex: 5, lastRowIndex: 5, firstMessageIndex: 5 },
    { firstRowIndex: 6, lastRowIndex: 6, firstMessageIndex: 6 },
  ]);
  // 合并连续发言时，跨行组保持单轨道、单条消息生成单行轨道、孤立 first 退化单行、孤立 last 跳过。
  expect(
    stickyAvatarSpans({
      messages,
      groupPositions: [undefined, undefined, 'first', 'middle', 'last', 'first', 'last'],
      rowMessageIndex: (rowIndex) =>
        rowIndex === 6 ? undefined : rowIndex < 6 ? rowIndex : rowIndex - 1,
      rowCount: 8,
    }),
  ).toEqual([
    { firstRowIndex: 0, lastRowIndex: 0, firstMessageIndex: 0 },
    { firstRowIndex: 2, lastRowIndex: 4, firstMessageIndex: 2 },
    // row 6 为非消息行（如折叠灰条），打断 m5/m6 使其分别退化为孤立 first（保留单行）与孤立 last（跳过）。
    { firstRowIndex: 5, lastRowIndex: 5, firstMessageIndex: 5 },
  ]);
});
