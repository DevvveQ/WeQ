import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from 'happy-dom';
import type { QueryClient } from '@tanstack/react-query';
import type {
  CompareForwardWithLocalResult,
  ForwardLocalDiffItem,
  ForwardMissingLocalNode,
  ForwardSourceResolution,
  OmittedContextPageResult,
  OmittedContextSummaryResult,
} from '@weq/service';
import {
  PLACEHOLDER_FORWARD_NICK,
  PLACEHOLDER_FORWARD_SENDER_UID,
  PLACEHOLDER_FORWARD_SENDER_UIN,
} from '@weq/codec';
import { ForwardSourceBar } from '../src/renderer/src/components/ForwardSourceBar';
import { describeForwardSourceBar } from '../src/renderer/src/components/ForwardSourceBar.shared';
import {
  INITIAL_OMITTED_GAP_STATE,
  mergeOmittedContextPage,
  omittedGapCollapsedLabel,
} from '../src/renderer/src/components/ForwardOmittedContextDivider.shared';
import { ForwardLocalDiffModal } from '../src/renderer/src/components/ForwardLocalDiffModal';
import {
  forwardDiffLocalColumnTitle,
  forwardDiffReasonLabel,
  forwardDiffRowBadgeLabel,
  forwardSyntheticNotice,
} from '../src/renderer/src/components/ForwardLocalDiffModal.shared';
import { ForwardSupplementDialog } from '../src/renderer/src/components/ForwardSupplementDialog';
import {
  buildForwardSupplementItems,
  FORWARD_SUPPLEMENT_CHANGED_EVENT,
} from '../src/renderer/src/lib/forwardSupplementUi';
import {
  forwardSourceMetadataRows,
  messageSnapshotSanitizationHint,
  snapshotRecordFields,
} from '../src/renderer/src/components/MessageDetails.shared';
import { ForwardWindowHost } from '../src/renderer/src/components/ForwardWindow';
import { acceptPreferences } from '../src/renderer/src/lib/clientPreferences';
import { onNotificationNavigation } from '../src/renderer/src/lib/notificationNavigation.shared';
import { WebStartupCache } from '../src/renderer/src/lib/webStartupCache';
import { openForwardWindow, useForwardStore } from '../src/renderer/src/state/forwardWindow';
import type { ForwardActions } from '../src/renderer/src/components/ForwardRecordList';

const resolveSpy = vi.fn();
const omittedSummarySpy = vi.fn();
const omittedPageSpy = vi.fn();
const compareLocalSpy = vi.fn();
const supplementListSpy = vi.fn();
const supplementApplySpy = vi.fn();
const supplementRemoveSpy = vi.fn();
const supplementCheckRoamingSpy = vi.fn();

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {},
    forwardSource: {
      resolve: { query: (...args: unknown[]) => resolveSpy(...args) },
      omittedSummary: { query: (...args: unknown[]) => omittedSummarySpy(...args) },
      omittedPage: { query: (...args: unknown[]) => omittedPageSpy(...args) },
      compareLocal: { query: (...args: unknown[]) => compareLocalSpy(...args) },
    },
    forwardSupplement: {
      list: { query: (...args: unknown[]) => supplementListSpy(...args) },
      applySupplements: { mutate: (...args: unknown[]) => supplementApplySpy(...args) },
      remove: { mutate: (...args: unknown[]) => supplementRemoveSpy(...args) },
      checkRoamingHint: { query: (...args: unknown[]) => supplementCheckRoamingSpy(...args) },
    },
  },
  trpc: {
    useUtils: () => ({}),
    account: {
      messageRecordDetails: {
        useQuery: () => ({
          data: undefined,
          isError: false,
          isInitialLoading: false,
          refetch: vi.fn(),
        }),
      },
    },
  },
}));

vi.mock('../src/renderer/src/lib/chatQqShow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/renderer/src/lib/chatQqShow')>();
  return { ...actual, useChatQqShow: () => null };
});
vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => ({
    binding: null,
    settings: { isLoading: false },
    isCurrent: () => true,
  }),
}));
vi.mock('../src/renderer/src/hooks/useMsgDecoration', () => ({
  useMsgDecoration: () => ({}),
}));
vi.mock('../src/renderer/src/hooks/useBubbleFontFx', () => ({
  useBubbleFontFx: () => undefined,
}));
vi.mock('../src/renderer/src/hooks/useDevelopmentDressTools', () => ({
  useDevelopmentDressTools: () => false,
}));
vi.mock('../src/renderer/src/components/intentSense/context.shared', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../src/renderer/src/components/intentSense/context.shared')
    >();
  return {
    ...actual,
    useIntentSenseStatus: () => ({ data: undefined }),
  };
});

let q4PrefRevision = 100;

afterEach(() => {
  resolveSpy.mockReset();
  omittedSummarySpy.mockReset();
  omittedPageSpy.mockReset();
  compareLocalSpy.mockReset();
  supplementListSpy.mockReset();
  supplementApplySpy.mockReset();
  supplementRemoveSpy.mockReset();
  supplementCheckRoamingSpy.mockReset();
  useForwardStore.setState({ windows: [], seq: 0, zTop: 1000 });
  acceptPreferences({ revision: ++q4PrefRevision, values: {}, records: {} }, false);
});

const flushMicrotasks = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

