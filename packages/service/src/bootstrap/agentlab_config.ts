import {
  AGENTLAB_PROVIDER_CATALOG,
  fetchProviderModels,
  imageGenerationBaseUrl,
  normalizeModelConfig,
  normalizeProviderConfig,
  requestImageGeneration,
  resolveEndpoint,
  testChatEndpoint,
  detectModelCapabilities,
  detectModelReasoning,
  probeThinkingFormat,
  validateModelConfig,
  validateProviderConfig,
  isDefaultModelSelection,
  modelEndpointIdentity,
  type AgentLabEndpoint,
  type AgentLabModelConfig,
  type AgentLabModelRef,
  type AgentLabModelSelection,
  type AgentLabModels,
  type AgentLabModelCapability,
  type AgentLabProviderCatalogEntry,
  type AgentLabProviderConfig,
  type AgentLabProviderModel,
  type ModelRequestProperties,
  type TtsProviderConfig,
} from '@weq/agentlab';
import type { UserConfigService } from './user_config';

const DEFAULT_MODEL_FIELDS = {
  chat: 'defaultModel',
  vision: 'defaultVisionModel',
  embedding: 'defaultEmbeddingModel',
  image: 'defaultImageModel',
} as const;
const DEFAULT_MODEL_LABELS = {
  chat: '默认聊天模型',
  vision: '默认视觉模型',
  embedding: '默认向量模型',
  image: '默认生图模型',
} as const;

export class AgentLabConfigService {
  constructor(
    private readonly userConfig: UserConfigService,
    private readonly onUsage?: AgentLabEndpoint['onUsage'],
  ) {}

  /**
   * 已保存的 provider 原样返回，不做任何补全。
   * 曾经这里会用厂商模板自动补全缺失的推荐模型，导致用户在设置页删掉的模型
   * 一保存就被「复活」，怎么改都保存不上；需要模板推荐时由设置页的
   * 「导入模板推荐」按钮显式导入（不覆盖、不复活用户已删的内容）。
   */
  listProviders(): AgentLabProviderConfig[] {
    return this.userConfig.getSettings().agentLab.providers;
  }

  getProvider(providerId: string): AgentLabProviderConfig | null {
    return this.listProviders().find((item) => item.id === providerId) ?? null;
  }

  /** 独立保存的模型配置；可按供应商过滤。 */
  listModels(providerId?: string): AgentLabModelConfig[] {
    const models = this.userConfig.getSettings().agentLab.models;
    return providerId ? models.filter((item) => item.providerId === providerId) : models;
  }

  getModel(providerId: string, modelId: string): AgentLabModelConfig | null {
    return (
      this.listModels().find((item) => item.providerId === providerId && item.id === modelId) ??
      null
    );
  }

  getDefaultModel(capability: AgentLabModelCapability = 'chat'): AgentLabModelRef | null {
    return this.userConfig.getSettings().agentLab[DEFAULT_MODEL_FIELDS[capability]];
  }

  getModelTokenDefaults() {
    const config = this.userConfig.getSettings().agentLab;
    return {
      contextWindowTokens: config.defaultContextWindowTokens,
      maxOutputTokens: config.defaultMaxOutputTokens ?? undefined,
    };
  }

  getDefaultVisionModelStatus() {
    return this.getDefaultModelStatus('vision');
  }

  resolveVisionEndpoint(): AgentLabEndpoint | null {
    const ref = this.getDefaultModel('vision');
    if (!ref) return null;
    const endpoint = this.resolveDefaultEndpoint(ref, 'vision');
    const effort = this.userConfig.getSettings().agentLab.defaultVisionReasoningEffort;
    return effort ? { ...endpoint, reasoningEffort: effort } : endpoint;
  }

  getDefaultVisionReasoningEffort(): string {
    return this.userConfig.getSettings().agentLab.defaultVisionReasoningEffort;
  }

  setDefaultVisionReasoningEffort(effort: string): string {
    const trimmed = effort.trim();
    const next = trimmed && trimmed.length <= 64 ? trimmed : 'prefer_off';
    this.userConfig.setSettings({ agentLab: { defaultVisionReasoningEffort: next } });
    return this.getDefaultVisionReasoningEffort();
  }

