import { useContext, useMemo, useRef, useState, type ReactElement } from 'react';
import { FlaskConical, Loader2, Plus, Save, Server, Trash2, X } from 'lucide-react';
import { trpc, client } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';
import { useAppDialog } from '../../lib/dialogUtils';
import { Modal } from '../../components/Dialog';
import { FormSelect } from '../FormSelect';
import { Card, QueryError, Row, SectionHeader } from './controls';
import { SettingsNavigateContext } from './controls.shared';
import { useDraftClose } from '../../lib/draftClose';
import { providerDisplayLabels } from '../../lib/providerDisplayLabels';
import {
  connectionTestKey,
  runConnectionTest,
  useConnectionTestTasks,
} from '../../lib/connectionTestTask';
import { useToastApi } from '../Toast.shared';
import { ConnectionTestStatus } from './ConnectionTestStatus';
import '../../styles/search-scope.css';
import '../../styles/provider-settings.css';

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

function emptyForm(): ProviderForm {
  return {
    id: crypto.randomUUID(),
    name: '',
    vendor: DEFAULT_VENDOR,
    baseUrl: '',
    apiKey: '',
    timeoutSeconds: '',
  };
}

/**
 * 设置 → AI 配置 → API 供应商：只管理连接配置（名称、Base URL、密钥、时限），
 * 模型在独立的「API 模型」页配置。
 */