describe('Q4 顶栏四档来源展示逻辑', () => {
  it('verified 区分同群/当前会话、群备注优先、隐藏会话无跳转，不暴露内部档位', () => {
    const sameGroup = describeForwardSourceBar({
      status: 'verified',
      source: {
        kind: 'group',
        convId: '888888',
        displayName: '产品研发群（备注）',
        isSameConversation: true,
        isHiddenSession: false,
        hiddenProtected: false,
        canJump: true,
        anchor: { msgId: '5001', msgSeq: '42', sendTime: '1700000000', recordIndex: 0 },
        matchedAnchorCount: 3,
        matchTier: 'fast_path_a',
      },
    });
    expect(sameGroup?.label).toBe('来自本群');
    expect(sameGroup?.canJump).toBe(true);
    expect(sameGroup?.label).not.toContain('fast_path');

    const sameC2c = describeForwardSourceBar({
      status: 'verified',
      source: {
        kind: 'c2c',
        convId: 'u_friend',
        displayName: '好友甲',
        isSameConversation: true,
        isHiddenSession: false,
        hiddenProtected: false,
        canJump: true,
        anchor: {
          msgId: '5002',
          msgSeq: '0',
          clientSeq: '9',
          sendTime: '1700000000',
          recordIndex: 0,
        },
        matchedAnchorCount: 2,
        matchTier: 'fast_path_a',
      },
    });
    expect(sameC2c?.label).toBe('来自当前会话');
    expect(sameC2c?.canJump).toBe(true);

    const otherGroup = describeForwardSourceBar({
      status: 'verified',
      source: {
        kind: 'group',
        convId: '999999',
        displayName: '我的群备注',
        isSameConversation: false,
        isHiddenSession: false,
        hiddenProtected: false,
        canJump: true,
        anchor: { msgId: '6001', msgSeq: '88', sendTime: '1700000000', recordIndex: 0 },
        matchedAnchorCount: 4,
        matchTier: 'fast_path_b',
      },
    });
    expect(otherGroup?.label).toBe('来自 我的群备注');
    expect(otherGroup?.canJump).toBe(true);

    const hidden = describeForwardSourceBar({
      status: 'verified',
      source: {
        kind: 'group',
        convId: '',
        displayName: '已隐藏会话',
        isSameConversation: false,
        isHiddenSession: true,
        hiddenProtected: true,
        canJump: false,
        matchedAnchorCount: 2,
        matchTier: 'fast_path_a',
      },
    });
    expect(hidden?.label).toBe('来自已隐藏会话');
    expect(hidden?.canJump).toBe(false);
    expect(hidden?.canToggleOmitted).toBe(false);
  });

  it('metadata / multi-source 无跳转按钮，unmatched 零顶栏提示', () => {
    const meta = describeForwardSourceBar({
      status: 'metadata',
      metadata: {
        kind: 'third-party-c2c',
        convKind: 'c2c',
        displayName: '张三和李四',
        participants: ['张三', '李四'],
        canJump: false,
      },
    });
    expect(meta?.label).toBe('来源：张三 与 李四 的私聊');
    expect(meta?.canJump).toBe(false);

    const multi = describeForwardSourceBar({
      status: 'multi-source',
      sources: [
        {
          kind: 'group',
          convId: '1001',
          displayName: '群一',
          isSameConversation: false,
          isHiddenSession: false,
          hiddenProtected: false,
          canJump: false,
          matchedAnchorCount: 1,
          matchTier: 'fast_path_a',
        },
        {
          kind: 'group',
          convId: '1002',
          displayName: '群二',
          isSameConversation: false,
          isHiddenSession: false,
          hiddenProtected: false,
          canJump: false,
          matchedAnchorCount: 1,
          matchTier: 'fast_path_a',
        },
      ],
    });
    expect(multi?.label).toBe('来自多个会话');
    expect(multi?.canJump).toBe(false);

    expect(describeForwardSourceBar({ status: 'unmatched' })).toBeNull();
  });

  it('unmatched 在 ForwardWindow 中不渲染任何来源顶栏，verified 定位原消息走统一导航并在关窗时取消请求', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', new Storage());
    const navEvents: unknown[] = [];
    const offNav = onNotificationNavigation((target) => navEvents.push(target));

    let capturedSignal: AbortSignal | undefined;
    resolveSpy.mockImplementation((_input: unknown, opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal;
      return Promise.resolve<ForwardSourceResolution>({ status: 'unmatched' });
    });
    compareLocalSpy.mockResolvedValue<CompareForwardWithLocalResult>({
      hiddenBlocked: false,
      totalNodes: 1,
      matchedCount: 0,
      missingCount: 1,
      recalledWhitelistedCount: 0,
      recallArchiveComparedCount: 0,
      diffCount: 0,
      synthetic: false,
      diffs: [],
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(h(ForwardWindowHost)));
      await act(async () =>
        openForwardWindow({
          title: '原生标题',
          kind: 'group',
          conv: '10001',
          msgId: '7001',
          records: [
            {
              msgId: '1',
              sendTime: 1700000000,
              sendNick: '甲',
              elements: [{ type: 'text', data: { textContent: '外部转发' } }],
            },
          ],
        }),
      );
      await act(async () => vi.dynamicImportSettled());
      await flushMicrotasks();

      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.querySelector('.weq-forward-title')?.textContent).toBe('原生标题');
      expect(dialog.querySelector('.weq-forward-source-bar')).toBeNull();
      expect(dialog.querySelector('.weq-forward-synthetic-notice')).toBeNull();
      expect(capturedSignal?.aborted).toBe(false);

      // 关闭窗口自动触发 AbortSignal
      await act(async () => {
        useForwardStore.getState().close(1);
      });
      expect(capturedSignal?.aborted).toBe(true);

      // 验证 ForwardSourceBar 点击「定位原消息」触发统一导航事件
      const barHost = document.createElement('div');
      document.body.append(barHost);
      const barRoot = createRoot(barHost);
      await act(async () =>
        barRoot.render(
          h(ForwardSourceBar, {
            resolution: {
              status: 'verified',
              source: {
                kind: 'group',
                convId: '222333',
                displayName: '测试群备注',
                isSameConversation: false,
                isHiddenSession: false,
                hiddenProtected: false,
                canJump: true,
                anchor: { msgId: '9001', msgSeq: '120', sendTime: '1700000000', recordIndex: 0 },
                matchedAnchorCount: 2,
                matchTier: 'fast_path_a',
              },
            },
            showOmittedContext: false,
          }),
        ),
      );
      const jumpBtn = barHost.querySelector<HTMLButtonElement>('.weq-forward-source-btn.is-jump');
      expect(jumpBtn?.textContent).toContain('定位原消息');
      await act(async () => jumpBtn?.click());
      expect(navEvents).toEqual([
        {
          kind: 'conversation',
          conversationKind: 'group',
          conv: '222333',
          seq: '120',
          msgId: '9001',
        },
      ]);
      act(() => barRoot.unmount());
      barHost.remove();
    } finally {
      offNav();
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe('Q4 省略本地上下文折叠展开与严格隔离', () => {
  it('折叠文案支持 500+ 截断，分页合并去重且保留 isOmittedContext 标记', () => {
    expect(
      omittedGapCollapsedLabel({
        gapId: 'g1',
        position: 'between',
        afterRecordIndex: 0,
        beforeRecordIndex: 1,
        count: 500,
        truncated: true,
        displayCount: '500+',
        range: { afterSeq: '10', beforeSeq: '600' },
      }),
    ).toBe('本地省略了 500+ 条消息');

    const page1: OmittedContextPageResult = {
      sourceKind: 'group',
      sourceConvId: '10001',
      hiddenBlocked: false,
      items: [
        {
          isOmittedContext: true,
          kind: 'group',
          convId: '10001',
          msgId: 'm1',
          msgSeq: '11',
          sendTime: '1700000011',
          msgType: 2,
          subType: 0,
          senderUid: 'u1',
          senderUin: '1001',
          senderName: '路人甲',
          elements: [{ type: 'text', data: { textContent: '上下文 1' } }],
        },
      ],
      hasMore: true,
      nextCursor: { msgSeq: '11', sendTime: '1700000011', msgId: 'm1' },
    };
    const afterFirst = mergeOmittedContextPage(INITIAL_OMITTED_GAP_STATE, page1, false);
    expect(afterFirst.items).toHaveLength(1);
    expect(afterFirst.hasMore).toBe(true);

    const page2: OmittedContextPageResult = {
      ...page1,
      items: [
        page1.items[0]!,
        {
          ...page1.items[0]!,
          msgId: 'm2',
          msgSeq: '12',
          elements: [{ type: 'text', data: { textContent: '上下文 2' } }],
        },
      ],
      hasMore: false,
      nextCursor: undefined,
    };
    const afterSecond = mergeOmittedContextPage(afterFirst, page2, true);
    expect(afterSecond.items.map((i) => i.msgId)).toEqual(['m1', 'm2']);
    expect(afterSecond.hasMore).toBe(false);
  });

  it('展开出的本地补充上下文标明不在原转发内，且严禁进入多选复选框、全选与导出统计', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', new Storage());
    acceptPreferences(
      { revision: ++q4PrefRevision, values: { showForwardOmittedContext: false }, records: {} },
      false,
    );

    resolveSpy.mockResolvedValue<ForwardSourceResolution>({
      status: 'verified',
      source: {
        kind: 'group',
        convId: '30001',
        displayName: '研发群',
        isSameConversation: false,
        isHiddenSession: false,
        hiddenProtected: false,
        canJump: true,
        anchor: { msgId: '900', msgSeq: '10', sendTime: '1700000000', recordIndex: 0 },
        matchedAnchorCount: 2,
        matchTier: 'fast_path_a',
      },
    });
    omittedSummarySpy.mockResolvedValue<OmittedContextSummaryResult>({
      sourceKind: 'group',
      sourceConvId: '30001',
      hiddenBlocked: false,
      matchedLocalMsgIds: ['900', '905'],
      alignedNodes: [
        {
          recordIndex: 0,
          localMsgId: '900',
          localMsgSeq: '10',
          localSendTime: '1700000000',
          contentVerified: true,
        },
        {
          recordIndex: 1,
          localMsgId: '905',
          localMsgSeq: '15',
          localSendTime: '1700000050',
          contentVerified: true,
        },
      ],
      gaps: [
        {
          gapId: 'gap-0-1',
          position: 'between',
          afterRecordIndex: 0,
          beforeRecordIndex: 1,
          count: 3,
          truncated: false,
          displayCount: '3',
          range: { afterSeq: '10', beforeSeq: '15' },
        },
      ],
      missingLocalNodes: [],
    });
    omittedPageSpy.mockResolvedValue<OmittedContextPageResult>({
      sourceKind: 'group',
      sourceConvId: '30001',
      hiddenBlocked: false,
      items: [
        {
          isOmittedContext: true,
          kind: 'group',
          convId: '30001',
          msgId: '901',
          msgSeq: '11',
          sendTime: '1700000010',
          msgType: 2,
          subType: 0,
          senderUid: 'u_extra',
          senderUin: '7777',
          senderName: '插话同学',
          elements: [{ type: 'text', data: { textContent: '这是被省略的本地插话' } }],
        },
      ],
      hasMore: true,
      nextCursor: { msgSeq: '11', sendTime: '1700000010', msgId: '901' },
    });
    compareLocalSpy.mockResolvedValue<CompareForwardWithLocalResult>({
      sourceKind: 'group',
      sourceConvId: '30001',
      hiddenBlocked: false,
      totalNodes: 2,
      matchedCount: 2,
      missingCount: 0,
      recalledWhitelistedCount: 0,
      recallArchiveComparedCount: 0,
      diffCount: 0,
      synthetic: false,
      diffs: [],
    });
    supplementListSpy.mockResolvedValue({ items: [] });

    const actions: ForwardActions = {
      binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' },
      sendAvailable: true,
      forward: vi.fn(),
      merge: vi.fn(async () => {}),
      addMaterial: vi.fn(),
    };

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(h(ForwardWindowHost, { actions })));
      await act(async () =>
        openForwardWindow({
          title: '群聊的聊天记录',
          kind: 'group',
          conv: '99999',
          msgId: '8800',
          records: [
            {
              msgId: '1',
              msgSeq: '10',
              sendTime: 1700000000,
              sendNick: '甲',
              elements: [{ type: 'text', data: { textContent: '第一句' } }],
            },
            {
              msgId: '2',
              msgSeq: '15',
              sendTime: 1700000050,
              sendNick: '乙',
              elements: [{ type: 'text', data: { textContent: '第二句' } }],
            },
          ],
        }),
      );
      await act(async () => vi.dynamicImportSettled());
      await flushMicrotasks();

      const dialog = document.querySelector('[role="dialog"]')!;
      // 默认 showForwardOmittedContext = false，不渲染折叠分隔条
      expect(dialog.querySelector('.weq-forward-omitted-divider')).toBeNull();

      // 点击顶栏「省略上下文」开关按需开启
      const toggleBtn = Array.from(
        dialog.querySelectorAll<HTMLButtonElement>('.weq-forward-source-btn'),
      ).find((btn) => btn.textContent?.includes('省略上下文'));
      expect(toggleBtn).toBeTruthy();
      await act(async () => toggleBtn!.click());
      await flushMicrotasks();

      const pill = dialog.querySelector<HTMLButtonElement>('.weq-forward-omitted-pill');
      expect(pill?.textContent).toContain('本地省略了 3 条消息');

      // 点击展开拉取分页
      await act(async () => pill!.click());
      await flushMicrotasks();
      expect(omittedPageSpy).toHaveBeenCalledTimes(1);

      const block = dialog.querySelector('.weq-forward-omitted-block')!;
      expect(block.textContent).toContain('本地补充上下文（不在原转发内）');
      expect(block.textContent).toContain('这是被省略的本地插话');
      expect(block.textContent).toContain('继续加载 20 条');
      expect(block.textContent).toContain('在原会话中查看');

      // P1 #6：正常态在省略上下文正文中拖选文字时，不应被外层 useMessageMarquee 的 preventDefault 劫持
      const omittedMsgBody = block.querySelector<HTMLElement>('.weq-forward-omitted-msg-body')!;
      expect(omittedMsgBody.closest('[data-marquee-text]')).not.toBeNull();
      const normalPointerDown = new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        pointerType: 'mouse',
      });
      await act(async () => {
        omittedMsgBody.dispatchEvent(normalPointerDown);
      });
      expect(normalPointerDown.defaultPrevented).toBe(false);

      // 严格隔离断言：补充上下文区块绝无 data-message-id、绝不在 .weq-forward-item 内
      expect(block.closest('.weq-forward-item')).toBeNull();
      expect(block.querySelectorAll('[data-message-id]')).toHaveLength(0);
      expect(dialog.querySelectorAll('.weq-forward-item[data-message-id]')).toHaveLength(2);

      // 触发多选模式并全选（Cmd/Ctrl+A）：选中计数仅包含原转发的 2 条，绝不包含补充上下文
      const firstItem = dialog.querySelector<HTMLElement>('.weq-forward-item[data-message-id]')!;
      await act(async () => {
        firstItem.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      const multiBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.includes('多选'),
      );
      expect(multiBtn).toBeTruthy();
      await act(async () => multiBtn!.click());

      const bodyEl = dialog.querySelector<HTMLElement>('.weq-forward-body')!;
      await act(async () => {
        bodyEl.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'a',
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });

      const selectionBar = dialog.querySelector('.selection-bar');
      expect(selectionBar?.textContent).toContain('2');
      // 补充上下文内绝无复选框标记
      expect(block.querySelectorAll('.selection-mark, [type="checkbox"]')).toHaveLength(0);

      // P1 #6：多选态下省略上下文交互按钮（继续加载 / 定位 / 收起 / 展开）带 data-weq-fold-toggle，不被 stopPropagation 阻断
      const moreBtn = block.querySelector<HTMLButtonElement>('.weq-forward-omitted-more')!;
      expect(moreBtn.hasAttribute('data-weq-fold-toggle')).toBe(true);
      const selectionPointerDown = new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 2,
        pointerType: 'mouse',
      });
      let buttonReceivedPointerDown = false;
      const markPointerDown = () => {
        buttonReceivedPointerDown = true;
      };
      moreBtn.addEventListener('pointerdown', markPointerDown);
      await act(async () => {
        moreBtn.dispatchEvent(selectionPointerDown);
      });
      moreBtn.removeEventListener('pointerdown', markPointerDown);
      expect(buttonReceivedPointerDown).toBe(true);
      expect(selectionPointerDown.defaultPrevented).toBe(false);

      await act(async () => moreBtn.click());
      await flushMicrotasks();
      expect(omittedPageSpy).toHaveBeenCalledTimes(2);

      // 多选态下点击收起再展开依然可用
      const collapseBtn = Array.from(
        block.querySelectorAll<HTMLButtonElement>('.weq-forward-omitted-link'),
      ).find((btn) => btn.textContent?.includes('收起'))!;
      expect(collapseBtn.hasAttribute('data-weq-fold-toggle')).toBe(true);
      await act(async () => collapseBtn.click());
      const collapsedPill = dialog.querySelector<HTMLButtonElement>('.weq-forward-omitted-pill')!;
      expect(collapsedPill).not.toBeNull();
      expect(collapsedPill.hasAttribute('data-weq-fold-toggle')).toBe(true);

      // 点击「分析所选消息」确认仅统计原转发 2 条，不含插话同学
      const analysisBtn = dialog.querySelector<HTMLButtonElement>(
        'button[aria-label="分析所选消息"]',
      )!;
      await act(async () => analysisBtn.click());
      await flushMicrotasks();
      expect(document.body.textContent).not.toContain('插话同学 (1)');
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it('隐藏会话（hiddenBlocked）不展示也不自动展开省略上下文', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', new Storage());
    acceptPreferences(
      { revision: ++q4PrefRevision, values: { showForwardOmittedContext: true }, records: {} },
      false,
    );

    resolveSpy.mockResolvedValue<ForwardSourceResolution>({
      status: 'verified',
      source: {
        kind: 'group',
        convId: '',
        displayName: '已隐藏会话',
        isSameConversation: false,
        isHiddenSession: true,
        hiddenProtected: true,
        canJump: false,
        matchedAnchorCount: 2,
        matchTier: 'fast_path_a',
      },
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(h(ForwardWindowHost)));
      await act(async () =>
        openForwardWindow({
          title: '隐藏来源转发',
          kind: 'group',
          conv: '99999',
          msgId: '8801',
          records: [
            {
              msgId: '1',
              sendTime: 1700000000,
              sendNick: '甲',
              elements: [{ type: 'text', data: { textContent: '内容' } }],
            },
          ],
        }),
      );
      await act(async () => vi.dynamicImportSettled());
      await flushMicrotasks();

      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.querySelector('.weq-forward-source-label')?.textContent).toBe('来自已隐藏会话');
      expect(dialog.querySelector('.weq-forward-source-btn.is-jump')).toBeNull();
      expect(dialog.querySelector('.weq-forward-omitted-divider')).toBeNull();
      expect(omittedSummarySpy).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe('Q4 本地记录差异并排比对与客观文案约束', () => {
  it('合成转发与差异比对均使用客观中性文案，严禁出现「伪造」「篡改」', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    expect(forwardDiffReasonLabel('text_mismatch')).toBe('正文不同');
    expect(forwardDiffReasonLabel('type_conflict')).toBe('消息类型不同');
    expect(forwardDiffReasonLabel('sender_conflict')).toBe('发送者信息不同');

    const synth = forwardSyntheticNotice({
      hiddenBlocked: false,
      totalNodes: 3,
      matchedCount: 0,
      missingCount: 3,
      recalledWhitelistedCount: 0,
      recallArchiveComparedCount: 0,
      diffCount: 0,
      synthetic: true,
      syntheticLabel: '疑似合成转发，无本地对应记录',
      diffs: [],
    });
    expect(synth).toBe('疑似合成转发，无本地对应记录');
    expect(synth).not.toMatch(/伪造|篡改/);

    const diffs: ForwardLocalDiffItem[] = [
      {
        recordIndex: 0,
        localMsgId: '5501',
        localMsgSeq: '108',
        localSendTime: '1700000100',
        comparedAgainst: 'local',
        reasons: ['text_mismatch', 'sender_conflict'],
        summary: '与本地第 #108 条记录存在差异（正文不同、发送者信息不同）',
        forwardSide: {
          msgId: '1',
          msgSeq: '108',
          sendTime: '1700000100',
          msgType: 2,
          senderName: '甲',
          elements: [{ type: 'text', data: { textContent: '转发里的版本' } }],
          normalizedText: '转发里的版本',
        },
        localSide: {
          msgId: '5501',
          msgSeq: '108',
          sendTime: '1700000100',
          msgType: 2,
          senderName: '乙',
          elements: [{ type: 'text', data: { textContent: '本地库的版本' } }],
          normalizedText: '本地库的版本',
        },
      },
      {
        recordIndex: 1,
        localMsgId: '5502',
        localMsgSeq: '109',
        localSendTime: '1700000120',
        comparedAgainst: 'recall-archive',
        reasons: ['type_conflict'],
        summary: '与本地第 #109 条记录存在差异（消息类型不同）',
        forwardSide: {
          msgId: '2',
          msgSeq: '109',
          sendTime: '1700000120',
          msgType: 2,
          senderName: '甲',
          elements: [{ type: 'text', data: { textContent: '文本' } }],
          normalizedText: '文本',
        },
        localSide: {
          msgId: '5502',
          msgSeq: '109',
          sendTime: '1700000120',
          msgType: 3,
          senderName: '甲',
          elements: [{ type: 'text', data: { textContent: '[文件]' } }],
          normalizedText: '[文件]',
        },
      },
    ];

    expect(forwardDiffRowBadgeLabel(diffs[0]!)).toBe('与本地第 #108 条记录存在差异');
    expect(forwardDiffLocalColumnTitle(diffs[0]!)).toBe('本地记录');
    expect(forwardDiffLocalColumnTitle(diffs[1]!)).toBe('防撤回留存原稿');

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          h(ForwardLocalDiffModal, {
            diffs,
            initialIndex: 0,
            sourceKind: 'group',
            sourceConvId: '30001',
            onClose: () => {},
          }),
        ),
      );
      const modal = document.querySelector('.weq-forward-diff-modal')!;
      expect(modal.textContent).toContain('转发快照');
      expect(modal.textContent).toContain('本地记录');
      expect(modal.textContent).toContain('正文不同');
      expect(modal.textContent).toContain('发送者信息不同');
      expect(modal.textContent).toContain('转发里的版本');
      expect(modal.textContent).toContain('本地库的版本');
      expect(modal.textContent).not.toMatch(/伪造|篡改/);

      // 切换到第 2 条（防撤回留存原稿）
      const nextBtn = modal.querySelector<HTMLButtonElement>('button[aria-label="下一处差异"]')!;
      await act(async () => nextBtn.click());
      expect(modal.textContent).toContain('防撤回留存原稿');
      expect(modal.textContent).toContain('消息类型不同');
      expect(modal.textContent).not.toMatch(/伪造|篡改/);
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe('Q4 转发侧补全确认、漫游提示与一键撤销', () => {
  it('展示漫游水位提醒与隔离声明，确认补全刷新查询并支持一键撤销', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const missingNodes: ForwardMissingLocalNode[] = [
      {
        recordIndex: 0,
        msgSeq: '200',
        clientSeq: '0',
        sendTime: 1700000200,
        msgType: 2,
        sanitizationLevel: 'full',
        sendNick: PLACEHOLDER_FORWARD_NICK,
        elements: [{ type: 'text', data: { textContent: '绝版缺失消息' } }],
      },
    ];
    expect(buildForwardSupplementItems(missingNodes)).toEqual([
      {
        msgSeq: '200',
        sendTime: 1700000200,
        sanitizationLevel: 'full',
        sendNick: PLACEHOLDER_FORWARD_NICK,
        msgType: 2,
        record: { elements: [{ type: 'text', data: { textContent: '绝版缺失消息' } }] },
      },
    ]);

    supplementCheckRoamingSpy.mockResolvedValue({
      shouldPreferOnlineBackfill: true,
      message: '若消息仍在服务端漫游期内，建议优先使用在线历史补拉',
      nearWatermarkKeys: ['group:30001:seq:200'],
    });
    const insertedRecord = {
      supplementKey: 'group:30001:seq:200',
      kind: 'group' as const,
      convId: '30001',
      msgSeq: '200',
      sendTime: 1700000200,
      sourceForwardKind: 'group' as const,
      sourceForwardMsgId: '8800',
      sourceForwardConvId: '99999',
      supplementedAt: 1700000300000,
      sanitizationLevel: 'full' as const,
      sendNick: PLACEHOLDER_FORWARD_NICK,
      msgType: 2,
      record: { elements: [{ type: 'text', data: { textContent: '绝版缺失消息' } }] },
    };
    supplementApplySpy.mockResolvedValue({
      dryRun: false,
      inserted: [insertedRecord],
      updated: [],
      skippedExisting: [],
      skippedInvalid: [],
    });
    supplementListSpy.mockResolvedValue({ items: [insertedRecord] });
    supplementRemoveSpy.mockResolvedValue({ removed: 1 });

    const invalidateQueries = vi.fn(() => Promise.resolve());
    const fakeQueryClient = { invalidateQueries } as unknown as QueryClient;
    const changedEvents: unknown[] = [];
    const onChanged = (event: Event) => changedEvents.push((event as CustomEvent).detail);
    window.addEventListener(FORWARD_SUPPLEMENT_CHANGED_EVENT, onChanged);

    let currentExisting: (typeof insertedRecord)[] = [];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const renderDialog = () =>
      h(
        WebStartupCache.Provider,
        { value: fakeQueryClient },
        h(ForwardSupplementDialog, {
          binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' },
          targetKind: 'group',
          targetConvId: '30001',
          targetDisplayName: '研发群',
          sourceForwardKind: 'group',
          sourceForwardMsgId: '8800',
          sourceForwardConvId: '99999',
          missingLocalNodes: missingNodes,
          existingSupplements: currentExisting,
          onMutated: (next) => {
            currentExisting = next as (typeof insertedRecord)[];
          },
          onClose: () => {},
        }),
      );

    try {
      await act(async () => root.render(renderDialog()));
      await flushMicrotasks();

      const modal = document.querySelector('.weq-forward-supplement-modal')!;
      expect(modal.textContent).toContain('若消息仍在服务端漫游期内，建议优先使用在线历史补拉');
      expect(modal.textContent).toContain('仅写入 WeQ 独立补全层，不修改 QQ 原数据库');
      expect(modal.textContent).toContain('包含 1 条已脱敏消息');

      // 点击确认补全
      const confirmBtn = modal.querySelector<HTMLButtonElement>('[data-weq-dialog-confirm]')!;
      await act(async () => confirmBtn.click());
      await flushMicrotasks();

      expect(supplementApplySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceVerified: true,
          targetKind: 'group',
          targetConvId: '30001',
          sourceForwardMsgId: '8800',
        }),
      );
      expect(invalidateQueries).toHaveBeenCalled();
      expect(changedEvents).toHaveLength(1);
      expect(currentExisting).toHaveLength(1);

      // 重渲染传入已补全列表（含一条其他会话记录以验证不会误删），验证「撤销本次补全」按目标会话精确撤销
      const otherConvRecord = {
        ...insertedRecord,
        supplementKey: 'group:40002:seq:200',
        convId: '40002',
      };
      currentExisting = [insertedRecord, otherConvRecord];
      await act(async () => root.render(renderDialog()));
      const undoBtn = document.querySelector<HTMLButtonElement>('.weq-forward-supplement-undo')!;
      expect(undoBtn.textContent).toContain('撤销本次补全');
      await act(async () => undoBtn.click());
      await flushMicrotasks();

      expect(supplementRemoveSpy).toHaveBeenCalledTimes(1);
      expect(supplementRemoveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'single',
          kind: 'group',
          convId: '30001',
          supplementKey: 'group:30001:seq:200',
        }),
      );
      expect(supplementListSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'group',
          convId: '30001',
          sourceForwardMsgId: '8800',
        }),
      );
      expect(currentExisting).toHaveLength(0);
      expect(changedEvents).toHaveLength(2);
    } finally {
      window.removeEventListener(FORWARD_SUPPLEMENT_CHANGED_EVENT, onChanged);
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it('嵌套子转发按 subPath + 目标会话隔离 list/remove，监听外部变更刷新顶栏计数，且 compareLocal 透传 showDeletedMessages', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', new Storage());
    acceptPreferences(
      { revision: ++q4PrefRevision, values: { showDeletedInRegularView: true }, records: {} },
      false,
    );

    resolveSpy.mockResolvedValue<ForwardSourceResolution>({
      status: 'verified',
      source: {
        kind: 'group',
        convId: '30001',
        displayName: '研发群',
        isSameConversation: false,
        isHiddenSession: false,
        hiddenProtected: false,
        canJump: true,
        anchor: { msgId: '900', msgSeq: '10', sendTime: '1700000000', recordIndex: 0 },
        matchedAnchorCount: 1,
        matchTier: 'fast_path_a',
      },
    });
    omittedSummarySpy.mockResolvedValue<OmittedContextSummaryResult>({
      sourceKind: 'group',
      sourceConvId: '30001',
      hiddenBlocked: false,
      matchedLocalMsgIds: ['900'],
      alignedNodes: [
        {
          recordIndex: 0,
          localMsgId: '900',
          localMsgSeq: '10',
          localSendTime: '1700000000',
          contentVerified: true,
        },
      ],
      gaps: [],
      missingLocalNodes: [],
    });
    compareLocalSpy.mockResolvedValue<CompareForwardWithLocalResult>({
      sourceKind: 'group',
      sourceConvId: '30001',
      hiddenBlocked: false,
      totalNodes: 1,
      matchedCount: 1,
      missingCount: 0,
      recalledWhitelistedCount: 0,
      recallArchiveComparedCount: 0,
      diffCount: 0,
      synthetic: false,
      diffs: [],
    });

    const recordA = {
      supplementKey: 'group:30001:seq:201',
      kind: 'group' as const,
      convId: '30001',
      msgSeq: '201',
      sendTime: 1700000201,
      sourceForwardKind: 'group' as const,
      sourceForwardMsgId: '8800:sub:2',
      sourceForwardConvId: '99999',
      supplementedAt: 1700000300000,
      sanitizationLevel: 'none' as const,
      msgType: 2,
      record: { elements: [{ type: 'text', data: { textContent: '补全 A' } }] },
    };
    const recordB = {
      ...recordA,
      supplementKey: 'group:30001:seq:202',
      msgSeq: '202',
      sendTime: 1700000202,
    };
    supplementListSpy
      .mockResolvedValueOnce({ items: [recordA, recordB] })
      .mockResolvedValueOnce({ items: [recordA] });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(h(ForwardWindowHost)));
      await act(async () =>
        openForwardWindow({
          title: '嵌套子转发',
          kind: 'group',
          conv: '99999',
          msgId: 'child-2',
          rootMsgId: '8800',
          subPath: [2],
          records: [
            {
              msgId: '1',
              msgSeq: '10',
              sendTime: 1700000000,
              sendNick: '甲',
              elements: [{ type: 'text', data: { textContent: '子转发消息' } }],
            },
          ],
        }),
      );
      await act(async () => vi.dynamicImportSettled());
      await flushMicrotasks();

      // P2 #10：compareLocal 透传 showDeletedMessages
      expect(compareLocalSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceKind: 'group',
          sourceConvId: '30001',
          forwardMsgId: '8800',
          subPath: [2],
          showDeletedMessages: true,
        }),
        expect.any(Object),
      );

      // P2 #8：嵌套子转发 list 传 kind + convId + 独立 subPath sourceForwardMsgId
      expect(supplementListSpy).toHaveBeenCalledTimes(1);
      expect(supplementListSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          kind: 'group',
          convId: '30001',
          sourceForwardMsgId: '8800:sub:2',
        }),
        expect.any(Object),
      );

      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.querySelector('.weq-forward-source-bar')?.textContent).toContain('已补全 (2)');

      // 无关会话变更不触发重复刷新
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent(FORWARD_SUPPLEMENT_CHANGED_EVENT, {
            detail: { kind: 'group', convId: '40002' },
          }),
        );
      });
      await flushMicrotasks();
      expect(supplementListSpy).toHaveBeenCalledTimes(1);

      // 主聊天流移除当前会话的一条补全后，已打开的转发窗立即刷新顶栏计数为 已补全 (1)
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent(FORWARD_SUPPLEMENT_CHANGED_EVENT, {
            detail: { kind: 'group', convId: '30001' },
          }),
        );
      });
      await flushMicrotasks();
      expect(supplementListSpy).toHaveBeenCalledTimes(2);
      expect(dialog.querySelector('.weq-forward-source-bar')?.textContent).toContain('已补全 (1)');
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe('Q4 详情元数据来源信息（与 Q1 脱敏元数据共存）', () => {
  it('覆盖 verified/hidden/metadata/multi-source/unmatched 并保留 Q1 脱敏提示', () => {
    const verifiedRows = forwardSourceMetadataRows({
      status: 'verified',
      source: {
        kind: 'group',
        convId: '30001',
        displayName: '研发群备注',
        isSameConversation: false,
        isHiddenSession: false,
        hiddenProtected: false,
        canJump: true,
        anchor: { msgId: '900', msgSeq: '42', sendTime: '1700000000', recordIndex: 0 },
        matchedAnchorCount: 2,
        matchTier: 'fast_path_a',
      },
    });
    expect(verifiedRows[0]?.display).toBe('来自 研发群备注（群聊）');
    expect(verifiedRows[0]?.raw).toBe('群聊 · 30001 · #42');

    const hiddenRows = forwardSourceMetadataRows({
      status: 'verified',
      source: {
        kind: 'group',
        convId: '',
        displayName: '已隐藏会话',
        isSameConversation: false,
        isHiddenSession: true,
        hiddenProtected: true,
        canJump: false,
        matchedAnchorCount: 1,
        matchTier: 'fast_path_a',
      },
    });
    expect(hiddenRows[0]?.display).toBe('来自已隐藏会话');

    const multiRows = forwardSourceMetadataRows({
      status: 'multi-source',
      mixedChatTypes: true,
      sources: [
        {
          kind: 'group',
          convId: '1001',
          displayName: '群 A',
          isSameConversation: false,
          isHiddenSession: false,
          hiddenProtected: false,
          canJump: false,
          matchedAnchorCount: 1,
          matchTier: 'fast_path_a',
        },
        {
          kind: 'c2c',
          convId: 'u_bob',
          displayName: 'Bob',
          isSameConversation: false,
          isHiddenSession: false,
          hiddenProtected: false,
          canJump: false,
          matchedAnchorCount: 1,
          matchTier: 'fast_path_a',
        },
      ],
    });
    expect(multiRows).toHaveLength(3);
    expect(multiRows[0]?.display).toContain('来自多个会话');
    expect(multiRows[1]?.display).toBe('群 A（群聊）');
    expect(multiRows[2]?.display).toBe('Bob（私聊）');

    const ambigRows = forwardSourceMetadataRows({
      status: 'multi-source',
      multiReason: 'ambiguous',
      sources: [
        {
          kind: 'group',
          convId: '2001',
          displayName: '群甲',
          isSameConversation: false,
          isHiddenSession: false,
          hiddenProtected: false,
          canJump: true,
          matchedAnchorCount: 1,
          matchTier: 'fast_path_a',
        },
        {
          kind: 'group',
          convId: '2002',
          displayName: '群乙',
          isSameConversation: false,
          isHiddenSession: false,
          hiddenProtected: false,
          canJump: true,
          matchedAnchorCount: 1,
          matchTier: 'fast_path_a',
        },
      ],
    });
    expect(ambigRows[0]?.display).toBe('匹配到 2 个重合会话');

    const unmatchedRows = forwardSourceMetadataRows({ status: 'unmatched' });
    expect(unmatchedRows).toEqual([
      { key: 'forwardSource', name: '转发来源', display: '未在本地匹配', raw: '—' },
    ]);

    // 确认 Q1 脱敏元数据行不受影响
    const q1Hint = messageSnapshotSanitizationHint(
      snapshotRecordFields({
        senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      }),
    );
    expect(q1Hint?.name).toBe('发送者身份');
  });
});