  setDefaultVisionModel(ref: AgentLabModelRef | null) {
    return this.setDefaultModel(ref, 'vision');
  }

  getDefaultEmbeddingModelStatus() {
    return this.getDefaultModelStatus('embedding');
  }

  setDefaultEmbeddingModel(ref: AgentLabModelRef | null) {
    return this.setDefaultModel(ref, 'embedding');
  }

  getDefaultImageModelStatus() {
    return this.getDefaultModelStatus('image');
  }

  setDefaultImageModel(ref: AgentLabModelRef | null) {
    return this.setDefaultModel(ref, 'image');
  }

  getDefaultModelStatus(capability: AgentLabModelCapability = 'chat') {
    const ref = this.getDefaultModel(capability);
    if (!ref) return { ref: null, available: false, error: null };
    try {
      this.resolveDefaultEndpoint(ref, capability);
      return { ref, available: true, error: null };
    } catch (error) {
      return {
        ref,
        available: false,
        error: error instanceof Error ? error.message : `${DEFAULT_MODEL_LABELS[capability]}不可用`,
      };
    }
  }

  setDefaultModel(ref: AgentLabModelRef | null, capability: AgentLabModelCapability = 'chat') {
    const next = ref ? { providerId: ref.providerId.trim(), model: ref.model.trim() } : null;
    if (next && (next.providerId.includes('\0') || next.model.includes('\0')))
      throw new Error(`${DEFAULT_MODEL_LABELS[capability]}引用无效`);
    if (next) this.resolveDefaultEndpoint(next, capability);
    this.userConfig.setSettings({ agentLab: { [DEFAULT_MODEL_FIELDS[capability]]: next } });
    return this.getDefaultModelStatus(capability);
  }

  resolveDefaultEndpoint(
    ref: AgentLabModelRef | null | undefined = undefined,
    capability: AgentLabModelCapability = 'chat',
  ): AgentLabEndpoint {
    if (ref === undefined) ref = this.getDefaultModel(capability);
    const label = DEFAULT_MODEL_LABELS[capability];
    if (!ref) throw new Error(`未设置${label}`);
    const provider = this.getProvider(ref.providerId);
    if (!provider) throw new Error(`${label}的服务商不可用：${ref.providerId}`);
    const model = this.findProviderModel(provider.id, ref.model, capability);
    if (!model) throw new Error(`${label}不存在或不支持对应能力：${ref.model}`);
    validateProviderConfig(provider);
    return this.resolveEndpoint(ref, capability);
  }

  /** 在独立模型集合里按供应商查找模型，可选校验能力。 */
  private findProviderModel(
    providerId: string,
    modelId: string,
    capability?: AgentLabModelCapability,
  ): AgentLabModelConfig | null {
    const model = this.getModel(providerId, modelId);
    if (!model) return null;
    if (capability && model.capabilities?.includes(capability) === false) return null;
    return model;
  }

  /** 按 id 取 TTS provider 配置（供导出 bot 打包语音配置）。 */
  getTtsProvider(providerId: string): TtsProviderConfig | null {
    return (
      this.userConfig.getSettings().voiceTranscribe.ttsProviders.find((p) => p.id === providerId) ??
      null
    );
  }

  /** 把 agent 里的「某任务用哪个 provider 的哪个 model」解析成可调用端点。 */
  resolveModelRef(
    ref: AgentLabModelSelection,
    capability: AgentLabModelCapability = 'chat',
  ): AgentLabModelRef {
    if (!isDefaultModelSelection(ref)) {
      this.resolveEndpoint(ref, capability);
      return { ...ref };
    }
    const current = this.getDefaultModel(capability);
    this.resolveDefaultEndpoint(current, capability);
    if (!current) throw new Error(`未设置${DEFAULT_MODEL_LABELS[capability]}`);
    return { ...current };
  }

  resolveModels(models: AgentLabModels) {
    return {
      chat: this.resolveModelRef(models.chat),
      ...(models.vision ? { vision: this.resolveModelRef(models.vision, 'vision') } : {}),
      ...(models.embedding
        ? { embedding: this.resolveModelRef(models.embedding, 'embedding') }
        : {}),
      ...(models.voiceClone ? { voiceClone: this.resolveModelRef(models.voiceClone) } : {}),
    };
  }

