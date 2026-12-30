import { formatClock } from '../../../time/src/index.mjs';

/** 启动前尚未安装依赖时也能使用，与应用终端共用同一行头与基础排版。 */
export const SCOPE_WIDTH = 15;
export const levelColors = { debug: 90, info: 32, warn: 33, error: 31 };

const prepScopes = new Set(['dependencies', 'electron', 'native', 'network', 'build', 'startup']);

export function scopeColor(scope) {
  if (prepScopes.has(scope)) return 34;
  if (scope === 'vite' || scope.startsWith('vite-')) return 35;
  return 36;
}

export function formatDuration(ms) {
  const value = Math.max(0, ms);
  const rounded = Math.round(value);
  return rounded < 1000 ? `${rounded}ms` : `${Number((value / 1000).toFixed(2))}s`;
}

export function durationTone(ms) {
  return Math.round(Math.max(0, ms)) >= 1000 ? 33 : 36;
}

export function terminalColor(stream, env = process.env) {
  const inherited = env[stream === 'stdout' ? 'WEQ_DEV_STDOUT_TTY' : 'WEQ_DEV_STDERR_TTY'];
  return (
    env.NO_COLOR === undefined &&
    (inherited === undefined ? Boolean(process[stream].isTTY) : inherited === '1')
  );
}

export function formatConsoleFields(fields, { color }) {
  if (!fields?.length) return '';
  const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  return fields
    .map(([label, value, tone = 36]) => `${paint(90, label)} ${paint(tone, String(value))}`)
    .join('  ');
}

export function formatConsoleHeader(level, message, scope, { now, color, fields }) {
  const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const time = formatClock(now);
  const padding = ' '.repeat(Math.max(0, SCOPE_WIDTH - scope.length));
  const messageTone = level === 'error' ? 31 : level === 'debug' ? 90 : 39;
  const header = `${paint(90, time)} ${paint(levelColors[level], level.toUpperCase().padEnd(5))} ${paint(scopeColor(scope), scope)}${padding}  ${paint(messageTone, message)}`;
  const suffix = formatConsoleFields(fields, { color });
  return suffix ? `${header}  ${suffix}` : header;
}