describe('Q4 多会话重合下拉跳转、缺序号兜底与消息右键精准定位', () => {
  it('多会话重合在顶栏显示「匹配到 N 个会话」并复用 ConversationActionsMenu 选择跳转，隐藏会话置灰不可点', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const storage = new Storage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const navEvents: unknown[] = [];
    const offNav = onNotificationNavigation((target) => navEvents.push(target));

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      const resolution: ForwardSourceResolution = {
        status: 'multi-source',
        multiReason: 'ambiguous',
        sources: [
          {
            kind: 'group',
            convId: '30001',
            displayName: '重合群 A',
            isSameConversation: true,
            isHiddenSession: false,
            hiddenProtected: false,
            canJump: true,
            anchor: { msgId: '7001', msgSeq: '88', sendTime: '1740000100', recordIndex: 0 },
            matchedAnchorCount: 1,
            matchTier: 'fast_path_a',
          },
          {
            kind: 'group',
            convId: '30002',
            displayName: '重合群 B',
            isSameConversation: false,
            isHiddenSession: false,
            hiddenProtected: false,
            canJump: true,
            anchor: { msgId: '7002', msgSeq: '88', sendTime: '1740000100', recordIndex: 0 },
            matchedAnchorCount: 1,
            matchTier: 'fast_path_a',
          },
          {
            kind: 'group',
            convId: '',
            displayName: '已隐藏会话',
            isSameConversation: false,
            isHiddenSession: true,
            hiddenProtected: true,
            canJump: false,
            matchedAnchorCount: 1,
            matchTier: 'fast_path_a',
          },
        ],
      };

      const model = describeForwardSourceBar(resolution);
      expect(model?.label).toBe('匹配到 3 个会话');
      expect(model?.canToggleOmitted).toBe(false);

      await act(async () =>
        root.render(
          h(ForwardSourceBar, {
            resolution,
            showOmittedContext: false,
          }),
        ),
      );

      const trigger = host.querySelector<HTMLButtonElement>('.weq-forward-source-btn.is-jump');
      expect(trigger?.textContent).toContain('跳转到原会话');
      await act(async () => trigger?.click());

      const menuItems = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      expect(menuItems).toHaveLength(3);
      expect(menuItems[0]?.textContent).toContain('重合群 A（当前会话）');
      expect(menuItems[1]?.textContent).toContain('重合群 B');
      expect(menuItems[2]?.disabled).toBe(true);
      expect(menuItems[2]?.textContent).toContain('已隐藏会话');

      await act(async () => menuItems[1]?.click());
      expect(navEvents).toEqual([
        {
          kind: 'conversation',
          conversationKind: 'group',
          conv: '30002',
          seq: '88',
          msgId: '7002',
        },
      ]);
    } finally {
      offNav();
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it('seqVerified=false 允许跳转但关闭省略上下文，metadata 本地存在会话时支持「打开会话」', async () => {
    const seqFallbackModel = describeForwardSourceBar({
      status: 'verified',
      source: {
        kind: 'group',
        convId: '40001',
        displayName: '兜底命中群',
        isSameConversation: false,
        isHiddenSession: false,
        hiddenProtected: false,
        canJump: true,
        seqVerified: false,
        anchor: { msgId: '8101', msgSeq: '55', sendTime: '1740000200', recordIndex: 0 },
        matchedAnchorCount: 1,
        matchTier: 'fast_path_a',
      },
    });
    expect(seqFallbackModel?.canJump).toBe(true);
    expect(seqFallbackModel?.canToggleOmitted).toBe(false);

    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const navEvents: unknown[] = [];
    const offNav = onNotificationNavigation((target) => navEvents.push(target));
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          h(ForwardSourceBar, {
            resolution: {
              status: 'metadata',
              metadata: {
                kind: 'group-metadata',
                convKind: 'group',
                convId: '40002',
                displayName: '本地有目录但无消息的群',
                canJump: false,
                canOpenConversation: true,
              },
            },
            showOmittedContext: false,
          }),
        ),
      );
      const openBtn = host.querySelector<HTMLButtonElement>('.weq-forward-source-btn');
      expect(openBtn?.textContent).toContain('打开会话');
      await act(async () => openBtn?.click());
      expect(navEvents).toEqual([
        {
          kind: 'conversation',
          conversationKind: 'group',
          conv: '40002',
        },
      ]);
    } finally {
      offNav();
      act(() => root.unmount());
      host.remove();
    }
  });

  it('在合并转发窗口内右键单条消息：单源精准跳该条，多会话重合展开会话列表精准跳所选会话', async () => {
    const storage = new Storage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const navEvents: unknown[] = [];
    const offNav = onNotificationNavigation((target) => navEvents.push(target));

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      // 场景 A：单源，右键第 2 条消息应精准定位到 recordIndex=1 的 msgId/msgSeq
      resolveSpy.mockResolvedValueOnce({
        status: 'verified',
        source: {
          kind: 'group',
          convId: '50001',
          displayName: '单源群',
          isSameConversation: false,
          isHiddenSession: false,
          hiddenProtected: false,
          canJump: true,
          seqVerified: true,
          anchor: { msgId: '9101', msgSeq: '10', sendTime: '1740000300', recordIndex: 0 },
          matchedAnchorCount: 2,
          matchTier: 'fast_path_a',
        },
        nodeAnchors: {
          0: [
            {
              kind: 'group',
              convId: '50001',
              displayName: '单源群',
              isSameConversation: false,
              msgId: '9101',
              msgSeq: '10',
              sendTime: '1740000300',
            },
          ],
          1: [
            {
              kind: 'group',
              convId: '50001',
              displayName: '单源群',
              isSameConversation: false,
              msgId: '9102',
              msgSeq: '15',
              sendTime: '1740000320',
            },
          ],
        },
      } satisfies ForwardSourceResolution);
      compareLocalSpy.mockResolvedValue({
        totalNodes: 2,
        matchedCount: 2,
        missingCount: 0,
        recalledWhitelistedCount: 0,
        recallArchiveComparedCount: 0,
        diffCount: 0,
        diffs: [],
        hiddenBlocked: false,
        synthetic: false,
      } satisfies CompareForwardWithLocalResult);
      omittedSummarySpy.mockResolvedValue({
        sourceKind: 'group',
        sourceConvId: '50001',
        hiddenBlocked: false,
        alignedNodes: [],
        gaps: [],
        missingLocalNodes: [],
      } satisfies OmittedContextSummaryResult);
      supplementListSpy.mockResolvedValue({ items: [] });

      const actions: ForwardActions = {
        binding: null,
        sendAvailable: true,
        forward: vi.fn(),
        merge: vi.fn(async () => undefined),
        addMaterial: vi.fn(),
      };
      await act(async () => root.render(h(ForwardWindowHost, { actions })));
      await act(async () => {
        openForwardWindow({
          title: '群聊的聊天记录',
          kind: 'group',
          conv: '99999',
          msgId: '5000001',
          records: [
            {
              msgId: '1',
              msgSeq: '10',
              sendTime: 1740000300,
              sendNick: '甲',
              elements: [{ type: 'text', data: { textContent: '第一条消息' } }],
            },
            {
              msgId: '2',
              msgSeq: '15',
              sendTime: 1740000320,
              sendNick: '乙',
              elements: [{ type: 'text', data: { textContent: '第二条消息' } }],
            },
          ],
        });
      });
      await act(async () => vi.dynamicImportSettled());
      await flushMicrotasks();

      const rows = [...document.querySelectorAll<HTMLElement>('.weq-forward-item')];
      expect(rows).toHaveLength(2);
      await act(async () => {
        rows[1]!.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: 80,
            clientY: 80,
          }),
        );
      });
      const contextMenu = document.body.querySelector('.message-context-menu');
      expect(contextMenu).toBeTruthy();
      const locateBtn = [
        ...(contextMenu?.querySelectorAll<HTMLButtonElement>('button') ?? []),
      ].find((btn) => btn.textContent?.trim() === '定位原消息');
      expect(locateBtn).toBeTruthy();
      await act(async () => locateBtn?.click());
      expect(navEvents).toEqual([
        {
          kind: 'conversation',
          conversationKind: 'group',
          conv: '50001',
          seq: '15',
          msgId: '9102',
        },
      ]);

      // 关闭窗口后测试场景 B：多会话重合，右键第 1 条消息展开选择第二个重合会话
      navEvents.length = 0;
      await act(async () => {
        useForwardStore.setState({ windows: [], seq: 0, zTop: 1000 });
      });
      resolveSpy.mockResolvedValueOnce({
        status: 'multi-source',
        multiReason: 'ambiguous',
        sources: [
          {
            kind: 'group',
            convId: '60001',
            displayName: '重合群一',
            isSameConversation: false,
            isHiddenSession: false,
            hiddenProtected: false,
            canJump: true,
            anchor: { msgId: '9201', msgSeq: '20', sendTime: '1740000400', recordIndex: 0 },
            matchedAnchorCount: 1,
            matchTier: 'fast_path_a',
          },
          {
            kind: 'group',
            convId: '60002',
            displayName: '重合群二',
            isSameConversation: false,
            isHiddenSession: false,
            hiddenProtected: false,
            canJump: true,
            anchor: { msgId: '9202', msgSeq: '20', sendTime: '1740000400', recordIndex: 0 },
            matchedAnchorCount: 1,
            matchTier: 'fast_path_a',
          },
        ],
        nodeAnchors: {
          0: [
            {
              kind: 'group',
              convId: '60001',
              displayName: '重合群一',
              isSameConversation: false,
              msgId: '9201',
              msgSeq: '20',
              sendTime: '1740000400',
            },
            {
              kind: 'group',
              convId: '60002',
              displayName: '重合群二',
              isSameConversation: false,
              msgId: '9202',
              msgSeq: '20',
              sendTime: '1740000400',
            },
          ],
        },
      } satisfies ForwardSourceResolution);

      await act(async () => {
        openForwardWindow({
          title: '群聊的聊天记录',
          kind: 'group',
          conv: '99999',
          msgId: '5000002',
          records: [
            {
              msgId: '10',
              msgSeq: '20',
              sendTime: 1740000400,
              sendNick: '甲',
              elements: [{ type: 'text', data: { textContent: '双群重合测试消息' } }],
            },
          ],
        });
      });
      await act(async () => vi.dynamicImportSettled());
      await flushMicrotasks();

      const row = document.querySelector<HTMLElement>('.weq-forward-item');
      expect(row).toBeTruthy();
      await act(async () => {
        row!.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: 80,
            clientY: 80,
          }),
        );
      });
      const toggleBtn = document.body.querySelector<HTMLButtonElement>(
        '.message-menu-locate-toggle',
      );
      expect(toggleBtn?.textContent).toContain('定位原消息 (2)');
      await act(async () => toggleBtn?.click());

      const targetItems = [
        ...document.body.querySelectorAll<HTMLButtonElement>('.message-menu-locate-item'),
      ];
      expect(targetItems).toHaveLength(2);
      expect(targetItems[1]?.textContent).toContain('重合群二');
      await act(async () => targetItems[1]?.click());
      expect(navEvents).toEqual([
        {
          kind: 'conversation',
          conversationKind: 'group',
          conv: '60002',
          seq: '20',
          msgId: '9202',
        },
      ]);
    } finally {
      offNav();
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
