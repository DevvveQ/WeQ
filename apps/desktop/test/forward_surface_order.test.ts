import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ForwardWindowHost } from '../src/renderer/src/components/ForwardWindow';
import { ChatRecordsModal } from '../src/renderer/src/components/search/ChatRecordsModal';
import { qqMessageRenderer } from '../src/renderer/src/components/QqMessageContent.shared';
import {
  closeForwardWindows,
  openForwardWindow,
  useForwardStore,
} from '../src/renderer/src/state/forwardWindow';
import { Modal } from '../src/renderer/src/components/Dialog';

const search = vi.hoisted(() => vi.fn());
const browse = vi.hoisted(() => vi.fn());
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      searchConversationRecords: { query: search },
      browseConversation: { query: browse },
      getForwardMessages: { query: vi.fn(async () => []) },
    },
  },
  trpc: {
    useUtils: () => ({}),
    account: {
      dressup: { resolveMsgDecoration: { useQuery: () => ({}) } },
      listGroupEssenceSeqs: { useQuery: () => ({}) },
      intentSense: { getStatus: { useQuery: () => ({ data: { enabled: false } }) } },
    },
  },
}));
vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => ({
    binding: null,
    settings: { isLoading: false },
    isCurrent: () => true,
  }),
}));

it('复用转发宿主仍提升到新父窗上方，聚焦父记录不遮住子记录，并在入口附近避让窄屏', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('innerWidth', 375);
  vi.stubGlobal('innerHeight', 800);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const toolClose = vi.fn();
  const render = (open: boolean, presentation: 'floating' | 'modal' = 'floating') =>
    act(() =>
      root.render(
        h(
          'div',
          null,
          h(ForwardWindowHost),
          h(
            Modal,
            { open, presentation, title: '父工具', onClose: toolClose },
            h('button', null, '工具'),
          ),
        ),
      ),
    );
  const forwardLayer = () => document.querySelector<HTMLElement>('.weq-forward-layer')!;
  try {
    render(false);
    act(() =>
      openForwardWindow({
        title: '父记录',
        kind: 'c2c',
        conv: '',
        msgId: 'fixture-1',
        records: [],
      }),
    );
    render(true);
    const toolLayer = document.querySelector<HTMLElement>('.weq-window-layer')!;
    expect(Number(toolLayer.style.zIndex)).toBeGreaterThan(Number(forwardLayer().style.zIndex));
    act(() =>
      openForwardWindow({
        title: '子记录',
        kind: 'c2c',
        conv: '',
        msgId: 'fixture-2',
        records: [],
        parentId: 1,
        anchor: new DOMRect(340, 740, 27, 30),
      }),
    );
    expect(Number(forwardLayer().style.zIndex)).toBeGreaterThan(Number(toolLayer.style.zIndex));
    const parent = document.querySelector<HTMLElement>('[aria-label="父记录"]')!;
    const child = document.querySelector<HTMLElement>('[aria-label="子记录"]')!;
    act(() => parent.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(Number(child.style.zIndex)).toBeGreaterThan(Number(parent.style.zIndex));
    expect(child.style.left).toBe('8px');
    expect(child.style.top).toBe('172px');
    render(true, 'modal');
    act(() =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })),
    );
    expect(toolClose).toHaveBeenCalledOnce();
    expect(document.querySelectorAll('.weq-forward-window')).toHaveLength(2);
  } finally {
    act(() => {
      for (const button of document.querySelectorAll<HTMLButtonElement>('.weq-forward-close'))
        button.click();
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('聊天记录中的引用跳向被引用消息，并关掉叠开的转发窗口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onClose = vi.fn();
  const onJumpMessage = vi.fn();
  search.mockResolvedValue({
    total: 1,
    items: [
      {
        msgId: '38',
        msgSeq: '38',
        senderUid: 'u_peer',
        senderUin: '10002',
        senderName: '成员',
        sendTime: '1794528000',
        content: '回复正文',
        elements: [
          {
            type: 'reply',
            data: {
              origMsgSeq: 37,
              origElements: [{ type: 'text', data: { textContent: '被引用消息' } }],
            },
          },
          { type: 'text', data: { textContent: '回复正文' } },
        ],
      },
    ],
  });
  try {
    await act(async () =>
      root.render(
        h(ChatRecordsModal, {
          initialHit: {
            category: 'chatRecord',
            source: 'group',
            partition: '12345',
            targetUid: '12345',
            targetUin: '12345',
            name: '合成群',
            count: 1,
          },
          initialKeyword: '回复正文',
          embeddedKeyword: '回复正文',
          onClose,
          onJumpMessage,
          renderers: [qqMessageRenderer],
        }),
      ),
    );
    const records = { kind: 'group' as const, conv: '12345', msgId: '38', records: [] };
    openForwardWindow({ ...records, title: '父记录' });
    openForwardWindow({ ...records, title: '子记录', parentId: useForwardStore.getState().seq });
    await act(async () => host.querySelector<HTMLElement>('.qq-reply-quote')!.click());
    expect(onJumpMessage).toHaveBeenCalledOnce();
    expect(onJumpMessage).toHaveBeenCalledWith(
      expect.objectContaining({ msgSeq: '37', targetUid: '12345' }),
    );
    expect(onClose).toHaveBeenCalledOnce();
    expect(useForwardStore.getState().windows).toHaveLength(0);
  } finally {
    act(() => {
      closeForwardWindows();
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('从会话内搜索浮窗打开聊天记录后立即取得焦点且 Esc 逐层关闭，失焦到 body 也支持 Esc', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useForwardStore.setState({ windows: [], seq: 0, zTop: 1000 });
  // 还原真实样式中 .weq-forward-layer 的静态兜底层级，覆盖首次挂载层号尚未提交的竞态。
  const style = document.createElement('style');
  style.textContent = '.weq-forward-layer { z-index: 110; }';
  document.head.append(style);
  const background = document.createElement('button');
  background.textContent = '背景按钮';
  const host = document.createElement('div');
  document.body.append(background, host);
  const root = createRoot(host);
  const onClose = vi.fn();
  const pressEscape = () =>
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      ),
    );
  browse.mockResolvedValue({
    hasMore: false,
    cursor: null,
    items: [
      {
        msgId: '90',
        msgSeq: '90',
        senderUid: 'u_peer',
        senderUin: '10002',
        senderName: '成员',
        sendTime: '1794528000',
        content: '[聊天记录]',
        elements: [
          {
            type: 'multiMsg',
            data: {
              resId: 'res-90',
              xmlContent:
                '<?xml version="1.0" encoding="utf-8"?><msg><item><title>群聊的聊天记录</title><title>成员: 合成正文</title><summary>查看1条转发消息</summary></item><source name="群聊的聊天记录" /></msg>',
            },
          },
        ],
      },
    ],
  });
  try {
    await import('../src/renderer/src/components/ForwardWindowContent');
    await act(async () =>
      root.render(
        h(
          'div',
          null,
          h(ForwardWindowHost),
          h(ChatRecordsModal, {
            initialHit: {
              category: 'chatRecord',
              source: 'group',
              partition: '12345',
              targetUid: '12345',
              targetUin: '12345',
              name: '合成群',
              count: 1,
            },
            initialKeyword: '聊天记录',
            fixed: true,
            user: {
              id: 'self:10001',
              username: 'self',
              displayName: '自己',
              identityLabel: 'QQ',
              identityValue: '10001',
              avatarUrl: null,
            },
            onClose,
            onJumpMessage: vi.fn(),
            renderers: [qqMessageRenderer],
          }),
        ),
      ),
    );
    const searchLayer = document.querySelector<HTMLElement>('.weq-window-layer')!;
    const preview = document.querySelector<HTMLButtonElement>('.weq-forward-preview')!;
    expect(preview).not.toBeNull();
    // 模拟真实点击顺序：mousedown 先聚焦触发按钮并提交，再触发 click 打开合并转发窗口。
    await act(async () => preview.focus());
    expect(document.activeElement).toBe(preview);
    await act(async () => preview.click());
    const forwardLayer = document.querySelector<HTMLElement>('.weq-forward-layer')!;
    const forwardWin = document.querySelector<HTMLElement>('.weq-forward-window')!;
    expect(Number(forwardLayer.style.zIndex)).toBeGreaterThan(Number(searchLayer.style.zIndex));
    expect(document.activeElement).toBe(forwardWin);

    // 主动切到无关背景控件时不消费 Esc；保持聊天记录聚焦时按 Esc 关闭并归还焦点给触发卡片。
    act(() => background.focus());
    pressEscape();
    expect(document.querySelectorAll('.weq-forward-window')).toHaveLength(1);
    act(() => forwardWin.focus());
    pressEscape();
    expect(document.querySelectorAll('.weq-forward-window')).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(preview);

    // 再次打开后失焦到 body（如空白点击或选字失焦），顶层聊天记录仍响应 Esc 且不连带关闭搜索浮窗。
    await act(async () => preview.click());
    const reopened = document.querySelector<HTMLElement>('.weq-forward-window')!;
    expect(document.activeElement).toBe(reopened);
    act(() => reopened.blur());
    expect(document.activeElement).toBe(document.body);
    pressEscape();
    expect(document.querySelectorAll('.weq-forward-window')).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();

    // 再按一次 Esc 关闭会话内搜索浮窗。
    pressEscape();
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    act(() => {
      closeForwardWindows();
      root.unmount();
    });
    host.remove();
    background.remove();
    style.remove();
    vi.unstubAllGlobals();
  }
});

it('已有聊天记录在浮窗下方时，从浮窗再打开新聊天记录仍能抬层并抢到焦点', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useForwardStore.setState({ windows: [], seq: 0, zTop: 1000 });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onClose = vi.fn();
  try {
    await import('../src/renderer/src/components/ForwardWindowContent');
    await act(async () =>
      root.render(
        h(
          'div',
          null,
          h(ForwardWindowHost),
          h(
            Modal,
            { open: true, presentation: 'floating', title: '搜索浮窗', onClose },
            h(
              'button',
              {
                'data-open-second': true,
                onClick: () =>
                  openForwardWindow({
                    title: '第二份聊天记录',
                    kind: 'c2c',
                    conv: '',
                    msgId: 'second',
                    records: [],
                  }),
              },
              '打开第二份',
            ),
          ),
        ),
      ),
    );
    await act(async () =>
      openForwardWindow({
        title: '第一份聊天记录',
        kind: 'c2c',
        conv: '',
        msgId: 'first',
        records: [],
      }),
    );
    // 把浮窗抬到第一份聊天记录上方。
    const trigger = document.querySelector<HTMLButtonElement>('[data-open-second]')!;
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    const searchLayer = document.querySelector<HTMLElement>('.weq-window-layer')!;
    const forwardLayer = document.querySelector<HTMLElement>('.weq-forward-layer')!;
    expect(Number(searchLayer.style.zIndex)).toBeGreaterThan(Number(forwardLayer.style.zIndex));

    // 从浮窗打开第二份聊天记录：宿主层应重新抬到浮窗上方，且新窗立即取得焦点并响应 Esc。
    await act(async () => trigger.click());
    const second = document.querySelector<HTMLElement>('[aria-label="第二份聊天记录"]')!;
    expect(Number(forwardLayer.style.zIndex)).toBeGreaterThan(Number(searchLayer.style.zIndex));
    expect(document.activeElement).toBe(second);
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      ),
    );
    expect(document.querySelector('[aria-label="第二份聊天记录"]')).toBeNull();
    expect(document.querySelector('[aria-label="第一份聊天记录"]')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    act(() => {
      closeForwardWindows();
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
  }
});