  resolveEndpoint(
    ref: AgentLabModelSelection,
    capability: AgentLabModelCapability = 'chat',
  ): AgentLabEndpoint {
    if (isDefaultModelSelection(ref)) return this.resolveDefaultEndpoint(undefined, capability);
    const provider = this.getProvider(ref.providerId);
    if (!provider) throw new Error(`找不到 AgentLab provider: ${ref.providerId}`);
    if (!ref.model?.trim()) throw new Error('未选择模型');
    const model = this.getModel(ref.providerId, ref.model);
    if (!model) throw new Error(`已保存的模型不再可用：${ref.model}`);
    if (model.capabilities?.includes(capability) === false)
      throw new Error(
        `已保存的模型不支持${DEFAULT_MODEL_LABELS[capability].slice(2)}用途：${ref.model}`,
      );
    const resolved = resolveEndpoint(
      provider,
      model,
      capability === 'embedding' || capability === 'image'
        ? undefined
        : this.getModelTokenDefaults(),
    );
    return {
      ...resolved,
      ...(capability === 'image'
        ? { baseUrl: imageGenerationBaseUrl(resolved.baseUrl), kind: 'image' as const }
        : {}),
      providerId: provider.id,
      providerName: provider.name,
      modelIdentity: modelEndpointIdentity(ref, provider.baseUrl),
    };
  }

  listCatalog(): AgentLabProviderCatalogEntry[] {
    return AGENTLAB_PROVIDER_CATALOG;
  }

  /**
   * 按填入的 base_url (+ api_key) 拉取厂商可用模型列表（参考 MaiBot 的 /models 代理）。
   * 不要求先保存 provider：直接拿表单里的值请求，方便「边填边拉」。
   */
  async fetchModels(input: {
    baseUrl: string;
    apiKey?: string;
    vendor?: string;
    modelIds?: string[];
  }): Promise<AgentLabProviderModel[]> {
    const baseUrl = input.baseUrl.trim();
    if (!baseUrl) throw new Error('请先填写 Base URL。');
    return fetchProviderModels({ ...input, baseUrl });
  }

