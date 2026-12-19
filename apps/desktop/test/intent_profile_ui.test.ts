import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntentProfile, IntentProfileProgress } from '@weq/service';
import { IntentProfileDialog } from '../src/renderer/src/components/intentSense/IntentProfileDialog';
import { AffinityPill } from '../src/renderer/src/components/intentSense/AffinityPill';
import { ContactWorkspaceNavigationContext } from '../src/renderer/src/lib/profileNavigation';

const fixture = vi.hoisted(() => ({
  query: {
    data: null as IntentProfile | null | undefined,
    isLoading: false,
    error: null as Error | null,
  },
  profileMode: 'auto',
  useQuery: vi.fn(),
  recalculate: vi.fn(),
  cancelProfile: vi.fn(),
  setData: vi.fn(),
  progressSubscription: null as null | ((event: IntentProfileProgress) => void),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      intentSense: {
        getProfile: { query: fixture.recalculate },
        cancelProfile: { mutate: fixture.cancelProfile },
      },
    },
  },
  trpc: {
    useUtils: () => ({ account: { intentSense: { getProfile: { setData: fixture.setData } } } }),
    account: {
      intentSense: {
        getProfile: { useQuery: fixture.useQuery },
        onProfileProgress: {
          useSubscription: (
            input: { peerUid: string },
            options: {
              enabled: boolean;
              onData: (event: IntentProfileProgress) => void;
            },
          ) => {
            void input;
            fixture.progressSubscription = options.onData;
          },
        },
      },
    },
  },
}));
vi.mock('../src/renderer/src/components/intentSense/context', () => ({
  useIntentSenseStatus: () => ({
    data: {
      enabled: false,
      conversationOverrides: { 'c2c:u_synthetic': false },
      profileEnabled: true,
      profileAvailable: true,
      profileCacheSeconds: 60,
      profileMode: fixture.profileMode,
    },
  }),
}));
vi.mock('../src/renderer/src/components/intentSense/context.shared', () => ({
  useIntentSenseStatus: () => ({
    data: {
      enabled: false,
      conversationOverrides: { 'c2c:u_synthetic': false },
      profileEnabled: true,
      profileAvailable: true,
      profileCacheSeconds: 60,
      profileMode: fixture.profileMode,
    },
  }),
}));

let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  fixture.query.data = null;
  fixture.query.isLoading = false;
  fixture.query.error = null;
  fixture.recalculate.mockReset().mockResolvedValue(null);
  fixture.cancelProfile.mockReset().mockResolvedValue(true);
  fixture.profileMode = 'auto';
  fixture.useQuery.mockReset().mockImplementation(() => fixture.query);
  fixture.setData.mockClear();
  fixture.progressSubscription = null;
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function sendProgress(event: IntentProfileProgress) {
  fixture.progressSubscription?.(event);
}

async function dialog() {
  await act(async () => {
    root.render(
      createElement(IntentProfileDialog, {
        peerUid: 'u_synthetic',
        peerName: '合成用户',
        onClose: () => {},
      }),
    );
  });
}

