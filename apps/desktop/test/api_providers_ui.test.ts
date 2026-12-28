import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLabModelConfig, AgentLabProviderConfig, TtsProviderConfig } from '@weq/agentlab';
import { parseModelList } from '@weq/agentlab';
import { ApiServicesSection } from '../src/renderer/src/components/settings/ApiServicesSection';
import {
  ApiModelSelect,
  ApiReasoningEffortRow,
} from '../src/renderer/src/components/settings/ApiModelSelect';
import { SettingsNavigateContext } from '../src/renderer/src/components/settings/controls.shared';
import { TtsProvidersCard } from '../src/renderer/src/components/settings/VoiceTranscribeSection';
import { providerDisplayLabels } from '../src/renderer/src/lib/providerDisplayLabels';
import { useConnectionTestTasks } from '../src/renderer/src/lib/connectionTestTask';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { PageSnapshots } from '../src/renderer/src/components/PageSnapshots';
import { pageSnapshots } from '../src/renderer/src/lib/pageSnapshots';

const state = vi.hoisted(() => ({
  queryMode: 'ready',
  catalogError: false,
  refetch: vi.fn(async () => ({})),
  providers: [] as AgentLabProviderConfig[],
  models: [] as AgentLabModelConfig[],
  tokenDefaults: { defaultContextWindowTokens: 128_000, defaultMaxOutputTokens: 32_000 },
  tts: [] as TtsProviderConfig[],
  saveTts: vi.fn(),
  save: vi.fn(),
  saveModel: vi.fn(),
  removeModel: vi.fn(),
  remove: vi.fn(),
  error: vi.fn(),
  confirm: vi.fn(async () => true),
  testLlm: vi.fn(),
  detectCapabilities: vi.fn(),
  fetchModels: vi.fn(),
  testTts: vi.fn(),
}));
vi.mock('../src/renderer/src/components/Dialog', () => ({
  Modal: ({ children }: { children: ReactNode }) => children,
  useDialog: Object.assign(
    (select: (s: { confirm: typeof state.confirm }) => unknown) =>
      select({ confirm: state.confirm }),
    { getState: () => ({ confirm: state.confirm }) },
  ),
}));
vi.mock('../src/renderer/src/components/Dialog.shared', () => ({
  Modal: ({ children }: { children: ReactNode }) => children,
  useDialog: Object.assign(
    (select: (s: { confirm: typeof state.confirm }) => unknown) =>
      select({ confirm: state.confirm }),
    { getState: () => ({ confirm: state.confirm }) },
  ),
}));
vi.mock('../src/renderer/src/lib/dialogUtils', () => ({
  useAppDialog: () => ({ success: vi.fn(), error: state.error, confirm: state.confirm }),
}));
vi.mock('../src/renderer/src/trpc/client', () => {
  const catalog = [
    {
      vendor: 'siliconflow',
      label: 'Synthetic Provider',
      baseUrl: 'https://one.example.invalid/v1',
      models: [{ id: 'shared-model', capabilities: ['chat'] }],
    },
    {
      vendor: 'deepseek',
      label: 'Second',
      baseUrl: 'https://two.example.invalid/v1',
      models: [{ id: 'second-model', capabilities: ['chat'] }],
    },
    { vendor: 'openai-compatible', label: 'Custom', baseUrl: '', models: [] },
  ];
  return {
    client: {
      bootstrap: {
        testAgentLabProvider: { mutate: state.testLlm },
        detectAgentLabModelCapabilities: { mutate: state.detectCapabilities },
        testTtsProvider: { mutate: state.testTts },
      },
    },
    trpc: {
      useUtils: () => ({
        account: {
          intentSense: { getStatus: { invalidate: vi.fn(async () => undefined) } },
          groupEvents: { getStatus: { invalidate: vi.fn(async () => undefined) } },
        },
        settings: {
          groupEvents: { getStatus: { invalidate: vi.fn(async () => undefined) } },
        },
        bootstrap: {
          listAgentLabProviders: { invalidate: vi.fn(async () => undefined) },
          listAgentLabModels: { invalidate: vi.fn(async () => undefined) },
          listTtsProviders: { invalidate: vi.fn(async () => undefined) },
          getAgentLabDefaultModel: { invalidate: vi.fn(async () => undefined), setData: vi.fn() },
          getDefaultVisionModel: { invalidate: vi.fn(async () => undefined), setData: vi.fn() },
          getDefaultVisionReasoningEffort: {
            invalidate: vi.fn(async () => undefined),
            setData: vi.fn(),
          },
          getDefaultEmbeddingModel: { invalidate: vi.fn(async () => undefined), setData: vi.fn() },
          getDefaultImageModel: { invalidate: vi.fn(async () => undefined), setData: vi.fn() },
          getSettings: { invalidate: vi.fn(async () => undefined) },
        },
      }),
      bootstrap: {
        getSettings: {
          useQuery: () => ({
            data: { agentLab: state.tokenDefaults },
          }),
        },
        setAgentLabModelTokenDefaults: { useMutation: () => ({ mutateAsync: vi.fn() }) },
        getDefaultVisionModel: {
          useQuery: () => ({ data: { ref: null, available: false, error: null } }),
        },
        setDefaultVisionModel: { useMutation: () => ({ mutateAsync: vi.fn(), isLoading: false }) },
        getDefaultVisionReasoningEffort: {
          useQuery: () => ({ data: 'off' }),
        },
        setDefaultVisionReasoningEffort: {
          useMutation: () => ({ mutateAsync: vi.fn(), isLoading: false }),
        },
        getDefaultEmbeddingModel: {
          useQuery: () => ({ data: { ref: null, available: false, error: null } }),
        },
        setDefaultEmbeddingModel: {
          useMutation: () => ({ mutateAsync: vi.fn(), isLoading: false }),
        },
        getDefaultImageModel: {
          useQuery: () => ({ data: { ref: null, available: false, error: null } }),
        },
        setDefaultImageModel: {
          useMutation: () => ({ mutateAsync: vi.fn(), isLoading: false }),
        },
        getAgentLabDefaultModel: {
          useQuery: () => ({
            data: { ref: null, available: false, error: null },
            refetch: state.refetch,
          }),
        },
        setAgentLabDefaultModel: {
          useMutation: () => ({ mutateAsync: vi.fn(), isLoading: false }),
        },
        getAgentLabCatalog: {
          useQuery: () => ({
            data: state.catalogError ? undefined : catalog,
            error: state.catalogError ? Error('合成模板读取失败') : null,
            refetch: state.refetch,
          }),
        },
        listAgentLabProviders: {
          useQuery: () => ({
            data: ['ready', 'stale'].includes(state.queryMode)
              ? state.providers
              : state.queryMode === 'empty'
                ? []
                : undefined,
            isLoading: state.queryMode === 'loading',
            error: ['error', 'stale'].includes(state.queryMode) ? Error('合成配置读取失败') : null,
            refetch: state.refetch,
          }),
        },
        listAgentLabModels: {
          useQuery: () => ({
            data: ['ready', 'stale'].includes(state.queryMode)
              ? state.models
              : state.queryMode === 'empty'
                ? []
                : undefined,
            isLoading: state.queryMode === 'loading',
            error: ['error', 'stale'].includes(state.queryMode) ? Error('合成配置读取失败') : null,
            refetch: state.refetch,
          }),
        },
        saveAgentLabProvider: {
          useMutation: () => ({ mutateAsync: state.save, isLoading: false }),
        },
        deleteAgentLabProvider: {
          useMutation: () => ({ mutateAsync: state.remove, isLoading: false }),
        },
        saveAgentLabModel: {
          useMutation: () => ({ mutateAsync: state.saveModel, isLoading: false }),
        },
        deleteAgentLabModel: {
          useMutation: () => ({ mutateAsync: state.removeModel, isLoading: false }),
        },
        testAgentLabProvider: {
          useMutation: () => ({ mutateAsync: state.testLlm, isLoading: false }),
        },
        fetchAgentLabModels: {
          useMutation: () => ({ isLoading: false, mutateAsync: state.fetchModels }),
        },
        getTtsCatalog: {
          useQuery: () => ({
            data: state.catalogError
              ? undefined
              : [
                  {
                    vendor: 'cosyvoice',
                    label: 'Synthetic Voice',
                    fields: ['apiKey'],
                    capabilities: { clone: false },
                  },
                ],
            error: state.catalogError ? Error('合成模板读取失败') : null,
            refetch: state.refetch,
          }),
        },
        listTtsProviders: {
          useQuery: () => ({
            data: ['ready', 'stale'].includes(state.queryMode)
              ? state.tts
              : state.queryMode === 'empty'
                ? []
                : undefined,
            isLoading: state.queryMode === 'loading',
            error: ['error', 'stale'].includes(state.queryMode) ? Error('合成配置读取失败') : null,
            refetch: state.refetch,
          }),
        },
        saveTtsProvider: { useMutation: () => ({ mutateAsync: state.saveTts, isLoading: false }) },
        deleteTtsProvider: { useMutation: () => ({ isLoading: false }) },
        testTtsProvider: { useMutation: () => ({ mutateAsync: state.testTts, isLoading: false }) },
      },
    },
  };
});
const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal('localStorage', new Storage());
  state.queryMode = 'ready';
  state.catalogError = false;
  state.refetch.mockClear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.tokenDefaults = { defaultContextWindowTokens: 128_000, defaultMaxOutputTokens: 32_000 };
  state.providers = [
    {
      id: 'synthetic-provider',
      name: 'Synthetic Provider',
      vendor: 'siliconflow',
      baseUrl: 'https://one.example.invalid/v1',
      apiKey: 'synthetic-first-key',
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  state.models = [
    {
      providerId: 'synthetic-provider',
      id: 'shared-model',
      capabilities: ['chat'],
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  state.error.mockReset();
  state.testLlm.mockReset();
  state.detectCapabilities.mockReset();
  state.fetchModels.mockReset().mockResolvedValue([]);
  state.testTts.mockReset();
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
  useConnectionTestTasks.setState({ running: new Set(), results: new Map() });
  state.confirm.mockReset().mockResolvedValue(true);
  state.tts = [
    {
      id: 'synthetic-voice',
      name: 'Synthetic Voice',
      vendor: 'cosyvoice',
      baseUrl: 'https://voice.example.invalid/v1',
      apiKey: 'synthetic-voice-first',
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  state.saveTts
    .mockReset()
    .mockImplementation(async (input: Omit<TtsProviderConfig, 'createdAt' | 'updatedAt'>) => {
      const next = { ...input, createdAt: 2, updatedAt: 2 };
      state.tts = [...state.tts.filter((row) => row.id !== input.id), next];
      return next;
    });
  state.save
    .mockReset()
    .mockImplementation(async (input: Omit<AgentLabProviderConfig, 'createdAt' | 'updatedAt'>) => {
      const next = { ...input, createdAt: 2, updatedAt: 2 };
      state.providers = [...state.providers.filter((row) => row.id !== input.id), next];
      return next;
    });
  state.saveModel
    .mockReset()
    .mockImplementation(async (input: Omit<AgentLabModelConfig, 'createdAt' | 'updatedAt'>) => {
      const next = { ...input, createdAt: 2, updatedAt: 2 };
      state.models = [
        ...state.models.filter(
          (row) => !(row.providerId === input.providerId && row.id === input.id),
        ),
        next,
      ];
      return next;
    });
  state.removeModel
    .mockReset()
    .mockImplementation(async ({ providerId, model }: { providerId: string; model: string }) => {
      state.models = state.models.filter(
        (row) => !(row.providerId === providerId && row.id === model),
      );
      return true;
    });
  state.remove.mockReset().mockImplementation(async ({ id }: { id: string }) => {
    state.providers = state.providers.filter((row) => row.id !== id);
    state.models = state.models.filter((row) => row.providerId !== id);
    return true;
  });
});
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
  vi.unstubAllGlobals();
});
type Page = 'services' | 'tts';
function mount(page: Page = 'services') {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const Component = page === 'services' ? ApiServicesSection : TtsProvidersCard;
  const render = () =>
    act(() =>
      root.render(
        createElement(
          PageSnapshots,
          { scope: 'provider-settings-test' },
          createElement(
            SettingsNavigateContext.Provider,
            { value: () => {} },
            createElement(Component),
          ),
        ),
      ),
    );
  render();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    act(() => root.unmount());
    host.remove();
  };
  cleanups.push(close);
  const button = (text: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (row) => row.textContent?.trim() === text,
    )!;
  const editProviderButton = (label = 'Synthetic Provider') =>
    host.querySelector<HTMLButtonElement>(`[aria-label="编辑 ${label} 连接"]`)!;
  const set = (selector: string, value: string) =>
    act(() => {
      const input = host.querySelector<HTMLInputElement>(selector)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  return { host, render, button, editProviderButton, set, close };
}
describe('API 服务合并页', () => {
  it('没有模型时在卡片和弹窗均阻止测试，并支持从弹窗直接进入拉取', async () => {
    state.models = [];
    const f = mount('services');
    const cardTest = f.host.querySelector<HTMLButtonElement>(
      '[aria-label="测试 Synthetic Provider 连通性"]',
    )!;
    expect(cardTest.disabled).toBe(true);
    expect(f.host.textContent).toContain('暂无模型，可点上方「拉取模型」或「新建模型」添加。');
    act(() => f.editProviderButton().click());
    const modalButtons = [
      ...f.host.querySelectorAll<HTMLButtonElement>('.weq-provider-modal button'),
    ];
    expect(modalButtons.find((btn) => btn.textContent?.trim() === '测试连通性')!.disabled).toBe(
      true,
    );
    expect(f.host.textContent).toContain('暂无模型，可点下方「拉取模型」');
    const modalFetch = modalButtons.find((btn) => btn.textContent?.trim() === '拉取模型')!;
    await act(async () => modalFetch.click());
    expect(f.host.textContent).toContain('从「Synthetic Provider」拉取模型');
  });

  it('在服务商卡片上可直接测试连通性并在原位展示失败原因', async () => {
    state.testLlm.mockResolvedValueOnce({ ok: false, error: '模型请求超时' });
    const f = mount('services');
    await act(async () =>
      f.host
        .querySelector<HTMLButtonElement>('[aria-label="测试 Synthetic Provider 连通性"]')!
        .click(),
    );
    expect(f.host.querySelector('.weq-api-provider-card [role="alert"]')?.textContent).toContain(
      '模型请求超时',
    );
  });

  it('连接编辑弹窗测试失败后显示实际测试模型和错误原因', async () => {
    state.testLlm.mockResolvedValueOnce({ ok: false, error: '模型请求超时' });
    const f = mount('services');
    act(() => f.editProviderButton().click());
    const modalTest = [
      ...f.host.querySelectorAll<HTMLButtonElement>('.weq-provider-modal button'),
    ].find((btn) => btn.textContent?.trim() === '测试连通性')!;
    await act(async () => modalTest.click());
    expect(f.host.textContent).toContain('测试模型：shared-model');
    expect(f.host.querySelector('.weq-provider-modal-body [role="alert"]')?.textContent).toContain(
      '模型请求超时',
    );
  });

  it('连接编辑弹窗只编辑连接配置，不内嵌模型表单', async () => {
    const f = mount('services');
    expect(f.host.textContent).toContain('API 服务');
    act(() => f.editProviderButton().click());
    expect(f.host.querySelector('[aria-label="API Base URL"]')).not.toBeNull();
    expect(f.host.querySelector('[aria-label="模型 ID"]')).toBeNull();
    expect(f.host.querySelector('[aria-label="思考格式"]')).toBeNull();
    f.set('input[type="password"]', 'synthetic-edit-key');
    await act(async () => f.button('保存服务商').click());
    expect(state.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'synthetic-provider',
        apiKey: 'synthetic-edit-key',
        name: 'Synthetic Provider',
      }),
    );
    expect(state.save.mock.calls[0]![0]).not.toHaveProperty('models');
  });

  it.each([
    ['1.001', 1001],
    ['2m', 120000],
    ['', null],
  ])('请求时限 %s 以毫秒或按功能保存', async (text, expected) => {
    const f = mount('services');
    act(() => f.editProviderButton().click());
    const selector = 'input[aria-label="请求时限"]';
    f.set(selector, '0.0001');
    expect(f.button('保存服务商').disabled).toBe(true);
    f.set(selector, text);
    await act(async () => f.button('保存服务商').click());
    expect(state.save).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: expected }));
  });

  it('新建服务商模板带入名称与 Base URL，自定义模板清空旧预设', () => {
    const f = mount('services');
    act(() => f.button('新建服务商').click());
    const select = f.host.querySelector<HTMLButtonElement>('[aria-label="API 服务商模板"]')!;
    const switchTo = (vendor: string) => {
      act(() => select.click());
      act(() =>
        document.querySelector<HTMLElement>(`[role="option"][data-value="${vendor}"]`)!.click(),
      );
      return {
        name: f.host.querySelector<HTMLInputElement>('[aria-label="API 显示名称"]')!.value,
        url: f.host.querySelector<HTMLInputElement>('[aria-label="API Base URL"]')!.value,
      };
    };
    expect(switchTo('deepseek')).toEqual({
      name: 'Second',
      url: 'https://two.example.invalid/v1',
    });
    expect(switchTo('openai-compatible')).toEqual({ name: 'Custom', url: '' });
    expect(switchTo('siliconflow')).toEqual({
      name: 'Synthetic Provider',
      url: 'https://one.example.invalid/v1',
    });
  });

  it('加载中/失败不留空列表误导，可重试', () => {
    state.queryMode = 'loading';
    const f = mount('services');
    expect(f.host.textContent).toContain('正在读取');
    state.queryMode = 'error';
    f.render();
    expect(f.host.querySelector('[role="alert"]')?.textContent).toContain('合成配置读取失败');
    act(() => f.host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(state.refetch).toHaveBeenCalled();
    state.queryMode = 'empty';
    f.render();
    expect(f.host.textContent).toContain('还没有服务商');
  });

  it('模板失败可重试，编辑保留原厂商与凭据', () => {
    state.catalogError = true;
    const f = mount('services');
    act(() => f.editProviderButton().click());
    expect(f.host.querySelector('[role="alert"]')?.textContent).toContain('合成模板读取失败');
    act(() => f.host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(state.refetch).toHaveBeenCalled();
    expect(
      f.host.querySelector<HTMLButtonElement>('[aria-label="API 服务商模板"]')!.dataset.value,
    ).toBe('siliconflow');
    expect(f.host.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe(
      'synthetic-first-key',
    );
  });

  it('连接弹窗未修改关闭不确认，修改后关闭确认且放弃不遗留草稿', async () => {
    const f = mount('services');
    act(() => f.editProviderButton().click());
    await act(async () => f.host.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
    expect(state.confirm).not.toHaveBeenCalled();
    expect(pageSnapshots.hasDrafts('provider-settings-test')).toBe(false);
    act(() => f.editProviderButton().click());
    f.set('input[type="password"]', 'synthetic-edit');
    state.confirm.mockResolvedValueOnce(false);
    await act(async () => f.host.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
    expect(state.confirm).toHaveBeenCalledWith(
      '放弃未保存的修改？',
      expect.any(String),
      expect.anything(),
    );
    await act(async () => f.host.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
    expect(f.host.querySelector('.weq-provider-modal')).toBeNull();
    expect(pageSnapshots.hasDrafts('provider-settings-test')).toBe(false);
  });

  it('删除服务商需确认并按 id 删除', async () => {
    const f = mount('services');
    act(() => f.editProviderButton().click());
    await act(async () => f.button('删除').click());
    expect(state.confirm).toHaveBeenCalledWith(
      '删除服务商',
      expect.stringContaining('模型'),
      expect.anything(),
    );
    expect(state.remove).toHaveBeenCalledWith({ id: 'synthetic-provider' });
  });

  it('展示服务商分组下的模型，元数据回填思考格式与档位', async () => {
    state.fetchModels.mockResolvedValue(
      parseModelList([
        {
          id: 'shared-model',
          kind: 'chat',
          chat: {
            modalities: { input: ['text', 'image'] },
            reasoning: { effort: { supported: ['low', 'high', 'max'], default: 'high' } },
          },
        },
      ]),
    );
    const f = mount('services');
    expect(f.host.textContent).toContain('API 服务');
    expect(f.host.textContent).toContain('shared-model');
    act(() => f.host.querySelector<HTMLButtonElement>('.weq-agentlab-provider-item')!.click());
    const idInput = f.host.querySelector<HTMLInputElement>('[aria-label="模型 ID"]')!;
    expect(idInput.value).toBe('shared-model');
    await act(async () => idInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(f.host.querySelector<HTMLButtonElement>('[aria-label="思考格式"]')!.dataset.value).toBe(
      'reasoning_effort',
    );
    const levels = [...f.host.querySelectorAll<HTMLInputElement>('.weq-checkbox-chip input')];
    expect(levels.filter((input) => input.checked).length).toBeGreaterThan(0);
    await act(async () => f.button('保存模型').click());
    expect(state.saveModel.mock.calls[0]![0]).toMatchObject({
      providerId: 'synthetic-provider',
      id: 'shared-model',
      capabilities: ['chat', 'vision'],
      thinking: { mode: 'reasoning_effort', levels: ['low', 'high', 'max'] },
      metadata: { reasoning: { controls: [{ default: 'high' }] } },
    });
  });

  it('思考格式从四种模式选择，档位从预设勾选而非自由输入', async () => {
    const f = mount('services');
    act(() => f.button('新建模型').click());
    f.set('[aria-label="模型 ID"]', 'new-model');
    const select = f.host.querySelector<HTMLButtonElement>('[aria-label="思考格式"]')!;
    act(() => select.click());
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')].map(
      (el) => el.dataset.value,
    );
    expect(options).toEqual([
      '',
      'thinking_type',
      'enable_thinking',
      'reasoning_effort_nested',
      'reasoning_effort',
    ]);
    act(() =>
      document
        .querySelector<HTMLElement>('[role="option"][data-value="reasoning_effort"]')!
        .click(),
    );
    expect(f.host.querySelector('[aria-label="思考档位自由填写"]')).toBeNull();
    expect(f.host.querySelectorAll('.weq-checkbox-chip input').length).toBeGreaterThan(0);
    await act(async () => f.button('保存模型').click());
    expect(state.saveModel.mock.calls[0]![0]).toMatchObject({
      id: 'new-model',
      thinking: { mode: 'reasoning_effort' },
    });
  });

  it('自动探测写入匹配到的思考格式', async () => {
    state.detectCapabilities.mockResolvedValue({
      capabilities: [],
      reasoning: { status: 'supported', detail: '合法枚举' },
      thinkingProbe: {
        status: 'matched',
        matches: ['reasoning_effort_nested'],
        attempts: [],
        message: 'ok',
        thinking: { mode: 'reasoning_effort_nested', levels: ['off', 'on'] },
      },
    });
    const f = mount('services');
    act(() => f.host.querySelector<HTMLButtonElement>('.weq-agentlab-provider-item')!.click());
    act(() => f.host.querySelector<HTMLButtonElement>('[aria-label="思考格式"]')!.click());
    act(() =>
      document
        .querySelector<HTMLElement>('[role="option"][data-value="reasoning_effort"]')!
        .click(),
    );
    await act(async () => f.button('自动探测格式').click());
    expect(state.detectCapabilities).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'shared-model', reasoning: true, capabilities: [] }),
    );
    expect(f.host.querySelector<HTMLButtonElement>('[aria-label="思考格式"]')!.dataset.value).toBe(
      'reasoning_effort_nested',
    );
  });

  it('删除模型需确认', async () => {
    const f = mount('services');
    act(() => f.host.querySelector<HTMLButtonElement>('.weq-agentlab-provider-item')!.click());
    await act(async () => f.button('删除').click());
    expect(state.confirm).toHaveBeenCalledWith(
      '删除模型',
      expect.stringContaining('shared-model'),
      expect.anything(),
    );
    expect(state.removeModel).toHaveBeenCalledWith({
      providerId: 'synthetic-provider',
      model: 'shared-model',
    });
  });

  it('没有服务商时仍展示默认模型卡片', () => {
    state.queryMode = 'empty';
    const f = mount('services');
    expect(f.host.textContent).toContain('默认聊天模型');
  });

  it('全局 Token 默认值按容量显示 k 或 M，保留精确值', () => {
    state.tokenDefaults = {
      defaultContextWindowTokens: 1_000_000,
      defaultMaxOutputTokens: 256_000,
    };
    const f = mount('services');
    const context = f.host.querySelector<HTMLInputElement>('[aria-label="默认上下文窗口"]')!;
    const output = f.host.querySelector<HTMLInputElement>('[aria-label="默认最大输出"]')!;
    expect(context.value).toBe('1M');
    expect(output.value).toBe('256k');
    state.tokenDefaults = {
      defaultContextWindowTokens: 1_048_576,
      defaultMaxOutputTokens: Number.MAX_SAFE_INTEGER,
    };
    f.render();
    expect(context.value).toBe('1.048576M');
    expect(output.value).toBe('9007199254.740991M');
  });

  it('上下文窗口 Token 简写失焦转为整数，保存提交精确值', async () => {
    const f = mount('services');
    act(() => f.host.querySelector<HTMLButtonElement>('.weq-agentlab-provider-item')!.click());
    f.set('[aria-label="上下文窗口（Token）"]', '1.05m');
    f.set('[aria-label="最大输出（Token）"]', '4.096 k');
    await act(async () => f.button('保存模型').click());
    expect(state.saveModel.mock.calls[0]![0].overrides.request).toEqual({
      contextWindowTokens: 1_050_000,
      maxOutputTokens: 4_096,
    });
  });

  it('每个服务商均展示拉取按钮，点击直接拉取并跳过已存在模型', async () => {
    state.providers.push({
      id: 'empty-provider',
      name: 'Empty Provider',
      vendor: 'deepseek',
      baseUrl: 'https://two.example.invalid/v1',
      apiKey: 'synthetic-second-key',
      createdAt: 1,
      updatedAt: 1,
    });
    state.fetchModels.mockResolvedValueOnce(
      parseModelList([{ id: 'shared-model' }, { id: 'new-a', kind: 'chat' }, { id: 'new-b' }]),
    );
    const f = mount('services');
    expect(f.host.textContent).toContain('Empty Provider');
    expect(f.host.textContent).toContain('暂无模型');
    await act(async () =>
      f.host
        .querySelector<HTMLButtonElement>('[aria-label="从 Synthetic Provider 拉取模型"]')!
        .click(),
    );
    expect(state.fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://one.example.invalid/v1',
        vendor: 'siliconflow',
      }),
    );
    expect(f.button('导入选中 (0)').disabled).toBe(true);
    act(() => f.button('全选').click());
    await act(async () => f.button('导入选中 (2)').click());
    expect(state.saveModel).toHaveBeenCalledTimes(2);
    expect(state.models.map((model) => model.id).sort()).toEqual([
      'new-a',
      'new-b',
      'shared-model',
    ]);
  });

  it('拉取失败在弹窗内显示错误并支持重试；按服务商新建预填所属服务商', async () => {
    state.providers.push({
      id: 'empty-provider',
      name: 'Empty Provider',
      vendor: 'deepseek',
      baseUrl: 'https://two.example.invalid/v1',
      apiKey: 'synthetic-second-key',
      createdAt: 1,
      updatedAt: 1,
    });
    state.fetchModels
      .mockRejectedValueOnce(new Error('上游返回 502'))
      .mockResolvedValueOnce(parseModelList([{ id: 'deep-a', kind: 'chat' }]));
    const f = mount('services');
    await act(async () =>
      f.host.querySelector<HTMLButtonElement>('[aria-label="从 Empty Provider 拉取模型"]')!.click(),
    );
    expect(f.host.querySelector('[role="alert"]')?.textContent).toContain('上游返回 502');
    await act(async () =>
      f.host.querySelector<HTMLButtonElement>('[aria-label="重试获取"]')!.click(),
    );
    expect(f.host.textContent).toContain('deep-a');
    act(() => f.host.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
    act(() =>
      f.host
        .querySelector<HTMLButtonElement>('[aria-label="在 Empty Provider 下新建模型"]')!
        .click(),
    );
    expect(
      f.host.querySelector<HTMLButtonElement>('[aria-label="所属服务商"]')!.dataset.value,
    ).toBe('empty-provider');
  });

  it('关闭拉取弹窗后忽略过期返回，不重新弹出错误或模型', async () => {
    let rejectFetch!: (error: Error) => void;
    state.fetchModels.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectFetch = reject;
      }),
    );
    const f = mount('services');
    act(() =>
      f.host
        .querySelector<HTMLButtonElement>('[aria-label="从 Synthetic Provider 拉取模型"]')!
        .click(),
    );
    act(() => f.host.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
    await act(async () => {
      rejectFetch(new Error('延迟失败'));
    });
    expect(f.host.querySelector('.weq-provider-modal')).toBeNull();
    expect(state.error).not.toHaveBeenCalled();
  });

  it('模型选择读取失败保留已保存引用，不误标不可用，并可重试', () => {
    state.queryMode = 'error';
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onChange = vi.fn();
    act(() =>
      root.render(
        createElement(ApiModelSelect, {
          label: '合成模型',
          value: { providerId: 'synthetic-provider', model: 'shared-model' },
          onChange,
        }),
      ),
    );
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    expect(host.querySelector('select')!.value).toBe(
      JSON.stringify(['synthetic-provider', 'shared-model']),
    );
    expect(host.textContent).not.toContain('不可用');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('合成配置读取失败');
    act(() => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(state.refetch).toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('模型选择保留 provider ID，不把两个同名同模型配置混为一项', () => {
    const first = state.providers[0]!;
    state.providers.push({ ...first, id: 'second-provider', apiKey: 'synthetic-other-key' });
    state.models.push({ ...state.models[0]!, providerId: 'second-provider' });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onChange = vi.fn();
    act(() =>
      root.render(createElement(ApiModelSelect, { label: 'API 模型', value: null, onChange })),
    );
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    const groups = [...host.querySelectorAll('optgroup')];
    expect(groups).toHaveLength(2);
    expect(groups[0]!.label).not.toBe(groups[1]!.label);
    expect(groups.map((group) => group.label)).toEqual(
      state.providers.map((provider) => providerDisplayLabels(state.providers).get(provider.id)),
    );
    const select = host.querySelector('select')!;
    for (const provider of state.providers) {
      act(() => {
        select.value = JSON.stringify([provider.id, 'shared-model']);
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(onChange).toHaveBeenLastCalledWith({ providerId: provider.id, model: 'shared-model' });
    }
  });
});

describe('TTS 配置卡片', () => {
  it('TTS 测试保留样例播放，重新打开配置可以重播', async () => {
    const sources: string[] = [];
    const play = vi.fn(async () => undefined);
    vi.stubGlobal(
      'Audio',
      class {
        constructor(source: string) {
          sources.push(source);
        }
        play = play;
      },
    );
    state.testTts.mockResolvedValueOnce({ ok: true, audioBase64: 'U1lOVEhFVElD', format: 'wav' });
    const f = mount('tts');
    act(() => f.host.querySelector<HTMLButtonElement>('.weq-agentlab-provider-item')!.click());
    await act(async () => f.button('测试').click());
    expect(sources).toEqual(['data:audio/wav;base64,U1lOVEhFVElD']);
    expect(play).toHaveBeenCalledOnce();
    f.close();
    const reopened = mount('tts');
    act(() =>
      reopened.host.querySelector<HTMLButtonElement>('.weq-agentlab-provider-item')!.click(),
    );
    expect(reopened.host.textContent).toContain('测试通过');
    act(() => reopened.button('播放样例语音').click());
    expect(play).toHaveBeenCalledTimes(2);
  });

  it('同一 API 页面中的 TTS 同名配置也能并存，重复保存不制造新配置', async () => {
    const f = mount('tts');
    const original = structuredClone(state.tts[0]!);
    act(() => f.button('新建').click());
    f.set('input[placeholder="CosyVoice"]', original.name);
    f.set('input[placeholder="https://..."]', original.baseUrl);
    f.set('input[type="password"]', 'synthetic-voice-second');
    await act(async () => f.button('保存').click());
    expect(state.tts).toHaveLength(2);
    expect(state.tts.find((row) => row.id === original.id)).toEqual(original);
    const id = (state.saveTts.mock.calls[0]![0] as TtsProviderConfig).id;
    await act(async () => f.button('保存').click());
    expect((state.saveTts.mock.calls[1]![0] as TtsProviderConfig).id).toBe(id);
    expect(state.tts).toHaveLength(2);
  });
});

describe('生图能力并入与思考强度回退提示', () => {
  it('纯生图模型隐藏思考与请求参数，显示测试生图入口', () => {
    state.models = [
      {
        providerId: 'synthetic-provider',
        id: 'Kwai-Kolors/Kolors',
        label: 'Kolors',
        capabilities: ['image'],
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const f = mount('services');
    act(() => {
      f.host.querySelector<HTMLButtonElement>('.weq-agentlab-provider-item')!.click();
    });
    expect(f.host.textContent).toContain('生图仅支持 OpenAI 兼容图片生成接口');
    expect(f.host.textContent).toContain('测试生图');
    expect(f.host.textContent).not.toContain('思考格式');
    expect(f.host.textContent).not.toContain('请求参数');
  });

  it('ApiReasoningEffortRow 对模型不支持的已保存 off 显示当前不适用而非伪装成首个档位', () => {
    state.models = [
      {
        providerId: 'synthetic-provider',
        id: 'vision-no-off',
        capabilities: ['chat', 'vision'],
        thinking: { mode: 'reasoning_effort', levels: ['low', 'high'] },
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    act(() => {
      root.render(
        createElement(ApiReasoningEffortRow, {
          label: '图片解读思考强度',
          capability: 'vision',
          model: { providerId: 'synthetic-provider', model: 'vision-no-off' },
          effort: 'off',
          onChange: vi.fn(),
        }),
      );
    });
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    const select = host.querySelector('select')!;
    expect(select.value).toBe('off');
    expect(host.textContent).toContain('关闭（当前不适用）');
    expect(host.textContent).toContain('实际不会发送思考参数');

    // 策略值应显示解析后的真实档位，而非误报为“当前不适用”
    act(() => {
      root.render(
        createElement(ApiReasoningEffortRow, {
          label: '图片解读思考强度',
          capability: 'vision',
          model: { providerId: 'synthetic-provider', model: 'vision-no-off' },
          effort: 'prefer_off',
          onChange: vi.fn(),
        }),
      );
    });
    expect(select.value).toBe('prefer_off');
    expect(host.textContent).toContain('自动关闭（当前：low）');
    expect(host.textContent).toContain('低思考（当前：low）');
    expect(host.textContent).toContain('中等思考（当前：low）');
    expect(host.textContent).not.toContain('当前不适用');

    // 模型仅含 off / none 时，lowest 策略应提示无匹配档位而不误报为具体旧值不适用
    state.models = [
      {
        providerId: 'synthetic-provider',
        id: 'vision-off-only',
        capabilities: ['chat', 'vision'],
        thinking: { mode: 'reasoning_effort', levels: ['off', 'none'] },
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    act(() => {
      root.render(
        createElement(ApiReasoningEffortRow, {
          label: '图片解读思考强度',
          capability: 'vision',
          model: { providerId: 'synthetic-provider', model: 'vision-off-only' },
          effort: 'lowest',
          onChange: vi.fn(),
        }),
      );
    });
    expect(select.value).toBe('lowest');
    expect(host.textContent).toContain('当前模型没有匹配此策略的思考档位');
    expect(host.textContent).not.toContain('当前不适用');

    // 未配置思考档位的模型不应把默认 off 误报为“当前不适用”
    state.models = [
      {
        providerId: 'synthetic-provider',
        id: 'vision-plain',
        capabilities: ['chat', 'vision'],
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    act(() => {
      root.render(
        createElement(ApiReasoningEffortRow, {
          label: '图片解读思考强度',
          capability: 'vision',
          model: { providerId: 'synthetic-provider', model: 'vision-plain' },
          effort: 'off',
          onChange: vi.fn(),
        }),
      );
    });
    expect(host.textContent).toContain('此模型未配置思考档位。');
    expect(host.textContent).not.toContain('当前不适用');
    const plainSelect = host.querySelector('select')!;
    expect(plainSelect.disabled).toBe(true);
    expect(plainSelect.options).toHaveLength(1);
    expect(plainSelect.options[0]?.textContent).toBe('未配置思考档位');

    // 未设置默认模型时也提供清晰的禁用占位项，不渲染 0 选项空白下拉框
    act(() => {
      root.render(
        createElement(ApiReasoningEffortRow, {
          label: '图片解读思考强度',
          capability: 'vision',
          model: null,
          effort: '',
          emptyModelDesc: '尚未设置默认视觉模型，请先在「AI 配置 → API 服务」页选择。',
          onChange: vi.fn(),
        }),
      );
    });
    const emptySelect = host.querySelector('select')!;
    expect(emptySelect.disabled).toBe(true);
    expect(emptySelect.options).toHaveLength(1);
    expect(emptySelect.options[0]?.textContent).toBe('未设置默认模型');
  });
});
