import { FormSelect } from '../FormSelect';
import { isThinkingStrategy, resolveThinkingLevel } from '@weq/agentlab/thinking';
import {
  effortOptionLabel,
  effortStrategyLabel,
  REASONING_EFFORT_STRATEGIES,
  reasoningEffortOptions,
} from '../../lib/reasoningEffortOptions';
import type { AgentLabModelSelection } from '@weq/agentlab/model-selection';
import { isDefaultModelSelection, modelSelectionKey } from '@weq/agentlab/model-selection';
import { trpc } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';
import { providerDisplayLabels } from '../../lib/providerDisplayLabels';
import { Row, QueryError } from './controls';
import { DEFAULT_API_MODEL_LABELS, useDefaultApiModel } from './useDefaultApiModel';

/** AI 功能页的相同模型项目保持相同位置、文案与对应能力的默认模型选项。 */
export function ApiModelRow({
  settingId,
  lastError,
  indent,
  rowLabel = '服务商与模型',
  description = '使用所选服务商与模型处理消息文本。',
  ...props
}: {
  settingId: string;
  lastError?: string | null;
  value: AgentLabModelSelection | null;
  onChange: (value: AgentLabModelSelection | null) => void;
  label: string;
  rowLabel?: string;
  capability?: 'chat' | 'embedding' | 'vision' | 'image';
  allowDefault?: boolean;
  disabled?: boolean;
  indent?: boolean;
  description?: string;
}) {
  return (
    <Row
      settingId={settingId}
      indent={indent}
      label={rowLabel}
      desc={`${description}${lastError ? ` 最近调用失败：${lastError}` : ''}`}
      control={<ApiModelSelect {...props} allowDefault={props.allowDefault ?? true} />}
    />
  );
}

/** 展示模型真实支持的思考档位；无档位时禁用选择，不适用旧值保留原样提示。 */
export function ApiReasoningEffortRow({
  settingId,
  indent,
  label = '思考强度',
  ariaLabel,
  model,
  capability = 'chat',
  effort,
  description,
  emptyModelDesc,
  disabled = false,
  onChange,
}: {
  settingId?: string;
  indent?: boolean;
  label?: string;
  ariaLabel?: string;
  model: AgentLabModelSelection | null;
  capability?: 'chat' | 'vision';
  effort: string;
  description?: string;
  emptyModelDesc?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const active = useTabActive();
  const models = trpc.bootstrap.listAgentLabModels.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
  });
  const defaultModel = useDefaultApiModel(capability, true);
  const usesDefault = !model || isDefaultModelSelection(model);
  const ref = usesDefault ? defaultModel.data?.ref : model;
  const loading =
    models.isLoading || (usesDefault && defaultModel.isFetching && !defaultModel.data);
  const loadError = Boolean(models.error || (usesDefault && defaultModel.error));
  const selectedModel =
    ref &&
    models.data?.find(
      (item) =>
        item.providerId === ref.providerId &&
        item.id === ref.model &&
        item.capabilities?.includes(capability) !== false,
    );
  const options = reasoningEffortOptions(selectedModel);
  const strategyEffort = isThinkingStrategy(effort);
  const strategyResolved =
    selectedModel && options.length > 0 && strategyEffort
      ? resolveThinkingLevel(selectedModel.thinking, effort)
      : null;
  const strategyUnresolved =
    Boolean(selectedModel) && options.length > 0 && strategyEffort && !strategyResolved;
  const storedEffort =
    Boolean(selectedModel) &&
    options.length > 0 &&
    Boolean(effort) &&
    !strategyEffort &&
    !options.includes(effort);
  const value =
    storedEffort || strategyEffort ? effort : options.length ? effort || options[0]! : '';
  const emptyOptionLabel = loading
    ? '读取中…'
    : loadError
      ? '读取失败'
      : !selectedModel
        ? usesDefault
          ? '未设置默认模型'
          : '未选择模型'
        : '未配置思考档位';
  const desc = storedEffort
    ? `当前保存的「${effortOptionLabel(effort)}」不被此模型支持，实际不会发送思考参数；请重新选择。`
    : strategyUnresolved
      ? '当前模型没有匹配此策略的思考档位，实际不会发送思考参数。'
      : !selectedModel && emptyModelDesc
        ? emptyModelDesc
        : selectedModel && !options.length
          ? '此模型未配置思考档位。'
          : description;

  return (
    <Row
      settingId={settingId}
      indent={indent}
      label={label}
      desc={desc}
      control={
        <FormSelect
          className="weq-set-input"
          aria-label={ariaLabel ?? label}
          value={options.length > 0 ? value : ''}
          disabled={disabled || loading || options.length === 0}
          onChange={(event) => onChange(event.target.value)}
        >
          {options.length === 0 ? (
            <option value="" data-placeholder disabled>
              {emptyOptionLabel}
            </option>
          ) : (
            REASONING_EFFORT_STRATEGIES.map((item) => (
              <option value={item} key={item}>
                {effortStrategyLabel(item, selectedModel?.thinking)}
              </option>
            ))
          )}
          {options.map((item) => (
            <option value={item} key={item}>
              {effortOptionLabel(item)}
            </option>
          ))}
          {storedEffort ? (
            <option value={effort} disabled>
              {effortOptionLabel(effort)}（当前不适用）
            </option>
          ) : null}
        </FormSelect>
      }
    />
  );
}

