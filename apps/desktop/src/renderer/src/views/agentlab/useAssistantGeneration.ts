import { isDefaultModelSelection, modelSelectionKey } from '@weq/agentlab/model-selection';
import type { AssistantConfig, AssistantSessionGeneration } from '@weq/service';
import { useConversationModels } from '../../components/settings/useConversationModels';
import { providerDisplayLabels } from '../../lib/providerDisplayLabels';
import { reasoningEffortOptions } from '../../lib/reasoningEffortOptions';

export type AssistantGenerationProps = {
  defaults?: AssistantConfig;
  selection: AssistantSessionGeneration;
  disabled: boolean;
  onChange: (patch: AssistantSessionGeneration) => void;
};

export function useAssistantGeneration({
  defaults,
  selection,
  disabled,
  onChange,
}: AssistantGenerationProps) {
  const { findModel, models: modelList, providers } = useConversationModels();
  const defaultModel = findModel(defaults?.model);
  const defaultLabel = defaultModel?.label || defaultModel?.id;
  const model = selection.model ?? defaults?.model;
  const activeModel = findModel(model);
  const modelLevels = reasoningEffortOptions(activeModel);
  const levels = modelLevels.length > 0 ? ['', ...modelLevels] : [];
  const defaultLevel = defaults?.reasoningEffort?.trim() ?? '';
  const inheritedLevel = defaultLevel && modelLevels.includes(defaultLevel) ? defaultLevel : '';
  const effort = selection.reasoningEffort?.trim() ?? '';
  const chosenKey = modelSelectionKey(selection.model);
  const labels = providerDisplayLabels(providers.data ?? []);
  const availableModels = (modelList.data ?? []).filter((item) =>
    item.capabilities.includes('chat'),
  );
  const providerName = (providerId: string) =>
    labels.get(providerId) ?? providers.data?.find((p) => p.id === providerId)?.name ?? providerId;
  const models = availableModels.map((item) => ({
    ref: { providerId: item.providerId, model: item.id },
    label: `${item.label || item.id} · ${providerName(item.providerId)}`,
    summary: item.label || item.id,
  }));
  const chosen = models.find((item) => modelSelectionKey(item.ref) === chosenKey);
  const modelOptions = [
    { value: '', label: defaultLabel ? `跟随默认（${defaultLabel}）` : '跟随默认' },
    ...models.map((item) => ({ value: modelSelectionKey(item.ref), label: item.label })),
  ];
  const selectedModel =
    selection.model && !isDefaultModelSelection(selection.model)
      ? selection.model.model
      : undefined;
  if (selectedModel && !chosen)
    modelOptions.push({ value: chosenKey, label: `${selectedModel}（不可用）` });

  const modelChoice = {
    value: chosenKey,
    summary: chosen?.summary ?? selectedModel ?? defaultLabel ?? '跟随默认',
    options: modelOptions,
    disabled: disabled || providers.isLoading,
    onChange: (value: string) => {
      if (value === chosenKey) return;
      const next = models.find((item) => modelSelectionKey(item.ref) === value)?.ref ?? null;
      const supported = reasoningEffortOptions(findModel(next ?? defaults?.model));
      onChange({
        model: next,
        ...(effort && !supported.includes(effort) ? { reasoningEffort: null } : {}),
      });
    },
  };

  const effortSlider = {
    resetKey: chosenKey,
    levels,
    value: effort && modelLevels.includes(effort) ? effort : inheritedLevel,
    disabled: disabled || providers.isLoading || modelList.isLoading,
    onChange: (value: string) => onChange({ reasoningEffort: value || null }),
  };

  return { modelChoice, effortSlider };
}