  /**
   * 设置页「测试连通性」：直接用表单里的服务地址、认证、模型和用途探活，
   * 不要求先保存。返回 { ok, error?, reply? }，错误里带 HTTP 状态码与响应体（模型/key 一目了然）。
   */
  async testEndpoint(input: {
    baseUrl: string;
    apiKey: string;
    model: string;
    providerId?: string;
    providerName?: string;
    capability?: AgentLabModelCapability;
    requestProperties?: ModelRequestProperties;
  }): Promise<{
    ok: boolean;
    error?: string;
    reply?: string;
  }> {
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
    if (!baseUrl) return { ok: false, error: '请先填写 Base URL。' };
    if (!input.model.trim()) return { ok: false, error: '请先填写模型 ID。' };
    const endpoint: AgentLabEndpoint = {
      baseUrl,
      apiKey: input.apiKey.trim(),
      model: input.model.trim(),
      providerId: input.providerId,
      providerName: input.providerName,
      feature: 'connection-test',
      requestProperties: input.requestProperties,
      timeoutMs: 30_000,
      onUsage: this.onUsage,
    };
    if (!input.capability || input.capability === 'chat') return testChatEndpoint(endpoint);
    if (input.capability === 'image') {
      try {
        await requestImageGeneration(
          {
            ...endpoint,
            baseUrl: imageGenerationBaseUrl(endpoint.baseUrl),
            kind: 'image',
            timeoutMs: 60_000,
          },
          {
            prompt: '生成一张简单的测试图片：白色背景，中间一个蓝色圆形。不要包含文字。',
            size: '1024x1024',
          },
        );
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    const [result] = await detectModelCapabilities(endpoint, [input.capability]);
    return result?.status === 'supported'
      ? { ok: true }
      : { ok: false, error: result?.detail ?? '未确认模型可用' };
  }

  async detectCapabilities(input: {
    baseUrl: string;
    apiKey: string;
    model: string;
    providerId?: string;
    providerName?: string;
    capabilities?: AgentLabModelCapability[];
    reasoning?: boolean;
    requestProperties?: ModelRequestProperties;
  }) {
    const baseUrl = input.baseUrl
      .trim()
      .replace(/\/+$/, '')
      .replace(/\/chat\/completions$/, '');
    if (!/^https?:\/\//i.test(baseUrl)) throw new Error('请填写有效的 Base URL。');
    if (!input.model.trim()) throw new Error('请先填写模型 ID。');
    const endpoint: AgentLabEndpoint = {
      baseUrl,
      apiKey: input.apiKey.trim(),
      model: input.model.trim(),
      providerId: input.providerId,
      providerName: input.providerName,
      onUsage: this.onUsage,
      feature: 'capability-test',
      requestProperties: input.requestProperties,
      timeoutMs: 30_000,
    };
    const capabilities = await detectModelCapabilities(endpoint, input.capabilities);
    let reasoning: Awaited<ReturnType<typeof detectModelReasoning>> | undefined;
    let thinkingProbe: Awaited<ReturnType<typeof probeThinkingFormat>> | undefined;
    if (input.reasoning) {
      reasoning = await detectModelReasoning(endpoint);
      if (!reasoning.thinking) thinkingProbe = await probeThinkingFormat(endpoint);
    }
    return { capabilities, reasoning, thinkingProbe };
  }

  saveProvider(
    input: Omit<AgentLabProviderConfig, 'createdAt' | 'updatedAt' | 'timeoutMs'> & {
      timeoutMs?: number | null;
    },
  ): AgentLabProviderConfig {
    const current = this.listProviders();
    const prev = current.find((item) => item.id === input.id);
    const next = normalizeProviderConfig({
      ...input,
      timeoutMs: input.timeoutMs === undefined ? prev?.timeoutMs : (input.timeoutMs ?? undefined),
      createdAt: prev?.createdAt,
    });
    validateProviderConfig(next);
    this.userConfig.setSettings({
      agentLab: {
        providers: [...current.filter((item) => item.id !== next.id), next].sort(
          (a, b) => b.updatedAt - a.updatedAt,
        ),
      },
    });
    return next;
  }

  /** 删除供应商时级联删除其模型，并清理指向这些模型的默认引用。 */
  deleteProvider(providerId: string): boolean {
    const current = this.listProviders();
    const next = current.filter((item) => item.id !== providerId);
    if (next.length === current.length) return false;
    const models = this.listModels().filter((item) => item.providerId !== providerId);
    const settings = this.userConfig.getSettings().agentLab;
    const patch: Partial<typeof settings> = { providers: next, models };
    for (const field of Object.values(DEFAULT_MODEL_FIELDS)) {
      const ref = settings[field];
      if (ref?.providerId === providerId) patch[field] = null;
    }
    this.userConfig.setSettings({ agentLab: patch });
    return true;
  }

  saveModel(
    input: Omit<AgentLabModelConfig, 'createdAt' | 'updatedAt'> &
      Partial<Pick<AgentLabModelConfig, 'createdAt' | 'updatedAt'>>,
  ): AgentLabModelConfig {
    if (!this.getProvider(input.providerId.trim()))
      throw new Error('模型引用的供应商不存在，请先配置供应商');
    const current = this.listModels();
    const prev = current.find(
      (item) => item.providerId === input.providerId.trim() && item.id === input.id.trim(),
    );
    const next = normalizeModelConfig({
      ...input,
      createdAt: prev?.createdAt ?? input.createdAt,
    });
    validateModelConfig(next);
    this.userConfig.setSettings({
      agentLab: {
        models: [
          ...current.filter(
            (item) => !(item.providerId === next.providerId && item.id === next.id),
          ),
          next,
        ].sort((a, b) => b.updatedAt - a.updatedAt),
      },
    });
    return next;
  }

  deleteModel(ref: AgentLabModelRef): boolean {
    const current = this.listModels();
    const next = current.filter(
      (item) => !(item.providerId === ref.providerId && item.id === ref.model),
    );
    if (next.length === current.length) return false;
    const settings = this.userConfig.getSettings().agentLab;
    const patch: Partial<typeof settings> = { models: next };
    for (const field of Object.values(DEFAULT_MODEL_FIELDS)) {
      const currentRef = settings[field];
      if (currentRef?.providerId === ref.providerId && currentRef.model === ref.model)
        patch[field] = null;
    }
    this.userConfig.setSettings({ agentLab: patch });
    return true;
  }
}
