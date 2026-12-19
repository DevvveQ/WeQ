import { randomInt } from 'node:crypto';
import { ApiHttpError, requestApiJson } from './api_usage';
import { embedTexts, pickMessageText } from './http';
import type {
  AgentLabEndpoint,
  AgentLabModelCapability,
  AgentLabThinkingConfig,
  AgentLabThinkingMode,
  ModelMetadata,
} from './types';
import { applyThinkingParameters, THINKING_MODES } from './thinking';

export interface CapabilityProbeResult {
  capability: AgentLabModelCapability;
  status: 'supported' | 'unsupported' | 'unknown';
  detail: string;
}

// 内置 32×32 纯色 PNG，仅用于检测，不读取用户图片。
const PROBE_IMAGES = [
  {
    color: 'red',
    png: 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAANklEQVRIie3WuQkAQAwDwem/aV0VhgsWnAuMnjVOTwJ6kVy0gqaqWG2qwVmTKaoQeAkdfU3XDzLD/C7nwdQVAAAAAElFTkSuQmCC',
  },
  {
    color: 'blue',
    png: 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAANklEQVRIie3WuQkAQAwDwem/aV0VhgsWnAuMnsWOTwJ6kVy0gqaqWG2qwVmTKaoQeAkdfUzXDzpL/C66vH+aAAAAAElFTkSuQmCC',
  },
];

function explicitlyUnsupported(error: unknown, capability: AgentLabModelCapability): boolean {
  // 网关、鉴权、限流、模型不存在及参数不兼容均不证明能力不受支持。
  if (!(error instanceof ApiHttpError) || ![400, 404, 422, 501].includes(error.status))
    return false;
  const subject =
    capability === 'embedding'
      ? '(?:embeddings?|/embeddings|向量)'
      : capability === 'vision'
        ? '(?:images?|vision|multimodal|图片|图像|视觉)'
        : '(?:chat|/chat/completions|聊天)';
  return new RegExp(
    `(?:model|模型)[^\\n]{0,160}(?:does not support|doesn't support|不支持)\\s*(?:the\\s+)?${subject}|${subject}(?:\\s+inputs?)?\\s+(?:is\\s+|are\\s+)?not supported by (?:this|the) model`,
    'i',
  ).test(error.detail);
}

