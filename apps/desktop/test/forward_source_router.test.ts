// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CompareForwardWithLocalResult,
  ForwardSourceResolution,
  OmittedContextPageResult,
  OmittedContextSummaryResult,
} from '@weq/service';
import { forwardSourceRouter } from '../src/main/ipc/routers/forward_source';

const state = vi.hoisted(() => {
  const resolveByMessage = vi.fn();
  const resolveRecords = vi.fn();
  const getOmittedContextSummary = vi.fn();
  const fetchOmittedContextPage = vi.fn();
  const compareWithLocal = vi.fn();
  const getCachedSnapshot = vi.fn();
  const ctx = {
    uin: '10001',
    configId: 'cfg-1',
    resolveByMessage,
    resolveRecords,
    getOmittedContextSummary,
    fetchOmittedContextPage,
    compareWithLocal,
    getCachedSnapshot,
    services: {
      accountConfig: { getRecord: () => ({ configId: ctx.configId }) },
      forwardMsgs: { getCachedSnapshot },
      forwardSource: { resolveByMessage, resolveRecords },
      forwardContext: { getOmittedContextSummary, fetchOmittedContextPage },
      forwardDiff: { compareWithLocal },
    },
    account: {
      get context() {
        return { uin: ctx.uin };
      },
      beforeMessageWindowRead: () => true,
    },
  };
  return ctx;
});

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    account: state.account,
    services: state.services,
  }),
}));

afterEach(() => {
  vi.clearAllMocks();
});

describe('forwardSource IPC router', () => {
  it('exposes resolve, omittedSummary, omittedPage, compareLocal with AbortSignal passthrough', async () => {
    const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' };
    const ac = new AbortController();
    const api = forwardSourceRouter.createCaller({ signal: ac.signal });

    const mockResolution: ForwardSourceResolution = {
      status: 'verified',
      matchTier: 'fast_path_a',
      source: {
        kind: 'group',
        convId: '888001',
        displayName: '测试群',
        isSameConversation: false,
        isHiddenSession: false,
        hiddenProtected: false,
        canJump: true,
        matchedAnchorCount: 2,
        matchTier: 'fast_path_a',
        anchor: { msgId: '1001', msgSeq: '50', sendTime: '1730000100', recordIndex: 0 },
      },
    };
    state.resolveByMessage.mockResolvedValue(mockResolution);

    const resolved = await api.resolve({
      ...binding,
      kind: 'group',
      msgId: '2001',
      outerConvId: '999001',
    });
    expect(resolved).toEqual(mockResolution);
    expect(state.resolveByMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'group',
        msgId: '2001',
        outerConvId: '999001',
        signal: ac.signal,
      }),
    );

    const mockSummary: OmittedContextSummaryResult = {
      sourceKind: 'group',
      sourceConvId: '888001',
      hiddenBlocked: false,
      matchedLocalMsgIds: ['1001'],
      alignedNodes: [
        {
          recordIndex: 0,
          localMsgId: '1001',
          localMsgSeq: '50',
          localSendTime: '1730000100',
          contentVerified: true,
        },
      ],
      gaps: [
        {
          gapId: 'between:0:1',
          position: 'between',
          afterRecordIndex: 0,
          beforeRecordIndex: 1,
          count: 5,
          truncated: false,
          displayCount: '5',
          range: { afterSeq: '50', beforeSeq: '56' },
        },
      ],
      missingLocalNodes: [],
    };
    state.getOmittedContextSummary.mockResolvedValue(mockSummary);

    const summary = await api.omittedSummary({
      ...binding,
      sourceKind: 'group',
      sourceConvId: '888001',
      forwardKind: 'group',
      forwardMsgId: '2001',
    });
    expect(summary).toEqual(mockSummary);

    const mockPage: OmittedContextPageResult = {
      sourceKind: 'group',
      sourceConvId: '888001',
      hiddenBlocked: false,
      items: [],
      hasMore: false,
    };
    state.fetchOmittedContextPage.mockResolvedValue(mockPage);
    const page = await api.omittedPage({
      ...binding,
      sourceKind: 'group',
      sourceConvId: '888001',
      position: 'between',
      range: { afterSeq: '50', beforeSeq: '56' },
      limit: 20,
    });
    expect(page).toEqual(mockPage);

    const mockDiff: CompareForwardWithLocalResult = {
      sourceKind: 'group',
      sourceConvId: '888001',
      hiddenBlocked: false,
      totalNodes: 2,
      matchedCount: 2,
      missingCount: 0,
      recalledWhitelistedCount: 0,
      recallArchiveComparedCount: 0,
      diffCount: 0,
      synthetic: false,
      diffs: [],
    };
    state.compareWithLocal.mockResolvedValue(mockDiff);
    const diff = await api.compareLocal({
      ...binding,
      sourceKind: 'group',
      sourceConvId: '888001',
      forwardKind: 'group',
      forwardMsgId: '2001',
    });
    expect(diff).toEqual(mockDiff);
  });
});
