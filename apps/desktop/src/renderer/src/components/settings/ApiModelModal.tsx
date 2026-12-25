import { useCallback, useMemo, useRef, useState, type ReactElement } from 'react';
import { ChevronDown, FlaskConical, Layers, Loader2, Play, Save, Trash2, X } from 'lucide-react';
import { readModelRequestProperties } from '@weq/agentlab/model-metadata';
import {
  deriveThinkingFromMetadata,
  THINKING_MODE_LABELS,
  THINKING_MODES,
  THINKING_OFF,
  THINKING_ON,
  thinkingLevelLabel,
} from '@weq/agentlab/thinking';
import type {
  AgentLabModelConfig,
  AgentLabProviderConfig,
  AgentLabThinkingConfig,
  AgentLabThinkingMode,
  ModelMetadata,
  ModelRequestProperties,
} from '@weq/agentlab';
import { trpc, client } from '../../trpc/client';
import { useAppDialog } from '../../lib/dialogUtils';
import { Modal } from '../../components/Dialog';
import { FormSelect } from '../FormSelect';
import { Row } from './controls';
import { useDraftClose } from '../../lib/draftClose';
import { AnimatedDisclosure } from '../AnimatedDisclosure';
import { ConnectionTestStatus } from './ConnectionTestStatus';
import {
  connectionTestKey,
  runConnectionTest,
  useConnectionTestTasks,
} from '../../lib/connectionTestTask';
import { useToastApi } from '../Toast.shared';
import {
  CAPABILITIES,
  candidateThinkingLevels,
  isImageOnlyModel,
  parseTokenCount,
  thinkingForMode,
  type Capability,
} from './apiServiceHelpers';

const TOKEN_FIELDS = [
  ['contextWindowTokens', '上下文窗口（Token）'],
  ['maxOutputTokens', '最大输出（Token）'],
] as const;
type TokenField = (typeof TOKEN_FIELDS)[number][0];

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
};

function initialModelForm(model: AgentLabModelConfig | null, defaultProviderId: string): ModelForm {
  if (model) {
    return {
      rowKey: crypto.randomUUID(),
      providerId: model.providerId,
      id: model.id,
      label: model.label ?? '',
      capabilities: [...(model.capabilities as Capability[])],
      thinking: model.thinking,
      metadata: model.metadata,
      overrides: model.overrides,
    };
  }
  return {
    rowKey: crypto.randomUUID(),
    providerId: defaultProviderId,
    id: '',
    label: '',
    capabilities: [],
    thinking: undefined,
  };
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
    : candidateThinkingLevels(model.metadata, (mode || 'reasoning_effort') as AgentLabThinkingMode);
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
                {THINKING_MODE_LABELS[item] === item
                  ? item
                  : `${THINKING_MODE_LABELS[item]}（${item}）`}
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

export function ApiModelModal({
  model,
  defaultProviderId,
  providers,
  providerLabels,
  onSaved,
  onDeleted,
  onClose,
}: {
  model: AgentLabModelConfig | null;
  defaultProviderId: string;
  providers: readonly AgentLabProviderConfig[];
  providerLabels: ReadonlyMap<string, string>;
  onSaved: () => Promise<void>;
  onDeleted: () => Promise<void>;
  onClose: () => void;
}): ReactElement {
  const dialog = useAppDialog();
  const notificationToast = useToastApi();
  const saveModel = trpc.bootstrap.saveAgentLabModel.useMutation();
  const deleteModel = trpc.bootstrap.deleteAgentLabModel.useMutation();
  const fetchModels = trpc.bootstrap.fetchAgentLabModels.useMutation();

  const editingKey = model ? JSON.stringify([model.providerId, model.id]) : null;
  const [form, setForm] = useState<ModelForm>(() => initialModelForm(model, defaultProviderId));
  const formRef = useRef(form);
  formRef.current = form;
  const [probing, setProbing] = useState(false);
  const [requestExpanded, setRequestExpanded] = useState(() => Boolean(model));

  const providerById = useMemo(
    () => new Map(providers.map((item) => [item.id, item])),
    [providers],
  );
  const formHasImage = form.capabilities.includes('image');
  const formIsImageOnly = isImageOnlyModel(form.capabilities);
  const imageTestKey = connectionTestKey('image', `${form.providerId}:${form.id}`);
  const testingImage = useConnectionTestTasks((state) => state.running.has(imageTestKey));
  const guard = useDraftClose(
    onClose,
    form,
    saveModel.isLoading || deleteModel.isLoading || probing,
  );

  const update = useCallback((patch: Partial<ModelForm>): void => {
    setForm((current) => {
      const next = {
        ...(patch.id === undefined ? current : { ...current, metadata: undefined }),
        ...patch,
      };
      formRef.current = next;
      return next;
    });
  }, []);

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
      if (!current.providerId) throw new Error('请先添加并选择服务商。');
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
      await onSaved();
      dialog.success('已保存', `模型「${current.id.trim()}」配置已更新`);
      onClose();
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
      await onDeleted();
      dialog.success('已删除', `模型「${current.id}」已移除`);
      onClose();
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
    const label = `${provider.name || '生图'} / ${modelId}`;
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
                {providers.map((provider) => (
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
                aria-expanded={requestExpanded}
                onClick={() => setRequestExpanded((open) => !open)}
              >
                <ChevronDown size={13} className="weq-provider-model-chevron" aria-hidden />
                <span className="weq-provider-model-summary-title">请求参数</span>
              </button>
              <AnimatedDisclosure
                id={`model-request-${form.rowKey}`}
                open={requestExpanded}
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
  );
}
