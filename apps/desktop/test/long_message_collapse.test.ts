import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageBubble } from '../src/renderer/src/im-template/template/messageBubble';
import {
  COLLAPSE_LONG_MESSAGE_HEIGHT_PX,
  COLLAPSE_LONG_MESSAGE_THRESHOLD_PX,
} from '../src/renderer/src/im-template/template/messageBubble.shared';
import { acceptPreferences } from '../src/renderer/src/lib/clientPreferences';
import type { MessageDisplaySurface } from '../src/renderer/src/components/MessageProvenance.shared';
import type { Message } from '../src/renderer/src/im-template/template/types';
import { createTemplateDemoData } from './support/templateDemoData';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => proxy(), {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: undefined, isLoading: false });
        if (key === 'useMutation') return () => ({ mutate: vi.fn(), isLoading: false });
        return proxy();
      },
    });
  return { trpc: proxy(), client: proxy() };
});

type ObserverRecord = {
  callback: ResizeObserverCallback;
  targets: Set<Element>;
};

let prefRevision = 100;
const mounted: Array<{ host: HTMLDivElement; root: Root }> = [];

function setCollapsePreference(enabled: boolean) {
  prefRevision += 1;
  acceptPreferences(
    {
      revision: prefRevision,
      values: { collapseLongMessages: enabled },
      records: {},
    },
    false,
  );
}

function stubResizeObserver(records: ObserverRecord[]) {
  class FakeResizeObserver {
    private readonly record: ObserverRecord;
    constructor(callback: ResizeObserverCallback) {
      this.record = { callback, targets: new Set() };
      records.push(this.record);
    }
    observe(target: Element) {
      this.record.targets.add(target);
    }
    unobserve(target: Element) {
      this.record.targets.delete(target);
    }
    disconnect() {
      this.record.targets.clear();
    }
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
}

function triggerObservers(records: ObserverRecord[]) {
  for (const record of records) {
    if (record.targets.size === 0) continue;
    record.callback([], {} as ResizeObserver);
  }
}

function mountBubble(
  message: Message,
  options: {
    variant?: 'timeline' | 'compact' | 'plain';
    surface?: MessageDisplaySurface;
    scrollHeight?: () => number;
    rendererId?: string;
  } = {},
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { conversations, user } = createTemplateDemoData();
  const conversation = conversations[0]!;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  mounted.push({ host, root });

  let scrollHeightDescriptor: PropertyDescriptor | undefined;
  if (options.scrollHeight) {
    scrollHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return this.classList?.contains('weq-collapsible-body') ? options.scrollHeight!() : 0;
      },
    });
  }

  act(() => {
    root.render(
      h(MessageBubble, {
        message,
        conversation,
        sender: message.sender ?? user,
        senderName: (message.sender ?? user).name,
        senderSeed: (message.sender ?? user).id,
        mine: false,
        variant: options.variant ?? 'timeline',
        surface: options.surface,
        onContextMenu: vi.fn(),
        renderers: [
          {
            id: options.rendererId ?? 'qq-elements',
            match: () => true,
            render: ({ message: msg }) =>
              h('div', { className: 'message-content' }, msg.body || '[媒体内容]'),
          },
        ],
      }),
    );
  });

  return {
    host,
    restoreHeight() {
      if (scrollHeightDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scrollHeightDescriptor);
      } else if (options.scrollHeight) {
        delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      }
    },
  };
}

