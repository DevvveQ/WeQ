export type DurationUnit = 'ms' | 's' | 'm' | 'h' | 'd';

export const DURATION_UNIT_MS: Record<DurationUnit, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export const DURATION_UNIT_LABELS: Record<DurationUnit, string> = {
  ms: '毫秒',
  s: '秒',
  m: '分钟',
  h: '小时',
  d: '天',
};

const CANONICAL_ORDER: readonly DurationUnit[] = ['d', 'h', 'm', 's', 'ms'];

const UNIT_ALIASES: Record<string, DurationUnit> = {
  ms: 'ms',
  msec: 'ms',
  msecs: 'ms',
  millisecond: 'ms',
  milliseconds: 'ms',
  毫秒: 'ms',
  s: 's',
  sec: 's',
  secs: 's',
  second: 's',
  seconds: 's',
  秒: 's',
  秒钟: 's',
  m: 'm',
  min: 'm',
  mins: 'm',
  minute: 'm',
  minutes: 'm',
  分: 'm',
  分钟: 'm',
  h: 'h',
  hr: 'h',
  hrs: 'h',
  hour: 'h',
  hours: 'h',
  时: 'h',
  小时: 'h',
  d: 'd',
  day: 'd',
  days: 'd',
  天: 'd',
  日: 'd',
};

export function durationPartsForValue(
  value: number,
  storageUnit: DurationUnit,
  allowedUnits?: readonly DurationUnit[],
): { amount: number; unit: DurationUnit } {
  const units = allowedUnits?.length ? allowedUnits : CANONICAL_ORDER;
  if (!Number.isFinite(value)) return { amount: 0, unit: storageUnit };
  const ms = value * DURATION_UNIT_MS[storageUnit];
  if (ms === 0) return { amount: 0, unit: storageUnit };
  for (const candidate of CANONICAL_ORDER) {
    if (!units.includes(candidate)) continue;
    const divisor = DURATION_UNIT_MS[candidate];
    if (ms >= divisor && Math.abs(ms % divisor) < 1e-9) {
      return { amount: Math.round(ms / divisor), unit: candidate };
    }
  }
  return { amount: Number(value.toFixed(6)), unit: storageUnit };
}

export function formatDurationValue(
  value: number,
  storageUnit: DurationUnit,
  allowedUnits?: readonly DurationUnit[],
): string {
  const { amount, unit } = durationPartsForValue(value, storageUnit, allowedUnits);
  return `${amount} ${DURATION_UNIT_LABELS[unit]}`;
}

export interface ParseDurationOptions {
  storageUnit: DurationUnit;
  defaultUnit?: DurationUnit;
  allowedUnits?: readonly DurationUnit[];
  offLabel?: string;
  offValue?: number | null;
  min?: number;
  max?: number;
  step?: number;
  allowDecimal?: boolean;
}

export type ParsedDuration =
  | { kind: 'off'; value: number | null }
  | { kind: 'value'; value: number; unit: DurationUnit }
  | { kind: 'invalid' };

export function parseDurationText(raw: string, options: ParseDurationOptions): ParsedDuration {
  const trimmed = raw.trim();
  if (!trimmed)
    return options.offValue === null ? { kind: 'off', value: null } : { kind: 'invalid' };

  const {
    storageUnit,
    defaultUnit = storageUnit,
    allowedUnits,
    offLabel,
    offValue,
    min,
    max,
    step,
    allowDecimal = false,
  } = options;

  if (offValue !== undefined && offLabel && trimmed === offLabel) {
    return { kind: 'off', value: offValue };
  }

  // 允许直接输入代表关闭的数值（如 -1 或 0）以兼容键盘快输。
  if (offValue !== undefined && offValue !== null && /^-?\d+$/.test(trimmed)) {
    const direct = Number(trimmed);
    if (direct === offValue) return { kind: 'off', value: offValue };
  }

  const numberPattern = allowDecimal ? /^(\d+(?:\.\d+)?)\s*([^\d\s]*)$/ : /^(\d+)\s*([^\d\s]*)$/;
  const match = numberPattern.exec(trimmed);
  if (!match) return { kind: 'invalid' };

  const rawAmount = Number(match[1]);
  if (!Number.isFinite(rawAmount)) return { kind: 'invalid' };

  const unitToken = match[2]!.trim().toLowerCase();
  const unit = unitToken ? UNIT_ALIASES[unitToken] : defaultUnit;
  if (!unit) return { kind: 'invalid' };
  if (allowedUnits?.length && !allowedUnits.includes(unit)) return { kind: 'invalid' };

  const rawStored = (rawAmount * DURATION_UNIT_MS[unit]) / DURATION_UNIT_MS[storageUnit];
  if (!Number.isFinite(rawStored)) return { kind: 'invalid' };

  const stored = allowDecimal ? Math.round(rawStored * 1e6) / 1e6 : rawStored;
  if (!allowDecimal && !Number.isInteger(stored)) return { kind: 'invalid' };

  if (offValue !== undefined && offValue !== null && stored === offValue) {
    return { kind: 'off', value: offValue };
  }
  if (min !== undefined && stored < min) return { kind: 'invalid' };
  if (max !== undefined && stored > max) return { kind: 'invalid' };
  if (step !== undefined && step > 0) {
    const base = min ?? 0;
    const remainder = Math.abs((stored - base) / step - Math.round((stored - base) / step));
    if (Number.isInteger(step) && !Number.isInteger(stored - base)) return { kind: 'invalid' };
    if (remainder > 1e-6) return { kind: 'invalid' };
  }

  return { kind: 'value', value: stored, unit };
}
