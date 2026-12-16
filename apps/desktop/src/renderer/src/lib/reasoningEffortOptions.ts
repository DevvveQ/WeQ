const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** 仅供界面选择。空数组表示模型明确没有兼容档位，缺少声明时才提供通用选项。 */
export function reasoningEffortOptions(model?: { reasoningEfforts?: string[] } | null) {
  return model ? (model.reasoningEfforts ?? DEFAULT_EFFORTS) : [];
}
