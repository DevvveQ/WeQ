import {
  metadataThinkingLevels,
  PRESET_THINKING_LEVELS,
  THINKING_OFF,
  THINKING_ON,
} from '@weq/agentlab/thinking';
import type {
  AgentLabModelCapability,
  AgentLabModelConfig,
  AgentLabThinkingConfig,
  AgentLabThinkingMode,
  ModelMetadata,
} from '@weq/agentlab';
import { Image, ImagePlus, Layers, MessageSquare, type LucideIcon } from 'lucide-react';

export type Capability = AgentLabModelCapability;

export const CAPABILITIES: { value: Capability; label: string; Icon: LucideIcon }[] = [
  { value: 'chat', label: '聊天', Icon: MessageSquare },
  { value: 'vision', label: '视觉', Icon: Image },
  { value: 'embedding', label: '向量', Icon: Layers },
  { value: 'image', label: '生图', Icon: ImagePlus },
];

export const CAPABILITY_LABELS: Record<Capability, string> = {
  chat: '聊天',
  vision: '视觉',
  embedding: '向量',
  image: '生图',
};

export function isImageOnlyModel(capabilities: readonly Capability[]): boolean {
  return capabilities.length > 0 && capabilities.every((capability) => capability === 'image');
}

export function pickProviderTestModel(
  models: readonly AgentLabModelConfig[],
  providerId: string,
): {
  providerModels: AgentLabModelConfig[];
  testModel: AgentLabModelConfig | undefined;
  hasOnlyImageModels: boolean;
} {
  const providerModels = models.filter((m) => m.providerId === providerId);
  const nonImageModels = providerModels.filter((m) => !isImageOnlyModel(m.capabilities));
  const testModel =
    nonImageModels.find((m) => m.capabilities.includes('chat')) ??
    nonImageModels.find((m) => m.capabilities.includes('vision')) ??
    nonImageModels[0];
  return {
    providerModels,
    testModel,
    hasOnlyImageModels: providerModels.length > 0 && nonImageModels.length === 0,
  };
}

export function parseTokenCount(input: string): number | undefined {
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

/** 根据元数据推导候选档位：元数据给了命名档位就用它，否则用固定预设。 */
export function candidateThinkingLevels(
  metadata: ModelMetadata | undefined,
  mode: AgentLabThinkingMode,
): string[] {
  if (mode === 'thinking_type' || mode === 'enable_thinking') return [THINKING_OFF, THINKING_ON];
  const fromMetadata = metadataThinkingLevels(metadata);
  return fromMetadata.length ? fromMetadata : [...PRESET_THINKING_LEVELS];
}

export function thinkingForMode(
  metadata: ModelMetadata | undefined,
  mode: AgentLabThinkingMode | '',
): AgentLabThinkingConfig | undefined {
  if (!mode) return undefined;
  if (mode === 'thinking_type' || mode === 'enable_thinking') {
    return { mode, levels: [THINKING_OFF, THINKING_ON] };
  }
  const levels = candidateThinkingLevels(metadata, mode);
  return { mode, levels: levels.includes(THINKING_OFF) ? levels : [...levels] };
}

export function formatTimeoutSeconds(timeoutMs: number): string {
  const seconds = timeoutMs / 1000;
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(3).replace(/\.?0+$/, '')}s`;
}
