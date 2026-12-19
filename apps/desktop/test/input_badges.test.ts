import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { ConversationList } from '../src/renderer/src/im-template/template/conversationLists';
import { ConversationDirectoryContext } from '../src/renderer/src/lib/conversationDirectory';
import { createTemplateDemoData } from './support/templateDemoData';
import { expect, it, vi } from 'vitest';
import { useInputBadges } from '../src/renderer/src/hooks/useInputBadges';
import { useQqLiveBusiness } from '../src/renderer/src/hooks/useQqLiveBusiness';
import type { QqLiveBusinessBatch } from '../src/shared/qq_live_business';

const live = vi.hoisted(() => ({
  emit: (_batch: QqLiveBusinessBatch) => {},
  invalidate: vi.fn(),
  query: {},
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    useUtils: () => ({ account: { inputStatus: { history: { invalidate: live.invalidate } } } }),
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

it('会话内不亮输入红点，会话外实时亮点且超时清除，已记录提示可留到查看或收信', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const root = createRoot(document.createElement('div'));
  let badges: ReturnType<typeof useInputBadges>;
  let typing: string | undefined;
  let contacts = new Map([['u_peer', { senderUid: 'u_peer', sendTime: '1', msgSeq: '1' }]]);
  const binding = { expectedAccountUin: '123', expectedAccountConfigId: 'source' };
  function View({ scope }: { scope: string }) {
    badges = useInputBadges(scope, contacts, 'u_current');
    typing = useQqLiveBusiness(binding, 'u_current', 'u_me', () => {}, badges.record);
    return null;
  }
  const render = (scope: string) => act(async () => root.render(createElement(View, { scope })));
  const fire = (uid: string, recorded?: boolean, speaking = false, delay = 6000) =>
    act(() =>
      live.emit({
        events: [{ kind: 'input-status', uid, recorded, speaking, expiresAt: Date.now() + delay }],
      }),
    );
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  const label = (uid: string) => badges.conversations.get(uid);
  try {
    await render('one');
    fire('u_me');
    fire('u_voice', false, true);
    fire('u_expired', false, false, -1);
    expect(badges!.conversations.size).toBe(0);
    fire('u_current');
    expect(label('u_current')).toBeUndefined();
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
    expect(live.invalidate).not.toHaveBeenCalled();
    fire('u_peer');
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
    expect(label('u_peer')).toBeUndefined();
    fire('u_peer');
    advance(4000);
    fire('u_peer');
    advance(2100);
    expect(label('u_peer')).toBe('对方正在输入');
    advance(4000);
    expect(label('u_peer')).toBeUndefined();
    focus.mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    fire('u_current', true);
    fire('u_peer', true);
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
    fire('u_temporary');
    expect(label('u_current')).toBe('对方正在输入');
    advance(6100);
    expect(label('u_current')).toContain('曾输入');
    expect(label('u_temporary')).toBeUndefined();
    focus.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(label('u_current')).toBeUndefined();
    expect(label('u_peer')).toContain('曾输入');
    contacts = new Map([
      [
        'u_peer',
        { senderUid: 'u_peer', sendTime: String(Math.floor(Date.now() / 1000)), msgSeq: '2' },
      ],
    ]);
    await render('one');
    expect(label('u_peer')).toBeUndefined();
    fire('u_current', true);
    expect(label('u_current')).toBeUndefined();
    advance(6100);
    expect(label('u_current')).toBeUndefined();
    fire('u_peer', true);
    await render('two');
    expect(badges!.conversations.size).toBe(0);
    await render('');
    fire('u_current');
    await render('one');
    expect(badges!.conversations.size).toBe(0);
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
  function render(muted: boolean, unreadCount: number) {
    const conversations = [{ ...seed, unreadCount }];
    act(() =>
      root.render(
        createElement(
          ConversationDirectoryContext.Provider,
          {
            value: {
              rows: conversations,
              typingBadges: new Map([[seed.id, '对方正在输入']]),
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
  const dot = () => host.querySelector('.row-unread[aria-label="对方正在输入"]');
  try {
    render(false, 0);
    expect(dot()?.getAttribute('data-tone')).toBe('notice');
    render(true, 0);
    expect(dot()?.getAttribute('data-tone')).toBe('muted');
    render(false, 3);
    expect(dot()).toBeNull();
    expect(host.querySelector('.row-unread')?.textContent).toBe('3');
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
