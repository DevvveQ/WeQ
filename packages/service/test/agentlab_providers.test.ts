import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentLabModelConfig, AgentLabUsage } from '@weq/agentlab';
import {
  DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS,
  DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
} from '@weq/agentlab/model-metadata';
import type { Platform } from '@weq/platform';
import { AgentLabConfigService } from '../src/bootstrap/agentlab_config';
import { UserConfigService } from '../src/bootstrap/user_config';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'weq-providers-'));
  roots.push(root);
  const platform = { kind: 'linux', appDataRoot: () => root } as unknown as Platform;
  const config = new UserConfigService(platform);
  return {
    config,
    service: new AgentLabConfigService(config),
    reload: () => new AgentLabConfigService(new UserConfigService(platform)),
  };
}
type ProviderSpec = {
  id: string;
  name: string;
  vendor: string;
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number | null;
};
type ModelSpec = Omit<AgentLabModelConfig, 'providerId' | 'createdAt' | 'updatedAt'> & {
  capabilities: AgentLabModelConfig['capabilities'];
};

/** 分别保存服务商连接与模型配置，返回拆分后的 provider + models。 */
function save(service: AgentLabConfigService, provider: ProviderSpec, models: ModelSpec[] = []) {
  service.saveProvider(provider);
  for (const model of models) service.saveModel({ ...model, providerId: provider.id });
}
describe('多 provider 持久化与调用隔离', () => {
  it('API 缺省值独立补充未声明字段，不覆盖模型值，清空输出只移除该兜底', () => {
    const f = fixture();
    save(
      f.service,
      {
        id: 'p',
        name: '合成',
        vendor: 'openai-compatible',
        baseUrl: 'https://synthetic.invalid',
        apiKey: '',
      },
      [
        { id: 'missing', capabilities: ['chat'] },
        {
          id: 'known-window',
          capabilities: ['chat'],
          overrides: { request: { contextWindowTokens: 1_000_000 } },
        },
        {
          id: 'known-output',
          capabilities: ['chat'],
          overrides: { request: { maxOutputTokens: 64_000 } },
        },
      ],
    );
    const props = (model: string) =>
      f.reload().resolveEndpoint({ providerId: 'p', model }).requestProperties;
    expect(props('missing')).toEqual({
      contextWindowTokens: DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS,
      maxOutputTokens: DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
    });
    f.config.setSettings({
      agentLab: { defaultContextWindowTokens: 98_000, defaultMaxOutputTokens: 24_000 },
    });
    expect(props('known-window')).toEqual({
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 24_000,
    });
    expect(props('known-output')).toEqual({ contextWindowTokens: 98_000, maxOutputTokens: 64_000 });
    f.config.setSettings({ agentLab: { defaultMaxOutputTokens: null } });
    expect(props('missing')).toEqual({ contextWindowTokens: 98_000 });
    expect(props('known-output')?.maxOutputTokens).toBe(64_000);
  });
  it('元数据读取不发推理，原始控制、默认值与手改标记跨重启保留', async () => {
    const f = fixture();
    const raw = {
      id: 'alias',
      kind: 'chat',
      context_length: 32768,
      max_output_tokens: 512,
      chat: {
        modalities: { input: ['text', 'image'] },
        reasoning: { effort: { supported: ['low', 'custom'], default: 'custom' } },
      },
    };
    const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [raw] })));
    vi.stubGlobal('fetch', fetch);
    const input = {
      baseUrl: 'https://synthetic.invalid/v1',
      apiKey: 'synthetic',
      vendor: 'openai-compatible',
    };
    const models = await f.service.fetchModels({ ...input, modelIds: ['alias'] });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      `${input.baseUrl}/models`,
      expect.objectContaining({ method: 'GET' }),
    );
    save(
      f.service,
      { ...input, id: 'p', name: 'p' },
      models.map((model) => ({
        ...model,
        thinking: { mode: 'reasoning_effort', levels: ['manual'] },
        overrides: { reasoning: true, request: { contextWindowTokens: 8192 } },
      })),
    );
    const saved = f.reload().getModel('p', 'alias')!;
    expect(saved).toMatchObject({
      thinking: { mode: 'reasoning_effort', levels: ['manual'] },
      overrides: { reasoning: true },
      metadata: {
        raw,
        reasoning: { controls: [{ default: 'custom', values: ['low', 'custom'] }] },
      },
    });
    expect(f.reload().resolveEndpoint({ providerId: 'p', model: 'alias' }).thinking).toEqual({
      mode: 'reasoning_effort',
      levels: ['manual'],
    });
    expect(
      f.reload().resolveEndpoint({ providerId: 'p', model: 'alias' }).requestProperties,
    ).toEqual({
      contextWindowTokens: 8192,
      maxOutputTokens: 512,
    });
  });

  it('清除服务商时限恢复功能默认，旧调用省略字段则保留', () => {
    const f = fixture();
    const spec = {
      id: 'p',
      name: 'Local',
      vendor: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: '',
    };
    save(f.service, spec, [{ id: 'test', capabilities: ['chat'] }]);
    f.service.saveProvider({ ...spec, timeoutMs: 42_000 });
    expect(f.service.saveProvider(spec).timeoutMs).toBe(42_000);
    f.service.saveProvider({ ...spec, timeoutMs: null });
    expect(
      f.reload().resolveEndpoint({ providerId: 'p', model: 'test' }).timeoutMs,
    ).toBeUndefined();
    expect(() => f.reload().resolveEndpoint({ providerId: 'p', model: 'test' }, 'vision')).toThrow(
      '不支持',
    );
  });

  it('缺失能力和思考按调用清单探测，空能力清单不触发额外请求', async () => {
    const f = fixture();
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: { message: "reasoning_effort allowed values: ['low', 'custom']" },
          }),
          { status: 400 },
        ),
    );
    vi.stubGlobal('fetch', fetch);
    const result = await f.service.detectCapabilities({
      baseUrl: 'https://synthetic.invalid/v1',
      apiKey: 'synthetic',
      model: 'alias',
      capabilities: [],
      reasoning: true,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      capabilities: [],
      reasoning: {
        status: 'supported',
        reasoning: { controls: [{ values: ['low', 'custom'] }] },
        thinking: { mode: 'reasoning_effort', levels: ['low', 'custom'] },
      },
    });
    expect(f.service.listProviders()).toEqual([]);
  });

  it('只有向量模型的服务商使用向量端点测试连通性', async () => {
    const f = fixture();
    const fetch = vi.fn(async () => new Response('{"data":[{"embedding":[1,0]}]}'));
    vi.stubGlobal('fetch', fetch);
    const baseUrl = 'http://127.0.0.1:1234/v1';
    await expect(
      f.service.testEndpoint({ baseUrl, apiKey: '', model: 'embed', capability: 'embedding' }),
    ).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(`${baseUrl}/embeddings`, expect.anything());
  });

  it('连接测试和能力检测保留草稿的配置身份，未保存配置也可记账', async () => {
    const f = fixture();
    const updates: AgentLabUsage[] = [];
    const service = new AgentLabConfigService(f.config, (usage) => updates.push(usage));
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: 'OK' } }],
              usage: { total_tokens: 2 },
            }),
          ),
      ),
    );
    const input = {
      baseUrl: 'https://synthetic.invalid/v1',
      apiKey: 'synthetic',
      model: 'synthetic',
      providerId: 'draft-id',
      providerName: '草稿服务',
    };
    await service.testEndpoint(input);
    await service.detectCapabilities(input);
    expect(updates.length).toBeGreaterThan(0);
    expect(
      updates.every(
        (u) => u.providerId === input.providerId && u.providerName === input.providerName,
      ),
    ).toBe(true);
    expect(updates.some((u) => u.feature === 'connection-test')).toBe(true);
    expect(updates.some((u) => u.feature === 'capability-test')).toBe(true);
    expect(f.service.listProviders()).toHaveLength(0);
  });
  it('慢模型期限跨重启生效，旧客户端编辑不清除，非法期限不覆盖配置', () => {
    const f = fixture();
    const provider = {
      id: 'slow',
      name: '合成慢模型',
      vendor: 'custom',
      baseUrl: 'https://synthetic.invalid',
      apiKey: 'synthetic',
    };
    save(f.service, provider, [{ id: 'model', capabilities: ['chat'] }]);
    f.service.saveProvider({ ...provider, timeoutMs: 600_000 });
    const ref = { providerId: 'slow', model: 'model' };
    expect(f.reload().resolveEndpoint(ref).timeoutMs).toBe(600_000);
    f.service.saveProvider({ ...provider, name: '改名' });
    expect(f.reload().resolveEndpoint(ref).timeoutMs).toBe(600_000);
    for (const timeoutMs of [0, -1, 1.5, NaN, 2_147_483_648]) {
      expect(() => f.service.saveProvider({ ...provider, timeoutMs })).toThrow();
      expect(f.reload().resolveEndpoint(ref).timeoutMs).toBe(600_000);
    }
  });
  it('聊天、视觉、向量默认独立解析，纯向量模型无需聊天能力且跨重启保留', () => {
    const f = fixture();
    save(
      f.service,
      {
        id: 'separate',
        name: '合成服务',
        vendor: 'custom',
        baseUrl: 'https://synthetic.invalid/v1',
        apiKey: 'synthetic',
      },
      [
        { id: 'chat', capabilities: ['chat'] },
        { id: 'vision', capabilities: ['vision'] },
        { id: 'embedding', capabilities: ['embedding'] },
      ],
    );
    const chat = { providerId: 'separate', model: 'chat' };
    const vision = { providerId: 'separate', model: 'vision' };
    const embedding = { providerId: 'separate', model: 'embedding' };
    f.service.setDefaultModel(chat);
    expect(() => f.service.resolveEndpoint({ useDefault: true }, 'embedding')).toThrow(
      '未设置默认向量模型',
    );
    expect(() => f.service.resolveEndpoint({ useDefault: true }, 'vision')).toThrow(
      '未设置默认视觉模型',
    );
    expect(f.service.setDefaultEmbeddingModel(embedding)).toEqual({
      ref: embedding,
      available: true,
      error: null,
    });
    f.service.setDefaultVisionModel(vision);
    expect(
      f.reload().resolveModels({
        chat: { useDefault: true },
        vision: { useDefault: true },
        embedding: { useDefault: true },
      }),
    ).toEqual({ chat, vision, embedding });
    expect(f.reload().resolveEndpoint({ useDefault: true }, 'embedding').model).toBe('embedding');
    expect(() => f.service.setDefaultEmbeddingModel(chat)).toThrow('向量');
    expect(f.reload().getDefaultEmbeddingModelStatus().ref).toEqual(embedding);
    f.service.deleteModel(embedding);
    expect(f.reload().getDefaultEmbeddingModelStatus()).toMatchObject({
      ref: null,
      available: false,
    });
    expect(f.service.setDefaultEmbeddingModel(null)).toEqual({
      ref: null,
      available: false,
      error: null,
    });
    expect(f.reload().getDefaultEmbeddingModelStatus().ref).toBeNull();
    expect(f.reload().getDefaultModel()).toEqual(chat);
  });

  it('默认生图模型支持保存、解析、能力校验与删模型清空', () => {
    const f = fixture();
    save(
      f.service,
      {
        id: 'synthetic',
        name: '合成服务',
        vendor: 'custom',
        baseUrl: 'https://synthetic.invalid/v1',
        apiKey: 'synthetic-key',
      },
      [
        { id: 'chat', capabilities: ['chat'] },
        { id: 'draw', capabilities: ['image'] },
      ],
    );
    const chat = { providerId: 'synthetic', model: 'chat' };
    const image = { providerId: 'synthetic', model: 'draw' };
    expect(() => f.service.resolveEndpoint({ useDefault: true }, 'image')).toThrow(
      '未设置默认生图模型',
    );
    expect(() => f.service.setDefaultImageModel(chat)).toThrow('生图');
    expect(f.service.setDefaultImageModel(image)).toEqual({
      ref: image,
      available: true,
      error: null,
    });
    expect(f.reload().getDefaultImageModelStatus()).toEqual({
      ref: image,
      available: true,
      error: null,
    });
    expect(f.reload().resolveEndpoint({ useDefault: true }, 'image')).toMatchObject({
      model: 'draw',
      kind: 'image',
    });
    f.service.deleteModel(image);
    expect(f.reload().getDefaultImageModelStatus()).toMatchObject({
      ref: null,
      available: false,
    });
  });

  it('显式默认按调用时的全局选择解析，旧显式模型不跟随修改', () => {
    const f = fixture();
    save(
      f.service,
      {
        id: 'synthetic',
        name: '合成服务',
        vendor: 'custom',
        baseUrl: 'https://synthetic.invalid/v1',
        apiKey: 'synthetic-key',
      },
      [
        { id: 'first', capabilities: ['chat', 'vision', 'embedding'] },
        { id: 'second', capabilities: ['chat'] },
      ],
    );
    const first = { providerId: 'synthetic', model: 'first' };
    f.service.setDefaultModel(first);
    f.service.setDefaultVisionModel(first);
    f.service.setDefaultEmbeddingModel(first);
    expect(f.service.resolveEndpoint({ useDefault: true }, 'embedding').model).toBe('first');
    expect(f.service.resolveEndpoint({ useDefault: true }, 'vision').model).toBe('first');
    const exportSnapshot = f.service.resolveModels({
      chat: { useDefault: true },
      embedding: first,
      vision: { useDefault: true },
    });
    expect(exportSnapshot).toEqual({ chat: first, embedding: first, vision: first });
    f.service.setDefaultModel({ providerId: 'synthetic', model: 'second' });
    expect(exportSnapshot.chat).toEqual(first);
    expect(f.service.resolveEndpoint({ useDefault: true }).model).toBe('second');
    expect(f.service.resolveModelRef({ useDefault: true })).toEqual({
      providerId: 'synthetic',
      model: 'second',
    });
    expect(f.service.resolveEndpoint(first).model).toBe('first');
    expect(f.service.resolveEndpoint({ useDefault: true }, 'embedding').model).toBe('first');
    expect(f.service.resolveEndpoint({ useDefault: true }, 'vision').model).toBe('first');
    f.service.setDefaultModel(null);
    expect(() => f.service.resolveEndpoint({ useDefault: true })).toThrow('未设置默认聊天模型');
    expect(f.service.resolveEndpoint(first).model).toBe('first');
  });
  it('默认聊天模型显式保存，跨重启和 provider 编辑保留；清空不自动选择其他模型', () => {
    const f = fixture();
    expect(f.service.getDefaultModelStatus()).toEqual({ ref: null, available: false, error: null });
    const provider = {
      id: 'default-provider',
      name: '合成服务',
      vendor: 'custom',
      baseUrl: 'https://synthetic.invalid/v1',
      apiKey: 'synthetic-key',
    };
    save(f.service, provider, [{ id: 'chat-model', capabilities: ['chat'] }]);
    expect(f.service.getDefaultModelStatus().ref).toBeNull();
    const ref = { providerId: provider.id, model: 'chat-model' };
    expect(f.service.setDefaultModel(ref)).toEqual({ ref, available: true, error: null });
    const reopened = f.reload();
    expect(reopened.resolveDefaultEndpoint()).toMatchObject({
      model: ref.model,
      baseUrl: provider.baseUrl,
    });
    reopened.saveProvider({ ...provider, name: '改名', apiKey: 'synthetic-new-key' });
    expect(f.reload().getDefaultModelStatus()).toEqual({ ref, available: true, error: null });
    expect(f.reload().resolveDefaultEndpoint().apiKey).toBe('synthetic-new-key');
    f.service.setDefaultModel(null);
    expect(f.reload().getDefaultModelStatus()).toEqual({
      ref: null,
      available: false,
      error: null,
    });
    expect(() => f.reload().resolveDefaultEndpoint()).toThrow('未设置默认聊天模型');
  });

  it('拒绝无效默认选择；已选模型被删除时保留引用并明确不可用，不扩大为其他端点', () => {
    const f = fixture();
    const provider = {
      id: 'synthetic',
      name: '合成服务',
      vendor: 'custom',
      baseUrl: 'https://synthetic.invalid/v1',
      apiKey: 'synthetic-key',
    };
    save(f.service, provider, [
      { id: 'chat', capabilities: ['chat'] },
      { id: 'embedding', capabilities: ['embedding'] },
    ]);
    for (const ref of [
      { providerId: 'missing', model: 'chat' },
      { providerId: 'synthetic', model: 'missing' },
      { providerId: 'synthetic', model: 'embedding' },
    ]) {
      expect(() => f.service.setDefaultModel(ref)).toThrow();
      expect(f.reload().getDefaultModelStatus().ref).toBeNull();
    }
    const ref = { providerId: 'synthetic', model: 'chat' };
    f.service.setDefaultModel(ref);
    f.service.deleteModel(ref);
    expect(f.reload().getDefaultModelStatus()).toMatchObject({ ref: null, available: false });
    expect(f.reload().getDefaultModelStatus().ref).toBeNull();
    f.service.saveModel({ providerId: 'synthetic', id: 'chat', capabilities: ['chat'] });
    f.service.setDefaultModel(ref);
    f.service.deleteProvider(provider.id);
    expect(f.reload().getDefaultModelStatus()).toMatchObject({ ref: null, available: false });
    expect(f.reload().getProvider(provider.id)).toBeNull();
    expect(f.reload().getModel('synthetic', 'chat')).toBeNull();
    expect(f.reload().getModel('synthetic', 'embedding')).toBeNull();
    expect(f.service.setDefaultModel(null).ref).toBeNull();
  });
  it('同名、同厂商、同模型的不同端点和密钥重启后仍按 providerId 分别解析', () => {
    const f = fixture();
    const base = { name: 'Synthetic Provider', vendor: 'openai-compatible' };
    const model = { id: 'shared-model', capabilities: ['chat' as const] };
    save(
      f.service,
      {
        ...base,
        id: 'legacy-provider',
        baseUrl: 'https://one.example.invalid/v1',
        apiKey: 'synthetic-first',
      },
      [model],
    );
    save(
      f.service,
      {
        ...base,
        id: 'new-provider',
        baseUrl: 'https://two.example.invalid/v1',
        apiKey: 'synthetic-second',
      },
      [model],
    );
    const reopened = f.reload();
    expect(reopened.listProviders()).toHaveLength(2);
    expect(
      reopened.resolveEndpoint({ providerId: 'legacy-provider', model: 'shared-model' }),
    ).toMatchObject({
      baseUrl: 'https://one.example.invalid/v1',
      apiKey: 'synthetic-first',
      model: 'shared-model',
    });
    expect(
      reopened.resolveEndpoint({ providerId: 'new-provider', model: 'shared-model' }),
    ).toMatchObject({ baseUrl: 'https://two.example.invalid/v1', apiKey: 'synthetic-second' });
    reopened.saveProvider({
      ...base,
      id: 'legacy-provider',
      name: '改名仍保留引用',
      baseUrl: 'https://one.example.invalid/v2',
      apiKey: 'synthetic-updated-first',
    });
    const edited = f.reload();
    expect(edited.listProviders()).toHaveLength(2);
    expect(
      edited.resolveEndpoint({ providerId: 'legacy-provider', model: 'shared-model' }).apiKey,
    ).toBe('synthetic-updated-first');
    expect(
      edited.resolveEndpoint({ providerId: 'new-provider', model: 'shared-model' }).apiKey,
    ).toBe('synthetic-second');
    expect(edited.deleteProvider('new-provider')).toBe(true);
    expect(f.reload().getProvider('legacy-provider')?.name).toBe('改名仍保留引用');
    expect(f.reload().getProvider('new-provider')).toBeNull();
    expect(f.reload().getModel('new-provider', 'shared-model')).toBeNull();
    expect(f.reload().getModel('legacy-provider', 'shared-model')).not.toBeNull();
  });

  it('同地址不同密钥及语音提供方都可并存，不把模型列表补回或并入其他配置', () => {
    const f = fixture();
    const base = {
      name: '同地址',
      vendor: 'openai-compatible',
      baseUrl: 'https://one.example.invalid/v1',
    };
    save(f.service, { ...base, id: 'a', apiKey: 'synthetic-a' }, [
      { id: 'model-a', capabilities: ['chat'] },
    ]);
    save(f.service, { ...base, id: 'b', apiKey: 'synthetic-b' }, [
      { id: 'model-b', capabilities: ['embedding'] },
    ]);
    f.config.setSettings({
      voiceTranscribe: {
        ttsProviders: ['voice-a', 'voice-b'].map((id) => ({
          id,
          name: '同名语音',
          vendor: 'cosyvoice',
          baseUrl: 'https://voice.example.invalid/v1',
          apiKey: `synthetic-${id}`,
          createdAt: 1,
          updatedAt: 1,
        })),
      },
    });
    const reopened = f.reload();
    expect(reopened.listModels('a').map((model) => model.id)).toEqual(['model-a']);
    expect(reopened.listModels('b').map((model) => model.id)).toEqual(['model-b']);
    expect(reopened.getTtsProvider('voice-a')?.apiKey).toBe('synthetic-voice-a');
    expect(reopened.getTtsProvider('voice-b')?.apiKey).toBe('synthetic-voice-b');
  });
  it('旧版 provider 内嵌模型在读取时迁移为独立 models，迁移幂等且引用保留', () => {
    const f = fixture();
    f.config.write({
      settings: {
        agentLab: {
          providers: [
            {
              id: 'legacy',
              name: '旧版',
              vendor: 'openai-compatible',
              baseUrl: 'https://legacy.invalid/v1',
              apiKey: 'k',
              models: [
                {
                  id: 'm',
                  capabilities: ['chat'],
                  reasoningEfforts: ['low', 'high'],
                },
              ],
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          defaultModel: { providerId: 'legacy', model: 'm' },
          defaultVisionModel: null,
          defaultEmbeddingModel: null,
          defaultVisionReasoningEffort: 'off',
          defaultContextWindowTokens: 128_000,
          defaultMaxOutputTokens: 32_000,
        } as never,
      },
    });
    const service = f.reload();
    expect(service.listProviders()[0]).not.toHaveProperty('models');
    expect(service.listModels()).toEqual([
      expect.objectContaining({
        providerId: 'legacy',
        id: 'm',
        capabilities: ['chat'],
        thinking: { mode: 'reasoning_effort', levels: ['low', 'high'] },
      }),
    ]);
    expect(service.getDefaultModel()).toEqual({ providerId: 'legacy', model: 'm' });
    // 再次读取不会重复生成模型
    const again = f.reload();
    expect(again.listModels()).toHaveLength(1);
    expect(again.resolveEndpoint({ providerId: 'legacy', model: 'm' }).thinking).toEqual({
      mode: 'reasoning_effort',
      levels: ['low', 'high'],
    });
  });

  it('旧版独立 imageProviders 在读取时并回 providers/models 并映射 groupEvents.imageProviderId', () => {
    const f = fixture();
    f.config.write({
      settings: {
        agentLab: {
          providers: [
            {
              id: 'sf',
              name: 'SiliconFlow',
              vendor: 'siliconflow',
              baseUrl: 'https://api.siliconflow.cn/v1',
              apiKey: 'k-shared',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          models: [
            {
              id: 'chat-m',
              providerId: 'sf',
              capabilities: ['chat'],
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          defaultModel: null,
          defaultVisionModel: null,
          defaultEmbeddingModel: null,
          defaultVisionReasoningEffort: 'off',
          defaultContextWindowTokens: 128_000,
          defaultMaxOutputTokens: 32_000,
        },
        imageProviders: [
          {
            id: 'img-same',
            name: 'Kolors',
            vendor: 'siliconflow',
            baseUrl: 'https://api.siliconflow.cn/v1/images/generations',
            apiKey: 'k-shared',
            model: 'Kwai-Kolors/Kolors',
            createdAt: 2,
            updatedAt: 2,
          },
          {
            id: 'img-other',
            name: 'CustomImg',
            vendor: 'openai-compatible',
            baseUrl: 'https://img.example.invalid/v1',
            apiKey: 'k-img',
            model: 'draw-1',
            createdAt: 3,
            updatedAt: 3,
          },
        ],
        sharedPreferences: {
          groupEvents: {
            imageProviderId: 'img-same',
            comicStyle: 'classic',
          },
        },
      } as never,
    });
    const service = f.service;
    expect(
      service
        .listProviders()
        .map((item) => item.id)
        .sort(),
    ).toEqual(['img-other', 'sf']);
    const rawSettings = f.config.read().settings as Record<string, unknown>;
    expect(Object.hasOwn(rawSettings, 'imageProviders')).toBe(false);
    const kolors = service.getModel('sf', 'Kwai-Kolors/Kolors');
    expect(kolors?.capabilities).toEqual(['image']);
    const draw = service.getModel('img-other', 'draw-1');
    expect(draw?.capabilities).toEqual(['image']);
    expect(f.config.getSharedPreference('groupEvents')).toEqual({
      comicStyle: 'classic',
      imageProviderRef: { providerId: 'sf', model: 'Kwai-Kolors/Kolors' },
    });
    // 再次读取保持幂等
    expect(f.reload().listProviders()).toHaveLength(2);
    const imageEndpoint = service.resolveEndpoint(
      { providerId: 'sf', model: 'Kwai-Kolors/Kolors' },
      'image',
    );
    expect(imageEndpoint.kind).toBe('image');
    expect(imageEndpoint.baseUrl).toBe('https://api.siliconflow.cn/v1');
    expect(imageEndpoint.requestProperties?.contextWindowTokens).toBeUndefined();
    expect(imageEndpoint.requestProperties?.maxOutputTokens).toBeUndefined();
  });

  it('resolveVisionEndpoint 保留显式 off 档位，避免下游回退成 lowest', () => {
    const f = fixture();
    const service = f.reload();
    service.saveProvider({
      id: 'v1',
      name: 'Vision',
      vendor: 'openai-compatible',
      baseUrl: 'https://vision.invalid/v1',
      apiKey: 'k',
    });
    service.saveModel({
      providerId: 'v1',
      id: 'vl',
      capabilities: ['chat', 'vision'],
      thinking: { mode: 'reasoning_effort', levels: ['off', 'low', 'high'] },
    });
    service.setDefaultVisionModel({ providerId: 'v1', model: 'vl' });
    service.setDefaultVisionReasoningEffort('off');
    expect(service.resolveVisionEndpoint()?.reasoningEffort).toBe('off');
  });
});
