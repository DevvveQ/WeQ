export const AGENT_GUIDE_RAW_URL =
  'https://raw.githubusercontent.com/DevvveQ/WeQ/dev/AGENT_GUIDE.md';

export interface AgentFeedbackPromptInput {
  title?: string;
  body?: string;
  defaultTemplate?: string;
  environment?: string;
  hexdump?: {
    name: string;
    raw: string;
    totalBytes: number;
  } | null;
}

/** 拼装发给外部 Coding Agent 的脱敏排查上下文，便于直接定位根因或提 Issue / PR。 */
export function buildAgentFeedbackPrompt(input: AgentFeedbackPromptInput): string {
  const sections: string[] = [
    `请参考 ${AGENT_GUIDE_RAW_URL} 帮我排查下面这个 WeQ 问题（或一起提交 Issue / PR）：`,
  ];

  const title = input.title?.trim();
  if (title) {
    sections.push(`## 标题\n${title}`);
  }

  const body = input.body?.trim();
  const defaultTemplate = input.defaultTemplate?.trim();
  if (body && body !== defaultTemplate) {
    sections.push(`## 反馈内容\n${body}`);
  }

  const environment = input.environment?.trim();
  if (environment) {
    sections.push(environment);
  }

  if (input.hexdump?.raw.trim()) {
    sections.push(
      `## 数据库头部 hexdump（${input.hexdump.name}，前 200 字节 / 共 ${input.hexdump.totalBytes} 字节）\n\`\`\`text\n${input.hexdump.raw.trim()}\n\`\`\``,
    );
  }

  return sections.join('\n\n');
}

/** 拼装渲染崩溃兜底页的脱敏诊断上下文，供用户贴进 Issue 或交给 Agent 排查。 */
export function buildRendererCrashAgentPrompt(summary: string): string {
  const cleaned = summary.trim();
  const lines = [
    `请参考 ${AGENT_GUIDE_RAW_URL} 帮我排查这次 WeQ 界面渲染异常（或一起提交 Issue / PR）：`,
  ];
  if (cleaned) {
    lines.push('', `诊断摘要：${cleaned}`);
  }
  return lines.join('\n');
}
