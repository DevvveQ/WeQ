import { act, createElement, useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useMessageWindowState } from '../src/renderer/src/views/workspace/useMessageWindowState';
import {
  useConversationWindowSelection,
  useMessageReadSelection,
  useMessageWindowDescriptor,
  useConversationWindowEntry,
} from '../src/renderer/src/views/workspace/useConversationWindowRead';
import type { MessagePageStage } from '../src/shared/message_read';
import type { ChatMsgWire } from '../src/renderer/src/views/workspace/types';
import { conversationWindowKey } from '../src/renderer/src/lib/conversationWindowCache';
import { MessageLoadFailure } from '../src/renderer/src/im-template/template/messageGap';
import { createTemplateDemoData } from './support/templateDemoData';

const f = vi.hoisted(() => ({
  web: false,
  validate: vi.fn(),
  subscriptions: [] as Array<{
    conv: string;
    onData: (data: MessagePageStage<ChatMsgWire>) => void;
    onError: (error: Error) => void;
  }>,
  unsubscribe: vi.fn(),
  cancel: vi.fn(async () => {}),
  readRecovery: () => undefined,
  appliedRecovery: () => {},
  center: vi.fn(async (..._args: unknown[]) => false),
  listBefore: vi.fn(async (): Promise<ChatMsgWire[]> => []),
  listAfter: vi.fn(async (): Promise<ChatMsgWire[]> => []),
  listLatest: vi.fn(async (): Promise<ChatMsgWire[]> => []),
}));
vi.mock('../src/renderer/src/lib/target.shared', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/lib/target.shared')>()),
  get IS_WEB() {
    return f.web;
  },
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    remoteCache: { messages: { query: f.validate } },
    account: {
      latestPage: {
        subscribe: (
          input: { conv: string },
          callbacks: Pick<(typeof f.subscriptions)[number], 'onData' | 'onError'>,
        ) => {
          f.subscriptions.push({ conv: input.conv, ...callbacks });
          return { unsubscribe: f.unsubscribe };
        },
      },
      cancelMessageRead: { mutate: f.cancel },
      listBefore: { query: f.listBefore },
      listAfter: { query: f.listAfter },
      listLatest: { query: f.listLatest },
    },
  },
}));
vi.mock('../src/renderer/src/hooks/useConversationRecoveryPosition', () => ({
  useConversationRecoveryPosition: () => ({ read: f.readRecovery, applied: f.appliedRecovery }),
}));

const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  f.web = false;
  f.subscriptions = [];
  vi.clearAllMocks();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function fixture() {
  const direct = createTemplateDemoData().conversations.find((row) => row.type === 'direct')!;
  let configId = 'window-source';
  let conversation = { ...direct, id: 'u_first' };
  let resume = false;
  let current!: ReturnType<typeof useMessageWindowState>;
  function Probe() {
    const binding = { expectedAccountUin: '90001', expectedAccountConfigId: configId };
    const [, setVisibleConversationIds] = useState<readonly string[]>([]);
    const state = useMessageWindowState({
      messageScope: JSON.stringify(Object.values(binding)),
      binding,
      messageActivity: { enabled: false, revision: 0 },
      setVisibleConversationIds,
    });
    current = state;
    useConversationWindowSelection(state, {
      activeConversationId: conversation.id,
      selectedUid: conversation.id,
      isDirect: true,
      isGroup: false,
      selectedMessageWindowKey: conversationWindowKey(state.messageScope, 'c2c', conversation.id),
      messagesTabActive: true,
      resumeReadingPosition: resume,
      onScopeChange: useCallback(() => {}, []),
    });
    useMessageReadSelection(state, {
      selectedUid: conversation.id,
      isDirect: true,
      isGroup: false,
    });
    useMessageWindowDescriptor(state);
    const { failedStage, retryEntry } = useConversationWindowEntry(state, {
      selectedConversation: conversation,
      selectedUid: conversation.id,
      isDirect: true,
      isGroup: false,
      messagesTabActive: true,
      resumeReadingPosition: resume,
      centerWindowOnSeq: f.center,
    });
    if (failedStage !== 'entry') return null;
    const hint = {
      children: state.loaded.length ? '部分聊天记录暂时无法加载' : '这段聊天记录暂时无法加载',
      onRetry: retryEntry,
    };
    return createElement(MessageLoadFailure, hint);
  }
  const element = document.createElement('div');
  const root = createRoot(element);
  const queryClient = new QueryClient();
  const render = async (next?: { config?: string; conv?: string; resume?: boolean }) => {
    if (next?.config) configId = next.config;
    if (next?.conv) conversation = { ...direct, id: next.conv };
    if (next?.resume !== undefined) resume = next.resume;
    await act(async () =>
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Probe)),
      ),
    );
  };
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await act(async () => root.unmount());
    queryClient.clear();
  };
  cleanups.push(dispose);
  await render();
  return {
    element,
    render,
    dispose,
    get current() {
      return current;
    },
  };
}
function stage(text: string): MessagePageStage<ChatMsgWire> {
  return {
    complete: true,
    reuseLocal: false,
    rows: [
      {
        msgId: text,
        msgSeq: '1',
        senderUid: 'u_peer',
        senderUin: '20001',
        sendTime: '1700000000',
        elements: [{ type: 'text', text }],
      },
    ],
  };
}

