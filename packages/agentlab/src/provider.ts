import type {
  AgentLabEndpoint,
  AgentLabModelCapability,
  AgentLabModelConfig,
  AgentLabProviderConfig,
  AgentLabProviderModel,
  AgentLabThinkingConfig,
  ModelRequestProperties,
} from './types';
import { readModelRequestProperties } from './model_metadata';
import { normalizeThinkingConfig } from './thinking';
import { imageGenerationBaseUrl, normalizeImageProviders } from './image_generation';

function trimSlash(value: string): string {
  return value
    .replace(/\/+$/g, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/+$/g, '');
}

export function normalizeModelCapabilities(input: unknown): AgentLabModelCapability[] {
  const caps = Array.isArray(input) ? input : [];
  return (['chat', 'embedding', 'vision', 'image'] as AgentLabModelCapability[]).filter((c) =>
    caps.includes(c),
  );
}

export function normalizeThinking(thinking: unknown): AgentLabThinkingConfig | undefined {
  return normalizeThinkingConfig(thinking);
}

export function normalizeModelConfig(
  input: Omit<AgentLabModelConfig, 'createdAt' | 'updatedAt'> &
    Partial<Pick<AgentLabModelConfig, 'createdAt' | 'updatedAt'>>,
): AgentLabModelConfig {
  const now = Date.now();
  const caps = Array.isArray(input.capabilities) ? input.capabilities : [];
  const thinking = normalizeThinking(input.thinking);
  return {
    id: input.id.trim(),
    providerId: input.providerId.trim(),
    label: input.label?.trim() || undefined,
    ...(input.metadata ? { metadata: input.metadata } : {}),
    ...(input.overrides ? { overrides: input.overrides } : {}),
    capabilities: (['chat', 'embedding', 'vision', 'image'] as AgentLabModelCapability[]).filter(
      (c) => caps.includes(c),
    ),
    ...(thinking ? { thinking } : {}),
    createdAt: input.createdAt ?? now,
    updatedAt: input.updatedAt ?? now,
  };
}

export function validateModelConfig(input: AgentLabModelConfig): void {
  if (!input.id.trim()) throw new Error('模型 id 不能为空');
  if (!input.providerId.trim()) throw new Error('模型必须引用一个供应商');
  if (input.thinking && !input.thinking.levels.length) throw new Error('思考档位不能为空');
  for (const level of input.thinking?.levels ?? []) {
    if (!level.trim() || level.length > 64) throw new Error('思考档位必须是 1–64 个字符');
  }
}

export function normalizeProviderConfig(
  input: Omit<AgentLabProviderConfig, 'createdAt' | 'updatedAt'> &
    Partial<Pick<AgentLabProviderConfig, 'createdAt' | 'updatedAt'>>,
): AgentLabProviderConfig {
  const now = Date.now();
  return {
    id: input.id.trim(),
    name: input.name.trim(),
    vendor: (input.vendor || 'openai-compatible').trim(),
    baseUrl: trimSlash(input.baseUrl.trim()),
    apiKey: input.apiKey.trim(),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    createdAt: input.createdAt ?? now,
    updatedAt: input.updatedAt ?? now,
  };
}

