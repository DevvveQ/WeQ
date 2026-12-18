import { useCallback, useMemo, useState, type ReactElement } from 'react';
import { Image as ImageIcon, Loader2, Play, Plus, Save, Trash2, X } from 'lucide-react';
import type { ImageProviderVendor } from '@weq/agentlab';
import { trpc, client } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';
import { Modal } from '../Dialog';
import { useAppDialog } from '../../lib/dialogUtils';
import { Card, QueryError, Row } from './controls';
import { FormSelect } from '../FormSelect';
import { ConnectionTestStatus } from './ConnectionTestStatus';
import { useDraftClose } from '../../lib/draftClose';
import { providerDisplayLabels } from '../../lib/providerDisplayLabels';
import {
  connectionTestKey,
  runConnectionTest,
  useConnectionTestTasks,
} from '../../lib/connectionTestTask';
import { useToastApi } from '../Toast.shared';
import '../../styles/provider-settings.css';

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ImageProviderForm {
  id: string;
  name: string;
  vendor: ImageProviderVendor;
  baseUrl: string;
  apiKey: string;
  model: string;
}

function templateDisplayName(label: string | undefined): string {
  return label?.replace(/（.*?）/g, '').trim() ?? '';
}

export function ImageProvidersCard(): ReactElement {
  const notificationToast = useToastApi();
  const active = useTabActive();
  const dialog = useAppDialog();
  const utils = trpc.useUtils();
  const catalog = trpc.bootstrap.getImageProviderCatalog.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  });
  const providers = trpc.bootstrap.listImageProviders.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const saveProvider = trpc.bootstrap.saveImageProvider.useMutation();
  const deleteProvider = trpc.bootstrap.deleteImageProvider.useMutation();
  const providerLabels = providerDisplayLabels(providers.data ?? []);

  const [selectedId, setSelectedId] = useState('');
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<ImageProviderForm>(() => ({
    id: crypto.randomUUID(),
    name: '',
    vendor: 'siliconflow',
    baseUrl: '',
    apiKey: '',
    model: '',
  }));
  const testKey = connectionTestKey('image', form.id);
  const testing = useConnectionTestTasks((state) => state.running.has(testKey));
  const guard = useDraftClose(
    () => setOpen(false),
    form,
    saveProvider.isLoading || deleteProvider.isLoading,
  );

  const vendorEntry = useMemo(
    () => catalog.data?.find((item) => item.vendor === form.vendor),
    [catalog.data, form.vendor],
  );

  const fillFormFrom = useCallback(
    (item: {
      id: string;
      name: string;
      vendor: ImageProviderVendor;
      baseUrl: string;
      apiKey: string;
      model: string;
    }) => {
      const next: ImageProviderForm = {
        id: item.id,
        name: item.name,
        vendor: item.vendor,
        baseUrl: item.baseUrl,
        apiKey: item.apiKey,
        model: item.model,
      };
      setForm(next);
      guard.reset(next);
    },
    [guard.reset],
  );

  function update<K extends keyof ImageProviderForm>(key: K, value: ImageProviderForm[K]): void {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function toggleCreate(): void {
    const preferred =
      catalog.data?.find((item) => item.recommended) ?? catalog.data?.[0];
    const vendor: ImageProviderVendor = preferred?.vendor ?? 'siliconflow';
    const next: ImageProviderForm = {
      id: crypto.randomUUID(),
      name: templateDisplayName(preferred?.label) || '硅基流动 SiliconFlow',
      vendor,
      baseUrl: preferred?.baseUrl ?? '',
      apiKey: '',
      model: preferred?.defaultModel ?? '',
    };
    setSelectedId('');
    setForm(next);
    guard.reset(next);
    setOpen(true);
  }

  function editProvider(id: string): void {
    const current = providers.data?.find((item) => item.id === id);
    if (!current) return;
    fillFormFrom(current);
    setSelectedId(id);
    setOpen(true);
  }

  function applyVendor(vendor: string): void {
    const entry = catalog.data?.find((item) => item.vendor === vendor);
    const previousVendor = form.vendor;
    const previousEntry = catalog.data?.find((item) => item.vendor === previousVendor);
    setForm((current) => ({
      ...current,
      vendor: vendor as ImageProviderVendor,
      baseUrl:
        !current.baseUrl.trim() || current.baseUrl.trim() === (previousEntry?.baseUrl ?? '')
          ? (entry?.baseUrl ?? current.baseUrl)
          : current.baseUrl,
      name:
        !current.name.trim() ||
        current.name.trim() === templateDisplayName(previousEntry?.label)
          ? templateDisplayName(entry?.label) || current.name
          : current.name,
      model:
        !current.model.trim() ||
        current.model.trim() === (previousEntry?.defaultModel ?? '')
          ? (entry?.defaultModel ?? current.model)
          : current.model,
    }));
  }

  function toPayload(id: string) {
    return {
      id,
      name: form.name.trim() || id,
      vendor: form.vendor,
      baseUrl: form.baseUrl.trim(),
      apiKey: form.apiKey.trim(),
      model: form.model.trim(),
    };
  }

  async function onSave(): Promise<void> {
    if (!form.name.trim()) {
      dialog.error('保存失败', '请先填写显示名称。');
      return;
    }
    if (!form.baseUrl.trim()) {
      dialog.error('保存失败', '请填写服务地址（Base URL）。');
      return;
    }
    if (!form.model.trim()) {
      dialog.error('保存失败', '请填写模型 ID。');
      return;
    }
    try {
      await saveProvider.mutateAsync(toPayload(form.id));
      guard.reset(form);
      setSelectedId(form.id);
      setOpen(true);
      await utils.bootstrap.listImageProviders.invalidate();
      dialog.success('已保存', `生图模型「${form.name.trim() || form.id}」已更新`);
    } catch (error) {
      dialog.error('保存失败', errMsg(error));
    }
  }

  async function onDelete(): Promise<void> {
    if (!selectedId) return;
    const ok = await dialog.confirm(
      '删除生图模型',
      `确认删除「${providerLabels.get(selectedId) ?? selectedId}」？引用它的群聊事件将需要重新选择。`,
      {
        danger: 'outline',
        okLabel: '删除',
        cancelLabel: '返回',
        tone: 'warning',
      },
    );
    if (!ok) return;
    try {
      const removed = selectedId;
      await deleteProvider.mutateAsync({ id: selectedId });
      setSelectedId('');
      setOpen(false);
      await utils.bootstrap.listImageProviders.invalidate();
      dialog.success('已删除', `生图模型「${removed}」已移除`);
    } catch (error) {
      dialog.error('删除失败', errMsg(error));
    }
  }

  function onTest(): void {
    if (!form.baseUrl.trim()) {
      notificationToast.push({
        tone: 'warning',
        durationKind: 'success',
        title: '无法测试',
        detail: '请先填写服务地址（Base URL）。',
      });
      return;
    }
    if (!form.model.trim()) {
      notificationToast.push({
        tone: 'warning',
        durationKind: 'success',
        title: '无法测试',
        detail: '请先填写模型 ID。',
      });
      return;
    }
    const input = toPayload(form.id);
    const label = `${form.name.trim() || '生图'} · ${form.id.slice(-8)}`;
    void runConnectionTest(testKey, label, async () => {
      const res = await client.bootstrap.testImageProvider.mutate(input);
      if (!res.ok) throw new Error(res.error ?? '未知错误');
      return { detail: '生图服务可用。' };
    });
  }

  return (
    <>
      <Card
        title="生图模型"
        icon={<ImageIcon size={15} strokeWidth={1.8} />}
        settingId="image-providers"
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
        <p className="weq-set-desc">
          用于群聊事件漫画等生图任务；仅支持 OpenAI 兼容的图片生成接口（/images/generations）。只发送提示词与尺寸。
        </p>
        {providers.error ? (
          <QueryError
            message={`生图模型读取失败：${providers.error.message}`}
            retryLabel="重新读取生图模型"
            retrying={providers.isFetching}
            onRetry={() => void providers.refetch()}
          />
        ) : null}
        {providers.isLoading ? (
          <p className="weq-set-empty" role="status">
            正在读取生图模型…
          </p>
        ) : (providers.data ?? []).length === 0 ? (
          providers.error ? null : (
            <div className="weq-set-row-desc" style={{ padding: '4px 2px' }}>
              暂无生图模型，点右上角「新建」添加。
            </div>
          )
        ) : (
          <div className="weq-agentlab-provider-list">
            {(providers.data ?? []).map((item) => {
              const entry = catalog.data?.find((c) => c.vendor === item.vendor);
              return (
                <button
                  key={item.id}
                  type="button"
                  title={providerLabels.get(item.id)}
                  className={`weq-agentlab-provider-item${open && selectedId === item.id ? ' is-active' : ''}`}
                  onClick={() => editProvider(item.id)}
                >
                  <span className="weq-agentlab-provider-name">
                    <ImageIcon
                      size={14}
                      strokeWidth={1.8}
                      aria-hidden
                      style={{ marginRight: 6, verticalAlign: '-2px', opacity: 0.7 }}
                    />
                    {providerLabels.get(item.id)}
                  </span>
                  <small>
                    {entry?.label ?? item.vendor}
                    {item.model ? ` · ${item.model}` : ''}
                  </small>
                </button>
              );
            })}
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
                <ImageIcon size={16} strokeWidth={1.8} aria-hidden />
              </span>
              <strong>{selectedId ? '编辑生图模型' : '新建生图模型'}</strong>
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
                desc={vendorEntry?.note}
                control={
                  <FormSelect
                    className="weq-set-input"
                    aria-label="生图服务商模板"
                    value={form.vendor}
                    disabled={catalog.isLoading}
                    onChange={(event) => applyVendor(event.target.value)}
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
                    aria-label="生图模型显示名称"
                    value={form.name}
                    onChange={(event) => update('name', event.target.value)}
                    placeholder="如 硅基流动 Kolors"
                  />
                }
              />
              <Row
                label="服务地址 (Base URL)"
                desc={
                  vendorEntry?.baseUrl
                    ? `模板默认：${vendorEntry.baseUrl}；会拼接 /images/generations。`
                    : '接口根路径（如 https://example.com/v1），会拼接 /images/generations。'
                }
                control={
                  <input
                    className="weq-set-input"
                    aria-label="生图服务地址"
                    value={form.baseUrl}
                    onChange={(event) => update('baseUrl', event.target.value)}
                    placeholder="https://api.siliconflow.cn/v1"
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
                    aria-label="生图 API Key"
                    value={form.apiKey}
                    onChange={(event) => update('apiKey', event.target.value)}
                    placeholder="sk-..."
                  />
                }
              />
              <Row
                label="模型 ID"
                desc={
                  vendorEntry?.defaultModel
                    ? `模板推荐：${vendorEntry.defaultModel}`
                    : '服务商 /images/generations 接口使用的模型 ID。'
                }
                control={
                  <input
                    className="weq-set-input"
                    aria-label="生图模型 ID"
                    value={form.model}
                    onChange={(event) => update('model', event.target.value)}
                    placeholder={vendorEntry?.defaultModel ?? 'gpt-image-1'}
                  />
                }
              />
            </fieldset>

            <ConnectionTestStatus testKey={testKey} />
            <div className="weq-provider-modal-actions">
              <button
                type="submit"
                className="weq-set-btn weq-set-btn-primary"
                disabled={saveProvider.isLoading}
              >
                <Save size={14} />
                保存
              </button>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft"
                onClick={() => void onTest()}
                disabled={testing}
              >
                {testing ? <Loader2 size={14} className="weq-spin" /> : <Play size={14} />}
                测试
              </button>
              <button
                data-danger="outline"
                type="button"
                className="weq-set-btn weq-set-btn-soft"
                onClick={() => void onDelete()}
                disabled={!selectedId || deleteProvider.isLoading}
              >
                <Trash2 size={14} />
                删除
              </button>
            </div>
          </form>
        </Modal>
      ) : null}
    </>
  );
}
