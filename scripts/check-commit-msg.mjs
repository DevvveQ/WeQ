#!/usr/bin/env node
/**
 * 校验 commit message：若出现中文修复/解决/关闭措辞指向 `#<编号>`，
 * 要求正文包含 GitHub 英文关闭关键字（如 `close #<编号>`）或显式写 `关联 #<编号>`，
 * 避免合入 main 发版时遗漏自动关闭 Issue。
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SCISSORS_LINE = /^# -+ >8 -+$/m;
const GITHUB_CLOSE_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#(\d+)\b/gi;
const EXPLICIT_REF_RE = /(?:关联|相关|参考|参见|详见|见)\s*#(\d+)\b/g;
const CHINESE_FIX_ISSUE_RE =
  /(?:修复|修好|解决|关闭|顺带修复|顺手修复|补修)\s*(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#(\d+)\b/g;

export function stripGitComments(rawMessage) {
  const beforeScissors = rawMessage.split(SCISSORS_LINE)[0] ?? '';
  return beforeScissors
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('#'))
    .join('\n')
    .trim();
}

export function validateCommitMessage(rawMessage) {
  const message = stripGitComments(rawMessage);
  if (!message || /^(?:Merge|Revert)\b/.test(message)) {
    return { ok: true, missingClosingIssues: [] };
  }

  const closedIssues = new Set();
  for (const match of message.matchAll(GITHUB_CLOSE_RE)) {
    closedIssues.add(match[1]);
  }

  const referencedIssues = new Set();
  for (const match of message.matchAll(EXPLICIT_REF_RE)) {
    referencedIssues.add(match[1]);
  }

  const missingSet = new Set();
  for (const match of message.matchAll(CHINESE_FIX_ISSUE_RE)) {
    const issue = match[1];
    if (!closedIssues.has(issue) && !referencedIssues.has(issue)) {
      missingSet.add(issue);
    }
  }

  const missingClosingIssues = [...missingSet];
  return {
    ok: missingClosingIssues.length === 0,
    missingClosingIssues,
  };
}

function isMain() {
  return !!process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
}

if (isMain()) {
  const msgPath = process.argv[2];
  if (!msgPath) {
    process.exit(0);
  }
  const raw = readFileSync(msgPath, 'utf8');
  const result = validateCommitMessage(raw);
  if (!result.ok) {
    const refs = result.missingClosingIssues.map((n) => `#${n}`).join('、');
    const closes = result.missingClosingIssues.map((n) => `close #${n}`).join(', ');
    console.error(
      [
        `commit-msg 检查未通过：检测到中文修复措辞提及 ${refs}，但缺少 GitHub 英文关闭关键字。`,
        `- 需随正式版合入 main 时自动关闭：在提交正文加入 \`${closes}\``,
        `- 仅作背景关联不关闭：改写为 \`关联 #编号\``,
        `- 紧急跳过：使用 \`git commit --no-verify\` 或设置 \`WEQ_SKIP_HOOKS=1\``,
      ].join('\n'),
    );
    process.exit(1);
  }
}
