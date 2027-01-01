import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { ConversationList } from '../src/renderer/src/im-template/template/conversationLists';
import { ConversationDirectoryContext } from '../src/renderer/src/lib/conversationDirectory';
import { createTemplateDemoData } from './support/templateDemoData';
import { expect, it, vi } from 'vitest';
import { useInputBadges } from '../src/renderer/src/hooks/useInputBadges';
import { useQqLiveBusiness } from '../src/renderer/src/hooks/useQqLiveBusiness';
import type { InputStatusBadgeStateWire, InputStatusEventWire } from '../src/shared/input_status';
import { INPUT_STATUS_MS, type QqLiveBusinessBatch } from '../src/shared/qq_live_business';

const live = vi.hoisted(() => ({
  emit: (_batch: QqLiveBusinessBatch) => {},
  query: {},
  remote: false,
}));
vi.mock('../src/renderer/src/lib/remoteClient', () => ({
  isRemoteClient: () => live.remote,
  useRemoteClient: () => live.remote,
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    useUtils: () => ({}),
  },
  client: {
    account: {
      onQqLiveBusiness: {
        subscribe: (_input: unknown, callbacks: { onData: typeof live.emit }) => {
          live.emit = callbacks.onData;
          return { unsubscribe: vi.fn() };
        },
      },
    },
  },
}));
vi.mock('@tanstack/react-query', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-query')>()),
  useQueryClient: () => live.query,
}));

