import { useCallback, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  CheckCheck,
  ChevronDown,
  DownloadCloud,
  FlaskConical,
  Image,
  ImagePlus,
  Layers,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  Save,
  Sparkles,
  Square,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react';
import { readModelRequestProperties } from '@weq/agentlab/model-metadata';
import {
  deriveThinkingFromMetadata,
  metadataThinkingLevels,
  PRESET_THINKING_LEVELS,
  THINKING_MODE_LABELS,
  THINKING_MODES,
  THINKING_OFF,
  THINKING_ON,
  thinkingLevelLabel,
} from '@weq/agentlab/thinking';
import type {
  AgentLabModelCapability,
  AgentLabModelConfig,
  AgentLabThinkingConfig,
  AgentLabThinkingMode,
  ModelMetadata,
  ModelRequestProperties,
} from '@weq/agentlab';
import { trpc, client } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';
import { useAppDialog } from '../../lib/dialogUtils';
import { Modal } from '../../components/Dialog';
import { FormSelect } from '../FormSelect';
import { Card, CheckPillGroup, QueryError, Row, SectionHeader } from './controls';
import { useDraftClose } from '../../lib/draftClose';
import { providerDisplayLabels } from '../../lib/providerDisplayLabels';
import { DefaultApiModelRow } from './DefaultApiModelRow';
import { DefaultVisionModelRow } from './AiImageSettings';
import { ModelTokenDefaults } from './ModelTokenDefaults';
import { AnimatedDisclosure } from '../AnimatedDisclosure';
import { ConnectionTestStatus } from './ConnectionTestStatus';
import {
  connectionTestKey,
  runConnectionTest,
  useConnectionTestTasks,
} from '../../lib/connectionTestTask';
import { useToastApi } from '../Toast.shared';
import '../../styles/provider-settings.css';

type Capability = AgentLabModelCapability;
const CAPABILITIES: { value: Capability; label: string; Icon: LucideIcon }[] = [
  { value: 'chat', label: '聊天', Icon: MessageSquare },
  { value: 'vision', label: '视觉', Icon: Image },
  { value: 'embedding', label: '向量', Icon: Layers },
  { value: 'image', label: '生图', Icon: ImagePlus },
];

function isImageOnlyModel(capabilities: readonly Capability[]): boolean {
  return capabilities.length > 0 && capabilities.every((capability) => capability === 'image');
}

const TOKEN_FIELDS = [
  ['contextWindowTokens', '上下文窗口（Token）'],
  ['maxOutputTokens', '最大输出（Token）'],
] as const;
type TokenField = (typeof TOKEN_FIELDS)[number][0];

function parseTokenCount(input: string): number | undefined {
  const match = /^(\d*)(?:\.(\d+))?(?:\s*([km])|e([+-]?\d+))?$/i.exec(input.trim());
  if (!match) return undefined;
  const [, whole, fraction = '', unit, exponent] = match;
  const scale = unit ? (unit.toLowerCase() === 'm' ? 6 : 3) : Number(exponent ?? 0);
  const rawDigits = `${whole}${fraction}`;
  const digits = rawDigits.replace(/0+$/, '');
  const power = scale - fraction.length + rawDigits.length - digits.length;
  if (!digits || power < 0) return undefined;
  const tokens = Number(`${digits}e${power}`);
  return Number.isSafeInteger(tokens) ? tokens : undefined;
}

type ModelForm = {
  rowKey: string;
  providerId: string;
  id: string;
  label: string;
  capabilities: Capability[];
  thinking: AgentLabThinkingConfig | undefined;
  metadata?: ModelMetadata;
  overrides?: AgentLabModelConfig['overrides'];
  requestTokenDrafts?: Partial<Record<TokenField, string>>;
  levelsText?: string;
};

function emptyModelForm(providerId: string): ModelForm {
  return {
    rowKey: crypto.randomUUID(),
    providerId,
    id: '',
    label: '',
    capabilities: [],
    thinking: undefined,
  };
}

function clearModelMetadata(model: ModelForm): ModelForm {
  return { ...model, metadata: undefined };
}

function requestOverrides(model: ModelForm): ModelRequestProperties | undefined {
  const overrides = { ...model.overrides?.request };
  for (const [key, label] of TOKEN_FIELDS) {
    const draft = model.requestTokenDrafts?.[key];
    if (draft === undefined) continue;
    if (!draft.trim()) {
      delete overrides[key];
      continue;
    }
    const value = parseTokenCount(draft);
    if (value === undefined) throw new Error(`「${label}」请输入正整数 Token 数，可用 k 或 M 简写`);
    overrides[key] = value;
  }
  const entries = Object.entries(overrides).filter(([, value]) => value !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function ModelRequestFields({
  model,
  update,
}: {
  model: ModelForm;
  update: (patch: Partial<ModelForm>) => void;
}) {
  const declared = readModelRequestProperties(model.metadata);
  const request = model.overrides?.request;
  const patchRequest = (value: ModelRequestProperties) =>
    update({ overrides: { ...model.overrides, request: { ...request, ...value } } });
  const updateTokenDraft = (key: TokenField, value: string) =>
    update({ requestTokenDrafts: { ...model.requestTokenDrafts, [key]: value } });
  return (
    <div className="weq-provider-model-properties">
      {TOKEN_FIELDS.map(([key, label]) => (
        <Row
          key={key}
          label={label}
          control={
            <input
              className="weq-set-input weq-number"
              type="text"
              autoComplete="off"
              spellCheck={false}
              aria-label={label}
              value={model.requestTokenDrafts?.[key] ?? request?.[key] ?? ''}
              placeholder={declared[key] === undefined ? '未声明' : `自动（${declared[key]}）`}
              onChange={(event) => updateTokenDraft(key, event.target.value)}
            />
          }
        />
      ))}
      <Row
        label="温度参数"
        control={
          <FormSelect
            className="weq-set-input"
            aria-label="温度参数"
            value={
              request?.temperatureSupported === undefined
                ? ''
                : String(request.temperatureSupported)
            }
            onChange={(event) =>
              patchRequest({
                temperatureSupported:
                  event.target.value === '' ? undefined : event.target.value === 'true',
              })
            }
          >
            <option value="">
              自动
              {declared.temperatureSupported === false
                ? '（不发送）'
                : declared.temperatureSupported === true
                  ? '（支持）'
                  : ''}
            </option>
            <option value="true">支持</option>
            <option value="false">不发送</option>
          </FormSelect>
        }
      />
      <Row
        label="输出上限参数"
        control={
          <FormSelect
            className="weq-set-input"
            aria-label="输出上限参数"
            value={request?.outputTokenParameter ?? ''}
            onChange={(event) => {
              const value = event.target.value;
              patchRequest({
                outputTokenParameter:
                  value === 'max_tokens' || value === 'max_completion_tokens' ? value : undefined,
              });
            }}
          >
            <option value="">
              {declared.outputTokenParameter ? `自动（${declared.outputTokenParameter}）` : '自动'}
            </option>
            <option value="max_tokens">max_tokens</option>
            <option value="max_completion_tokens">max_completion_tokens</option>
          </FormSelect>
        }
      />
    </div>
  );
}

/** 根据元数据推导候选档位：元数据给了命名档位就用它，否则用固定预设。 */
function candidateLevels(metadata: ModelMetadata | undefined, mode: AgentLabThinkingMode) {
  if (mode === 'thinking_type' || mode === 'enable_thinking') return [THINKING_OFF, THINKING_ON];
  const fromMetadata = metadataThinkingLevels(metadata);
  return fromMetadata.length ? fromMetadata : [...PRESET_THINKING_LEVELS];
}

function thinkingForMode(
  metadata: ModelMetadata | undefined,
  mode: AgentLabThinkingMode | '',
): AgentLabThinkingConfig | undefined {
  if (!mode) return undefined;
  if (mode === 'thinking_type' || mode === 'enable_thinking') {
    return { mode, levels: [THINKING_OFF, THINKING_ON] };
  }
  const levels = candidateLevels(metadata, mode);
  return { mode, levels: levels.includes(THINKING_OFF) ? levels : [...levels] };
}

function ModelThinkingEditor({
  model,
  update,
  onProbe,
  probing,
}: {
  model: ModelForm;
  update: (patch: Partial<ModelForm>) => void;
  onProbe: () => void;
  probing: boolean;
}) {
  const mode = model.thinking?.mode ?? '';
  const toggleMode = mode === 'thinking_type' || mode === 'enable_thinking';
  const candidates = toggleMode
    ? [THINKING_OFF, THINKING_ON]
    : candidateLevels(model.metadata, (mode || 'reasoning_effort') as AgentLabThinkingMode);
  const selected = model.thinking?.levels ?? [];
  const setLevels = (levels: string[]) =>
    update({
      thinking: mode ? { mode: mode as AgentLabThinkingMode, levels } : undefined,
    });

  return (
    <div className="weq-provider-model-thinking">
      <Row
        label="思考格式"
        desc="选择模型接口接受的思考参数格式；不选表示不发送思考参数。"
        control={
          <FormSelect
            className="weq-set-input"
            aria-label="思考格式"
            value={mode}
            onChange={(event) =>
              update({
                thinking: thinkingForMode(
                  model.metadata,
                  event.target.value as AgentLabThinkingMode | '',
                ),
              })
            }
          >
            <option value="">不配置</option>
            {THINKING_MODES.map((item) => (
              <option key={item} value={item}>
                {`${THINKING_MODE_LABELS[item]}（${item}）`}
              </option>
            ))}
          </FormSelect>
        }
      />
      {mode ? (
        <Row
          label="可选档位"
          desc={
            toggleMode ? '开关型格式只有开启/关闭。' : '从模型支持的档位中勾选，不提供任意输入。'
          }
          control={
            <div className="weq-provider-model-thinking-levels">
              {toggleMode ? (
                <div className="weq-set-row-desc">
                  {selected.map(thinkingLevelLabel).join(' / ')}
                </div>
              ) : (
                <>
                  {candidates.map((level) => (
                    <label key={level} className="weq-checkbox-chip">
                      <input
                        type="checkbox"
                        checked={selected.includes(level)}
                        onChange={(event) =>
                          setLevels(
                            event.target.checked
                              ? [...selected, level]
                              : selected.filter((item) => item !== level),
                          )
                        }
                      />
                      {thinkingLevelLabel(level)}
                    </label>
                  ))}
                  <label className="weq-checkbox-chip">
                    <input
                      type="checkbox"
                      checked={selected.includes(THINKING_OFF)}
                      onChange={(event) =>
                        setLevels(
                          event.target.checked
                            ? [THINKING_OFF, ...selected]
                            : selected.filter((item) => item !== THINKING_OFF),
                        )
                      }
                    />
                    支持关闭
                  </label>
                </>
              )}
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
                onClick={onProbe}
                disabled={probing || !model.id.trim()}
              >
                {probing ? <Loader2 size={12} className="weq-spin" /> : <FlaskConical size={12} />}
                自动探测格式
              </button>
            </div>
          }
        />
      ) : null}
    </div>
  );
}

/**
 * 设置 → AI 配置 → API 模型：在已配置的服务商下添加模型、配置思考格式与档位、
 * 设置默认模型。供应商连接配置在独立的「API 供应商」页。
 */
export function ApiModelsSection(): ReactElement {
  const active = useTabActive();
  const dialog = useAppDialog();
  const notificationToast = useToastApi();
  const utils = trpc.useUtils();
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
  const saveModel = trpc.bootstrap.saveAgentLabModel.useMutation();
  const deleteModel = trpc.bootstrap.deleteAgentLabModel.useMutation();
  const fetchModels = trpc.bootstrap.fetchAgentLabModels.useMutation();
  const providerLabels = providerDisplayLabels(providers.data ?? []);

  const [open, setOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [form, setForm] = useState<ModelForm>(() => emptyModelForm(''));
  const formRef = useRef(form);
  formRef.current = form;
  const formHasImage = form.capabilities.includes('image');
  const formIsImageOnly = isImageOnlyModel(form.capabilities);
  const imageTestKey = connectionTestKey('image', `${form.providerId}:${form.id}`);
  const testingImage = useConnectionTestTasks((state) => state.running.has(imageTestKey));
  const [probing, setProbing] = useState(false);
  const [importProvider, setImportProvider] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetchedEmpty, setFetchedEmpty] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<AgentLabModelConfig[] | null>(null);
  const [checkedModelIds, setCheckedModelIds] = useState<string[]>([]);
  const [fetchQuery, setFetchQuery] = useState('');
  const fetchSeqRef = useRef(0);
  function closeImportModal(): void {
    fetchSeqRef.current += 1;
    setImportProvider(null);
    setFetching(false);
    setFetchError(null);
    setFetchedEmpty(false);
    setFetchedModels(null);
    setCheckedModelIds([]);
    setFetchQuery('');
  }
  const [expandedRows, setExpandedRows] = useState(() => new Set<string>());
  const guard = useDraftClose(
    () => setOpen(false),
    form,
    saveModel.isLoading || deleteModel.isLoading || probing,
  );

  const providerById = useMemo(
    () => new Map((providers.data ?? []).map((item) => [item.id, item])),
    [providers.data],
  );
  const defaultProviderId = providers.data?.[0]?.id ?? '';

  const update = useCallback((patch: Partial<ModelForm>): void => {
    setForm((current) => {
      const next = {
        ...(patch.id === undefined ? current : clearModelMetadata(current)),
        ...patch,
      };
      formRef.current = next;
      return next;
    });
  }, []);

  function openCreate(providerId?: string): void {
    const next = emptyModelForm(providerId || defaultProviderId);
    setEditingKey(null);
    formRef.current = next;
    setForm(next);
    guard.reset(next);
    setOpen(true);
    setExpandedRows(new Set());
  }

  function openEdit(item: AgentLabModelConfig): void {
    const next: ModelForm = {
      rowKey: crypto.randomUUID(),
      providerId: item.providerId,
      id: item.id,
      label: item.label ?? '',
      capabilities: [...(item.capabilities as Capability[])],
      thinking: item.thinking,
      metadata: item.metadata,
      overrides: item.overrides,
    };
    setEditingKey(JSON.stringify([item.providerId, item.id]));
    formRef.current = next;
    setForm(next);
    guard.reset(next);
    setExpandedRows(new Set([next.rowKey]));
    setOpen(true);
  }

  /** 自动探测思考格式：通过开关对照测试匹配到的模式写回草稿。 */
  async function probeThinking(): Promise<void> {
    const current = formRef.current;
    const provider = providerById.get(current.providerId);
    if (!provider) {
      dialog.error('无法探测', '请先选择服务商。');
      return;
    }
    if (!current.id.trim()) {
      dialog.error('无法探测', '请先填写模型 ID。');
      return;
    }
    setProbing(true);
    try {
      const result = await client.bootstrap.detectAgentLabModelCapabilities.mutate({
        providerId: provider.id,
        providerName: provider.name,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: current.id.trim(),
        capabilities: [],
        reasoning: true,
      });
      const thinking = result.thinkingProbe?.thinking ?? result.reasoning?.thinking;
      if (!thinking) {
        dialog.error(
          '未能识别思考格式',
          result.thinkingProbe?.message ?? '未能可靠匹配思考参数模式',
        );
        return;
      }
      update({
        thinking: {
          mode: thinking.mode,
          levels:
            thinking.mode === 'thinking_type' || thinking.mode === 'enable_thinking'
              ? [THINKING_OFF, THINKING_ON]
              : thinking.levels,
        },
      });
      dialog.success(
        '已识别思考格式',
        `匹配到 ${THINKING_MODE_LABELS[thinking.mode]}（${thinking.mode}），请确认档位后保存。`,
      );
    } catch (error) {
      dialog.error('探测失败', error instanceof Error ? error.message : String(error));
    } finally {
      setProbing(false);
    }
  }

  const inspectCurrentModel = useCallback(async () => {
    const current = formRef.current;
    const provider = providerById.get(current.providerId);
    if (!provider || !current.id.trim()) return;
    try {
      const list = await fetchModels.mutateAsync({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        vendor: provider.vendor,
        modelIds: [current.id.trim()],
      });
      const fetched = list.find((item) => item.id === current.id.trim())?.metadata;
      if (!fetched || fetched.error) return;
      const nextCaps = CAPABILITIES.filter(
        ({ value }) => fetched.capabilities[value] === 'supported',
      ).map(({ value }) => value);
      const derived = isImageOnlyModel(nextCaps) ? undefined : deriveThinkingFromMetadata(fetched);
      update({
        metadata: fetched,
        capabilities: nextCaps,
        ...(current.thinking || !derived
          ? {}
          : { thinking: thinkingForMode(fetched, derived.mode) }),
      });
    } catch {
      /* 元数据读取失败不阻塞编辑 */
    }
  }, [fetchModels, providerById, update]);

  async function onSave(): Promise<void> {
    const current = formRef.current;
    try {
      if (!current.providerId)
        throw new Error('请先选择服务商；没有服务商时请先到「API 供应商」页添加。');
      if (!current.id.trim()) throw new Error('请填写模型 ID。');
      const capabilities = CAPABILITIES.filter(({ value }) =>
        current.capabilities.includes(value),
      ).map(({ value }) => value);
      const imageOnly = isImageOnlyModel(capabilities);
      const request = imageOnly ? undefined : requestOverrides(current);
      await saveModel.mutateAsync({
        providerId: current.providerId,
        id: current.id.trim(),
        label: current.label.trim() || undefined,
        capabilities,
        thinking: imageOnly ? undefined : current.thinking,
        metadata: current.metadata,
        overrides:
          !imageOnly && (current.overrides || current.requestTokenDrafts)
            ? { ...current.overrides, request }
            : undefined,
      });
      guard.reset(current);
      setOpen(false);
      setEditingKey(null);
      await utils.bootstrap.listAgentLabModels.invalidate();
      await utils.bootstrap.getAgentLabDefaultModel.invalidate();
      await utils.bootstrap.getDefaultVisionModel.invalidate();
      await utils.bootstrap.getDefaultEmbeddingModel.invalidate();
      await utils.account.intentSense.getStatus.invalidate();
      await utils.settings?.groupEvents?.getStatus.invalidate();
      await utils.account.groupEvents?.getStatus.invalidate();
      dialog.success('已保存', `模型「${current.id.trim()}」配置已更新`);
    } catch (error) {
      dialog.error('保存模型失败', error instanceof Error ? error.message : String(error));
    }
  }

  async function onDelete(): Promise<void> {
    const current = formRef.current;
    if (!editingKey) return;
    const ok = await dialog.confirm(
      '删除模型',
      `确认删除模型「${current.id}」？引用它的设置将变为不可用。`,
      { danger: 'outline', okLabel: '删除', cancelLabel: '返回', tone: 'warning' },
    );
    if (!ok) return;
    try {
      await deleteModel.mutateAsync({ providerId: current.providerId, model: current.id });
      setOpen(false);
      setEditingKey(null);
      await utils.bootstrap.listAgentLabModels.invalidate();
      await utils.bootstrap.getAgentLabDefaultModel.invalidate();
      await utils.bootstrap.getDefaultVisionModel.invalidate();
      await utils.bootstrap.getDefaultEmbeddingModel.invalidate();
      await utils.account.intentSense.getStatus.invalidate();
      await utils.settings?.groupEvents?.getStatus.invalidate();
      await utils.account.groupEvents?.getStatus.invalidate();
      dialog.success('已删除', `模型「${current.id}」已移除`);
    } catch (error) {
      dialog.error('删除模型失败', error instanceof Error ? error.message : String(error));
    }
  }

  function onTestImage(): void {
    const current = formRef.current;
    const provider = providerById.get(current.providerId);
    if (!provider) {
      notificationToast.push({
        tone: 'warning',
        durationKind: 'success',
        title: '无法测试',
        detail: '请先选择所属服务商。',
      });
      return;
    }
    const modelId = current.id.trim();
    if (!modelId) {
      notificationToast.push({
        tone: 'warning',
        durationKind: 'success',
        title: '无法测试',
        detail: '请先填写模型 ID。',
      });
      return;
    }
    const label = `${provider.name || '生图'} · ${modelId}`;
    void runConnectionTest(imageTestKey, label, async () => {
      const res = await client.bootstrap.testAgentLabProvider.mutate({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: modelId,
        capability: 'image',
        providerId: provider.id,
        providerName: provider.name,
      });
      if (!res.ok) throw new Error(res.error ?? '未知错误');
      return { detail: '生图接口可用。' };
    });
  }

  /** 按指定服务商拉取 /models，列出可导入模型（跳过已存在）。 */
  async function onFetchModels(targetProviderId: string): Promise<void> {
    const provider = providerById.get(targetProviderId);
    if (!provider) {
      setFetchError('未找到对应的服务商配置。');
      return;
    }
    const seq = ++fetchSeqRef.current;
    setFetching(true);
    setFetchError(null);
    setFetchedEmpty(false);
    setFetchedModels(null);
    setCheckedModelIds([]);
    try {
      const list = await fetchModels.mutateAsync({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        vendor: provider.vendor,
      });
      if (seq !== fetchSeqRef.current) return;
      const existing = new Set(
        (models.data ?? []).filter((m) => m.providerId === provider.id).map((m) => m.id),
      );
      const now = Date.now();
      const candidates: AgentLabModelConfig[] = list
        .filter((m) => !existing.has(m.id))
        .map((m) => ({
          ...m,
          providerId: provider.id,
          createdAt: now,
          updatedAt: now,
        }));
      if (!list.length) {
        setFetchedEmpty(true);
        setFetchedModels(null);
      } else {
        setFetchedModels(candidates);
      }
      setCheckedModelIds([]);
    } catch (error) {
      if (seq !== fetchSeqRef.current) return;
      setFetchedModels(null);
      setCheckedModelIds([]);
      setFetchError(error instanceof Error ? error.message : String(error));
    } finally {
      if (seq === fetchSeqRef.current) setFetching(false);
    }
  }

  function openFetchForProvider(providerId: string): void {
    setImportProvider(providerId);
    setFetchQuery('');
    void onFetchModels(providerId);
  }

  /** 把勾选的模型保存到当前服务商；已存在的跳过。 */
  async function importFetchedModels(): Promise<void> {
    if (!fetchedModels || !importProvider || importing) return;
    const providerId = importProvider;
    const existing = new Set(
      (models.data ?? []).filter((m) => m.providerId === providerId).map((m) => m.id),
    );
    const selected = fetchedModels.filter(
      (m) => checkedModelIds.includes(m.id) && !existing.has(m.id),
    );
    if (!selected.length) {
      closeImportModal();
      return;
    }
    setImporting(true);
    try {
      for (const item of selected) {
        const derived = isImageOnlyModel(item.capabilities)
          ? undefined
          : deriveThinkingFromMetadata(item.metadata);
        await saveModel.mutateAsync({
          providerId: item.providerId,
          id: item.id,
          label: item.label,
          capabilities: item.capabilities,
          metadata: item.metadata,
          thinking: derived ? thinkingForMode(item.metadata, derived.mode) : undefined,
        });
      }
      closeImportModal();
      await utils.bootstrap.listAgentLabModels.invalidate();
      await utils.bootstrap.getAgentLabDefaultModel.invalidate();
      await utils.bootstrap.getDefaultVisionModel.invalidate();
      await utils.bootstrap.getDefaultEmbeddingModel.invalidate();
      await utils.settings?.groupEvents?.getStatus.invalidate();
      await utils.account.groupEvents?.getStatus.invalidate();
      dialog.success('已导入', `已添加 ${selected.length} 个模型`);
    } catch (error) {
      await utils.bootstrap.listAgentLabModels.invalidate();
      dialog.error('导入模型失败', error instanceof Error ? error.message : String(error));
    } finally {
      setImporting(false);
    }
  }

  const grouped = useMemo(() => {
    const list = models.data ?? [];
    return (providers.data ?? []).map((provider) => ({
      provider,
      items: list.filter((model) => model.providerId === provider.id),
    }));
  }, [models.data, providers.data]);

  const filteredFetchedModels = useMemo(() => {
    if (!fetchedModels) return [];
    const q = fetchQuery.trim().toLowerCase();
    return q ? fetchedModels.filter((m) => m.id.toLowerCase().includes(q)) : fetchedModels;
  }, [fetchedModels, fetchQuery]);
  const allFilteredChecked =
    filteredFetchedModels.length > 0 &&
    filteredFetchedModels.every((m) => checkedModelIds.includes(m.id));
  const importProviderLabel = importProvider
    ? (providerLabels.get(importProvider) ?? importProvider)
    : '';

  return (
    <div className="weq-set">
      <SectionHeader page="api-models" title="API 模型" />

      <Card
        title="默认模型与容量"
        resetId="api-default"
        icon={<Sparkles size={15} strokeWidth={1.8} />}
        settingId="llm-default-model"
      >
        <DefaultApiModelRow />
        <DefaultVisionModelRow />
        <DefaultApiModelRow capability="embedding" />
        <ModelTokenDefaults />
      </Card>

      <Card
        title="模型"
        settingId="llm-models"
        icon={<Layers size={15} strokeWidth={1.8} />}
        action={
          <button
            type="button"
            className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
            onClick={() => openCreate()}
            disabled={!providers.data?.length}
            title={providers.data?.length ? undefined : '请先在「API 供应商」页添加服务商'}
          >
            <Plus size={12} />
            新建模型
          </button>
        }
      >
        {providers.error || models.error ? (
          <QueryError
            message={`模型配置读取失败：${(providers.error ?? models.error)?.message}`}
            retryLabel="重新读取模型配置"
            retrying={providers.isFetching || models.isFetching}
            onRetry={() => {
              void providers.refetch();
              void models.refetch();
            }}
          />
        ) : null}
        {(providers.data ?? []).length === 0 && !providers.isLoading ? (
          <div className="weq-set-row-desc" style={{ padding: '4px 2px' }}>
            还没有服务商，请先在「API 供应商」页添加服务商，再回来添加模型。
          </div>
        ) : models.isLoading ? (
          <p className="weq-set-empty" role="status">
            正在读取模型配置…
          </p>
        ) : (
          grouped.map(({ provider, items }) => {
            const label = providerLabels.get(provider.id) ?? provider.id;
            return (
              <div key={provider.id} className="weq-provider-model-group">
                <div className="weq-provider-model-group-head">
                  <div className="weq-set-card-title">{label}</div>
                  <div className="weq-provider-model-group-actions">
                    <button
                      type="button"
                      className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
                      disabled={!models.data || Boolean(models.error) || importing}
                      aria-label={`从 ${label} 拉取模型`}
                      onClick={() => openFetchForProvider(provider.id)}
                    >
                      <DownloadCloud size={12} aria-hidden />
                      拉取模型
                    </button>
                    <button
                      type="button"
                      className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
                      aria-label={`在 ${label} 下新建模型`}
                      onClick={() => openCreate(provider.id)}
                    >
                      <Plus size={12} aria-hidden />
                      新建
                    </button>
                  </div>
                </div>
                {items.length === 0 ? (
                  <div className="weq-set-row-desc" style={{ padding: '4px 2px' }}>
                    暂无模型，可点右侧「拉取模型」或「新建」添加。
                  </div>
                ) : (
                  <div className="weq-agentlab-provider-list">
                    {items.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="weq-agentlab-provider-item"
                        onClick={() => openEdit(item)}
                      >
                        <span className="weq-agentlab-provider-name">{item.label || item.id}</span>
                        <small>
                          {item.id}
                          {item.thinking ? ` · ${THINKING_MODE_LABELS[item.thinking.mode]}` : ''}
                          {item.capabilities.length ? ` · ${item.capabilities.join(' / ')}` : ''}
                        </small>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </Card>

      {importProvider !== null ? (
        <Modal
          presentation="panel"
          onClose={() => {
            if (!importing) closeImportModal();
          }}
          width={620}
          className="weq-provider-window"
        >
          <div className="weq-provider-modal">
            <header className="weq-provider-modal-head">
              <span className="weq-provider-modal-icon">
                <DownloadCloud size={16} />
              </span>
              <strong>从「{importProviderLabel}」拉取模型</strong>
              <button
                type="button"
                aria-label="关闭"
                className="weq-set-iconbtn weq-provider-modal-close"
                disabled={importing}
                onClick={closeImportModal}
              >
                <X size={16} />
              </button>
            </header>
            <fieldset className="weq-provider-modal-body weq-provider-fields" disabled={importing}>
              {fetching ? (
                <div className="weq-provider-fetch-status" role="status">
                  <Loader2 size={14} className="weq-spin" aria-hidden />
                  <span>正在从「{importProviderLabel}」获取模型列表…</span>
                </div>
              ) : fetchError ? (
                <QueryError
                  message={`获取模型列表失败：${fetchError}`}
                  retryLabel="重试获取"
                  retrying={fetching}
                  onRetry={() => void onFetchModels(importProvider)}
                />
              ) : fetchedEmpty ? (
                <div role="status" className="weq-set-row-desc">
                  服务商没有返回模型，可通过「新建模型」手动填写模型 ID。
                </div>
              ) : fetchedModels?.length === 0 ? (
                <div role="status" className="weq-set-row-desc">
                  该服务商返回的模型均已添加。
                </div>
              ) : fetchedModels?.length ? (
                <div className="weq-provider-fetched">
                  <div className="weq-provider-fetched-head">
                    <span style={{ fontWeight: 600 }}>
                      可导入 {fetchedModels.length} 个模型
                      {fetchQuery.trim() ? `（匹配 ${filteredFetchedModels.length} 个）` : ''}
                    </span>
                    <button
                      type="button"
                      className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
                      disabled={!filteredFetchedModels.length}
                      onClick={() => {
                        const visibleIds = filteredFetchedModels.map((m) => m.id);
                        setCheckedModelIds((current) =>
                          allFilteredChecked
                            ? current.filter((id) => !visibleIds.includes(id))
                            : [...new Set([...current, ...visibleIds])],
                        );
                      }}
                    >
                      {allFilteredChecked ? (
                        <Square size={12} aria-hidden="true" />
                      ) : (
                        <CheckCheck size={12} aria-hidden="true" />
                      )}
                      {allFilteredChecked ? '全不选' : '全选'}
                    </button>
                  </div>
                  {fetchedModels.length > 8 ? (
                    <input
                      type="search"
                      className="weq-set-input"
                      aria-label="筛选拉取到的模型"
                      placeholder="按模型 ID 筛选…"
                      value={fetchQuery}
                      onChange={(event) => setFetchQuery(event.target.value)}
                    />
                  ) : null}
                  {filteredFetchedModels.length === 0 ? (
                    <div role="status" className="weq-set-row-desc">
                      没有匹配的模型。
                    </div>
                  ) : (
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: 6,
                        maxHeight: 240,
                        overflowY: 'auto',
                      }}
                    >
                      <CheckPillGroup
                        options={filteredFetchedModels.map((model) => ({
                          value: model.id,
                          label: model.capabilities.includes('image')
                            ? `${model.id}（生图）`
                            : model.id,
                        }))}
                        selected={checkedModelIds}
                        onChange={setCheckedModelIds}
                      />
                    </div>
                  )}
                </div>
              ) : null}
            </fieldset>
            <div className="weq-provider-modal-actions">
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft"
                disabled={fetching || importing}
                onClick={() => void onFetchModels(importProvider)}
              >
                {fetching ? (
                  <Loader2 size={14} className="weq-spin" />
                ) : (
                  <DownloadCloud size={14} />
                )}
                {fetching ? '正在获取…' : '刷新列表'}
              </button>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary"
                disabled={fetching || importing || !checkedModelIds.length}
                onClick={() => void importFetchedModels()}
              >
                {importing ? '正在导入…' : `导入选中 (${checkedModelIds.length})`}
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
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
              if (!saveModel.isLoading && !probing) void onSave();
            }}
          >
            <header className="weq-provider-modal-head">
              <span className="weq-provider-modal-icon">
                <Layers size={16} strokeWidth={1.8} aria-hidden />
              </span>
              <strong>{editingKey ? '编辑模型' : '新建模型'}</strong>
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
              <Row
                label="所属服务商"
                desc="模型归属已保存的服务商连接配置。"
                control={
                  <FormSelect
                    className="weq-set-input"
                    aria-label="所属服务商"
                    value={form.providerId}
                    disabled={Boolean(editingKey)}
                    onChange={(event) =>
                      update({ providerId: event.target.value, metadata: undefined })
                    }
                  >
                    {(providers.data ?? []).map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {providerLabels.get(provider.id)}
                      </option>
                    ))}
                  </FormSelect>
                }
              />
              <Row
                label="模型 ID"
                desc="服务商接口使用的模型标识符。"
                control={
                  <input
                    className="weq-set-input"
                    aria-label="模型 ID"
                    value={form.id}
                    disabled={Boolean(editingKey)}
                    onChange={(e) => update({ id: e.target.value })}
                    onBlur={() => void inspectCurrentModel()}
                    placeholder={
                      formIsImageOnly ? '如 Kwai-Kolors/Kolors' : '如 deepseek-ai/DeepSeek-V3'
                    }
                  />
                }
              />
              <Row
                label="显示名称"
                control={
                  <input
                    className="weq-set-input"
                    aria-label="模型显示名称"
                    value={form.label}
                    onChange={(e) => update({ label: e.target.value })}
                    placeholder="可选"
                  />
                }
              />
              <Row
                label="能力"
                control={
                  <div
                    className="weq-search-scope weq-provider-model-capabilities"
                    role="group"
                    aria-label="模型能力"
                  >
                    {CAPABILITIES.map(({ value, label, Icon }) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={form.capabilities.includes(value)}
                        onClick={() =>
                          update({
                            capabilities: form.capabilities.includes(value)
                              ? form.capabilities.filter((item) => item !== value)
                              : [...form.capabilities, value],
                          })
                        }
                      >
                        <Icon size={14} aria-hidden />
                        {label}
                      </button>
                    ))}
                  </div>
                }
              />

              {formHasImage ? (
                <>
                  <div className="weq-set-row-desc">
                    生图仅支持 OpenAI 兼容图片生成接口（/images/generations），默认不参与自动探测。
                  </div>
                  <ConnectionTestStatus testKey={imageTestKey} />
                </>
              ) : null}

              {formIsImageOnly ? null : (
                <>
                  <ModelThinkingEditor
                    model={form}
                    update={update}
                    onProbe={() => void probeThinking()}
                    probing={probing}
                  />

                  <button
                    type="button"
                    className="weq-provider-model-summary"
                    aria-expanded={expandedRows.has(form.rowKey)}
                    onClick={() =>
                      setExpandedRows((current) => {
                        const next = new Set(current);
                        if (!next.delete(form.rowKey)) next.add(form.rowKey);
                        return next;
                      })
                    }
                  >
                    <ChevronDown size={13} aria-hidden />
                    <span className="weq-provider-model-summary-title">请求参数</span>
                  </button>
                  <AnimatedDisclosure
                    id={`model-request-${form.rowKey}`}
                    open={expandedRows.has(form.rowKey)}
                    keepMounted
                  >
                    <ModelRequestFields model={form} update={update} />
                  </AnimatedDisclosure>
                </>
              )}
            </fieldset>

            <div className="weq-provider-modal-actions">
              <button
                type="submit"
                className="weq-set-btn weq-set-btn-primary"
                disabled={saveModel.isLoading || probing}
              >
                <Save size={14} />
                保存模型
              </button>
              {formHasImage ? (
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-soft"
                  onClick={onTestImage}
                  disabled={testingImage}
                >
                  {testingImage ? <Loader2 size={14} className="weq-spin" /> : <Play size={14} />}
                  {testingImage ? '测试中…' : '测试生图'}
                </button>
              ) : null}
              {editingKey ? (
                <button
                  data-danger="outline"
                  type="button"
                  className="weq-set-btn weq-set-btn-soft"
                  onClick={() => void onDelete()}
                  disabled={deleteModel.isLoading}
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