async function failEntry() {
  const error = new Error('synthetic read failure');
  f.listLatest.mockRejectedValueOnce(error);
  await act(async () => f.subscriptions.at(-1)!.onError(error));
}

it.each([false, true])(
  '首屏失败后手动重试，保留已有消息，连点只读一次 (部分记录=%s)',
  async (partial) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = await fixture();
    if (partial)
      await act(async () => f.subscriptions[0]!.onData({ ...stage('已有消息'), complete: false }));
    await failEntry();
    expect(f.listLatest).toHaveBeenCalledOnce();
    expect(c.element.textContent).toContain(partial ? '部分聊天记录' : '这段聊天记录');
    const button = c.element.querySelector('button')!;
    expect(button.textContent).toBe('重试');
    const oldRetry = c.current.readFailure!.retry!;
    const initial = c.current.loaded;
    await act(async () => {
      button.click();
      button.click();
    });
    expect(c.current.messagesLoading).toBe(true);
    expect(c.current.loaded).toBe(initial);
    expect(c.element.querySelector('button')).toBeNull();
    expect(f.subscriptions).toHaveLength(2);
    const second = f.subscriptions[1]!;
    if (partial) {
      await act(async () => second.onData({ ...stage('新半页'), complete: false }));
      expect(c.current.loaded).toBe(initial);
    }
    await failEntry();
    expect(c.current.loaded).toBe(initial);
    await act(async () => oldRetry());
    expect(f.subscriptions).toHaveLength(2);
    await act(async () => c.element.querySelector('button')!.click());
    expect(f.subscriptions).toHaveLength(3);
    await act(async () => f.subscriptions[2]!.onData(stage('已恢复')));
    expect(c.current.loaded.map((row) => row.msgId)).toEqual(['已恢复']);
    expect(c.current.messagesLoading).toBe(false);
    expect(c.current.readFailure).toBeNull();
    expect(c.element.textContent).toBe('');
  },
);

it.each([{ conv: 'u_second' }, { config: 'second-source' }])(
  '重试中切换 %j 拒收迟到结果，旧按钮不能触发新读取',
  async (next) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = await fixture();
    await failEntry();
    const oldRetry = c.current.readFailure!.retry!;
    await act(async () => c.element.querySelector('button')!.click());
    const pending = f.subscriptions[1];
    if (!pending) throw new Error('点击重试后应已启动第二次读取');
    await c.render(next);
    await act(async () => {
      oldRetry();
      pending.onData(stage('旧重试'));
      pending.onError(new Error('旧错误'));
    });
    expect(f.subscriptions).toHaveLength(3);
    expect(f.listLatest).toHaveBeenCalledOnce();
    expect(c.current.loaded).toEqual([]);
    expect(c.current.readFailure).toBeNull();
    await act(async () => f.subscriptions[2]!.onData(stage('新会话')));
    expect(c.current.loaded.map((row) => row.msgId)).toEqual(['新会话']);
  },
);

