import type { LogLevel } from './logger';

export const SCOPE_WIDTH: number;
export const levelColors: Record<LogLevel, number>;
export type ConsoleField = readonly [label: string, value: string | number, tone?: number];

export function scopeColor(scope: string): number;
export function formatDuration(ms: number): string;
export function durationTone(ms: number): number;
export function terminalColor(stream: 'stdout' | 'stderr', env?: NodeJS.ProcessEnv): boolean;
export function formatConsoleFields(
  fields: readonly ConsoleField[] | undefined,
  options: { color: boolean },
): string;
export function formatConsoleHeader(
  level: LogLevel,
  message: string,
  scope: string,
  options: { now: number; color: boolean; fields?: readonly ConsoleField[] },
): string;
