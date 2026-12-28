import { DURATION_UNIT_MS, formatDurationValue, type DurationUnit } from '../../lib/durationInput';

const choices = {
  s: { allowedUnits: ['s', 'm'], presets: [0, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600] },
  m: { allowedUnits: ['m', 'h', 'd'], presets: [0, 1, 5, 10, 15, 30, 60, 120, 240, 1440] },
  h: { allowedUnits: ['h', 'd'], presets: [1, 6, 12, 24, 48, 72, 168] },
  d: { allowedUnits: ['d'], presets: [1, 3, 7, 14, 30, 60, 90] },
} as const;

export function tuningDuration(rule: {
  storageUnit?: Exclude<DurationUnit, 'ms'>;
  min: number;
  max: number;
  default: number;
  step?: number;
}) {
  const { storageUnit, max, step = 1 } = rule;
  if (!storageUnit) return null;
  const min = Math.max(0, rule.min);
  const choicesForUnit = choices[storageUnit];
  const allowedUnits = choicesForUnit.allowedUnits.filter(
    (unit) => DURATION_UNIT_MS[unit] <= max * DURATION_UNIT_MS[storageUnit],
  );
  const presets = [...new Set<number>([...choicesForUnit.presets, rule.default])]
    .filter((v) => v >= min && v <= max && Number.isInteger((v - min) / step))
    .sort((a, b) => a - b);
  const format = (v: number) => formatDurationValue(v, storageUnit, allowedUnits);
  const off = rule.min === -1 ? { offValue: -1, offLabel: '永不过期' } : undefined;
  return {
    input: { storageUnit, allowedUnits, presets, min, max, step, allowDecimal: step < 1, ...off },
    hint: `默认 ${format(rule.default)}，范围 ${format(min)} 至 ${format(max)}${off ? '，也可选永不过期' : ''}。`,
  };
}
