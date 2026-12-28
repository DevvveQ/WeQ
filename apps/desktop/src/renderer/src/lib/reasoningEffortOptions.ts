import {
  resolveThinkingLevel,
  THINKING_BALANCED,
  THINKING_LOWEST,
  THINKING_PREFER_OFF,
  thinkingLevelLabel,
  type ThinkingStrategy,
} from '@weq/agentlab/thinking';
import type { AgentLabThinkingConfig } from '@weq/agentlab';

export const REASONING_EFFORT_STRATEGIES: readonly ThinkingStrategy[] = [
  THINKING_PREFER_OFF,
  THINKING_LOWEST,
  THINKING_BALANCED,
];

/** 模型真实支持的思考档位（来自模型配置的 thinking.levels）；无配置返回空数组。 */
export function reasoningEffortOptions(model?: { thinking?: { levels?: string[] } } | null) {
  return model?.thinking?.levels ?? [];
}

/** 档位显示文案：off → 关闭，on → 开启，策略值用中文，其余原样。 */
export function effortOptionLabel(level: string) {
  return thinkingLevelLabel(level);
}

/** 策略项显示文案：附带当前模型下实际解析到的档位。 */
export function effortStrategyLabel(
  strategy: ThinkingStrategy,
  thinking?: AgentLabThinkingConfig | null,
) {
  const base = thinkingLevelLabel(strategy);
  const resolved = resolveThinkingLevel(thinking ?? undefined, strategy);
  if (!resolved) return base;
  return `${base}（当前：${thinkingLevelLabel(resolved)}）`;
}