export function ApiProvidersSection(): ReactElement {
  const navigate = useContext(SettingsNavigateContext);
  const notificationToast = useToastApi();
  const active = useTabActive();
  const dialog = useAppDialog();
  const utils = trpc.useUtils();
  const catalog = trpc.bootstrap.getAgentLabCatalog.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  });
  const catalogRef = useRef(catalog.data);
  catalogRef.current = catalog.data;
  const providers = trpc.bootstrap.listAgentLabProviders.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const models = trpc.bootstrap.listAgentLabModels.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
  });
  const saveProvider = trpc.bootstrap.saveAgentLabProvider.useMutation();
  const deleteProvider = trpc.bootstrap.deleteAgentLabProvider.useMutation();
  const providerLabels = providerDisplayLabels(providers.data ?? []);

  const [selectedId, setSelectedId] = useState('');
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<ProviderForm>(emptyForm);
  const providerModels = (models.data ?? []).filter((m) => m.providerId === form.id);
  const nonImageModels = providerModels.filter(
    (m) => !(m.capabilities.length > 0 && m.capabilities.every((cap) => cap === 'image')),
  );
  const model =
    nonImageModels.find((m) => m.capabilities.includes('chat')) ??
    nonImageModels.find((m) => m.capabilities.includes('vision')) ??
    nonImageModels[0];
  const hasOnlyImageModels = providerModels.length > 0 && nonImageModels.length === 0;
  const testKey = connectionTestKey('llm', form.id);
  const testing = useConnectionTestTasks((state) => state.running.has(testKey));
  const guard = useDraftClose(
    () => setOpen(false),
    form,
    saveProvider.isLoading || deleteProvider.isLoading,
  );

  /** 上一次由模板带入的 base_url / 名称：表单值与之相同 = 用户没改过，可以跟着模板切换。 */
  const templateDefaultsRef = useRef<{ baseUrl: string; name: string }>({ baseUrl: '', name: '' });

  const vendorEntry = useMemo(
    () => catalog.data?.find((item) => item.vendor === form.vendor),
    [catalog.data, form.vendor],
  );

  function update<K extends keyof ProviderForm>(key: K, value: ProviderForm[K]): void {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function applyVendor(vendor: string): void {
    const entry = catalog.data?.find((item) => item.vendor === vendor);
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

  function toggleCreate(): void {
    setSelectedId('');
    templateDefaultsRef.current = { baseUrl: '', name: '' };
    const entry = catalogRef.current?.find((item) => item.vendor === DEFAULT_VENDOR);
    const initial: ProviderForm = {
      ...emptyForm(),
      vendor: DEFAULT_VENDOR,
      baseUrl: (entry?.baseUrl ?? '').trim(),
      name: templateDisplayName(entry?.label),
    };
    templateDefaultsRef.current = {
      baseUrl: initial.baseUrl,
      name: initial.name,
    };
    setForm(initial);
    guard.reset(initial);
    setOpen(true);
  }

  function editProvider(id: string): void {
    const current = providers.data?.find((item) => item.id === id);
    if (!current) return;
    const entry = catalogRef.current?.find((c) => c.vendor === current.vendor);
    templateDefaultsRef.current = {
      baseUrl: (entry?.baseUrl ?? '').trim(),
      name: templateDisplayName(entry?.label),
    };
    const next: ProviderForm = {
      id: current.id,
      name: current.name,
      vendor: current.vendor,
      baseUrl: current.baseUrl,
      apiKey: current.apiKey,
      timeoutSeconds: current.timeoutMs === undefined ? '' : String(current.timeoutMs / 1000),
    };
    setForm(next);
    guard.reset(next);
    setSelectedId(id);
    setOpen(true);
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
      setOpen(true);
      await utils.bootstrap.listAgentLabProviders.invalidate();
      await utils.bootstrap.listAgentLabModels.invalidate();
      await utils.bootstrap.getAgentLabDefaultModel.invalidate();
      await utils.bootstrap.getDefaultVisionModel.invalidate();
      await utils.bootstrap.getDefaultEmbeddingModel.invalidate();
      await utils.account.intentSense.getStatus.invalidate();
      await utils.settings?.groupEvents?.getStatus.invalidate();
      await utils.account.groupEvents?.getStatus.invalidate();
      dialog.success('已保存', `服务商「${form.name.trim() || id}」配置已更新`);
    } catch (error) {
      dialog.error('保存服务商失败', error instanceof Error ? error.message : String(error));
    }
  }

  async function onDelete(): Promise<void> {
    if (!selectedId) return;
    const ok = await dialog.confirm(
      '删除服务商',
      `确认删除「${selectedId}」？其下的模型配置也会一并移除，引用它们的设置将变为不可用。`,
      { danger: 'outline', okLabel: '删除', cancelLabel: '返回', tone: 'warning' },
    );
    if (!ok) return;
    try {
      const removed = selectedId;
      await deleteProvider.mutateAsync({ id: selectedId });
      setSelectedId('');
      templateDefaultsRef.current = { baseUrl: '', name: '' };
      setForm(emptyForm());
      setOpen(false);
      await utils.bootstrap.listAgentLabProviders.invalidate();
      await utils.bootstrap.listAgentLabModels.invalidate();
      await utils.bootstrap.getAgentLabDefaultModel.invalidate();
      await utils.bootstrap.getDefaultVisionModel.invalidate();
      await utils.bootstrap.getDefaultEmbeddingModel.invalidate();
      await utils.account.intentSense.getStatus.invalidate();
      await utils.settings?.groupEvents?.getStatus.invalidate();
      await utils.account.groupEvents?.getStatus.invalidate();
      dialog.success('已删除', `服务商「${removed}」及其模型已移除`);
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
    if (!model || models.error) return;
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

  return (
    <div className="weq-set">
      <SectionHeader page="api-providers" title="API 供应商" />

      <Card
        title="服务商"
        icon={<Server size={15} strokeWidth={1.8} />}
        settingId="llm-providers"
        action={
          <button
            type="button"
            className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
            onClick={toggleCreate}
          >
            <Plus size={12} />
            新建
          </button>
        }
      >
        <div className="weq-set-row-desc" style={{ padding: '4px 2px' }}>
          配置服务商连接信息；模型请在「
          <button
            type="button"
            className="weq-link-button"
            onClick={() => navigate?.('api-models')}
          >
            API 模型
          </button>
          」页添加。
        </div>
        {providers.error ? (
          <QueryError
            message={`API 配置读取失败：${providers.error.message}`}
            retryLabel="重新读取 API 配置"
            retrying={providers.isFetching}
            onRetry={() => void providers.refetch()}
          />
        ) : null}
        {providers.isLoading ? (
          <p className="weq-set-empty" role="status">
            正在读取 API 配置…
          </p>
        ) : (providers.data ?? []).length === 0 ? (
          providers.error ? null : (
            <div className="weq-set-row-desc" style={{ padding: '4px 2px' }}>
              还没有服务商，点右上角「新建」添加一个服务商。
            </div>
          )
        ) : (
          <div className="weq-agentlab-provider-list">
            {(providers.data ?? []).map((item) => (
              <button
                key={item.id}
                type="button"
                title={providerLabels.get(item.id)}
                className={`weq-agentlab-provider-item${open && selectedId === item.id ? ' is-active' : ''}`}
                onClick={() => editProvider(item.id)}
                data-notification-record={`llm:${item.id}`}
              >
                <span className="weq-agentlab-provider-name">
                  <Server
                    size={14}
                    strokeWidth={1.8}
                    aria-hidden
                    style={{ marginRight: 6, verticalAlign: '-2px', opacity: 0.7 }}
                  />
                  {providerLabels.get(item.id)}
                </span>
                <small>{item.baseUrl}</small>
              </button>
            ))}
          </div>
        )}
      </Card>

      {open ? (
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
              {catalog.error ? (
                <QueryError
                  message={`服务商模板读取失败：${catalog.error.message}`}
                  retryLabel="重新读取服务商模板"
                  retrying={catalog.isFetching}
                  onRetry={() => void catalog.refetch()}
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
                    disabled={catalog.isLoading}
                    onChange={(e) => applyVendor(e.target.value)}
                  >
                    {!catalog.data?.some((item) => item.vendor === form.vendor) ? (
                      <option value={form.vendor}>{form.vendor}</option>
                    ) : null}
                    {(catalog.data ?? []).map((item) => (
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
              {models.error ? (
                <QueryError
                  message={`模型读取失败：${models.error.message}`}
                  retryLabel="重新读取模型"
                  retrying={models.isFetching}
                  onRetry={() => void models.refetch()}
                />
              ) : model ? (
                <>
                  <div className="weq-set-row-desc">测试模型：{model.id}</div>
                  <ConnectionTestStatus testKey={testKey} />
                </>
              ) : (
                <div className="weq-set-row-desc" role="status">
                  {models.isLoading
                    ? '正在读取模型…'
                    : hasOnlyImageModels
                      ? '此服务商当前仅包含生图模型；请在「API 模型」页编辑对应模型并手动「测试生图」。'
                      : selectedId
                        ? '请先在「API 模型」页为此服务商添加模型，再测试连通性。'
                        : '保存服务商后，在「API 模型」页添加模型即可测试连通性。'}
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
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft"
                onClick={() => void onTest()}
                disabled={testing || !model || Boolean(models.error)}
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
      ) : null}
    </div>
  );
}

export type { ProviderForm };
