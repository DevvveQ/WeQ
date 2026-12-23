import { useMemo, useRef, useState, type ReactElement } from 'react';
import { DownloadCloud, FlaskConical, Loader2, Save, Server, Trash2, X } from 'lucide-react';
import type { AgentLabModelConfig, AgentLabProviderConfig } from '@weq/agentlab';
import { trpc, client } from '../../trpc/client';
import { useAppDialog } from '../../lib/dialogUtils';
import { Modal } from '../../components/Dialog';
import { FormSelect } from '../FormSelect';
import { QueryError, Row } from './controls';
import { useDraftClose } from '../../lib/draftClose';
import {
  connectionTestKey,
  runConnectionTest,
  useConnectionTestTasks,
} from '../../lib/connectionTestTask';
import { useToastApi } from '../Toast.shared';
import { ConnectionTestStatus } from './ConnectionTestStatus';
import { pickProviderTestModel } from './apiServiceHelpers';

type ProviderForm = {
  id: string;
  name: string;
  vendor: string;
  baseUrl: string;
  apiKey: string;
  timeoutSeconds: string;
};

/** 新建表单默认选中的厂商模板。 */
const DEFAULT_VENDOR = 'siliconflow';

/** 显示名称省略模板标签中的括号说明。 */
function templateDisplayName(label: string | undefined): string {
  return label?.replace(/（.*?）/g, '').trim() ?? '';
}

function initialProviderForm(
  provider: AgentLabProviderConfig | null,
  catalog: readonly { vendor: string; label: string; baseUrl: string }[] | undefined,
): { form: ProviderForm; defaults: { baseUrl: string; name: string } } {
  if (provider) {
    const entry = catalog?.find((c) => c.vendor === provider.vendor);
    return {
      form: {
        id: provider.id,
        name: provider.name,
        vendor: provider.vendor,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        timeoutSeconds: provider.timeoutMs === undefined ? '' : String(provider.timeoutMs / 1000),
      },
      defaults: {
        baseUrl: (entry?.baseUrl ?? '').trim(),
        name: templateDisplayName(entry?.label),
      },
    };
  }
  const entry = catalog?.find((item) => item.vendor === DEFAULT_VENDOR);
  const baseUrl = (entry?.baseUrl ?? '').trim();
  const name = templateDisplayName(entry?.label);
  return {
    form: {
      id: crypto.randomUUID(),
      name,
      vendor: DEFAULT_VENDOR,
      baseUrl,
      apiKey: '',
      timeoutSeconds: '',
    },
    defaults: { baseUrl, name },
  };
}