describe('无证据的互动画像', () => {
  it('联系人画像采用内嵌区域，不生成关闭按钮或模态浮层', async () => {
    await act(async () =>
      root.render(
        createElement(IntentProfileDialog, {
          peerUid: 'u_synthetic',
          peerName: '合成用户',
          embedded: true,
          onClose: vi.fn(),
        }),
      ),
    );
    expect(
      document.querySelector('[role="region"][aria-label="互动画像：合成用户"]'),
    ).not.toBeNull();
    expect(document.querySelector('.weq-overlay-layer')).toBeNull();
    expect(document.querySelector('[aria-label="关闭"]')).toBeNull();
    expect(document.body.textContent).toContain('暂无可分析的对方消息');
  });
  it('画像返回空时显示空状态，而非加载、评分、人格或雷达', async () => {
    await dialog();
    expect(document.body.textContent).toContain('暂无可分析的对方消息');
    expect(document.body.textContent).not.toContain('MBTI');
    expect(document.body.textContent).not.toContain('好感度');
    expect(document.querySelector('.weq-int-radar')).toBeNull();
    expect(document.querySelector('.weq-int-profile')).toBeNull();
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="重新计算"]')!.click(),
    );
    expect(fixture.recalculate).toHaveBeenCalledOnce();
    expect(fixture.recalculate).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: 'u_synthetic', manual: true }),
    );
  });

  it('读取失败显示错误且允许重试，不伪装成空结果或持续加载', async () => {
    fixture.query.data = undefined;
    fixture.query.error = new Error('合成画像读取失败');
    await dialog();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('合成画像读取失败');
    expect(document.body.textContent).not.toContain('暂无可分析的对方消息');
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="重新计算"]')!.click(),
    );
    expect(fixture.recalculate).toHaveBeenCalledOnce();
    expect(fixture.recalculate).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: 'u_synthetic', manual: true }),
    );
  });

  it('首次加载使用画像专属骨架，头部占位仍可跳转且不冒充好感度', async () => {
    fixture.query.isLoading = true;
    await dialog();
    expect(document.querySelector('[aria-label="正在生成互动画像"]')).not.toBeNull();
    expect(document.querySelector('.ga-skeleton')).toBeNull();
    const open = vi.fn();
    await act(async () =>
      root.render(
        createElement(
          ContactWorkspaceNavigationContext.Provider,
          { value: open },
          createElement(AffinityPill, { peerUid: 'u_synthetic' }),
        ),
      ),
    );
    const pill = document.querySelector<HTMLButtonElement>('.weq-affinity-pill')!;
    expect(pill.disabled).toBe(false);
    act(() => pill.click());
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ tab: 'portrait' }));
    expect(pill.classList.contains('tier-0')).toBe(false);
    expect(pill.getAttribute('aria-busy')).toBe('true');
  });

  it('首次加载展示阶段、真实补齐进度与已等待耗时', async () => {
    fixture.query.isLoading = true;
    await dialog();
    expect(document.querySelector('.weq-int-profile-progress')?.textContent).toContain(
      '读取聊天记录',
    );
    expect(document.body.textContent).toContain('已等待 0s');
    const base = {
      peerUid: 'u_synthetic',
      revision: 3,
      engine: 'api' as const,
      manual: false,
      startedAt: 1000,
      updatedAt: 1000,
    };
    act(() =>
      sendProgress({
        ...base,
        stage: 'analyzing_samples',
        messagesLoaded: 12,
        samplesTotal: 8,
        reusedSamples: 5,
        missingSamples: 3,
        fillCompleted: 1,
        fillFailed: 0,
      }),
    );
    expect(document.body.textContent).toContain('补齐消息情绪');
    expect(document.body.textContent).toContain('读取 12 条');
    expect(document.body.textContent).toContain('采样 8 条');
    expect(document.body.textContent).toContain('待补齐 3 条');
    expect(document.body.textContent).toContain('已处理 1/3');
    const bar = document.querySelector<HTMLElement>('[role="progressbar"]');
    expect(bar?.getAttribute('aria-valuenow')).toBe('1');
    expect(bar?.getAttribute('aria-valuemax')).toBe('3');
    expect(bar?.querySelector<HTMLElement>('span')?.style.width).toBe('33%');
    await act(async () => vi.advanceTimersByTime(2000));
    expect(document.querySelector('.weq-int-profile-elapsed')?.textContent).toMatch(
      /已等待 [1-9]\d*s/,
    );
    fixture.query.isLoading = false;
    await dialog();
    expect(document.querySelector('.weq-int-profile-progress')).toBeNull();
  });

  it('画像展示诊断统计、失败高亮与克制的回退原因', async () => {
    fixture.query.data = {
      affinity: 70,
      tier: 3,
      trend: [],
      mbti: { letters: 'ENFP', dims: [], heuristic: true },
      radar: [],
      topics: [],
      sampled: 8,
      analyzedSamples: 3,
      engine: 'heuristic',
      computedAt: 1000,
      diagnostics: {
        requestedEngine: 'api',
        effectiveEngine: 'heuristic',
        durationMs: 1234,
        messagesLoaded: 12,
        samplesTotal: 8,
        reusedSamples: 3,
        filledSamples: 1,
        fillFailed: 2,
        hintsStatus: 'fallback',
        fallbackReason: 'API 请求失败（超时），已改用统计估算',
      },
    };
    await dialog();
    const meta = document.querySelector('.weq-int-profile-meta')?.textContent ?? '';
    expect(meta).toContain('耗时 1.2s');
    expect(meta).toContain('复用 3 条');
    expect(meta).toContain('补齐 1 条');
    expect(meta).toContain('失败 2 条');
    expect(meta).toContain('引擎 统计估算');
    expect(document.querySelector('.weq-int-profile-fail')?.textContent).toContain('失败 2 条');
    expect(document.querySelector('.weq-int-profile-fallback')?.textContent).toBe(
      'API 请求失败（超时），已改用统计估算',
    );
    expect(document.body.textContent?.replace(/\s+/g, ' ')).toContain(
      '基于 8 条消息（引擎分析 3 条） 的启发式推断，仅供娱乐参考。',
    );
  });

  it('刷新失败保留已有画像，同时显示失败提示和重试入口', async () => {
    fixture.query.data = {
      affinity: 70,
      tier: 3,
      trend: [],
      mbti: { letters: 'ENFP', dims: [], heuristic: true },
      radar: [],
      topics: [],
      sampled: 8,
      analyzedSamples: 2,
      engine: 'heuristic',
      computedAt: 1000,
    };
    fixture.query.error = new Error('合成刷新失败');
    await dialog();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('合成刷新失败');
    expect(document.querySelector('.weq-int-affinity-num')?.textContent).toBe('70');
    expect(document.body.textContent).toContain('ENFP');
  });

  it('没有画像时保留无评分的互动画像入口', async () => {
    await act(async () => root.render(createElement(AffinityPill, { peerUid: 'u_synthetic' })));
    expect(document.querySelector('.weq-affinity-pill')?.textContent).toBe('互动画像');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('手动模式工具栏只读缓存，进入画像页计算并同步工具栏缓存', async () => {
    fixture.profileMode = 'manual';
    await act(async () => root.render(createElement(AffinityPill, { peerUid: 'u_synthetic' })));
    expect(fixture.useQuery).toHaveBeenLastCalledWith(
      expect.objectContaining({ cachedOnly: true }),
      expect.objectContaining({ enabled: true }),
    );
    await dialog();
    expect(fixture.useQuery).toHaveBeenLastCalledWith(
      expect.objectContaining({ peerUid: 'u_synthetic', manual: true }),
      expect.objectContaining({ enabled: true }),
    );
    expect(fixture.setData).toHaveBeenCalledWith(
      expect.objectContaining({ cachedOnly: true }),
      null,
    );
  });

  it('有效画像正常显示；刷新变为空结果后清除旧分数与人格', async () => {
    fixture.query.data = {
      affinity: 70,
      tier: 3,
      trend: [],
      mbti: { letters: 'ENFP', dims: [], heuristic: true },
      radar: [],
      topics: [],
      sampled: 8,
      analyzedSamples: 2,
      engine: 'heuristic',
      computedAt: 1000,
    };
    await dialog();
    expect(document.querySelector('.weq-int-affinity-num')?.textContent).toBe('70');
    expect(document.body.textContent).toContain('ENFP');
    fixture.query.data = null;
    await dialog();
    expect(document.body.textContent).toContain('暂无可分析的对方消息');
    expect(document.body.textContent).not.toContain('ENFP');
    expect(document.querySelector('.weq-int-affinity-num')).toBeNull();
  });

  it('纯统计画像不显示默认好感度，仍有独立入口', async () => {
    fixture.query.data = {
      affinity: null,
      tier: null,
      trend: [],
      mbti: { letters: 'ENFP', dims: [], heuristic: true },
      radar: [],
      topics: [],
      sampled: 8,
      analyzedSamples: 0,
      engine: 'heuristic',
      computedAt: 1000,
    };
    await dialog();
    expect(document.querySelector('.weq-int-affinity-num')?.textContent).toBe('未分析');
    const open = vi.fn();
    await act(async () =>
      root.render(
        createElement(
          ContactWorkspaceNavigationContext.Provider,
          { value: open },
          createElement(AffinityPill, { peerUid: 'u_synthetic' }),
        ),
      ),
    );
    expect(document.querySelector('.weq-affinity-pill')?.textContent).toBe('互动画像');
    expect(document.querySelector('.weq-affinity-pill')?.classList.contains('tier-unrated')).toBe(
      true,
    );
    expect(document.querySelector('.tier-null')).toBeNull();
    act(() => document.querySelector<HTMLButtonElement>('.weq-affinity-pill')!.click());
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'person',
        tab: 'portrait',
        contact: expect.objectContaining({ id: 'u_synthetic' }),
      }),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('进度卡内支持取消，冷启动取消展示已缓存数量且不显示空态或红错', async () => {
    fixture.query.isLoading = true;
    await act(async () =>
      root.render(
        createElement(IntentProfileDialog, {
          peerUid: 'u_synthetic',
          peerName: '合成用户',
          embedded: true,
          onClose: vi.fn(),
        }),
      ),
    );
    await act(async () =>
      sendProgress({
        peerUid: 'u_synthetic',
        revision: 0,
        stage: 'analyzing_samples',
        engine: 'api',
        manual: false,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        messagesLoaded: 120,
        samplesTotal: 40,
        reusedSamples: 0,
        missingSamples: 40,
        fillCompleted: 12,
      }),
    );
    const cancelBtn = document.querySelector<HTMLButtonElement>('.weq-int-profile-cancel');
    expect(cancelBtn).not.toBeNull();
    expect(cancelBtn!.textContent).toContain('取消');
    await act(async () => cancelBtn!.click());
    expect(fixture.cancelProfile).toHaveBeenCalledWith({ peerUid: 'u_synthetic' });
    expect(cancelBtn!.disabled).toBe(true);
    expect(cancelBtn!.textContent).toContain('取消中');

    fixture.query.isLoading = false;
    await act(async () =>
      sendProgress({
        peerUid: 'u_synthetic',
        revision: 0,
        stage: 'cancelled',
        engine: 'api',
        manual: false,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        filledSamples: 12,
      }),
    );
    await act(async () =>
      root.render(
        createElement(IntentProfileDialog, {
          peerUid: 'u_synthetic',
          peerName: '合成用户',
          embedded: true,
          onClose: vi.fn(),
        }),
      ),
    );
    expect(document.body.textContent).toContain('已取消生成 · 已缓存 12 条情绪');
    expect(document.body.textContent).toContain('重新生成');
    expect(document.body.textContent).not.toContain('暂无可分析的对方消息');
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it('刷新中途取消保留上次画像并支持收起提示条', async () => {
    fixture.query.data = {
      affinity: 76,
      tier: 3,
      trend: [],
      mbti: { letters: 'INFJ', dims: [], heuristic: true },
      radar: [],
      topics: [],
      sampled: 20,
      analyzedSamples: 8,
      engine: 'api',
      computedAt: 1000,
    };
    fixture.query.isLoading = false;
    await dialog();
    await act(async () =>
      sendProgress({
        peerUid: 'u_synthetic',
        revision: 0,
        stage: 'cancelled',
        engine: 'api',
        manual: true,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        filledSamples: 5,
      }),
    );
    expect(document.querySelector('.weq-int-affinity-num')?.textContent).toBe('76');
    expect(document.body.textContent).toContain('已取消更新 · 已缓存 5 条情绪，保留上次结果');
    expect(document.body.textContent).toContain('重新计算');
    const dismiss = document.querySelector<HTMLButtonElement>('.weq-int-profile-dismiss');
    expect(dismiss).not.toBeNull();
    await act(async () => dismiss!.click());
    expect(document.querySelector('.weq-int-profile-progress.is-cancelled')).toBeNull();
    expect(document.querySelector('.weq-int-affinity-num')?.textContent).toBe('76');
  });
});
