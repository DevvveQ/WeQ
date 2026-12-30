import { act, createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLACEHOLDER_FORWARD_SENDER_UID, PLACEHOLDER_FORWARD_SENDER_UIN } from '@weq/codec';
import { MessageDetails } from '../src/renderer/src/components/MessageDetails';
import {
  getRememberedMessageDetailsBox,
  isClearlyNonLocalMessage,
  setRememberedMessageDetailsBox,
} from '../src/renderer/src/components/MessageDetails.shared';
import { MemberProfileCardFrame } from '../src/renderer/src/components/MemberProfileCardFrame';
import { ProfileNavigationContext } from '../src/renderer/src/lib/profileNavigation';
import type { ProfilePoint } from '../src/renderer/src/lib/profileCardMotion';
import { useDialog } from '../src/renderer/src/components/Dialog.shared';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { createTemplateDemoData } from './support/templateDemoData';

const useRecord = vi.hoisted(() => vi.fn());
const readRecord = vi.hoisted(() => vi.fn());
const writeRecord = vi.hoisted(() => vi.fn());

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => proxy(), {
      get: (_target, key) => {
        if (key === 'messageRecordDetails')
          return { useQuery: () => ({ data: useRecord(), refetch: readRecord }) };
        if (key === 'editMessageRecord') return { mutate: writeRecord };
        if (key === 'useUtils')
          return () => ({
            account: {
              dressup: { getState: { invalidate: vi.fn() } },
              deviceBuildDirectory: { invalidate: vi.fn() },
              personHistory: { invalidate: vi.fn() },
              deviceSourceDetails: { fetch: vi.fn(), setData: vi.fn() },
            },
          });
        if (key === 'useQuery') return () => ({ data: undefined, isInitialLoading: false });
        if (key === 'useMutation') return () => ({ mutate: vi.fn(), isLoading: false });
        return proxy();
      },
    });
  return { trpc: proxy(), client: proxy() };
});

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useRecord.mockReset();
  readRecord.mockReset();
  writeRecord.mockReset();
  setRememberedMessageDetailsBox(null);
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
});

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = input instanceof HTMLInputElement ? HTMLInputElement : HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('MessageDetails 浮窗壳层、身份条、tablist、状态保活与元数据面板', () => {
  it('顶部身份条在所有标签页常驻，显示发送者与可复制 seq/msgId，tablist 顺序与键盘导航正常', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const { user } = createTemplateDemoData();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(MessageDetails, {
            onClose: vi.fn(),
            selection: {
              cardElements: [],
              message: {
                id: '7312345678901234567',
                msgId: '7312345678901234567',
                msgSeq: '4209',
                conversationId: 'u_peer',
                senderId: user.id,
                sender: { ...user, displayName: '测试发言人' },
                body: '你好世界',
                decoration: { fontId: 12, bubbleId: 34, widgetId: 0 },
                createdAt: '2026-10-21T01:02:03Z',
              },
            },
          }),
        ),
      );

      const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      expect(tabs.map((tab) => tab.dataset.tabValue)).toEqual([
        'body',
        'device',
        'dress',
        'metadata',
        'structure',
      ]);
      expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
      // 装扮标签显示 2 项计数徽标
      expect(tabs[2]?.querySelector('.weq-message-detail-tab-badge')?.textContent).toBe('2');
      expect(tabs[2]?.classList.contains('is-muted')).toBe(false);

      // 仅首次挂载的 body tabpanel 存在（其余懒挂载）
      expect(document.querySelectorAll('[role="tabpanel"]')).toHaveLength(1);

      // 键盘右方向键切到 device，End 切到 structure，Home 切回 body
      act(() => {
        tabs[0]!.focus();
        tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      });
      expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');

      act(() => {
        tabs[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      });
      expect(tabs[4]?.getAttribute('aria-selected')).toBe('true');

      // 身份条始终可见，完整展示 19 位 msgId 与 seq（不提前省略），并可点击复制
      const seqPill = document.querySelector<HTMLButtonElement>(
        'button[aria-label="复制序号 4209"]',
      )!;
      const idPill = document.querySelector<HTMLButtonElement>(
        'button[aria-label="复制消息 ID 7312345678901234567"]',
      )!;
      expect(idPill.textContent).toContain('7312345678901234567');
      expect(idPill.textContent).not.toContain('…');

      await act(async () => seqPill.click());
      expect(write).toHaveBeenLastCalledWith('4209');
      await act(async () => idPill.click());
      expect(write).toHaveBeenLastCalledWith('7312345678901234567');

      act(() => {
        tabs[4]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      });
      expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('无装扮消息在装扮标签显示柔和提示，非本地消息不闪出「编辑本地记录」按钮', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { user } = createTemplateDemoData();
    const target = {
      kind: 'c2c' as const,
      conv: 'u_peer',
      msgId: '99',
      expectedAccountUin: user.identityValue,
      expectedAccountConfigId: 'cfg',
    };
    expect(
      isClearlyNonLocalMessage({
        source: 'roaming',
      }),
    ).toBe(true);
    expect(
      isClearlyNonLocalMessage({
        livePush: true,
      }),
    ).toBe(true);
    expect(
      isClearlyNonLocalMessage({
        localSent: true,
      }),
    ).toBe(true);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(MessageDetails, {
            user,
            target,
            onEdited: vi.fn(),
            onClose: vi.fn(),
            selection: {
              cardElements: [],
              message: {
                id: '99',
                conversationId: 'u_peer',
                senderId: 'u_peer',
                body: '漫游消息',
                source: 'roaming',
                createdAt: '2026-10-21T01:00:00Z',
              },
            },
          }),
        ),
      );
      const dressTab = document.querySelector<HTMLButtonElement>('[data-tab-value="dress"]')!;
      expect(dressTab.classList.contains('is-muted')).toBe(true);
      expect(dressTab.querySelector('.weq-message-detail-tab-badge')).toBeNull();
      const buttons = [
        ...document.querySelectorAll<HTMLButtonElement>('.weq-message-detail button'),
      ];
      expect(buttons.find((btn) => btn.textContent?.trim() === '编辑本地记录')).toBeUndefined();
      expect(buttons.find((btn) => btn.textContent?.trim() === '复制正文')).toBeDefined();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('元数据面板支持分组折叠、实时筛选、隐藏空值、行复制与跨标签页保活', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    useRecord.mockReturnValue({
      kind: 'local',
      table: 'group_msg_table',
      columns: {
        '40001': '70001',
        '40003': 88,
        '40033': '123456',
        '40050': 1700000000,
        '40090': '',
        '40722': null,
        '99999': 'custom-val',
      },
      elements: [],
      cache: [],
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(MessageDetails, {
            initialTab: 'metadata',
            onClose: vi.fn(),
            forwardSource: { status: 'unmatched' },
            selection: {
              cardElements: [],
              message: {
                id: '70001',
                conversationId: '30001',
                senderId: 'u_a',
                body: '正文',
                createdAt: '2026-10-21T01:00:00Z',
              },
            },
          }),
        ),
      );

      // 默认展示全部行（含空值与 forwardSource 行）
      expect(
        document.querySelector('[data-forward-source-metadata-row="forwardSource"]'),
      ).toBeTruthy();
      expect(document.querySelector('[data-metadata-group="identity"]')).toBeTruthy();
      expect(document.querySelector('[data-metadata-group="other"]')).toBeTruthy();
      expect(document.querySelector('.weq-metadata-table')?.textContent).toContain('NULL');

      // 切换「隐藏空值」隐藏 null 与空字符串列
      const hideEmptyBtn = [
        ...document.querySelectorAll<HTMLButtonElement>('.weq-metadata-toggle'),
      ][0]!;
      expect(hideEmptyBtn.getAttribute('aria-pressed')).toBe('false');
      act(() => hideEmptyBtn.click());
      expect(hideEmptyBtn.getAttribute('aria-pressed')).toBe('true');
      expect(document.querySelector('.weq-metadata-table')?.textContent).not.toContain('NULL');

      // 筛选关键词
      const search = document.querySelector<HTMLInputElement>('.weq-metadata-search-input')!;
      act(() => setInputValue(search, '99999'));
      expect(document.querySelector('.weq-metadata-table')?.textContent).toContain('custom-val');
      expect(document.querySelector('[data-metadata-group="identity"]')).toBeNull();

      // 行级复制按钮
      const copyRaw = document.querySelector<HTMLButtonElement>(
        'button[aria-label="复制99999原始值"]',
      )!;
      await act(async () => copyRaw.click());
      expect(write).toHaveBeenLastCalledWith('custom-val');

      // 切到正文再切回元数据，筛选框与隐藏空值状态均保留
      act(() => document.querySelector<HTMLButtonElement>('[data-tab-value="body"]')!.click());
      expect(
        document
          .querySelector('[role="tabpanel"].weq-message-detail-panel--metadata')
          ?.hasAttribute('hidden'),
      ).toBe(true);
      act(() => document.querySelector<HTMLButtonElement>('[data-tab-value="metadata"]')!.click());
      expect(document.querySelector<HTMLInputElement>('.weq-metadata-search-input')?.value).toBe(
        '99999',
      );
      expect(hideEmptyBtn.getAttribute('aria-pressed')).toBe('true');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('存在未保存编辑时，切标签页与关闭窗口均弹出确认，取消则保留编辑', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { user } = createTemplateDemoData();
    const target = {
      kind: 'c2c' as const,
      conv: 'u_peer',
      msgId: '23',
      expectedAccountUin: user.identityValue,
      expectedAccountConfigId: 'fixture-source',
    };
    readRecord.mockResolvedValue({
      data: {
        kind: 'local',
        revision: 'a'.repeat(64),
        elements: [{ kind: 'text', textContent: '原文' }],
      },
    });
    const onClose = vi.fn();
    const confirmSpy = vi.spyOn(useDialog.getState(), 'confirm');

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(MessageDetails, {
            user,
            target,
            onEdited: vi.fn(),
            onClose,
            selection: {
              cardElements: [],
              message: {
                id: '23',
                conversationId: 'u_peer',
                senderId: 'u_peer',
                body: '原文',
                createdAt: '2026-10-21T01:00:00Z',
              },
            },
          }),
        ),
      );
      const editBtn = [
        ...document.querySelectorAll<HTMLButtonElement>('.weq-message-detail button'),
      ].find((btn) => btn.textContent?.trim() === '编辑本地记录')!;
      await act(async () => editBtn.click());
      await act(async () => vi.dynamicImportSettled());

      const textarea = document.querySelector<HTMLTextAreaElement>(
        'textarea[placeholder="文本内容"]',
      )!;
      act(() => setInputValue(textarea, '修改后的草稿'));

      // 尝试切标签 -> 用户取消 -> 留在正文且草稿仍在
      confirmSpy.mockResolvedValueOnce(false);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-tab-value="metadata"]')!.click();
      });
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(
        document
          .querySelector<HTMLButtonElement>('[data-tab-value="body"]')
          ?.getAttribute('aria-selected'),
      ).toBe('true');
      expect(
        document.querySelector<HTMLTextAreaElement>('textarea[placeholder="文本内容"]')?.value,
      ).toBe('修改后的草稿');

      // 尝试关闭 -> 用户取消 -> 不关闭
      confirmSpy.mockResolvedValueOnce(false);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click();
      });
      expect(confirmSpy).toHaveBeenCalledTimes(2);
      expect(onClose).not.toHaveBeenCalled();

      // 尝试切标签 -> 用户确认 -> 放弃草稿并切到元数据
      confirmSpy.mockResolvedValueOnce(true);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-tab-value="metadata"]')!.click();
      });
      expect(
        document
          .querySelector<HTMLButtonElement>('[data-tab-value="metadata"]')
          ?.getAttribute('aria-selected'),
      ).toBe('true');
      expect(document.querySelector('textarea[placeholder="文本内容"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('窗口几何在用户调整后跨消息记忆，双击标题栏重置为默认居中', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const makeSelection = (id: string) => ({
      cardElements: [],
      message: {
        id,
        conversationId: 'u_peer',
        senderId: 'u_peer',
        body: `消息 ${id}`,
        createdAt: '2026-10-21T01:00:00Z',
      },
    });
    try {
      act(() =>
        root.render(
          h(MessageDetails, {
            key: 'm1',
            selection: makeSelection('m1'),
            onClose: vi.fn(),
          }),
        ),
      );
      expect(getRememberedMessageDetailsBox()).toBeNull();

      // 通过右下角键盘缩放触发几何记忆
      const resizeHandle = document.querySelector<HTMLButtonElement>('.weq-window-resize')!;
      act(() => {
        resizeHandle.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true }),
        );
      });
      const remembered = getRememberedMessageDetailsBox();
      expect(remembered).not.toBeNull();
      const surface1 = document.querySelector<HTMLElement>('.weq-window-surface')!;
      const savedWidth = surface1.style.width;

      // 切换新消息（新 key 重挂）沿用记住的尺寸
      act(() =>
        root.render(
          h(MessageDetails, {
            key: 'm2',
            selection: makeSelection('m2'),
            onClose: vi.fn(),
          }),
        ),
      );
      const surface2 = document.querySelector<HTMLElement>('.weq-window-surface')!;
      expect(surface2.style.width).toBe(savedWidth);

      // 双击标题栏重置几何并清空记忆
      const header = document.querySelector<HTMLElement>('[data-window-drag-handle]')!;
      act(() => {
        header.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      });
      expect(getRememberedMessageDetailsBox()).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('点击发送者头像打开名片且层级高于消息详情浮窗，匿名/脱敏快照头像保持非交互', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { conversations, user } = createTemplateDemoData();
    const groupConv = conversations.find((conv) => conv.type === 'group')!;
    const openProfileSpy = vi.fn();

    function Harness() {
      const [cardAnchor, setCardAnchor] = useState<ProfilePoint | null>(null);
      return h(
        ProfileNavigationContext.Provider,
        {
          value: (targetUser, anchor, group) => {
            openProfileSpy(targetUser, anchor, group);
            setCardAnchor(anchor);
          },
        },
        h(MessageDetails, {
          conversation: groupConv,
          user,
          onClose: vi.fn(),
          selection: {
            cardElements: [],
            message: {
              id: '5001',
              msgId: '7312345678901234567',
              conversationId: groupConv.id,
              senderId: 'u_alice_1001',
              sender: {
                ...user,
                id: 'u_alice_1001',
                uid: 'u_alice_1001',
                uin: '100086',
                identityLabel: 'QQ',
                identityValue: '100086',
                displayName: '群友甲',
              },
              body: '群消息',
              createdAt: '2026-10-21T01:00:00Z',
            },
          },
        }),
        cardAnchor
          ? h(
              MemberProfileCardFrame,
              { anchor: cardAnchor, onClose: () => setCardAnchor(null) },
              h('div', null, '名片内容'),
            )
          : null,
      );
    }

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(h(Harness)));
      const avatarBtn = document.querySelector<HTMLButtonElement>(
        '.weq-message-detail-sender button.weq-profile-avatar-button',
      )!;
      expect(avatarBtn).toBeTruthy();
      expect(avatarBtn.getAttribute('aria-label')).toBe('查看 群友甲 的名片');

      act(() => avatarBtn.click());
      expect(openProfileSpy).toHaveBeenCalledTimes(1);
      expect(openProfileSpy.mock.calls[0]?.[0]).toMatchObject({
        id: 'u_alice_1001',
        identityValue: '100086',
        displayName: '群友甲',
      });
      expect(openProfileSpy.mock.calls[0]?.[2]).toMatchObject({
        code: groupConv.group.identityValue,
      });

      const detailLayer = document.querySelector<HTMLElement>('.weq-window-layer')!;
      const profileLayer = document.querySelector<HTMLElement>('.weq-member-pop-scrim')!;
      expect(Number(profileLayer.style.zIndex)).toBeGreaterThan(Number(detailLayer.style.zIndex));

      // 即使详情浮窗内触发 focus，名片浮层仍保持在其上方
      const tabBtn = document.querySelector<HTMLButtonElement>('[data-tab-value="body"]')!;
      act(() => {
        tabBtn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      });
      expect(Number(profileLayer.style.zIndex)).toBeGreaterThan(Number(detailLayer.style.zIndex));

      // 脱敏转发快照与无身份系统消息：头像保持非交互（不渲染按钮）
      act(() =>
        root.render(
          h(
            ProfileNavigationContext.Provider,
            { value: openProfileSpy },
            h(MessageDetails, {
              onClose: vi.fn(),
              snapshot: {
                msgId: '9001',
                sendTime: 1700000000,
                senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
                senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
                senderSanitization: 'full',
                sendNick: 'QQ用户',
                elements: [{ type: 'text', data: { textContent: '匿名转发' } }],
              },
              selection: {
                cardElements: [],
                message: {
                  id: '9001',
                  conversationId: '30001',
                  senderId: PLACEHOLDER_FORWARD_SENDER_UID,
                  body: '匿名转发',
                  createdAt: '2026-10-21T01:00:00Z',
                },
              },
            }),
          ),
        ),
      );
      expect(document.querySelector('.weq-message-detail-sender button')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
