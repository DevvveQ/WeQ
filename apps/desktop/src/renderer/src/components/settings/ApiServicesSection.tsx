import { useMemo, useState, type ReactElement } from 'react';
import {
  DownloadCloud,
  FlaskConical,
  Loader2,
  Plus,
  Server,
  Settings2,
  Sparkles,
} from 'lucide-react';
import { THINKING_MODE_LABELS } from '@weq/agentlab/thinking';
import type { AgentLabModelConfig, AgentLabProviderConfig } from '@weq/agentlab';
import { trpc, client } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';
import { Card, QueryError, SectionHeader } from './controls';
import { providerDisplayLabels } from '../../lib/providerDisplayLabels';
import { DefaultApiModelRow } from './DefaultApiModelRow';
import { DefaultVisionModelRow } from './AiImageSettings';
import { ModelTokenDefaults } from './ModelTokenDefaults';
import { ConnectionTestStatus } from './ConnectionTestStatus';
import {
  connectionTestKey,
  runConnectionTest,
  useConnectionTestTasks,
} from '../../lib/connectionTestTask';
import { useToastApi } from '../Toast.shared';
import { ApiProviderModal } from './ApiProviderModal';
import { ApiModelModal } from './ApiModelModal';
import { ApiModelImportModal } from './ApiModelImportModal';
import {
  CAPABILITY_LABELS,
  formatTimeoutSeconds,
  pickProviderTestModel,
} from './apiServiceHelpers';
import '../../styles/search-scope.css';
import '../../styles/provider-settings.css';

function modelSubtitle(item: AgentLabModelConfig): string {
  const parts: string[] = [];
  if (item.label && item.label !== item.id) parts.push(item.id);
  if (item.thinking) parts.push(THINKING_MODE_LABELS[item.thinking.mode]);
  if (item.capabilities.length) {
    parts.push(item.capabilities.map((cap) => CAPABILITY_LABELS[cap]).join(' / '));
  }
  return parts.join(' · ');
}

