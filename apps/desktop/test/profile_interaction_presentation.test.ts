// @vitest-environment node
import { expect, it } from 'vitest';
import { profileLikeSummary } from '../src/renderer/src/lib/profileInteractionPresentation';
it('完整名单底部不重复人数，截断、空态或未知总数保留提示', () => {
  expect(profileLikeSummary(2, '28')).toBe('28 人赞过');
  expect(profileLikeSummary(0, '5')).toBe('5 人赞过');
  expect(profileLikeSummary(1, null)).toBe('已显示 1 人');
  expect(profileLikeSummary(1, '1')).toBe('');
  expect(profileLikeSummary(0, '0')).toBe('还没有人赞过');
  expect(profileLikeSummary(0, null)).toBe('');
  expect(profileLikeSummary(0, undefined)).toBe('');
  expect(profileLikeSummary(2, undefined)).toBe('已显示 2 人');
});