afterEach(() => {
  for (const item of mounted.splice(0)) {
    act(() => item.root.unmount());
    item.host.remove();
  }
  setCollapsePreference(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('超长消息按渲染高度自动折叠', () => {
  it('不区分消息类型和字数，纯图/卡片/短文本只要高度超过阈值就折叠，并支持渐隐区展开与收起', () => {
    setCollapsePreference(true);
    const { user } = createTemplateDemoData();
    const imageOnlyMessage: Message = {
      id: 'img-tall-1',
      conversationId: 'c1',
      senderId: user.id,
      sender: user,
      body: '',
      qqElements: [{ type: 'pic', data: { fileName: 'tall.png' } }] as Message['qqElements'],
      createdAt: '2026-12-26T00:00:00Z',
    };
    const height = COLLAPSE_LONG_MESSAGE_THRESHOLD_PX + 120;
    const view = mountBubble(imageOnlyMessage, { scrollHeight: () => height });
    try {
      const body = view.host.querySelector<HTMLElement>('.weq-collapsible-body');
      expect(body?.classList.contains('is-collapsed')).toBe(true);
      expect(body?.style.maxHeight).toBe(`${COLLAPSE_LONG_MESSAGE_HEIGHT_PX}px`);

      const fadeExpand = view.host.querySelector<HTMLButtonElement>('.weq-message-fold-fade');
      expect(fadeExpand).toBeTruthy();
      expect(fadeExpand?.getAttribute('aria-expanded')).toBe('false');
      expect(view.host.querySelector('.weq-message-fold-collapse')).toBeNull();

      act(() => {
        fadeExpand?.click();
      });

      expect(body?.classList.contains('is-collapsed')).toBe(false);
      expect(body?.style.maxHeight).toBe('');
      expect(view.host.querySelector('.weq-message-fold-fade')).toBeNull();

      const collapseBtn = view.host.querySelector<HTMLButtonElement>('.weq-message-fold-collapse');
      expect(collapseBtn).toBeTruthy();
      expect(collapseBtn?.textContent).toContain('收起');
      expect(collapseBtn?.getAttribute('aria-expanded')).toBe('true');

      act(() => {
        collapseBtn?.click();
      });

      expect(body?.classList.contains('is-collapsed')).toBe(true);
      expect(body?.style.maxHeight).toBe(`${COLLAPSE_LONG_MESSAGE_HEIGHT_PX}px`);
      expect(view.host.querySelector('.weq-message-fold-fade')).toBeTruthy();
    } finally {
      view.restoreHeight();
    }
  });

  it('未超过高度阈值时不折叠；异步撑高后自动折叠，已手动展开后不被重折', () => {
    setCollapsePreference(true);
    const records: ObserverRecord[] = [];
    stubResizeObserver(records);
    const { user } = createTemplateDemoData();
    const message: Message = {
      id: 'async-img-2',
      conversationId: 'c1',
      senderId: user.id,
      sender: user,
      body: '看图',
      qqElements: [
        { type: 'text', data: { content: '看图' } },
        { type: 'pic', data: { fileName: 'tall.png' } },
      ] as Message['qqElements'],
      createdAt: '2026-12-26T00:00:00Z',
    };
    let currentHeight = 200;
    const view = mountBubble(message, { scrollHeight: () => currentHeight });
    try {
      const body = view.host.querySelector<HTMLElement>('.weq-collapsible-body');
      expect(body?.classList.contains('is-collapsed')).toBe(false);
      expect(view.host.querySelector('.weq-message-fold-fade')).toBeNull();
      // 同时监听容器与内层消息内容，确保内容高度变化能及时触发。
      expect(records[0]?.targets.size).toBe(2);

      currentHeight = COLLAPSE_LONG_MESSAGE_THRESHOLD_PX + 80;
      act(() => triggerObservers(records));
      expect(body?.classList.contains('is-collapsed')).toBe(true);

      act(() => {
        view.host.querySelector<HTMLButtonElement>('.weq-message-fold-fade')?.click();
      });
      expect(body?.classList.contains('is-collapsed')).toBe(false);

      currentHeight = COLLAPSE_LONG_MESSAGE_THRESHOLD_PX + 240;
      act(() => triggerObservers(records));
      expect(body?.classList.contains('is-collapsed')).toBe(false);

      currentHeight = COLLAPSE_LONG_MESSAGE_THRESHOLD_PX - 20;
      act(() => triggerObservers(records));
      expect(view.host.querySelector('.weq-message-fold-collapse')).toBeNull();
    } finally {
      view.restoreHeight();
    }
  });

  it('合并转发（surface=forward, variant=compact）同样生效，picker 与 plain 不介入', () => {
    setCollapsePreference(true);
    const { user } = createTemplateDemoData();
    const message: Message = {
      id: 'forward-tall-3',
      conversationId: 'c1',
      senderId: user.id,
      sender: user,
      body: '短文本配高卡片',
      qqElements: [
        { type: 'ark', data: { app: 'com.tencent.structmsg' } },
      ] as Message['qqElements'],
      createdAt: '2026-12-26T00:00:00Z',
    };
    const height = COLLAPSE_LONG_MESSAGE_THRESHOLD_PX + 100;

    const forwardView = mountBubble(message, {
      variant: 'compact',
      surface: 'forward',
      scrollHeight: () => height,
    });
    try {
      expect(forwardView.host.querySelector('.weq-collapsible-body.is-collapsed')).toBeTruthy();
      expect(forwardView.host.querySelector('.weq-message-fold-fade')).toBeTruthy();
    } finally {
      forwardView.restoreHeight();
    }

    const pickerView = mountBubble(message, {
      variant: 'compact',
      surface: 'picker',
      scrollHeight: () => height,
    });
    try {
      expect(pickerView.host.querySelector('.weq-collapsible-wrap')).toBeNull();
    } finally {
      pickerView.restoreHeight();
    }

    const plainView = mountBubble(message, {
      variant: 'plain',
      surface: 'timeline',
      scrollHeight: () => height,
    });
    try {
      expect(plainView.host.querySelector('.weq-collapsible-wrap')).toBeNull();
    } finally {
      plainView.restoreHeight();
    }
  });

  it('短纯文本跳过折叠测量与 ResizeObserver；多条图文消息复用同一个共享 ResizeObserver', () => {
    setCollapsePreference(true);
    const records: ObserverRecord[] = [];
    stubResizeObserver(records);
    const readScrollHeight = vi.fn(() => 36);
    const { user } = createTemplateDemoData();
    const shortText: Message = {
      id: 'short-plain-4',
      conversationId: 'c1',
      senderId: user.id,
      sender: user,
      body: '好的，马上到',
      qqElements: [{ type: 'text', data: { content: '好的，马上到' } }] as Message['qqElements'],
      createdAt: '2026-12-26T00:00:00Z',
    };

    const shortView = mountBubble(shortText, { scrollHeight: readScrollHeight });
    try {
      expect(shortView.host.querySelector('.weq-collapsible-wrap')).toBeNull();
      expect(readScrollHeight).not.toHaveBeenCalled();
      expect(records).toHaveLength(0);
    } finally {
      shortView.restoreHeight();
    }

    const longText: Message = {
      id: 'long-plain-5',
      conversationId: 'c1',
      senderId: user.id,
      sender: user,
      body: '这是一段很长的纯文本内容。'.repeat(20),
      createdAt: '2026-12-26T00:00:01Z',
    };
    const imgMsg: Message = {
      id: 'img-shared-6',
      conversationId: 'c1',
      senderId: user.id,
      sender: user,
      body: '',
      qqElements: [{ type: 'pic', data: { fileName: 'b.png' } }] as Message['qqElements'],
      createdAt: '2026-12-26T00:00:02Z',
    };

    const tallHeight = COLLAPSE_LONG_MESSAGE_THRESHOLD_PX + 100;
    const viewA = mountBubble(longText, { scrollHeight: () => tallHeight });
    const viewB = mountBubble(imgMsg, { scrollHeight: () => tallHeight });
    try {
      expect(viewA.host.querySelector('.weq-collapsible-body.is-collapsed')).toBeTruthy();
      expect(viewB.host.querySelector('.weq-collapsible-body.is-collapsed')).toBeTruthy();
      // 同窗口两条需测高的消息共享同一个 ResizeObserver 实例，各自监听容器与首子节点（共 4 个目标）。
      expect(records).toHaveLength(1);
      expect(records[0]?.targets.size).toBe(4);
    } finally {
      viewB.restoreHeight();
      viewA.restoreHeight();
    }
  });

  it('自定义渲染器（如 AI 助手/自定义卡片）与非内联超级表情组合不跳过自动折叠测高', () => {
    setCollapsePreference(true);
    const records: ObserverRecord[] = [];
    stubResizeObserver(records);
    const { user } = createTemplateDemoData();
    const tallHeight = COLLAPSE_LONG_MESSAGE_THRESHOLD_PX + 120;

    // body 为空的自定义渲染器消息（如 AI 助手 payload 挂在扩展字段上）仍应参与自动折叠。
    const aiMsg: Message = {
      id: 'ai-custom-7',
      conversationId: 'c1',
      senderId: user.id,
      sender: user,
      body: '',
      createdAt: '2026-12-26T00:00:03Z',
    };
    const aiView = mountBubble(aiMsg, {
      scrollHeight: () => tallHeight,
      rendererId: 'ai-assistant',
    });
    try {
      expect(aiView.host.querySelector('.weq-collapsible-body.is-collapsed')).toBeTruthy();
    } finally {
      aiView.restoreHeight();
    }

    // 多枚非内联大表情（subType: 3）组合可能超 520px，不得跳过测高。
    const superFaceMsg: Message = {
      id: 'super-face-8',
      conversationId: 'c1',
      senderId: user.id,
      sender: user,
      body: '[表情][表情][表情]',
      qqElements: [
        { type: 'face', data: { faceId: 285, subType: 3 } },
        { type: 'face', data: { faceId: 286, subType: 3 } },
        { type: 'face', data: { faceId: 287, subType: 3 } },
      ] as Message['qqElements'],
      createdAt: '2026-12-26T00:00:04Z',
    };
    const faceView = mountBubble(superFaceMsg, { scrollHeight: () => tallHeight });
    try {
      expect(faceView.host.querySelector('.weq-collapsible-body.is-collapsed')).toBeTruthy();
    } finally {
      faceView.restoreHeight();
    }
  });
});
