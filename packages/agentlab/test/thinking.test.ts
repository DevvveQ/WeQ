import { expect, it } from 'vitest';
import {
  applyThinkingParameters,
  deriveThinkingFromMetadata,
  normalizeThinkingConfig,
  resolveThinkingLevel,
  stripThinkingParameters,
  THINKING_MODES,
} from '../src/thinking';
import { resolveReasoningEffort } from '../src/api_usage';

it.each(THINKING_MODES)('思考格式 %s 按开启/关闭写入并剥离请求体', (mode) => {
  const thinking = { mode, levels: ['off', 'high'] } as const;
  const enabled: Record<string, unknown> = {};
  expect(applyThinkingParameters(enabled, thinking, 'high')).toBe(true);
  expect(stripThinkingParameters(enabled, mode)).toBe(true);
  expect(enabled).toEqual({});

  const disabled: Record<string, unknown> = {};
  expect(applyThinkingParameters(disabled, thinking, 'off')).toBe(true);
  expect(stripThinkingParameters(disabled, mode)).toBe(true);
  expect(disabled).toEqual({});
});

it('各模式写入实际请求字段', () => {
  const body = (
    mode: 'thinking_type' | 'enable_thinking' | 'reasoning_effort_nested' | 'reasoning_effort',
    level: string,
  ) => {
    const out: Record<string, unknown> = {};
    applyThinkingParameters(
      out,
      { mode, levels: ['off', level === 'off' ? 'high' : level] },
      level,
    );
    return out;
  };
  expect(body('thinking_type', 'high')).toEqual({ thinking: { type: 'enabled' } });
  expect(body('thinking_type', 'off')).toEqual({ thinking: { type: 'disabled' } });
  expect(body('enable_thinking', 'high')).toEqual({ enable_thinking: true });
  expect(body('enable_thinking', 'off')).toEqual({ enable_thinking: false });
  expect(body('reasoning_effort_nested', 'high')).toEqual({ reasoning: { effort: 'high' } });
  expect(body('reasoning_effort_nested', 'off')).toEqual({ reasoning: { effort: 'none' } });
  expect(body('reasoning_effort', 'high')).toEqual({ reasoning_effort: 'high' });
  expect(body('reasoning_effort', 'off')).toEqual({ reasoning_effort: 'off' });
});

it('剥离思考字段时保留 reasoning 里的其它字段', () => {
  const body: Record<string, unknown> = {
    reasoning: { effort: 'high', summary: 'auto' },
    enable_thinking: true,
  };
  expect(stripThinkingParameters(body)).toBe(true);
  expect(body).toEqual({ reasoning: { summary: 'auto' } });
});

it('档位解析按固定成本序处理策略值与显式 off', () => {
  const thinking = { mode: 'reasoning_effort' as const, levels: ['high', 'low'] };
  expect(resolveThinkingLevel(thinking, 'low')).toBe('low');
  expect(resolveThinkingLevel(thinking, 'high')).toBe('high');
  expect(resolveThinkingLevel(thinking, 'medium')).toBeNull();
  expect(resolveThinkingLevel(thinking, 'off')).toBeNull();
  expect(resolveThinkingLevel(thinking, 'lowest')).toBe('low');
  expect(resolveThinkingLevel(thinking, 'prefer_off')).toBe('low');
  expect(resolveThinkingLevel(thinking, 'balanced')).toBe('low');
  expect(resolveThinkingLevel({ ...thinking, levels: ['high', 'low', 'medium'] }, 'balanced')).toBe(
    'medium',
  );
  expect(
    resolveThinkingLevel({ ...thinking, levels: ['minimal', 'low', 'high', 'max'] }, 'balanced'),
  ).toBe('low');
  expect(resolveThinkingLevel({ ...thinking, levels: ['off', 'high'] }, 'lowest')).toBe('high');
  expect(resolveThinkingLevel({ ...thinking, levels: ['off', 'high'] }, 'balanced')).toBe('high');
  expect(resolveThinkingLevel({ ...thinking, levels: ['off', 'high'] }, 'prefer_off')).toBe('off');
  expect(resolveThinkingLevel({ ...thinking, levels: ['none', 'high', 'low'] }, 'lowest')).toBe(
    'low',
  );
  expect(resolveThinkingLevel({ ...thinking, levels: ['none', 'high', 'low'] }, 'prefer_off')).toBe(
    'none',
  );
  expect(resolveThinkingLevel({ ...thinking, levels: ['off', 'none'] }, 'lowest')).toBeNull();
  expect(resolveThinkingLevel({ ...thinking, levels: ['off', 'none'] }, 'balanced')).toBeNull();
  expect(resolveThinkingLevel({ mode: 'thinking_type', levels: ['off', 'on'] }, 'lowest')).toBe(
    'on',
  );
  expect(resolveThinkingLevel({ mode: 'thinking_type', levels: ['off', 'on'] }, 'balanced')).toBe(
    'on',
  );
  expect(resolveThinkingLevel({ mode: 'thinking_type', levels: ['off', 'on'] }, 'prefer_off')).toBe(
    'off',
  );
  expect(resolveThinkingLevel({ mode: 'thinking_type', levels: ['on'] }, 'prefer_off')).toBe('on');
  expect(resolveThinkingLevel({ mode: 'thinking_type', levels: ['off'] }, 'lowest')).toBeNull();
  expect(resolveThinkingLevel({ mode: 'thinking_type', levels: ['off'] }, 'balanced')).toBeNull();
  expect(
    resolveThinkingLevel({ mode: 'reasoning_effort', levels: ['custom', 'low'] }, 'lowest'),
  ).toBe('low');
  expect(resolveThinkingLevel({ ...thinking, levels: ['off', 'high'] }, 'off')).toBe('off');
  const nested: Record<string, unknown> = {};
  const nestedThinking = { mode: 'reasoning_effort_nested' as const, levels: ['off', 'high'] };
  expect(
    applyThinkingParameters(
      nested,
      nestedThinking,
      resolveThinkingLevel(nestedThinking, 'prefer_off'),
    ),
  ).toBe(true);
  expect(nested).toEqual({ reasoning: { effort: 'none' } });
  expect(resolveThinkingLevel(undefined, 'high')).toBeNull();
});

