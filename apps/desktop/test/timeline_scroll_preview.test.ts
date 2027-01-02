// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  buildScrollPreviewPlan,
  type MessageGroupPosition,
} from '../src/renderer/src/im-template/template/chatTimelineModel';
import type { Message } from '../src/renderer/src/im-template/template/types';

function makeMessages(count: number): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `m-${i}`,
    conversationId: 'c1',
    senderId: i % 3 === 0 ? 'self' : 'peer',
    body: `消息正文 ${i}`,
    createdAt: '2026-12-30T00:00:00.000Z',
  }));
}

function makeGeometry(count: number, size = 50) {
  return Array.from({ length: count }, (_, i) => ({
    key: `m-${i}`,
    start: i * size,
    end: (i + 1) * size,
    size,
  }));
}

describe('buildScrollPreviewPlan', () => {
  it('静止时仅在已挂载缓冲外生成紧凑待命带，全量已挂载时返回 null', () => {
    const messages = makeMessages(200);
    const geometry = makeGeometry(200, 50);
    const indexForOffset = (offset: number) => Math.max(0, Math.min(199, Math.floor(offset / 50)));

    // 全部候选行已挂载 → 无需渲染预览层
    const allMounted = new Set(Array.from({ length: 200 }, (_, i) => i));
    expect(
      buildScrollPreviewPlan({
        range: { startIndex: 100, endIndex: 108 },
        viewportHeight: 400,
        isScrolling: false,
        geometry,
        mountedIndexes: allMounted,
        firstMounted: { index: 0, start: 0 },
        margin: 0,
        indexForOffset,
        messages,
        rowSpacing: () => 4,
        deleted: new Set(),
        ownSenderId: 'self',
      }),
    ).toBeNull();

    // 仅挂载 [92..116]，静止时前后各 2 屏（16 行）会覆盖 [84..91] 与 [117..124]
    const partialMounted = new Set(Array.from({ length: 25 }, (_, i) => 92 + i));
    const idlePlan = buildScrollPreviewPlan({
      range: { startIndex: 100, endIndex: 108 },
      viewportHeight: 400,
      isScrolling: false,
      geometry,
      mountedIndexes: partialMounted,
      firstMounted: { index: 92, start: 92 * 50 },
      margin: 26,
      indexForOffset,
      messages,
      rowSpacing: () => 4,
      deleted: new Set(),
      ownSenderId: 'self',
    });
    expect(idlePlan).not.toBeNull();
    expect(
      idlePlan!.rows.every((row) => !partialMounted.has(Number(String(row.key).slice(2)))),
    ).toBe(true);
    expect(idlePlan!.rows.length).toBeLessThanOrEqual(64);
    expect(idlePlan!.startIndex).toBe(84);
    expect(idlePlan!.endIndex).toBe(125);
    expect(idlePlan!.rows[0]!.key).toBe('m-84');
    expect(idlePlan!.rows[0]!.index).toBe(84);
    expect(idlePlan!.rows.at(-1)!.key).toBe('m-125');
    expect(idlePlan!.rows.at(-1)!.index).toBe(125);
  });

  it('滚动中沿前进方向扩展 6 屏预览，后方仅保留 2 屏', () => {
    const messages = makeMessages(400);
    const geometry = makeGeometry(400, 50);
    const indexForOffset = (offset: number) => Math.max(0, Math.min(399, Math.floor(offset / 50)));
    const mounted = new Set(Array.from({ length: 20 }, (_, i) => 195 + i));

    const backwardPlan = buildScrollPreviewPlan({
      range: { startIndex: 200, endIndex: 207 },
      viewportHeight: 400,
      isScrolling: true,
      scrollDirection: 'backward',
      geometry,
      mountedIndexes: mounted,
      firstMounted: { index: 195, start: 195 * 50 },
      margin: 0,
      indexForOffset,
      messages,
      rowSpacing: () => 4,
      deleted: new Set(),
      ownSenderId: 'self',
    })!;
    // 向上 6 屏 = 2400px = 48 行（200 - 48 = 152）；向下 2 屏 = 800px（end=10400 + 800 = 11200 → 第 224 行）
    expect(backwardPlan.rows[0]!.key).toBe('m-152');
    expect(backwardPlan.rows.at(-1)!.key).toBe('m-224');

    const forwardPlan = buildScrollPreviewPlan({
      range: { startIndex: 200, endIndex: 207 },
      viewportHeight: 400,
      isScrolling: true,
      scrollDirection: 'forward',
      geometry,
      mountedIndexes: mounted,
      firstMounted: { index: 195, start: 195 * 50 },
      margin: 0,
      indexForOffset,
      messages,
      rowSpacing: () => 4,
      deleted: new Set(),
      ownSenderId: 'self',
    })!;
    expect(forwardPlan.rows[0]!.key).toBe('m-184');
    expect(forwardPlan.rows.at(-1)!.key).toBe('m-256');
  });

  it('区分己方/对方气泡、连续分组、图片几何尺寸、已删除/已撤回与系统灰条', () => {
    const messages: Message[] = [
      {
        id: 'm-0',
        conversationId: 'c1',
        senderId: 'self',
        body: '第一条己方文本',
        createdAt: '2026-12-30T00:00:00.000Z',
      },
      {
        id: 'm-1',
        conversationId: 'c1',
        senderId: 'self',
        body: '续行己方文本',
        createdAt: '2026-12-30T00:00:01.000Z',
      },
      {
        id: 'm-2',
        conversationId: 'c1',
        senderId: 'peer',
        body: '[图片]',
        qqElements: [{ type: 'pic', data: { imgWidth: 400, imgHeight: 300 } }],
        createdAt: '2026-12-30T00:00:02.000Z',
      },
      {
        id: 'm-3',
        conversationId: 'c1',
        senderId: 'peer',
        body: '撤回原文',
        recall: { revokeUid: 'u2', sameSender: true, recallTs: 1735516803 },
        createdAt: '2026-12-30T00:00:03.000Z',
      },
      {
        id: 'm-4',
        conversationId: 'c1',
        senderId: 'peer',
        body: '同步占位提示',
        emptyKind: 'syncPlaceholder',
        createdAt: '2026-12-30T00:00:04.000Z',
      },
      {
        id: 'm-5',
        conversationId: 'c1',
        senderId: 'peer',
        body: '已挂载当前行',
        createdAt: '2026-12-30T00:00:05.000Z',
      },
    ];
    const groupPositions: Array<MessageGroupPosition | undefined> = [
      'first',
      'last',
      undefined,
      undefined,
      undefined,
      undefined,
    ];
    const geometry = [
      { key: 'm-0', start: 0, end: 60, size: 60 },
      { key: 'm-1', start: 60, end: 110, size: 50 },
      { key: 'm-2', start: 110, end: 310, size: 200 },
      { key: 'm-3', start: 310, end: 370, size: 60 },
      { key: 'm-4', start: 370, end: 410, size: 40 },
      { key: 'm-5', start: 410, end: 470, size: 60 },
    ];
    const plan = buildScrollPreviewPlan({
      range: { startIndex: 5, endIndex: 5 },
      viewportHeight: 400,
      isScrolling: true,
      scrollDirection: 'backward',
      geometry,
      mountedIndexes: new Set([5]),
      firstMounted: { index: 5, start: 410 },
      margin: 0,
      indexForOffset: (offset) => {
        if (offset <= 0) return 0;
        const found = geometry.findIndex((row) => offset < row.end);
        return found < 0 ? geometry.length - 1 : found;
      },
      messages,
      groupPositions,
      rowSpacing: () => 10,
      deleted: new Set(),
      ownSenderId: 'self',
    })!;

    expect(plan.rows).toHaveLength(5);
    const [r0, r1, r2, r3, r4] = plan.rows;
    expect(r0).toMatchObject({
      kind: 'bubble',
      self: true,
      grouped: false,
      muted: false,
      text: '第一条己方文本',
    });
    expect(r1).toMatchObject({
      kind: 'bubble',
      self: true,
      grouped: true,
      muted: false,
      text: '续行己方文本',
    });
    expect(r2).toMatchObject({
      kind: 'bubble',
      self: false,
      grouped: false,
      muted: false,
      text: '',
    });
    if (r2!.kind === 'bubble') {
      expect(r2.media).toBeDefined();
      expect(r2.media!.label).toBe('图片');
      expect(r2.media!.height).toBeGreaterThan(80);
      expect(r2.media!.height).toBeLessThanOrEqual(190);
    }
    expect(r3).toMatchObject({ kind: 'bubble', self: false, muted: true, text: '已撤回消息' });
    expect(r4).toMatchObject({ kind: 'system', text: '同步占位提示' });
  });
});