it('续读的锚点后半页失败，手动重试仍读取同一锚点两侧', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const c = await fixture();
  const conv = 'u_second';
  const key = conversationWindowKey(c.current.messageScope, 'c2c', conv);
  const position = { anchorSeq: '1', anchorId: 'anchor', offset: 0, scrollTop: 0 };
  const windows = c.current.conversationWindows;
  windows.setPosition(key, position);
  f.listBefore.mockResolvedValueOnce(stage('之前').rows);
  f.listAfter.mockRejectedValueOnce(new Error('后半页读取暂不可用'));
  await c.render({ conv, resume: true });
  expect(c.current.loaded.map((row) => row.msgId)).toEqual(['之前']);
  expect(c.current.readFailure?.stage).toBe('entry');
  windows.put(key, {
    rows: c.current.loaded,
    anchored: false,
    hasOlder: false,
    hasNewer: true,
    readingPosition: position,
    revision: windows.revision,
    dirty: false,
    storedAt: Date.now(),
    verifiedAt: Date.now(),
  });
  f.listBefore.mockResolvedValueOnce(stage('之前').rows);
  f.listAfter.mockResolvedValueOnce([{ ...stage('之后').rows[0]!, msgSeq: '2' }]);
  await act(async () => c.element.querySelector('button')!.click());
  expect(f.listBefore).toHaveBeenCalledTimes(2);
  expect(f.listAfter).toHaveBeenCalledTimes(2);
  expect(f.listAfter).toHaveBeenLastCalledWith(expect.objectContaining({ conv, afterSeq: '1' }));
  expect(c.current.loaded.map((row) => row.msgId)).toEqual(['之前', '之后']);
  expect(c.current.readFailure).toBeNull();
});

it('普通重绘不重启首屏读取、不取消窗口，控制器缓存与预取实例稳定', async () => {
  const c = await fixture();
  const { conversationWindows, firstPages, prefetchVisible } = c.current;
  await c.render();
  expect(f.subscriptions).toHaveLength(1);
  expect(f.cancel).not.toHaveBeenCalled();
  expect(c.current.conversationWindows).toBe(conversationWindows);
  expect(c.current.firstPages).toBe(firstPages);
  expect(c.current.prefetchVisible).toBe(prefetchVisible);
  await act(async () => f.subscriptions[0].onData(stage('首屏')));
  expect(c.current.loaded.map((row) => row.msgId)).toEqual(['首屏']);
  expect(c.current.messagesLoading).toBe(false);
});

it('本地首批和待校准缓存均立即显示，最新页到达才结束进入定位', async () => {
  const c = await fixture();
  const first = f.subscriptions[0];
  await act(async () => first.onData({ ...stage('本地页'), complete: false }));
  expect(c.current.loaded[0]?.msgId).toBe('本地页');
  expect(c.current.messagesLoading).toBe(true);
  await act(async () => first.onData(stage('首屏')));
  expect(c.current.messagesLoading).toBe(false);

  await c.render({ conv: 'u_second' });
  const key = conversationWindowKey(c.current.messageScope, 'c2c', 'u_first');
  const cache = c.current.conversationWindows;
  cache.put(key, { ...cache.get(key)!, dirty: true });
  const cachedRows = cache.get(key)!.rows;
  await c.render({ conv: 'u_first' });
  expect(c.current.loaded).toBe(cachedRows);
  expect(c.current.loaded[0]?.msgId).toBe('首屏');
  expect(c.current.messagesLoading).toBe(true);
  await act(async () => f.subscriptions.at(-1)!.onData(stage('最新页')));
  expect(c.current.loaded.map((row) => row.msgId)).toEqual(['最新页']);
  expect(c.current.messagesLoading).toBe(false);
});

