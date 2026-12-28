// @vitest-environment node
import { GROUP_EVENTS_TUNING } from '@weq/service/group-events-tuning';
import { INTENT_TUNING } from '@weq/service/intent-context';
import { tuningDuration } from '../src/renderer/src/components/settings/tuningDuration';
import { describe, expect, it } from 'vitest';
import {
  durationPartsForValue,
  formatDurationValue,
  parseDurationText,
} from '../src/renderer/src/lib/durationInput';

describe('durationInput 解析与规范格式化', () => {
  it('按最大整除单位格式化时长', () => {
    expect(durationPartsForValue(60, 's')).toEqual({ amount: 1, unit: 'm' });
    expect(durationPartsForValue(3600, 's')).toEqual({ amount: 1, unit: 'h' });
    expect(durationPartsForValue(86400, 's')).toEqual({ amount: 1, unit: 'd' });
    expect(durationPartsForValue(5000, 'ms')).toEqual({ amount: 5, unit: 's' });
    expect(formatDurationValue(90, 's')).toBe('90 秒');
    expect(formatDurationValue(180, 's')).toBe('3 分钟');
    expect(formatDurationValue(7, 'd')).toBe('7 天');
  });

  it('支持英文简写、中文单位、纯数字与特殊关闭项', () => {
    expect(
      parseDurationText('5m', {
        storageUnit: 's',
        min: 1,
        max: 86400,
        offValue: -1,
        offLabel: '不自动关闭',
      }),
    ).toEqual({ kind: 'value', value: 300, unit: 'm' });
    expect(parseDurationText('2 小时', { storageUnit: 's', min: 1, max: 86400 })).toEqual({
      kind: 'value',
      value: 7200,
      unit: 'h',
    });
    expect(parseDurationText('15', { storageUnit: 's', min: 1, max: 86400 })).toEqual({
      kind: 'value',
      value: 15,
      unit: 's',
    });
    expect(
      parseDurationText('不自动关闭', {
        storageUnit: 's',
        offValue: -1,
        offLabel: '不自动关闭',
      }),
    ).toEqual({ kind: 'off', value: -1 });
    expect(
      parseDurationText('-1', {
        storageUnit: 's',
        offValue: -1,
        offLabel: '不自动关闭',
      }),
    ).toEqual({ kind: 'off', value: -1 });
  });

  it('支持毫秒与小数秒并严格校验上下限', () => {
    expect(parseDurationText('5s', { storageUnit: 'ms', min: 1000, max: 60_000 })).toEqual({
      kind: 'value',
      value: 5000,
      unit: 's',
    });
    expect(
      parseDurationText('0.5秒', { storageUnit: 's', min: 0, max: 3600, allowDecimal: true }),
    ).toEqual({ kind: 'value', value: 0.5, unit: 's' });
    expect(parseDurationText('0', { storageUnit: 's', min: 1, max: 86400 })).toEqual({
      kind: 'invalid',
    });
    expect(parseDurationText('999999s', { storageUnit: 's', min: 1, max: 86400 })).toEqual({
      kind: 'invalid',
    });
    expect(parseDurationText('abc', { storageUnit: 's', min: 1, max: 86400 })).toEqual({
      kind: 'invalid',
    });
  });
});

it('群聊事件和 AI 调优的所有时长预设与默认值可按展示单位写回', () => {
  for (const [key, rule] of Object.entries({ ...GROUP_EVENTS_TUNING, ...INTENT_TUNING })) {
    if (!/(Seconds|Minutes|Hours|Days)$/.test(key)) continue;
    const duration = tuningDuration(rule);
    expect(duration, key).not.toBeNull();
    const { input } = duration!;
    expect(input.presets, key).toContain(rule.default);
    expect(input.presets.length, key).toBeGreaterThan(1);
    for (const value of input.presets) {
      const text = formatDurationValue(value, input.storageUnit, input.allowedUnits);
      expect(parseDurationText(text, input), key).toMatchObject({ kind: 'value', value });
    }
  }
  expect(tuningDuration(GROUP_EVENTS_TUNING.autoBackfillDays)?.input.allowedUnits).toEqual(['d']);
  expect(tuningDuration(GROUP_EVENTS_TUNING.firstWindowHours)?.input.allowedUnits).toEqual([
    'h',
    'd',
  ]);
});

it('仅可空的时限允许清空，纯数字按秒换算到整毫秒', () => {
  const options = {
    storageUnit: 'ms',
    defaultUnit: 's',
    min: 1,
    step: 1,
    allowDecimal: true,
    offValue: null,
    offLabel: '按功能',
  } as const;
  for (const text of ['', '按功能']) {
    expect(parseDurationText(text, options)).toEqual({ kind: 'off', value: null });
  }
  expect(parseDurationText('', { storageUnit: 'm', offValue: 0 })).toEqual({ kind: 'invalid' });
  expect(parseDurationText('1.001', options)).toMatchObject({ value: 1001 });
  expect(parseDurationText('1.000000001', options)).toEqual({ kind: 'invalid' });
  expect(parseDurationText('0.0015', options)).toEqual({ kind: 'invalid' });
});