export function ApiModelSelect({
  value,
  onChange,
  label,
  disabled = false,
  capability = 'chat',
  emptyLabel = '未选择',
  required = false,
  allowDefault = true,
  allowEmpty = false,
}: {
  value: AgentLabModelSelection | null;
  onChange: (value: AgentLabModelSelection | null) => void;
  label: string;
  disabled?: boolean;
  capability?: 'chat' | 'embedding' | 'vision' | 'image';
  emptyLabel?: string;
  required?: boolean;
  allowDefault?: boolean;
  allowEmpty?: boolean;
}) {
  const active = useTabActive();
  const providers = trpc.bootstrap.listAgentLabProviders.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
  });
  const models = trpc.bootstrap.listAgentLabModels.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
  });
  const defaultModel = useDefaultApiModel(capability, allowDefault);
  const defaultModelLabel = DEFAULT_API_MODEL_LABELS[capability];
  const modelsByProvider = new Map<string, NonNullable<typeof models.data>>();
  for (const model of models.data ?? []) {
    if (!model.capabilities?.includes(capability)) continue;
    const existing = modelsByProvider.get(model.providerId);
    modelsByProvider.set(model.providerId, existing ? [...existing, model] : [model]);
  }
  const groups = (providers.data ?? [])
    .map((provider) => ({
      ...provider,
      models: modelsByProvider.get(provider.id) ?? [],
    }))
    .filter((provider) => provider.models.length > 0);
  const key = modelSelectionKey;
  const groupLabels = providerDisplayLabels(providers.data ?? []);
  const options = groups.flatMap((provider) =>
    provider.models.map((model) => ({ providerId: provider.id, model: model.id })),
  );
  const inherited = isDefaultModelSelection(value) || (!value && allowDefault && !allowEmpty);
  const missing = value && !inherited && !options.some((option) => key(option) === key(value));
  const defaultRef = defaultModel.data?.ref;
  const defaultLabel = defaultModel.error
    ? '读取失败'
    : !defaultModel.data
      ? '读取中'
      : !defaultRef
        ? '未配置'
        : `${defaultRef.model}${defaultModel.data?.available && options.some((option) => key(option) === key(defaultRef)) ? '' : '（不可用）'}`;
  const defaultOptionLabel = `默认（当前：${defaultLabel}）`;
  return (
    <div className="weq-api-model-field">
      <FormSelect
        className="weq-set-input"
        aria-label={label}
        title={
          inherited
            ? defaultOptionLabel
            : value && !isDefaultModelSelection(value)
              ? value.model
              : emptyLabel
        }
        value={inherited ? key({ useDefault: true }) : key(value)}
        disabled={disabled || providers.isLoading}
        onChange={(event) =>
          onChange(
            allowDefault && event.target.value === key({ useDefault: true })
              ? { useDefault: true }
              : (options.find((option) => key(option) === event.target.value) ?? null),
          )
        }
      >
        {!allowDefault || allowEmpty ? (
          <option value="" data-placeholder={!allowEmpty || undefined} disabled={required}>
            {emptyLabel}
          </option>
        ) : null}
        {allowDefault || inherited ? (
          <option value={key({ useDefault: true })}>{defaultOptionLabel}</option>
        ) : null}
        {missing && value ? (
          <option value={key(value)}>
            {providers.isLoading || providers.error ? '已保存' : '已保存但不可用'}：
            {value.providerId} · {value.model}
          </option>
        ) : null}
        {groups.map((provider) => (
          <optgroup key={provider.id} label={groupLabels.get(provider.id)}>
            {provider.models.map((model) => (
              <option key={model.id} value={key({ providerId: provider.id, model: model.id })}>
                {model.label || model.id}
                {groups.length > 1 ? ` · ${groupLabels.get(provider.id)}` : ''}
              </option>
            ))}
          </optgroup>
        ))}
      </FormSelect>
      {providers.error ? (
        <QueryError
          message={`模型列表读取失败：${providers.error.message}`}
          retryLabel="重新读取模型列表"
          retrying={providers.isFetching}
          onRetry={() => void providers.refetch()}
        />
      ) : null}
      {allowDefault && defaultModel.error ? (
        <QueryError
          message={`${defaultModelLabel}读取失败：${defaultModel.error.message}`}
          retryLabel={`重新读取${defaultModelLabel}`}
          retrying={defaultModel.isFetching}
          onRetry={() => void defaultModel.refetch()}
        />
      ) : null}
    </div>
  );
}