it('输入红点解绑单会话记录开关，默认留存并支持从持久化状态恢复与上报已读', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const root = createRoot(document.createElement('div'));
  const onSeen = vi.fn();
  const onRecordEvent = vi.fn<(event: InputStatusEventWire) => void>();
  let badges: ReturnType<typeof useInputBadges>;
  let typing: string | undefined;
  let contacts = new Map([['u_peer', { senderUid: 'u_peer', sendTime: '1', msgSeq: '1' }]]);
  let restored: InputStatusBadgeStateWire[] | undefined = [
    { uid: 'u_restored', unseenAt: Math.max(1_000, Date.now() - 60_000) },
  ];
  let latestPeerMessage: { uid: string; id: string; atMs: number } | undefined;
  let keepHistory = true;
  const binding = { expectedAccountUin: '123', expectedAccountConfigId: 'source' };
  function View({
    scope,
    peer = 'u_current',
    history = keepHistory,
  }: {
    scope: string;
    peer?: string;
    history?: boolean;
  }) {
    badges = useInputBadges(scope, contacts, peer, restored, onSeen, history);
    typing = useQqLiveBusiness(
      binding,
      peer,
      'u_me',
      () => {},
      badges.record,
      undefined,
      onRecordEvent,
      latestPeerMessage,
    );
    return null;
  }
  const render = (scope: string, peer = 'u_current', history = keepHistory) =>
    act(async () => root.render(createElement(View, { scope, peer, history })));
  const fire = (
    uid: string,
    speaking = false,
    delay = INPUT_STATUS_MS,
    record?: InputStatusEventWire,
  ) =>
    act(() =>
      live.emit({
        events: [{ kind: 'input-status', uid, speaking, expiresAt: Date.now() + delay, record }],
      }),
    );
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  const label = (uid: string) => badges.conversations.get(uid);
  try {
    await render('one');
    expect(label('u_restored')).toBe('对方曾输入，尚未收到消息');
    // 切换并聚焦到恢复红点的会话时立即清除并通知主进程
    await render('one', 'u_restored');
    expect(label('u_restored')).toBeUndefined();
    expect(onSeen).toHaveBeenCalledWith('u_restored', restored[0]!.unseenAt);

    await render('one', 'u_current');
    onSeen.mockClear();
    fire('u_me');
    fire('u_voice', true);
    fire('u_expired', false, -1);
    expect(badges!.conversations.size).toBe(0);

    const record: InputStatusEventWire = {
      id: 1,
      uid: 'u_current',
      at: Date.now(),
      endedAt: Date.now(),
      sampleCount: 1,
      stopped: false,
    };
    fire('u_current', false, INPUT_STATUS_MS, record);
    expect(onRecordEvent).toHaveBeenCalledWith(record);
    expect(label('u_current')).toBeUndefined();
    expect(typing).toBe('对方正在输入…');
    expect(onSeen).toHaveBeenCalledWith('u_current', expect.any(Number));

    // 旧消息（早于本次输入）不会误清正在输入；新消息到达后立刻清除
    latestPeerMessage = { uid: 'u_current', id: 'm_old', atMs: Date.now() - 10_000 };
    await render('one', 'u_current');
    expect(typing).toBe('对方正在输入…');
    latestPeerMessage = { uid: 'u_current', id: 'm_new', atMs: Date.now() };
    await render('one', 'u_current');
    expect(typing).toBeUndefined();

    // 再次输入后收到停止推送同样清除
    fire('u_current', false, INPUT_STATUS_MS, record);
    expect(typing).toBe('对方正在输入…');

    act(() =>
      live.emit({
        events: [
          {
            kind: 'input-status',
            uid: 'u_current',
            speaking: false,
            stopped: true,
            expiresAt: Date.now(),
          },
        ],
      }),
    );
    expect(typing).toBeUndefined();

    // 会话外实时输入携带主进程 record.endedAt（晚于秒级截断的推送时间），清除时必须上报主机精确时间
    onSeen.mockClear();
    const hostEndedAt = Date.now() + 500;
    const peerRecord: InputStatusEventWire = {
      id: 2,
      uid: 'u_peer',
      at: hostEndedAt,
      endedAt: hostEndedAt,
      sampleCount: 1,
      stopped: false,
    };
    fire('u_peer', false, INPUT_STATUS_MS, peerRecord);
    expect(label('u_peer')).toBe('对方正在输入');
    act(() =>
      live.emit({
        events: [
          {
            kind: 'input-status',
            uid: 'u_peer',
            speaking: false,
            stopped: true,
            expiresAt: Date.now() - 1000,
          },
        ],
      }),
    );
    expect(label('u_peer')).toBe('对方正在输入');
    act(() =>
      live.emit({
        events: [
          {
            kind: 'input-status',
            uid: 'u_peer',
            speaking: false,
            stopped: true,
            expiresAt: Date.now(),
          },
        ],
      }),
    );
    expect(label('u_peer')).toContain('曾输入');

    // 收到对方新消息后清除并通知主进程
    onSeen.mockClear();
    contacts = new Map([
      [
        'u_peer',
        { senderUid: 'u_peer', sendTime: String(Math.floor(Date.now() / 1000)), msgSeq: '2' },
      ],
    ]);
    await render('one');
    expect(label('u_peer')).toBeUndefined();
    expect(onSeen).toHaveBeenCalledWith('u_peer', hostEndedAt);

    // 窗口失焦时当前会话也会留存，聚焦后清除
    focus.mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    fire('u_current');
    expect(label('u_current')).toBe('对方正在输入');
    advance(INPUT_STATUS_MS + 100);
    expect(label('u_current')).toContain('曾输入');
    focus.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(label('u_current')).toBeUndefined();

    // 切换作用域后清空旧红点
    restored = [];
    fire('u_peer');
    await render('two');
    expect(badges!.conversations.size).toBe(0);
    await render('');
    fire('u_current');
    await render('one');
    expect(badges!.conversations.size).toBe(0);

    // 关闭灰条（keepHistory=false）时，不恢复历史红点，实时输入结束即消失
    restored = [{ uid: 'u_restored_off', unseenAt: Math.max(1_000, Date.now() - 30_000) }];
    keepHistory = false;
    await render('three', 'u_current', false);
    expect(label('u_restored_off')).toBeUndefined();
    fire('u_live_only', false, INPUT_STATUS_MS);
    expect(label('u_live_only')).toBe('对方正在输入');
    advance(INPUT_STATUS_MS + 100);
    expect(label('u_live_only')).toBeUndefined();

    // 从 keepHistory=true 切到 false 时，立刻清除静态「曾输入」红点但保留实时输入
    keepHistory = true;
    await render('four', 'u_current', true);
    fire('u_static', false, INPUT_STATUS_MS);
    advance(INPUT_STATUS_MS + 100);
    expect(label('u_static')).toBe('对方曾输入，尚未收到消息');
    fire('u_still_typing', false, INPUT_STATUS_MS);
    expect(label('u_still_typing')).toBe('对方正在输入');
    keepHistory = false;
    await render('four', 'u_current', false);
    expect(label('u_static')).toBeUndefined();
    expect(label('u_still_typing')).toBe('对方正在输入');
    advance(INPUT_STATUS_MS + 100);
    expect(label('u_still_typing')).toBeUndefined();
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    focus.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('正在查看的私聊行能显示输入红点，免打扰变灰，未读数字优先', () => {
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const seed = createTemplateDemoData().conversations.find((row) => row.type === 'direct')!;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  function render(muted: boolean, unreadCount: number, typingLabel = '对方正在输入') {
    const conversations = [{ ...seed, unreadCount }];
    act(() =>
      root.render(
        createElement(
          ConversationDirectoryContext.Provider,
          {
            value: {
              rows: conversations,
              typingBadges: new Map([[seed.id, typingLabel]]),
              virtual: [],
              onVirtual: () => {},
              onCreate: () => {},
            },
          },
          createElement(ConversationList, {
            conversations,
            activeConversationId: seed.id,
            preferences: { [seed.id]: { pinned: true, muted, blocked: false } },
            drafts: {},
            onSelect: () => {},
          }),
        ),
      ),
    );
  }
  const dot = (label = '对方正在输入') => host.querySelector(`.row-unread[aria-label="${label}"]`);
  try {
    render(false, 0);
    expect(dot()?.getAttribute('data-tone')).toBe('notice');
    expect(dot()?.classList.contains('row-unread-typing-live')).toBe(true);
    render(true, 0);
    expect(dot()?.getAttribute('data-tone')).toBe('muted');
    expect(dot()?.classList.contains('row-unread-typing-live')).toBe(true);
    render(false, 0, '对方曾输入，尚未收到消息');
    expect(dot('对方曾输入，尚未收到消息')?.classList.contains('row-unread-typing-live')).toBe(
      false,
    );
    render(false, 3);
    expect(dot()).toBeNull();
    expect(host.querySelector('.row-unread')?.textContent).toBe('3');
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('Remote 在 visibilityState 可见但 hasFocus 为 false 时仍可清除当前会话曾输入红点', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  live.remote = true;
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
  const root = createRoot(document.createElement('div'));
  const onSeen = vi.fn();
  const contacts = new Map<string, { senderUid: string; sendTime: string; msgSeq: string }>();
  const restored: InputStatusBadgeStateWire[] = [
    { uid: 'u_peer', unseenAt: Math.max(1_000, Date.now() - 30_000) },
  ];
  let badges: ReturnType<typeof useInputBadges>;
  function View({ peer }: { peer: string }) {
    badges = useInputBadges('remote-scope', contacts, peer, restored, onSeen, true);
    return null;
  }
  try {
    await act(async () => root.render(createElement(View, { peer: '' })));
    expect(badges!.focused).toBe(true);
    expect(badges!.conversations.get('u_peer')).toBe('对方曾输入，尚未收到消息');

    await act(async () => root.render(createElement(View, { peer: 'u_peer' })));
    expect(badges!.conversations.get('u_peer')).toBeUndefined();
    expect(onSeen).toHaveBeenCalledWith('u_peer', restored[0]!.unseenAt);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(badges!.focused).toBe(false);
  } finally {
    live.remote = false;
    act(() => root.unmount());
    focus.mockRestore();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    vi.unstubAllGlobals();
  }
});
