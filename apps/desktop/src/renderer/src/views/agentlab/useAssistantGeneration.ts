import { isDefaultModelSelection, modelSelectionKey } from '@weq/agentlab/model-selection';
import type { AssistantConfig, AssistantSessionGeneration } from '@weq/service';
import { useConversationModels } from '../../components/settings/useConversationModels';
import { providerDisplayLabels } from '../../lib/providerDisplayLabels';
import { reasoningEffortOptions } from '../../lib/reasoningEffortOptions';

const OFF = 'off';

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
  const { findModel, providers } = useConversationModels();
  const defaultModel = findModel(defaults?.model);
  const defaultLabel = defaultModel?.label || defaultModel?.id;
  const model = selection.model ?? defaults?.model;
  const activeModel = findModel(model);
  const declared = activeModel?.reasoningEfforts;
  const requestedEffort = defaults?.reasoningEffort ?? OFF;
  const inheritedEffort = declared && !declared.includes(requestedEffort) ? OFF : requestedEffort;
  const effort = selection.reasoningEffort ?? '';
  const chosenKey = modelSelectionKey(selection.model);
  const labels = providerDisplayLabels(providers.data ?? []);
  const models = (providers.data ?? []).flatMap((provider) =>
    provider.models
      .filter((item) => item.capabilities.includes('chat'))
      .map((item) => ({
        ref: { providerId: provider.id, model: item.id },
        label: `${item.label || item.id} · ${labels.get(provider.id) ?? provider.name}`,
        summary: item.label || item.id,
      })),
  );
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
      const supported = findModel(next ?? defaults?.model)?.reasoningEfforts;
      onChange({
        model: next,
        ...(effort && effort !== OFF && supported && !supported.includes(effort)
          ? { reasoningEffort: null }
          : {}),
      });
    },
  };

  const effortSlider = {
    resetKey: chosenKey,
    inherited: inheritedEffort,
    levels: [...new Set(['', OFF, ...reasoningEffortOptions(activeModel)])],
    value: effort,
    disabled: disabled || providers.isLoading,
    onChange: (value: string) => onChange({ reasoningEffort: value || null }),
  };

  return { modelChoice, effortSlider };
}
