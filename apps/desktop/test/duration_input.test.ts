// @vitest-environment node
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