it('Web 校准确认缓存未变化时保留同一个消息列表并结束加载', async () => {
  const c = await fixture();
  await act(async () => f.subscriptions[0].onData(stage('首屏')));
  await c.render({ conv: 'u_second' });
  const key = conversationWindowKey(c.current.messageScope, 'c2c', 'u_first');
  const cache = c.current.conversationWindows;
  cache.markDirty(key);
  const rows = cache.get(key)!.rows;
  const response = Promise.withResolvers<{ kind: 'unchanged' }>();
  f.web = true;
  f.validate.mockReturnValueOnce(response.promise);
  await c.render({ conv: 'u_first' });
  expect(f.validate).toHaveBeenCalledOnce();
  expect(c.current.messagesLoading).toBe(true);
  expect(c.current.loaded).toBe(rows);
  await act(async () => response.resolve({ kind: 'unchanged' }));
  expect(c.current.loaded).toBe(rows);
  expect(c.current.messagesLoading).toBe(false);
  expect(c.current.verifiedWindowRowsRef.current).toBe(rows);
});

it('换会话即时清掉旧正文，迟到首屏不能覆盖当前窗口', async () => {
  const c = await fixture();
  const first = f.subscriptions[0];
  await c.render({ conv: 'u_second' });
  const second = f.subscriptions.at(-1)!;
  await act(async () => first.onData(stage('旧会话')));
  expect(c.current.loaded).toEqual([]);
  await act(async () => second.onData(stage('新会话')));
  expect(c.current.loaded.map((row) => row.msgId)).toEqual(['新会话']);
});

it.each([
  { source: '带序号的历史消息', seq: '80' },
  { source: '刚发出的卡片', seq: undefined },
])('$source 的定位优先于迟到的续读设置，普通打开仍会续读', async ({ seq }) => {
  const c = await fixture();
  await act(async () => f.subscriptions[0].onData(stage('首屏')));
  const conv = 'u_second';
  const positionKey = conversationWindowKey(c.current.messageScope, 'c2c', conv);
  c.current.conversationWindows.setPosition(positionKey, { anchorSeq: '12', scrollTop: 100 });
  const target = { conv, kind: 'c2c' as const, seq, messageId: 'target' };
  const result = Promise.withResolvers<boolean>();
  f.center.mockReturnValueOnce(result.promise);
  c.current.pendingSearchJumpRef.current = target;
  await c.render({ conv });
  expect(f.center).toHaveBeenCalledWith(conv, 'c2c', seq, undefined, 'target');
  await c.render({ resume: true });
  expect(f.listBefore).not.toHaveBeenCalled();
  expect(c.current.messagesLoading).toBe(true);
  await act(async () => result.resolve(true));
  expect(c.current.messagesLoading).toBe(false);
  await c.render({ conv: 'u_first' });
  await c.render({ conv });
  expect(f.listBefore).toHaveBeenCalledWith(expect.objectContaining({ conv, beforeSeq: '13' }));
});

it('切换数据源废弃旧缓存、旧首屏和预取实例', async () => {
  const c = await fixture();
  const first = f.subscriptions[0];
  const firstPages = c.current.firstPages;
  await c.render({ config: 'second-source' });
  expect(c.current.firstPages).not.toBe(firstPages);
  await act(async () => first.onData(stage('旧数据源')));
  expect(c.current.loaded).toEqual([]);
  await act(async () => f.subscriptions.at(-1)!.onData(stage('新数据源')));
  expect(c.current.loaded.map((row) => row.msgId)).toEqual(['新数据源']);
});

it('卸载取消首屏订阅与读取，迟到结果不再交付', async () => {
  const c = await fixture();
  const first = f.subscriptions[0];
  const dispose = vi.spyOn(c.current.firstPages, 'dispose');
  await c.dispose();
  expect(f.unsubscribe).toHaveBeenCalledOnce();
  expect(f.cancel).toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledOnce();
  expect(c.current.messageScopeRef.current).toBe('');
  await act(async () => first.onData(stage('迟到的结果')));
  expect(c.current.loaded).toEqual([]);
});
