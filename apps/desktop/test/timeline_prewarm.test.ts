// @vitest-environment node
import { expect, it } from 'vitest';
import {
  advanceTimelinePrewarm,
  estimateTimelinePrewarmBytes,
} from '../src/renderer/src/lib/timelinePrewarm';
import type { Message } from '../src/renderer/src/im-template/template/types';

const keys = Array.from({ length: 28 }, (_, index) => String(index));
const index = new Map(keys.map((key, position) => [key, position]));
const geometry = keys.map((_, position) => ({ start: position * 100, end: (position + 1) * 100 }));
const UNIT = 512 * 1024;
const options = {
  keys,
  index,
  geometry,
  bytesAt: () => UNIT,
  visibleStart: 10,
  visibleEnd: 12,
  nearStart: 9,
  nearEnd: 13,
  velocity: 4,
};

it('按视口距离和滚动方向分批准备完整行，近端行留给前台', () => {
  const forward = advanceTimelinePrewarm({ ...options, direction: 1, current: [] })!;
  const backward = advanceTimelinePrewarm({ ...options, direction: -1, current: [] })!;
  expect(forward).toEqual(['14', '15', '16', '8']);
  expect(backward).toEqual(['8', '7', '6', '5']);
});

it('反向时分批淘汰较远行，替换期间遵守内存预算', () => {
  const budget = 3 * UNIT;
  const backward = advanceTimelinePrewarm({ ...options, direction: -1, current: [], budget })!;
  expect(backward).toEqual(['8', '7', '6']);
  const first = advanceTimelinePrewarm({ ...options, direction: 1, current: backward, budget })!;
  expect(first).toEqual(['14']);
  const second = advanceTimelinePrewarm({ ...options, direction: 1, current: first, budget })!;
  expect(second).toEqual(['14', '15', '16']);
  expect(
    advanceTimelinePrewarm({ ...options, direction: 1, current: second, budget }),
  ).toBeUndefined();
});

it('已经来到前台范围的行以及已经移出的键释放预热预算', () => {
  const result = advanceTimelinePrewarm({
    ...options,
    direction: 1,
    current: ['10', '13', 'outdated'],
    budget: UNIT,
  });
  expect(result).toEqual(['14']);
});

it('媒体行按估算开销缩小单批挂载数量', () => {
  expect(
    advanceTimelinePrewarm({ ...options, direction: -1, current: [], bytesAt: () => 2 * UNIT }),
  ).toEqual(['8', '7']);
});

it('滚动时每批最多补两条，只准备正常缓冲前方的近端消息', () => {
  const nearby = { ...options, direction: -1 as const, aheadPixels: 250 };
  const first = advanceTimelinePrewarm({ ...nearby, current: [] })!;
  expect(first).toEqual(['8', '7']);
  const second = advanceTimelinePrewarm({ ...nearby, current: first })!;
  expect(second).toEqual(['8', '7', '6']);
  expect(advanceTimelinePrewarm({ ...nearby, current: second })).toBeUndefined();
});

it('反向时保留仍装得下的旧行，预算满后让位给新方向', () => {
  const nearby = { ...options, direction: 1 as const, aheadPixels: 150, budget: 3 * UNIT };
  const first = advanceTimelinePrewarm({ ...nearby, current: ['8', '7'] })!;
  expect(first).toEqual(['8', '7', '14']);
  const second = advanceTimelinePrewarm({ ...nearby, current: first })!;
  expect(second).toEqual(['8', '14', '15']);
});

it('短纯文本行的预热估算远低于卡片和图片行，预算可覆盖更多短消息', () => {
  const base: Omit<Message, 'body' | 'qqElements'> = {
    id: 'm1',
    conversationId: 'c1',
    senderId: 'u1',
    createdAt: '2026-12-30T00:00:00.000Z',
  };
  const shortText = estimateTimelinePrewarmBytes({ ...base, body: '好的' }, 2);
  const cardMsg = estimateTimelinePrewarmBytes(
    { ...base, body: '[卡片]', qqElements: [{ type: 'ark', data: {} }] },
    2,
  );
  const picMsg = estimateTimelinePrewarmBytes(
    { ...base, body: '', qqElements: [{ type: 'pic', data: { imgWidth: 400, imgHeight: 300 } }] },
    2,
  );
  expect(shortText).toBeLessThan(200 * 1024);
  expect(cardMsg).toBeGreaterThan(shortText * 2);
  expect(picMsg).toBeGreaterThan(cardMsg);
});

it('超大字节预算下预热总行数仍受上限约束，避免离屏挂载上千条 React 行', () => {
  const bigKeys = Array.from({ length: 400 }, (_, i) => String(i));
  const bigIndex = new Map(bigKeys.map((k, i) => [k, i]));
  const bigGeometry = bigKeys.map((_, i) => ({ start: i * 50, end: (i + 1) * 50 }));
  let current: string[] = [];
  for (let step = 0; step < 80; step++) {
    const next = advanceTimelinePrewarm({
      keys: bigKeys,
      index: bigIndex,
      geometry: bigGeometry,
      bytesAt: () => 64 * 1024,
      visibleStart: 200,
      visibleEnd: 208,
      nearStart: 190,
      nearEnd: 218,
      direction: -1,
      velocity: 1,
      current,
      budget: 512 * 1024 * 1024,
    });
    if (!next) break;
    current = next;
  }
  expect(current.length).toBeGreaterThan(0);
  expect(current.length).toBeLessThanOrEqual(160);
});
