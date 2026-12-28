import type {
  AgentLabEndpoint,
  AgentLabThinkingConfig,
  AgentLabThinkingMode,
  ModelMetadata,
  ModelReasoningControl,
} from './types';

/**
 * 四种 OpenAI 兼容思考参数格式（与 MaiBot 对齐）：
 * - thinking_type：`thinking: { type: 'enabled' | 'disabled' }`
 * - enable_thinking：`enable_thinking: true | false`
 * - reasoning_effort_nested：`reasoning: { effort: <level> }`
 * - reasoning_effort：`reasoning_effort: <level>`
 */
export const THINKING_MODES: AgentLabThinkingMode[] = [
  'thinking_type',
  'enable_thinking',
  'reasoning_effort_nested',
  'reasoning_effort',
];

export const THINKING_MODE_LABELS: Record<AgentLabThinkingMode, string> = {
  thinking_type: 'thinking.type',
  enable_thinking: 'enable_thinking',
  reasoning_effort_nested: 'reasoning.effort',
  reasoning_effort: 'reasoning_effort',
};

/** 模型元数据未给出档位时的固定候选档位（从低到高）。 */
export const PRESET_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** 关闭思考的特殊档位。 */
export const THINKING_OFF = 'off';
/** 纯开关型模式（没有命名档位）的开启档位。 */
export const THINKING_ON = 'on';
/** 跨模型策略：优先关闭思考（off / none），不支持关闭时退到最低档。 */
export const THINKING_PREFER_OFF = 'prefer_off';
/** 跨模型策略：跳过关闭档（off / none），取模型支持的最低开启档。 */
export const THINKING_LOWEST = 'lowest';
/** 跨模型策略：跳过关闭档（off / none），优先取 medium，否则取开启档位的中位档（开关型取 on）。 */
export const THINKING_BALANCED = 'balanced';
/** 思考档位固定成本序（低 → 高）；用于策略解析，避免受界面勾选顺序影响。 */
export const THINKING_COST_ORDER = [
  'off',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type ThinkingStrategy =
  | typeof THINKING_PREFER_OFF
  | typeof THINKING_LOWEST
  | typeof THINKING_BALANCED;

export function isThinkingStrategy(level: string | null | undefined): level is ThinkingStrategy {
  return level === THINKING_PREFER_OFF || level === THINKING_LOWEST || level === THINKING_BALANCED;
}

function rankThinkingLevel(level: string): number {
  const index = (THINKING_COST_ORDER as readonly string[]).indexOf(level);
  return index >= 0 ? index : THINKING_COST_ORDER.length;
}

function sortByThinkingCost(levels: readonly string[]): string[] {
  return [...new Set(levels)].sort((a, b) => rankThinkingLevel(a) - rankThinkingLevel(b));
}

function pickCheapestLevel(levels: readonly string[]): string | null {
  return sortByThinkingCost(levels)[0] ?? null;
}

function pickBalancedLevel(levels: readonly string[]): string | null {
  const sorted = sortByThinkingCost(levels);
  if (!sorted.length) return null;
  if (sorted.includes('medium')) return 'medium';
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? null;
}

/** 所有可能出现在请求体里的思考字段名。 */
export const THINKING_PARAMETER_KEYS = [
  'thinking',
  'enable_thinking',
  'reasoning_effort',
  'reasoning',
] as const;

const MODE_PARAMETER_KEYS: Record<AgentLabThinkingMode, readonly string[]> = {
  thinking_type: ['thinking'],
  enable_thinking: ['enable_thinking'],
  reasoning_effort_nested: ['reasoning'],
  reasoning_effort: ['reasoning_effort'],
};

/** 模式对应的请求体字段名；用于错误回退与测试断言。 */
export function thinkingParameterKeys(mode: AgentLabThinkingMode): readonly string[] {
  return MODE_PARAMETER_KEYS[mode];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** 从请求体中删除指定思考字段；保留 `reasoning` 里的其它键。 */
export function stripThinkingParameters(
  body: Record<string, unknown>,
  mode?: AgentLabThinkingMode,
): boolean {
  let changed = false;
  const keys = mode ? MODE_PARAMETER_KEYS[mode] : THINKING_PARAMETER_KEYS;
  for (const key of keys) {
    if (!Object.hasOwn(body, key)) continue;
    if (key === 'reasoning' && isRecord(body.reasoning)) {
      const next = { ...body.reasoning };
      delete next.effort;
      if (Object.keys(next).length) {
        body.reasoning = next;
      } else {
        delete body.reasoning;
      }
    } else {
      delete body[key];
    }
    changed = true;
  }
  return changed;
}

/**
 * 把选定档位写进请求体。level 为 `off` 表示显式关闭；其它值为启用并携带该档位
 * （`on` 或开关型模式只开不描述档位）。返回是否修改了 body。
 */
export function applyThinkingParameters(
  body: Record<string, unknown>,
  thinking: AgentLabThinkingConfig | undefined,
  level: string | null | undefined,
): boolean {
  if (!thinking || !level) return false;
  const off = level === THINKING_OFF;
  if (off && !thinking.levels.includes(THINKING_OFF)) return false;
  switch (thinking.mode) {
    case 'thinking_type':
      body.thinking = { type: off ? 'disabled' : 'enabled' };
      return true;
    case 'enable_thinking':
      body.enable_thinking = !off;
      return true;
    case 'reasoning_effort_nested': {
      const existing = isRecord(body.reasoning) ? { ...body.reasoning } : {};
      existing.effort = off ? 'none' : level;
      body.reasoning = existing;
      return true;
    }
    case 'reasoning_effort':
      body.reasoning_effort = off ? 'off' : level;
      return true;
  }
}

/**
 * 依据模型元数据推导默认思考配置（mode + 档位）。
 * 规则：
 * - effort 控件有字符串档位 → `reasoning_effort`；
 * - toggle / 布尔 thinking.values / adaptive 控件 → `thinking_type`；
 * - 无法映射（无控件或仅 budget）返回 undefined。
 * 档位集合不在此处猜测：缺失时由界面提供固定预设候选。
 */
export function deriveThinkingFromMetadata(
  metadata: ModelMetadata | undefined,
): Pick<AgentLabThinkingConfig, 'mode'> | undefined {
  const reasoning = metadata?.reasoning;
  if (!reasoning || reasoning.supported === false) return undefined;
  const controls = reasoning.controls;
  const effort = controls.find((control) => control.kind === 'effort');
  if (effort && Array.isArray(effort.values)) {
    const levels = effort.values.filter((value): value is string => typeof value === 'string');
    if (levels.length) return { mode: 'reasoning_effort' };
  }
  if (controls.some((control) => control.kind === 'toggle' || control.kind === 'adaptive')) {
    return { mode: 'thinking_type' };
  }
  return undefined;
}

/** 从元数据里提取可直接作为档位的字符串（只取命名 effort 控件）。 */
export function metadataThinkingLevels(metadata: ModelMetadata | undefined): string[] {
  const effort = metadata?.reasoning.controls.find((control) => control.kind === 'effort');
  if (!effort || !Array.isArray(effort.values)) return [];
  return [
    ...new Set(
      effort.values.filter(
        (value): value is string => typeof value === 'string' && value.trim().length > 0,
      ),
    ),
  ];
}

/** 元数据中已知的思考控制（供界面展示，不作为请求参数发送）。 */
export function metadataReasoningControls(
  metadata: ModelMetadata | undefined,
): ModelReasoningControl[] {
  return metadata?.reasoning.controls ?? [];
}

/** 纯开关型模式只保留 on/off 两个值；其它模式依赖档位列表。 */
export function isToggleOnlyMode(mode: AgentLabThinkingMode): boolean {
  return mode === 'thinking_type' || mode === 'enable_thinking';
}

/**
 * 把用户请求的档位解析为当前模型思考配置可发送的实际档位。
 * - 空 / `off` 且模型不支持关闭：返回 null（不发送思考字段）；
 * - `off` 且模型支持关闭：返回 'off'（发送关闭参数）；
 * - `prefer_off`：按固定成本序优先取 `off` / `none`，否则取最低档；
 * - `lowest`：跳过 `off` / `none`，按固定成本序取最低开启档（开关型取 `on`）；
 * - `balanced`：跳过 `off` / `none`，优先取 `medium`，否则取开启档位的中位档（开关型取 `on`）；
 * - 其它值必须在 levels 中，否则返回 null。
 */
export function resolveThinkingLevel(
  thinking: AgentLabThinkingConfig | undefined,
  requested: string | null | undefined,
): string | null {
  if (!thinking?.levels.length) return null;
  const raw = typeof requested === 'string' ? requested.trim() : '';
  if (!raw) return null;
  if (raw === THINKING_PREFER_OFF) {
    if (isToggleOnlyMode(thinking.mode)) {
      if (thinking.levels.includes(THINKING_OFF)) return THINKING_OFF;
      return thinking.levels.includes(THINKING_ON) ? THINKING_ON : null;
    }
    return pickCheapestLevel(thinking.levels);
  }
  if (raw === THINKING_LOWEST) {
    if (isToggleOnlyMode(thinking.mode)) {
      if (thinking.levels.includes(THINKING_ON)) return THINKING_ON;
      return null;
    }
    return pickCheapestLevel(
      thinking.levels.filter((level) => level !== THINKING_OFF && level !== 'none'),
    );
  }
  if (raw === THINKING_BALANCED) {
    if (isToggleOnlyMode(thinking.mode)) {
      if (thinking.levels.includes(THINKING_ON)) return THINKING_ON;
      return null;
    }
    return pickBalancedLevel(
      thinking.levels.filter((level) => level !== THINKING_OFF && level !== 'none'),
    );
  }
  if (raw === THINKING_OFF) {
    return thinking.levels.includes(THINKING_OFF) ? THINKING_OFF : null;
  }
  return thinking.levels.includes(raw) ? raw : null;
}

/** 从 endpoint 的 thinking 配置解析本次实际发送档位（endpoint.reasoningEffort 为请求值）。 */
export function endpointThinkingLevel(endpoint: AgentLabEndpoint): string | null {
  return resolveThinkingLevel(endpoint.thinking, endpoint.reasoningEffort);
}

/** 界面展示用的档位文案：off → 关闭，on → 开启，策略值用中文，其余原样。 */
export function thinkingLevelLabel(level: string): string {
  if (level === THINKING_OFF) return '关闭';
  if (level === THINKING_ON) return '开启';
  if (level === THINKING_PREFER_OFF) return '自动关闭';
  if (level === THINKING_LOWEST) return '低思考';
  if (level === THINKING_BALANCED) return '中等思考';
  return level;
}

/** 规范化思考配置；无效返回 undefined。 */
export function normalizeThinkingConfig(value: unknown): AgentLabThinkingConfig | undefined {
  if (!isRecord(value)) return undefined;
  const mode = value.mode;
  if (typeof mode !== 'string' || !THINKING_MODES.includes(mode as AgentLabThinkingMode))
    return undefined;
  const rawLevels = Array.isArray(value.levels) ? value.levels : [];
  const levels = [
    ...new Set(
      rawLevels
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && item.length <= 64),
    ),
  ];
  if (!levels.length) return undefined;
  return { mode: mode as AgentLabThinkingMode, levels };
}

/** 是否声明了思考配置（含档位）。 */
export function hasThinkingLevels(
  thinking: AgentLabThinkingConfig | undefined,
): thinking is AgentLabThinkingConfig {
  return Boolean(thinking && thinking.levels.length > 0);
}
