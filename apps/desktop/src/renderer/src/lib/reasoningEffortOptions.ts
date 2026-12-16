import { thinkingLevelLabel } from '@weq/agentlab/thinking';

/** 模型真实支持的思考档位（来自模型配置的 thinking.levels）；无配置返回空数组。 */
export function reasoningEffortOptions(model?: { thinking?: { levels?: string[] } } | null) {
  return model?.thinking?.levels ?? [];
}

/** 档位显示文案：off → 关闭，on → 开启，其余原样。 */
export function effortOptionLabel(level: string) {
  return thinkingLevelLabel(level);
}
