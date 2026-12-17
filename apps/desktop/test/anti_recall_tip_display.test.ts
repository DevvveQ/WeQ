import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { Storage } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import { ChatPane } from '../src/renderer/src/im-template/template/chatPane';
import { MessageRow } from '../src/renderer/src/im-template/template/messageRow';
import {
  grayTipOf,
  isAntiRecallInterceptTip,
} from '../src/renderer/src/im-template/template/messageRow.shared';
import { createTemplateDemoData } from './support/templateDemoData';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: undefined, isLoading: false });
        if (key === 'useMutation') return () => ({ mutate: () => undefined, isLoading: false });
        return proxy();
      },
    });
  return { trpc: proxy(), client: proxy() };
});

function interceptTip(text: string) {
  return {
    qqElements: [
      {
        type: 'grayTipPoke',
        data: {
          tipType: 14,
          tipJson: `${JSON.stringify({
            align: 'center',
            items: [{ txt: text, type: 'nor' }],
          })}\n`,
        },
      },
    ],
  };
}

describe('防撤回拦截提示仅在本机 QQ 显示', () => {
  it.each(['你尝试撤回以上消息，已拦截。', '对方尝试撤回以上消息，已拦截。'])(
    '识别触发器补进的 %s 灰条',
    (text) => {
      const message = interceptTip(text);
      expect(isAntiRecallInterceptTip(message)).toBe(true);
      expect(grayTipOf(message)?.kind).toBe('grayTipPoke');
    },
  );

  it('不把普通戳一戳或消息正文当成拦截提示', () => {
    expect(
      isAntiRecallInterceptTip({
        qqElements: [
          {
            type: 'grayTipPoke',
            data: {
              tipType: 14,
              tipJson: JSON.stringify({
                align: 'center',
                items: [{ txt: '你拍了拍对方', type: 'nor' }],
              }),
            },
          },
        ],
      }),
    ).toBe(false);
    expect(
      isAntiRecallInterceptTip({
        qqElements: [{ type: 'text', data: { textContent: '对方尝试撤回以上消息，已拦截。' } }],
      }),
    ).toBe(false);
    expect(
      isAntiRecallInterceptTip({
        qqElements: [
          {
            type: 'grayTipPoke',
            data: {
              tipType: 1,
              tipJson: JSON.stringify({
                align: 'center',
                items: [{ txt: '对方尝试撤回以上消息，已拦截。', type: 'nor' }],
              }),
            },
          },
        ],
      }),
    ).toBe(false);
  });

  it('WeQ 的时间线行不再输出这条灰条，普通灰条仍照常渲染', () => {
    const demo = createTemplateDemoData();
    const group = demo.conversations.find((item) => item.type === 'group')!;
    const base = { ...demo.messages[0]!, id: 'intercept-tip', msgId: '7794167041793888213' };
    const hidden = createElement(MessageRow, {
      message: { ...base, ...interceptTip('对方尝试撤回以上消息，已拦截。') },
      conversation: group,
      user: demo.user,
    });
    expect(renderToStaticMarkup(hidden)).toBe('');

    const normal = createElement(MessageRow, {
      message: {
        ...base,
        qqElements: [
          {
            type: 'grayTipPoke',
            data: {
              tipType: 14,
              tipJson: JSON.stringify({
                align: 'center',
                items: [{ txt: '你拍了拍对方', type: 'nor' }],
              }),
            },
          },
        ],
      },
      conversation: group,
      user: demo.user,
    });
    expect(renderToStaticMarkup(normal)).toContain('你拍了拍对方');
  });

  it('主聊天时间线在渲染前就剔除拦截提示，不留下空行', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', new Storage());
    const demo = createTemplateDemoData();
    const conversation = demo.conversations.find((item) => item.type === 'group')!;
    const base = demo.messages.find((item) => item.conversationId === conversation.id)!;
    const normal = {
      ...base,
      id: 'normal-message',
      msgSeq: '42',
      createdAt: '2026-12-17T01:08:20.000Z',
    };
    const tip = {
      ...base,
      id: 'intercept-tip',
      msgSeq: '42',
      createdAt: '2026-12-17T01:08:49.000Z',
      ...interceptTip('对方尝试撤回以上消息，已拦截。'),
    };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          createElement(ChatPane, {
            user: demo.user,
            conversation,
            messages: [normal, tip],
            loading: false,
            draft: '',
            onDraftChange: () => {},
            onBack: () => {},
          }),
        ),
      );
      const timeline = host.querySelector('.weq-virtual-timeline');
      expect(timeline?.getAttribute('data-total-items')).toBe('1');
      expect(host.textContent).not.toContain('尝试撤回以上消息，已拦截。');
      expect(host.textContent).toContain(base.body);
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
