// @vitest-environment node
import { expect, it } from 'vitest';
import {
  estimateTimelineCharsPerLine,
  estimateTimelineRowHeight,
  retainTimelineBuffer,
  timelineViewportRange,
} from '../src/renderer/src/lib/timelinePreload';
import type { Message } from '../src/renderer/src/im-template/template/types';

it('未测短气泡按当前实测行高预挂载，不把两屏误算成半屏', () => {
  const rows = timelineViewportRange(
    { startIndex: 50, endIndex: 59, count: 3000, overscan: 6 },
    400,
    (index) => (index >= 50 && index <= 59 ? 40 : undefined),
    'forward',
  );
  expect(rows[0]).toBe(40);
  expect(rows.at(-1)).toBe(79);
});

it('快速滚动按像素预留前方两屏、后方一屏，短行也不只预留固定六行', () => {
  const range = { startIndex: 100, endIndex: 105, count: 300, overscan: 6 };
  const forward = timelineViewportRange(range, 600, () => 30, 'forward');
  expect(forward[0]).toBe(80);
  expect(forward.at(-1)).toBe(145);
  const backward = timelineViewportRange(range, 600, () => 30, 'backward');
  expect(backward[0]).toBe(60);
  expect(backward.at(-1)).toBe(125);
});

it('超高消息保留最少预挂载行，极短行与边界范围不会无界扩张', () => {
  const range = { startIndex: 100, endIndex: 105, count: 300, overscan: 6 };
  const tall = timelineViewportRange(range, 600, () => 1000, null);
  expect(tall[0]).toBe(94);
  expect(tall.at(-1)).toBe(111);
  expect(timelineViewportRange(range, 900, () => 1, 'forward')).toHaveLength(102);
  expect(
    timelineViewportRange({ ...range, startIndex: 0, endIndex: 3, count: 4 }, 900, () => 30, null),
  ).toEqual([0, 1, 2, 3]);
});

it('快滚扩大前进侧的完整行覆盖，反向侧仍保留一屏', () => {
  const range = { startIndex: 100, endIndex: 105, count: 300, overscan: 6 };
  const forward = timelineViewportRange(range, 600, () => 60, 'forward', undefined, 4);
  expect(forward[0]).toBe(90);
  expect(forward.at(-1)).toBe(145);
  const backward = timelineViewportRange(range, 600, () => 60, 'backward', undefined, 4);
  expect(backward[0]).toBe(60);
  expect(backward.at(-1)).toBe(115);
});

it('滚动减速时保留缓冲两端的已挂载行，断层外的旧区块不能接回', () => {
  const near = [50, 51, 52];
  const mounted = new Set([46, 48, 49, ...near, 53, 54, 55]);
  const rendered = new Set([...near, 53]);
  retainTimelineBuffer(
    rendered,
    near,
    4,
    (position) => mounted.has(position),
    () => 1,
  );
  expect([...rendered].sort()).toEqual([48, 49, 50, 51, 52, 53, 54, 55]);
});

it('离屏复用受两侧合计行数与剩余预热预算限制，大图放不下时仍能复用另一侧', () => {
  const near = [60, 61];
  const rendered = new Set(near);
  retainTimelineBuffer(
    rendered,
    near,
    3,
    () => true,
    (position) => (position === 59 ? 4 : 1),
  );
  expect([...rendered]).toEqual([60, 61, 62, 63, 64]);
  const full = new Set(near);
  retainTimelineBuffer(
    full,
    near,
    128,
    () => true,
    () => 1,
  );
  expect(full.size).toBe(near.length + 32);
});

it('估算行高区分移动端窄屏宽度与显式换行，避免未测旧消息系统性偏矮', () => {
  const sample = (body: string): Message => ({
    id: 'm1',
    conversationId: 'c1',
    senderId: 'u1',
    body,
    createdAt: '2026-12-30T00:00:00.000Z',
  });
  expect(estimateTimelineCharsPerLine(390)).toBeLessThan(20);
  expect(estimateTimelineCharsPerLine(1200)).toBe(36);
  const longChinese = '这是一段在手机窄屏气泡中必然折成多行的中文消息内容。'.repeat(3);
  const narrowHeight = estimateTimelineRowHeight(sample(longChinese), { viewportWidth: 390 });
  const desktopHeight = estimateTimelineRowHeight(sample(longChinese), { viewportWidth: 1200 });
  expect(narrowHeight).toBeGreaterThan(desktopHeight);
  const multiline = sample('第一行\n第二行\n第三行\n第四行\n第五行');
  expect(estimateTimelineRowHeight(multiline, { viewportWidth: 1200 })).toBeGreaterThanOrEqual(
    28 + 20 * 5,
  );
});

it('快滚扩大前瞻屏数时同步放宽短气泡前进侧的预挂载行上限', () => {
  const range = { startIndex: 150, endIndex: 155, count: 400, overscan: 6 };
  // 40px 短气泡在 900px 视口下 4 屏需要 90 行，不应被普通模式 48 行上限截断。
  const fastForward = timelineViewportRange(range, 900, () => 40, 'forward', undefined, 4);
  expect(fastForward[0]).toBe(150 - 23); // 后方 1 屏 ≈ 23 行
  expect(fastForward.at(-1)).toBe(155 + 90);
});