it('元数据推导思考格式', () => {
  expect(
    deriveThinkingFromMetadata({
      capabilities: { chat: 'supported', vision: 'unknown', embedding: 'unknown' },
      reasoning: {
        supported: true,
        controls: [
          { kind: 'effort', source: 'chat.reasoning.effort.supported', values: ['low', 'high'] },
        ],
      },
      raw: {},
      source: 'models',
      fetchedAt: 1,
    }),
  ).toEqual({ mode: 'reasoning_effort' });
  expect(
    deriveThinkingFromMetadata({
      capabilities: { chat: 'supported', vision: 'unknown', embedding: 'unknown' },
      reasoning: {
        controls: [{ kind: 'toggle', source: 'thinking.values', values: [false, true] }],
      },
      raw: {},
      source: 'models',
      fetchedAt: 1,
    }),
  ).toEqual({ mode: 'thinking_type' });
  expect(
    deriveThinkingFromMetadata({
      capabilities: { chat: 'supported', vision: 'unknown', embedding: 'unknown' },
      reasoning: { supported: false, controls: [] },
      raw: {},
      source: 'models',
      fetchedAt: 1,
    }),
  ).toBeUndefined();
});

it('规范化思考配置拒绝非法格式与空档位', () => {
  expect(normalizeThinkingConfig({ mode: 'bogus', levels: ['high'] })).toBeUndefined();
  expect(normalizeThinkingConfig({ mode: 'reasoning_effort', levels: [] })).toBeUndefined();
  expect(
    normalizeThinkingConfig({ mode: 'reasoning_effort', levels: [' high ', 'high', ''] }),
  ).toEqual({ mode: 'reasoning_effort', levels: ['high'] });
});

it('未配置 thinking 或不包含 off 时 resolveReasoningEffort 对 off 和策略值返回 null', () => {
  const base = { baseUrl: 'https://example.invalid/v1', apiKey: 'k', model: 'm' };
  expect(resolveReasoningEffort({ ...base, reasoningEffort: 'off' })).toBeNull();
  expect(resolveReasoningEffort({ ...base, reasoningEffort: 'prefer_off' })).toBeNull();
  expect(resolveReasoningEffort({ ...base, reasoningEffort: 'lowest' })).toBeNull();
  expect(resolveReasoningEffort({ ...base, reasoningEffort: 'balanced' })).toBeNull();
  expect(
    resolveReasoningEffort({
      ...base,
      thinking: { mode: 'reasoning_effort', levels: ['low', 'high'] },
      reasoningEffort: 'off',
    }),
  ).toBeNull();
  expect(
    resolveReasoningEffort({
      ...base,
      thinking: { mode: 'reasoning_effort', levels: ['off', 'low', 'high'] },
      reasoningEffort: 'off',
    }),
  ).toBe('off');
});