export function ApiProviderModal({
  provider,
  catalog,
  catalogLoading,
  catalogFetching,
  catalogError,
  onRetryCatalog,
  models,
  modelsLoading,
  modelsFetching,
  modelsError,
  onRetryModels,
  onSaved,
  onDeleted,
  onFetchModels,
  onClose,
}: {
  provider: AgentLabProviderConfig | null;
  catalog: readonly { vendor: string; label: string; baseUrl: string; apiKeyHint?: string }[];
  catalogLoading: boolean;
  catalogFetching: boolean;
  catalogError: string | null;
  onRetryCatalog: () => void;
  models: readonly AgentLabModelConfig[];
  modelsLoading: boolean;
  modelsFetching: boolean;
  modelsError: string | null;
  onRetryModels: () => void;
  onSaved: () => Promise<void>;
  onDeleted: () => Promise<void>;
  onFetchModels: (providerId: string) => void;
  onClose: () => void;
}): ReactElement {
  const notificationToast = useToastApi();
  const dialog = useAppDialog();
  const saveProvider = trpc.bootstrap.saveAgentLabProvider.useMutation();
  const deleteProvider = trpc.bootstrap.deleteAgentLabProvider.useMutation();

  const [init] = useState(() => initialProviderForm(provider, catalog));
  const [selectedId, setSelectedId] = useState(provider?.id ?? '');
  const [form, setForm] = useState<ProviderForm>(init.form);
  const templateDefaultsRef = useRef(init.defaults);

  const {
    providerModels,
    testModel: model,
    hasOnlyImageModels,
  } = useMemo(() => pickProviderTestModel(models, form.id), [models, form.id]);
  const testKey = connectionTestKey('llm', form.id);
  const testing = useConnectionTestTasks((state) => state.running.has(testKey));
  const guard = useDraftClose(onClose, form, saveProvider.isLoading || deleteProvider.isLoading);

  const vendorEntry = useMemo(
    () => catalog.find((item) => item.vendor === form.vendor),
    [catalog, form.vendor],
  );

  function update<K extends keyof ProviderForm>(key: K, value: ProviderForm[K]): void {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function applyVendor(vendor: string): void {
    const entry = catalog.find((item) => item.vendor === vendor);
    const presetBaseUrl = (entry?.baseUrl ?? '').trim();
    const presetName = templateDisplayName(entry?.label);
    const defaults = templateDefaultsRef.current;
    setForm((current) => {
      const baseUrlUntouched =
        current.baseUrl.trim() === '' || current.baseUrl.trim() === defaults.baseUrl;
      const nameUntouched = current.name.trim() === '' || current.name.trim() === defaults.name;
      const baseUrl = baseUrlUntouched ? presetBaseUrl : current.baseUrl;
      const name = nameUntouched && presetName ? presetName : current.name;
      templateDefaultsRef.current = { baseUrl: presetBaseUrl, name: presetName };
      return { ...current, vendor, baseUrl, name };
    });
  }

  async function onSave(): Promise<void> {
    const id = form.id;
    try {
      const seconds = form.timeoutSeconds.trim();
      const timeoutMs = seconds ? Math.round(Number(seconds) * 1000) : null;
      if (
        timeoutMs !== null &&
        (!/^\d+(?:\.\d{1,3})?$/.test(seconds) || timeoutMs < 1 || timeoutMs > 2_147_483_647)
      )
        throw new Error('请求时限必须在 0.001 到 2147483.647 秒之间，最多三位小数');
      await saveProvider.mutateAsync({
        id,
        name: form.name.trim() || id,
        vendor: form.vendor,
        baseUrl: form.baseUrl.trim(),
        apiKey: form.apiKey.trim(),
        timeoutMs,
      });
      guard.reset(form);
      setSelectedId(id);
      await onSaved();
      dialog.success('已保存', `服务商「${form.name.trim() || id}」配置已更新`);
    } catch (error) {
      dialog.error('保存服务商失败', error instanceof Error ? error.message : String(error));
    }
  }

  async function onDelete(): Promise<void> {
    if (!selectedId) return;
    const ok = await dialog.confirm(
      '删除服务商',
      `确认删除「${form.name.trim() || selectedId}」？其下的模型配置也会一并移除，引用它们的设置将变为不可用。`,
      { danger: 'outline', okLabel: '删除', cancelLabel: '返回', tone: 'warning' },
    );
    if (!ok) return;
    try {
      const removed = form.name.trim() || selectedId;
      await deleteProvider.mutateAsync({ id: selectedId });
      await onDeleted();
      dialog.success('已删除', `服务商「${removed}」及其模型已移除`);
      onClose();
    } catch (error) {
      dialog.error('删除服务商失败', error instanceof Error ? error.message : String(error));
    }
  }

  function onTest(): void {
    if (!form.baseUrl.trim()) {
      notificationToast.push({
        tone: 'warning',
        durationKind: 'success',
        title: '无法测试',
        detail: '请先填写 Base URL。',
      });
      return;
    }
    if (!model || modelsError) return;
    const capability = model.capabilities.includes('chat') ? undefined : model.capabilities[0];
    const label = `${form.name.trim() || 'API'} · ${form.id.slice(-8)} · ${model.id}`;
    void runConnectionTest(testKey, label, async () => {
      const res = await client.bootstrap.testAgentLabProvider.mutate({
        baseUrl: form.baseUrl.trim(),
        apiKey: form.apiKey.trim(),
        model: model.id,
        ...(capability ? { capability } : {}),
        providerId: form.id,
        providerName: form.name.trim() || 'API',
      });
      if (!res.ok) throw new Error(res.error ?? '未知错误');
      return {
        detail: `模型「${model.id}」可正常调用${res.reply ? `，回了：${res.reply}` : '。'}`,
      };
    });
  }

  const canJumpFetch = Boolean(selectedId) && !modelsLoading && !modelsError;

  return (
    <Modal
      presentation="panel"
      onClose={guard.requestClose}
      width={620}
      className="weq-provider-window"
    >
      <form
        className="weq-provider-modal"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!saveProvider.isLoading) void onSave();
        }}
      >
        <header className="weq-provider-modal-head">
          <span className="weq-provider-modal-icon">
            <Server size={16} strokeWidth={1.8} aria-hidden />
          </span>
          <strong>{selectedId ? '编辑服务商' : '新建服务商'}</strong>
          <button
            type="button"
            className="weq-set-iconbtn weq-provider-modal-close"
            onClick={guard.requestClose}
            aria-label="关闭"
          >
            <X size={16} />
          </button>
        </header>

        <fieldset className="weq-provider-modal-body weq-provider-fields">
          {catalogError ? (
            <QueryError
              message={`服务商模板读取失败：${catalogError}`}
              retryLabel="重新读取服务商模板"
              retrying={catalogFetching}
              onRetry={onRetryCatalog}
            />
          ) : null}
          <Row
            label="服务商模板"
            desc="选择模板自动填入显示名称与 Base URL。"
            control={
              <FormSelect
                className="weq-set-input"
                aria-label="API 服务商模板"
                value={form.vendor}
                disabled={catalogLoading}
                onChange={(e) => applyVendor(e.target.value)}
              >
                {!catalog.some((item) => item.vendor === form.vendor) ? (
                  <option value={form.vendor}>{form.vendor}</option>
                ) : null}
                {catalog.map((item) => (
                  <option key={item.vendor} value={item.vendor}>
                    {item.label}
                  </option>
                ))}
              </FormSelect>
            }
          />
          <Row
            label="显示名称"
            control={
              <input
                className="weq-set-input"
                aria-label="API 显示名称"
                value={form.name}
                onChange={(e) => update('name', e.target.value)}
                placeholder="服务商名称"
              />
            }
          />
          <Row
            label="Base URL"
            desc={
              vendorEntry
                ? `模板默认：${vendorEntry.baseUrl || '（自定义）'}`
                : 'OpenAI 兼容接口根路径'
            }
            control={
              <input
                className="weq-set-input"
                aria-label="API Base URL"
                value={form.baseUrl}
                onChange={(e) => update('baseUrl', e.target.value)}
                placeholder="https://example.com/v1"
              />
            }
          />
          <Row
            label="API Key"
            desc={vendorEntry?.apiKeyHint ?? '服务商不要求认证时可留空。'}
            control={
              <input
                className="weq-set-input"
                type="password"
                aria-label="API Key"
                value={form.apiKey}
                onChange={(e) => update('apiKey', e.target.value)}
                placeholder="sk-..."
              />
            }
          />
          <Row
            label="请求时限（秒）"
            desc="留空按功能决定；填写后限制该服务商单次请求，也包含流式正文。"
            control={
              <input
                className="weq-set-input weq-number"
                type="number"
                min={0.001}
                step={0.001}
                aria-label="请求时限（秒）"
                value={form.timeoutSeconds}
                placeholder="按功能"
                onChange={(event) => update('timeoutSeconds', event.target.value)}
              />
            }
          />
          {modelsError ? (
            <QueryError
              message={`模型读取失败：${modelsError}`}
              retryLabel="重新读取模型"
              retrying={modelsFetching}
              onRetry={onRetryModels}
            />
          ) : model ? (
            <div className="weq-provider-test-note">
              <div className="weq-set-row-desc">测试模型：{model.id}</div>
              <ConnectionTestStatus testKey={testKey} />
            </div>
          ) : (
            <div className="weq-set-row-desc weq-provider-test-note" role="status">
              {modelsLoading
                ? '正在读取模型…'
                : hasOnlyImageModels
                  ? '此服务商当前仅包含生图模型；请回到列表点开对应模型并手动「测试生图」。'
                  : selectedId
                    ? '暂无模型，可点下方「拉取模型」或在列表中新建模型后再测试连通性。'
                    : '保存服务商后即可直接拉取或新建模型，并测试连通性。'}
            </div>
          )}
        </fieldset>
        <div className="weq-provider-modal-actions">
          <button
            type="submit"
            className="weq-set-btn weq-set-btn-primary"
            disabled={saveProvider.isLoading}
          >
            <Save size={14} />
            保存服务商
          </button>
          {canJumpFetch && providerModels.length === 0 ? (
            <button
              type="button"
              className="weq-set-btn weq-set-btn-soft"
              onClick={() => void guard.confirmLeave(() => onFetchModels(selectedId))}
              disabled={saveProvider.isLoading}
            >
              <DownloadCloud size={14} />
              拉取模型
            </button>
          ) : null}
          <button
            type="button"
            className="weq-set-btn weq-set-btn-soft"
            onClick={() => void onTest()}
            disabled={testing || !model || Boolean(modelsError)}
          >
            {testing ? <Loader2 size={14} className="weq-spin" /> : <FlaskConical size={14} />}
            {testing ? '测试中…' : '测试连通性'}
          </button>
          {selectedId ? (
            <button
              data-danger="outline"
              type="button"
              className="weq-set-btn weq-set-btn-soft"
              onClick={() => void onDelete()}
              disabled={deleteProvider.isLoading}
            >
              <Trash2 size={14} />
              删除
            </button>
          ) : null}
        </div>
      </form>
    </Modal>
  );
}