/** 使用最小合成输入探测；只认有效输出，暂时性错误保持未确定。 */
export async function detectModelCapabilities(
  endpoint: AgentLabEndpoint,
  capabilities: AgentLabModelCapability[] = ['chat', 'embedding', 'vision'],
): Promise<CapabilityProbeResult[]> {
  const results: CapabilityProbeResult[] = [];
  for (const capability of capabilities) {
    const probe = {
      ...endpoint,
      kind: capability,
      feature: endpoint.feature ?? 'capability-test',
      timeoutMs: endpoint.timeoutMs ?? 30_000,
    };
    try {
      if (capability === 'embedding') {
        const [vector] = await embedTexts(probe, 'WeQ capability test');
        if (
          !vector?.length ||
          !vector.every((value) => typeof value === 'number' && Number.isFinite(value))
        )
          throw new Error('未返回有效数值向量');
      } else {
        // 两种不同颜色均须识别，避免忽略图片、固定回复颜色的模型被判通过。
        const offset = randomInt(PROBE_IMAGES.length);
        for (let index = 0; index < (capability === 'vision' ? PROBE_IMAGES.length : 1); index++) {
          const image = PROBE_IMAGES[(offset + index) % PROBE_IMAGES.length]!;
          const content =
            capability === 'chat'
              ? 'Reply with OK.'
              : [
                  {
                    type: 'text',
                    text: 'Name the solid color in this image. Reply with one English color word only.',
                  },
                  { type: 'image_url', image_url: { url: `data:image/png;base64,${image.png}` } },
                ];
          const data = await requestApiJson<{
            choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
          }>(probe, '/chat/completions', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${endpoint.apiKey}`,
            },
            body: JSON.stringify({
              model: endpoint.model,
              messages: [{ role: 'user', content }],
              max_tokens: 256,
            }),
          });
          const message = data.choices?.[0]?.message;
          if (!pickMessageText(message)) throw new Error('接口返回内容为空');
          if (
            capability === 'vision' &&
            message?.content
              ?.trim()
              .toLowerCase()
              .replace(/[.!。]$/, '') !== image.color
          )
            throw new Error('接口接受图片，但未正确识别测试图片，视觉能力未确定');
        }
      }
      results.push({ capability, status: 'supported', detail: '测试通过' });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      results.push({
        capability,
        status: explicitlyUnsupported(error, capability) ? 'unsupported' : 'unknown',
        detail: detail.replaceAll(endpoint.apiKey || '\0', '[已隐藏]').slice(0, 400),
      });
    }
  }
  return results;
}

export interface ThinkingProbeAttempt {
  mode: AgentLabThinkingMode;
  status: 'matched' | 'inconclusive' | 'rejected';
  message: string;
  levels?: string[];
}

export interface ThinkingProbeResponse {
  status: 'matched' | 'inconclusive';
  matches: AgentLabThinkingMode[];
  attempts: ThinkingProbeAttempt[];
  message: string;
  /** 通过探测确认的思考配置（取首个 matched 模式；无则 undefined）。 */
  thinking?: AgentLabThinkingConfig;
}

export interface ReasoningProbeResult {
  status: 'supported' | 'unsupported' | 'unknown';
  detail: string;
  reasoning?: ModelMetadata['reasoning'];
  thinking?: AgentLabThinkingConfig;
}

const PROBE_PROMPT =
  'A box contains 12 red, 9 blue and 7 green balls. Without looking, what is the minimum number ' +
  'of balls you must draw to guarantee at least 4 balls of the same color? Give only the answer.';
const PROBE_MAX_TOKENS = 1024;

interface ProbeObservation {
  text: string;
  reasoning: boolean;
  complete: boolean;
  refused: boolean;
}

function readChatObservation(payload: unknown): ProbeObservation {
  const root = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const usage =
    root.usage && typeof root.usage === 'object' ? (root.usage as Record<string, unknown>) : {};
  const details =
    (usage.completion_tokens_details && typeof usage.completion_tokens_details === 'object'
      ? (usage.completion_tokens_details as Record<string, unknown>)
      : null) ??
    (usage.output_tokens_details && typeof usage.output_tokens_details === 'object'
      ? (usage.output_tokens_details as Record<string, unknown>)
      : null);
  const reasoningTokens = details?.reasoning_tokens;
  const reasoning = typeof reasoningTokens === 'number' && reasoningTokens > 0;
  const choices = Array.isArray(root.choices) ? root.choices : [];
  const choice =
    choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : {};
  const message =
    choice.message && typeof choice.message === 'object'
      ? (choice.message as Record<string, unknown>)
      : {};
  return {
    text: typeof message.content === 'string' ? message.content : '',
    reasoning:
      reasoning ||
      (typeof message.reasoning_content === 'string' && message.reasoning_content.trim() !== '') ||
      (typeof message.reasoning === 'string' && message.reasoning.trim() !== ''),
    complete: choice.finish_reason === 'stop' && !message.refusal,
    refused: Boolean(message.refusal),
  };
}

async function probeMode(
  endpoint: AgentLabEndpoint,
  mode: AgentLabThinkingMode,
  enabled: boolean,
): Promise<ProbeObservation> {
  const thinking: AgentLabThinkingConfig = { mode, levels: ['off', 'on'] };
  const body: Record<string, unknown> = {
    model: endpoint.model,
    messages: [{ role: 'user', content: PROBE_PROMPT }],
    max_tokens: PROBE_MAX_TOKENS,
    temperature: 0,
  };
  applyThinkingParameters(body, thinking, enabled ? 'on' : 'off');
  // 底层请求不走 applyModelProperties 注入，确保对照只带当前模式的字段。
  const { fetchApi } = await import('./api_usage');
  const result = await fetchApi(
    { ...endpoint, timeoutMs: endpoint.timeoutMs ?? 20_000 },
    '/chat/completions',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${endpoint.apiKey}` },
      body: JSON.stringify(body),
    },
  );
  if (!result.response.ok) {
    const text = await result.response.text().catch(() => '');
    throw new ApiHttpError('/chat/completions', result.response.status, text.slice(0, 500));
  }
  return readChatObservation(await result.response.json());
}

function compareProbeObservations(enabled: ProbeObservation, disabled: ProbeObservation): string {
  if (
    !enabled.complete ||
    !disabled.complete ||
    !enabled.text.trim() ||
    !disabled.text.trim() ||
    enabled.refused ||
    disabled.refused
  )
    return '测试未得到完整文本答复，无法确认开关效果（可能输出截断或被拒绝）';
  if (!enabled.reasoning) return '开启时未返回可验证的思考内容或用量，无法确认此参数有效';
  if (disabled.reasoning) return '关闭后仍返回思考内容或用量，参数可能被忽略或模型不支持关闭';
  return '';
}

/**
 * 开关对照探测：对四种请求格式分别发开启/关闭两次最小请求，
 * 只有开启有思考内容或 reasoning_tokens、关闭无思考且两次均完整非拒绝才判定匹配。
 * 不重试生成错误；单个模式的 400/422 视为该模式被拒绝。
 */
export async function probeThinkingFormat(
  endpoint: AgentLabEndpoint,
  modes: AgentLabThinkingMode[] = THINKING_MODES,
): Promise<ThinkingProbeResponse> {
  const attempts: ThinkingProbeAttempt[] = [];
  const matches: AgentLabThinkingMode[] = [];
  for (const mode of modes) {
    try {
      const enabled = await probeMode(endpoint, mode, true);
      const disabled = await probeMode(endpoint, mode, false);
      const reason = compareProbeObservations(enabled, disabled);
      if (reason) {
        attempts.push({ mode, status: 'inconclusive', message: reason });
      } else {
        attempts.push({
          mode,
          status: 'matched',
          message: '开启有思考、关闭无思考，已验证',
          levels: ['off', 'on'],
        });
        matches.push(mode);
      }
    } catch (error) {
      const detail = (error instanceof Error ? error.message : String(error))
        .replaceAll(endpoint.apiKey || '\0', '[已隐藏]')
        .slice(0, 400);
      const status =
        error instanceof ApiHttpError && [400, 422].includes(error.status)
          ? 'rejected'
          : 'inconclusive';
      attempts.push({ mode, status, message: detail });
    }
  }
  const first = matches[0];
  return {
    status: matches.length ? 'matched' : 'inconclusive',
    matches,
    attempts,
    message: matches.length
      ? '已找到通过开关对照测试的参数模式'
      : '未能可靠匹配思考参数模式，请查看各项测试结果',
    ...(first ? { thinking: { mode: first, levels: ['off', 'on'] } } : {}),
  };
}

/** 非法哨兵探测：仅用于让端点返回合法档位枚举；请求成功不代表参数被采用。 */
export async function detectModelReasoning(
  endpoint: AgentLabEndpoint,
): Promise<ReasoningProbeResult> {
  try {
    await requestApiJson(endpoint, '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${endpoint.apiKey}` },
      body: JSON.stringify({
        model: endpoint.model,
        messages: [{ role: 'user', content: 'Reply OK.' }],
        max_tokens: 256,
        reasoning_effort: '__weq_probe__',
      }),
    });
    return { status: 'unknown', detail: '接口接受请求，但无法确认思考参数是否被采用或合法档位' };
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error))
      .replaceAll(endpoint.apiKey || '\0', '[已隐藏]')
      .slice(0, 1000);
    if (
      error instanceof ApiHttpError &&
      [400, 422].includes(error.status) &&
      /reasoning[_ .-]?effort/i.test(error.detail)
    ) {
      const match = error.detail.match(
        /(?:supported|allowed|valid|expected|permitted|合法|可选)[^\n[\]:]{0,80}(?:\s*[:=]\s*)?\[([^\]]+)\]/i,
      );
      const values = match?.[1]
        ?.match(/['"]([^'"]+)['"]/g)
        ?.map((item) => item.slice(1, -1))
        .filter((item) => item !== '__weq_probe__');
      if (values?.length)
        return {
          status: 'supported',
          detail: `接口返回合法档位：${values.join(', ')}`,
          reasoning: {
            supported: true,
            controls: [{ kind: 'effort', source: 'probe.reasoning_effort', values }],
          },
          thinking: { mode: 'reasoning_effort', levels: values },
        };
    }
    return { status: 'unknown', detail };
  }
}
