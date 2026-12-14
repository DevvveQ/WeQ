import assert from 'node:assert/strict';
import test from 'node:test';
import { scan } from './probe-lucky-words.mjs';

test('扩展时遇到缺号仍能找到后续 ID，最多同时请求五张图', async () => {
  let active = 0;
  let peak = 0;
  const result = await scan(async (x, y) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return x <= 19 && x !== 8 && y <= 3 ? '678x375' : null;
  }, 6);
  assert.equal(peak, 5);
  assert.equal(result.maxX, 19);
  assert.deepEqual(result.missingX, [8]);
  assert.equal(result.items.length, 18);
  assert.ok(result.items.every((item) => item.y === 3 && !item.suspectedMixed));
});

test('区分首段与最大图片编号，容忍单个图片缺号', async () => {
  const { items } = await scan((x, y) => {
    if (x !== 2 || y === 4 || y > 6) return null;
    return y <= 2 ? '678x375' : '452x250';
  });
  assert.deepEqual(items, [
    {
      x: 2,
      y: 6,
      primaryY: 2,
      suspectedMixed: true,
      segments: [
        { from: 0, to: 2, size: '678x375' },
        { from: 3, to: 6, size: '452x250' },
      ],
    },
  ]);
});

test('请求异常不能计为缺号', async () => {
  await assert.rejects(
    scan(() => {
      throw new Error('timeout');
    }),
    /timeout/,
  );
});