function ProviderModelCard({
  provider,
  label,
  items,
  modelsError,
  onEditProvider,
  onFetchModels,
  onCreateModel,
  onEditModel,
}: {
  provider: AgentLabProviderConfig;
  label: string;
  items: readonly AgentLabModelConfig[];
  modelsError: boolean;
  onEditProvider: () => void;
  onFetchModels: () => void;
  onCreateModel: () => void;
  onEditModel: (model: AgentLabModelConfig) => void;
}): ReactElement {
  const notificationToast = useToastApi();
  const { testModel, hasOnlyImageModels } = useMemo(
    () => pickProviderTestModel(items, provider.id),
    [items, provider.id],
  );
  const testKey = connectionTestKey('llm', provider.id);
  const testing = useConnectionTestTasks((state) => state.running.has(testKey));

  function onTest(): void {
    if (!provider.baseUrl.trim()) {
      notificationToast.push({
        tone: 'warning',
        durationKind: 'success',
        title: '无法测试',
        detail: '请先在连接设置中填写 Base URL。',
      });
      return;
    }
    if (!testModel || modelsError) return;
    const capability = testModel.capabilities.includes('chat')
      ? undefined
      : testModel.capabilities[0];
    const taskLabel = `${provider.name.trim() || 'API'} · ${provider.id.slice(-8)} · ${testModel.id}`;
    void runConnectionTest(testKey, taskLabel, async () => {
      const res = await client.bootstrap.testAgentLabProvider.mutate({
        baseUrl: provider.baseUrl.trim(),
        apiKey: provider.apiKey.trim(),
        model: testModel.id,
        ...(capability ? { capability } : {}),
        providerId: provider.id,
        providerName: provider.name.trim() || 'API',
      });
      if (!res.ok) throw new Error(res.error ?? '未知错误');
      return {
        detail: `模型「${testModel.id}」可正常调用${res.reply ? `，回了：${res.reply}` : '。'}`,
      };
    });
  }

  const testDisabledTitle = modelsError
    ? '模型读取失败，暂无法测试连通性'
    : hasOnlyImageModels
      ? '此服务商仅包含生图模型，请点开对应模型手动「测试生图」'
      : !testModel
        ? '请先拉取或新建模型，再测试连通性'
        : `使用「${testModel.id}」测试连通性`;

  const metaParts = [provider.baseUrl];
  if (provider.timeoutMs !== undefined) {
    metaParts.push(`时限 ${formatTimeoutSeconds(provider.timeoutMs)}`);
  }

  return (
    <div className="weq-api-provider-card" data-notification-record={`llm:${provider.id}`}>
      <div className="weq-api-provider-head">
        <div className="weq-api-provider-identity">
          <div className="weq-api-provider-title">
            <Server size={14} strokeWidth={1.8} aria-hidden />
            <strong>{label}</strong>
          </div>
          <small className="weq-api-provider-meta" title={provider.baseUrl}>
            {metaParts.join(' · ')}
          </small>
        </div>
        <div className="weq-api-provider-actions">
          <button
            type="button"
            className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
            disabled={modelsError}
            aria-label={`从 ${label} 拉取模型`}
            onClick={onFetchModels}
          >
            <DownloadCloud size={12} aria-hidden />
            拉取模型
          </button>
          <button
            type="button"
            className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
            aria-label={`在 ${label} 下新建模型`}
            onClick={onCreateModel}
          >
            <Plus size={12} aria-hidden />
            新建模型
          </button>
          <button
            type="button"
            className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
            disabled={testing || !testModel || modelsError}
            title={testDisabledTitle}
            aria-label={`测试 ${label} 连通性`}
            onClick={onTest}
          >
            {testing ? (
              <Loader2 size={12} className="weq-spin" aria-hidden />
            ) : (
              <FlaskConical size={12} aria-hidden />
            )}
            {testing ? '测试中…' : '测试连通性'}
          </button>
          <button
            type="button"
            className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
            aria-label={`编辑 ${label} 连接`}
            onClick={onEditProvider}
          >
            <Settings2 size={12} aria-hidden />
            编辑连接
          </button>
        </div>
      </div>
      <ConnectionTestStatus testKey={testKey} />
      {items.length === 0 ? (
        <div className="weq-api-provider-empty">
          暂无模型，可点上方「拉取模型」或「新建模型」添加。
        </div>
      ) : (
        <div className="weq-agentlab-provider-list">
          {items.map((item) => {
            const sub = modelSubtitle(item);
            return (
              <button
                key={`${item.providerId}:${item.id}`}
                type="button"
                className="weq-agentlab-provider-item"
                onClick={() => onEditModel(item)}
              >
                <span className="weq-agentlab-provider-name">{item.label || item.id}</span>
                {sub ? <small>{sub}</small> : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * 设置 → AI 配置 → API 服务：顶部设置全局默认模型与容量缺省值，
 * 下方按服务商就地管理连接、测试连通性、拉取与编辑模型。
 */
export function ApiServicesSection(): ReactElement {
  const active = useTabActive();
  const utils = trpc.useUtils();
  const catalog = trpc.bootstrap.getAgentLabCatalog.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  });
  const providers = trpc.bootstrap.listAgentLabProviders.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const models = trpc.bootstrap.listAgentLabModels.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const providerLabels = providerDisplayLabels(providers.data ?? []);

  const [providerModal, setProviderModal] = useState<
    { mode: 'create' } | { mode: 'edit'; providerId: string } | null
  >(null);
  const [modelModal, setModelModal] = useState<
    { mode: 'create'; providerId: string } | { mode: 'edit'; model: AgentLabModelConfig } | null
  >(null);
  const [importProviderId, setImportProviderId] = useState<string | null>(null);

  const grouped = useMemo(() => {
    const list = models.data ?? [];
    return (providers.data ?? []).map((provider) => ({
      provider,
      items: list.filter((model) => model.providerId === provider.id),
    }));
  }, [models.data, providers.data]);

  const invalidateProviders = async () => {
    await utils.bootstrap.listAgentLabProviders.invalidate();
    await utils.bootstrap.listAgentLabModels.invalidate();
    await utils.bootstrap.getAgentLabDefaultModel.invalidate();
    await utils.bootstrap.getDefaultVisionModel.invalidate();
    await utils.bootstrap.getDefaultEmbeddingModel.invalidate();
    await utils.bootstrap.getDefaultImageModel.invalidate();
    await utils.account.intentSense.getStatus.invalidate();
    await utils.settings?.groupEvents?.getStatus.invalidate();
    await utils.account.groupEvents?.getStatus.invalidate();
  };

  const invalidateModels = async () => {
    await utils.bootstrap.listAgentLabModels.invalidate();
    await utils.bootstrap.getAgentLabDefaultModel.invalidate();
    await utils.bootstrap.getDefaultVisionModel.invalidate();
    await utils.bootstrap.getDefaultEmbeddingModel.invalidate();
    await utils.bootstrap.getDefaultImageModel.invalidate();
    await utils.account.intentSense.getStatus.invalidate();
    await utils.settings?.groupEvents?.getStatus.invalidate();
    await utils.account.groupEvents?.getStatus.invalidate();
  };

  const editingProvider =
    providerModal?.mode === 'edit'
      ? (providers.data?.find((item) => item.id === providerModal.providerId) ?? null)
      : null;
  const importingProvider = importProviderId
    ? (providers.data?.find((item) => item.id === importProviderId) ?? null)
    : null;
  const defaultProviderId = providers.data?.[0]?.id ?? '';

  return (
    <div className="weq-set">
      <SectionHeader page="api-services" title="API 服务" />

      <Card
        title="默认模型与容量"
        resetId="api-default"
        icon={<Sparkles size={15} strokeWidth={1.8} />}
        settingId="llm-default-model"
      >
        <DefaultApiModelRow />
        <DefaultVisionModelRow />
        <DefaultApiModelRow capability="embedding" />
        <DefaultApiModelRow capability="image" />
        <ModelTokenDefaults />
      </Card>

      <Card
        title="服务商与模型"
        settingId="llm-providers"
        icon={<Server size={15} strokeWidth={1.8} />}
        action={
          <button
            type="button"
            className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
            onClick={() => setProviderModal({ mode: 'create' })}
          >
            <Plus size={12} />
            新建服务商
          </button>
        }
      >
        <div data-setting-id="llm-models" className="weq-api-provider-groups">
          {providers.error || models.error ? (
            <QueryError
              message={`API 配置读取失败：${(providers.error ?? models.error)?.message}`}
              retryLabel="重新读取 API 配置"
              retrying={providers.isFetching || models.isFetching}
              onRetry={() => {
                void providers.refetch();
                void models.refetch();
              }}
            />
          ) : null}
          {providers.isLoading ? (
            <p className="weq-set-empty" role="status">
              正在读取 API 配置…
            </p>
          ) : (providers.data ?? []).length === 0 ? (
            providers.error ? null : (
              <div className="weq-set-row-desc" style={{ padding: '4px 2px' }}>
                还没有服务商，点右上角「新建服务商」添加；保存后即可就地拉取或新建模型。
              </div>
            )
          ) : models.isLoading ? (
            <p className="weq-set-empty" role="status">
              正在读取模型配置…
            </p>
          ) : (
            grouped.map(({ provider, items }) => (
              <ProviderModelCard
                key={provider.id}
                provider={provider}
                label={providerLabels.get(provider.id) ?? provider.id}
                items={items}
                modelsError={Boolean(models.error)}
                onEditProvider={() => setProviderModal({ mode: 'edit', providerId: provider.id })}
                onFetchModels={() => setImportProviderId(provider.id)}
                onCreateModel={() => setModelModal({ mode: 'create', providerId: provider.id })}
                onEditModel={(model) => setModelModal({ mode: 'edit', model })}
              />
            ))
          )}
        </div>
      </Card>

      {providerModal && (providerModal.mode === 'create' || editingProvider) ? (
        <ApiProviderModal
          provider={editingProvider}
          catalog={catalog.data ?? []}
          catalogLoading={catalog.isLoading}
          catalogFetching={catalog.isFetching}
          catalogError={catalog.error?.message ?? null}
          onRetryCatalog={() => void catalog.refetch()}
          models={models.data ?? []}
          modelsLoading={models.isLoading}
          modelsFetching={models.isFetching}
          modelsError={models.error?.message ?? null}
          onRetryModels={() => void models.refetch()}
          onSaved={invalidateProviders}
          onDeleted={invalidateProviders}
          onFetchModels={(providerId) => {
            setProviderModal(null);
            setImportProviderId(providerId);
          }}
          onClose={() => setProviderModal(null)}
        />
      ) : null}

      {modelModal ? (
        <ApiModelModal
          model={modelModal.mode === 'edit' ? modelModal.model : null}
          defaultProviderId={
            modelModal.mode === 'create' ? modelModal.providerId : defaultProviderId
          }
          providers={providers.data ?? []}
          providerLabels={providerLabels}
          onSaved={invalidateModels}
          onDeleted={invalidateModels}
          onClose={() => setModelModal(null)}
        />
      ) : null}

      {importingProvider ? (
        <ApiModelImportModal
          provider={importingProvider}
          providerLabel={providerLabels.get(importingProvider.id) ?? importingProvider.id}
          models={models.data ?? []}
          onImported={invalidateModels}
          onClose={() => setImportProviderId(null)}
        />
      ) : null}
    </div>
  );
}