export function validateProviderConfig(input: AgentLabProviderConfig): void {
  if (
    input.timeoutMs !== undefined &&
    (!Number.isSafeInteger(input.timeoutMs) ||
      input.timeoutMs <= 0 ||
      input.timeoutMs > 2_147_483_647)
  )
    throw new Error('模型请求期限必须是 1–2147483647 毫秒的整数');
  if (!input.id.trim()) throw new Error('Provider id 不能为空');
  if (!input.name.trim()) throw new Error('Provider 名称不能为空');
  if (!/^https?:\/\//i.test(input.baseUrl)) throw new Error('base_url 必须是 http/https 地址');
}

/** 模型里能干某件活（chat/embedding/vision）的条目。 */
export function modelsWithCapability(
  models: AgentLabModelConfig[],
  capability: AgentLabModelCapability,
): AgentLabModelConfig[] {
  return models.filter((m) => m.capabilities.includes(capability));
}

/** 把 (provider, modelConfig) 解析成可直接调用的端点。 */
export function resolveEndpoint(
  provider: AgentLabProviderConfig,
  modelConfig: Pick<
    AgentLabModelConfig,
    'id' | 'capabilities' | 'thinking' | 'metadata' | 'overrides'
  >,
  defaults?: Pick<ModelRequestProperties, 'contextWindowTokens' | 'maxOutputTokens'>,
): AgentLabEndpoint {
  const model = modelConfig;
  const request = { ...readModelRequestProperties(model.metadata), ...model.overrides?.request };
  if (request.contextWindowTokens === undefined && defaults?.contextWindowTokens !== undefined)
    request.contextWindowTokens = defaults.contextWindowTokens;
  if (request.maxOutputTokens === undefined && defaults?.maxOutputTokens !== undefined)
    request.maxOutputTokens = defaults.maxOutputTokens;
  return {
    baseUrl: provider.baseUrl,
    providerVendor: provider.vendor,
    apiKey: provider.apiKey,
    model: model.id,
    ...(model.thinking ? { thinking: model.thinking } : {}),
    ...(Object.keys(request).length ? { requestProperties: request } : {}),
    ...(provider.timeoutMs === undefined ? {} : { timeoutMs: provider.timeoutMs }),
  };
}

/** 旧版内嵌在 provider 里的模型（仅用于迁移与兼容读取）。 */
export type LegacyProviderModel = AgentLabProviderModel & { reasoningEfforts?: string[] };

/** 把旧版 provider 内嵌模型转成独立模型配置；旧 reasoningEfforts 映射为 reasoning_effort 模式。 */
export function migrateLegacyModel(
  providerId: string,
  legacy: LegacyProviderModel,
  now = Date.now(),
): AgentLabModelConfig {
  const levels = Array.isArray(legacy.reasoningEfforts)
    ? [
        ...new Set(
          legacy.reasoningEfforts
            .filter((value): value is string => typeof value === 'string')
            .map((value) => value.trim())
            .filter(Boolean),
        ),
      ]
    : [];
  const thinking =
    levels.length > 0 ? normalizeThinkingConfig({ mode: 'reasoning_effort', levels }) : undefined;
  return {
    id: legacy.id.trim(),
    providerId,
    label: legacy.label?.trim() || undefined,
    capabilities: normalizeModelCapabilities(legacy.capabilities),
    ...(legacy.metadata ? { metadata: legacy.metadata } : {}),
    ...(legacy.overrides ? { overrides: legacy.overrides } : {}),
    ...(thinking ? { thinking } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 把旧版 agentLab 配置（provider 内嵌 models）迁移为 providers + models 两个独立集合。
 * 幂等：已存在的 models 集合优先保留，新拆出的模型按 (providerId, id) 去重合并。
 */
export function migrateLegacyAgentLab(input: {
  providers?: unknown;
  models?: unknown;
  now?: number;
}): { providers: AgentLabProviderConfig[]; models: AgentLabModelConfig[] } {
  const now = input.now ?? Date.now();
  const rawProviders = Array.isArray(input.providers) ? input.providers : [];
  const providers: AgentLabProviderConfig[] = [];
  const models: AgentLabModelConfig[] = [];
  const seen = new Set<string>();
  const addModel = (model: AgentLabModelConfig) => {
    const key = JSON.stringify([model.providerId, model.id]);
    if (seen.has(key)) return;
    seen.add(key);
    models.push(model);
  };
  if (Array.isArray(input.models)) {
    for (const item of input.models) {
      if (!item || typeof item !== 'object') continue;
      const raw = item as Partial<AgentLabModelConfig>;
      if (typeof raw.providerId !== 'string' || typeof raw.id !== 'string') continue;
      const normalized = normalizeModelConfig({
        ...(raw as AgentLabModelConfig),
        id: raw.id,
        providerId: raw.providerId,
      });
      if (normalized.id && normalized.providerId) addModel(normalized);
    }
  }
  for (const item of rawProviders) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Partial<AgentLabProviderConfig> & { models?: unknown };
    if (typeof raw.id !== 'string' || typeof raw.name !== 'string') continue;
    const { models: legacyModels, ...rest } = raw;
    providers.push(
      normalizeProviderConfig({
        ...(rest as Omit<AgentLabProviderConfig, 'createdAt' | 'updatedAt'>),
        id: raw.id,
        createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : undefined,
        updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined,
      }),
    );
    if (Array.isArray(legacyModels)) {
      for (const legacy of legacyModels) {
        if (!legacy || typeof legacy !== 'object') continue;
        const model = legacy as LegacyProviderModel;
        if (typeof model.id !== 'string' || !model.id.trim()) continue;
        addModel(migrateLegacyModel(raw.id, model, now));
      }
    }
  }
  return { providers, models };
}

/**
 * 把旧版独立的 `imageProviders` 合并回 `providers + models`（能力含 `image`）。
 * 幂等：连接地址（规范化后）与 API Key 完全一致时复用已有服务商，不重复建表；
 * 若原模型已存在则原地补上 `image` 能力。返回旧 `imageProviderId -> { providerId, model }` 映射。
 */
export function migrateLegacyImageProviders(input: {
  providers: AgentLabProviderConfig[];
  models: AgentLabModelConfig[];
  imageProviders: unknown;
}): {
  providers: AgentLabProviderConfig[];
  models: AgentLabModelConfig[];
  refByLegacyId: Map<string, { providerId: string; model: string }>;
  migratedCount: number;
} {
  const providers = input.providers.map((item) => ({ ...item }));
  const models = input.models.map((item) => ({
    ...item,
    capabilities: [...item.capabilities],
  }));
  const refByLegacyId = new Map<string, { providerId: string; model: string }>();
  const legacyItems = normalizeImageProviders(input.imageProviders);
  let migratedCount = 0;

  const sameConnection = (provider: AgentLabProviderConfig, baseUrl: string, apiKey: string) =>
    imageGenerationBaseUrl(provider.baseUrl) === baseUrl && provider.apiKey.trim() === apiKey;

  for (const item of legacyItems) {
    if (!item.id || !item.model || !item.baseUrl) continue;
    const baseUrl = imageGenerationBaseUrl(item.baseUrl);
    const apiKey = item.apiKey.trim();

    let targetProvider = item.id.startsWith('legacy-image:')
      ? (() => {
          const rest = item.id.slice('legacy-image:'.length);
          const sep = rest.indexOf(':');
          const origId = sep > 0 ? rest.slice(0, sep) : '';
          const match = origId ? providers.find((provider) => provider.id === origId) : undefined;
          return match && sameConnection(match, baseUrl, apiKey) ? match : undefined;
        })()
      : undefined;

    if (!targetProvider) {
      targetProvider = providers.find((provider) => sameConnection(provider, baseUrl, apiKey));
    }

    if (!targetProvider) {
      const usedIds = new Set(providers.map((provider) => provider.id));
      let nextId = item.id;
      let suffix = 2;
      while (usedIds.has(nextId)) {
        nextId = `${item.id}-${suffix++}`;
      }
      targetProvider = normalizeProviderConfig({
        id: nextId,
        name: item.name || nextId,
        vendor: item.vendor || 'openai-compatible',
        baseUrl,
        apiKey,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      });
      providers.push(targetProvider);
    }

    const existingModel = models.find(
      (model) => model.providerId === targetProvider.id && model.id === item.model,
    );
    if (existingModel) {
      if (!existingModel.capabilities.includes('image')) {
        existingModel.capabilities = normalizeModelCapabilities([
          ...existingModel.capabilities,
          'image',
        ]);
      }
    } else {
      models.push(
        normalizeModelConfig({
          id: item.model,
          providerId: targetProvider.id,
          label: item.name && item.name !== item.model ? item.name : undefined,
          capabilities: ['image'],
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        }),
      );
    }

    refByLegacyId.set(item.id, { providerId: targetProvider.id, model: item.model });
    migratedCount += 1;
  }

  return { providers, models, refByLegacyId, migratedCount };
}
