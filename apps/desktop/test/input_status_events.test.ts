import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { formatInputStatusDuration, type InputStatusEventWire } from '../src/shared/input_status';
import {
  combineInputStatusEvents,
  inputStatusTimeWindow,
  mergeInputStatusEventsIntoTimeline,
  nextPendingInputStatusExpiryMs,
} from '../src/renderer/src/views/workspace/inputStatusEvents';
import {
  InputStatusEventTip,
  type InputStatusEventTipData,
} from '../src/renderer/src/components/InputStatusEventTip';
import { inputStatusTimeRange } from '../src/renderer/src/components/InputStatusEventTip.shared';
import type { Message } from '../src/renderer/src/im-template/template/types';

function makeMessage(
  id: string,
  senderUid: string,
  ms: number,
  grayTip = false,
  msgRandom?: string,
): Message {
  return {
    id,
    msgId: id,
    ...(msgRandom ? { msgRandom } : {}),
    conversationId: 'u_peer',
    senderId: senderUid,
    senderUid,
    body: grayTip ? '' : id,
    createdAt: new Date(ms).toISOString(),
    ...(grayTip ? { qqElements: [{ type: 'grayTipPoke', data: {} }] } : {}),
  };
}

describe('inputStatusEvents', () => {
  it('跨度达到一秒时返回粗略时长', () => {
    expect(formatInputStatusDuration(1_000, 1_000)).toBeNull();
    expect(formatInputStatusDuration(1_000, 1_500)).toBeNull();
    expect(formatInputStatusDuration(1_000, 46_000)).toBe('约 45 秒');
    expect(formatInputStatusDuration(0, 120_000)).toBe('约 2 分钟');
  });

  it.each([
    { name: '单次开始，消息恰在 30 秒内', end: 100_000, reply: 130_000, estimate: 130_000 },
    { name: '连续输入，距最后推送仍在 30 秒内', end: 120_000, reply: 140_000, estimate: 140_000 },
    { name: '消息超过 30 秒', end: 100_000, reply: 130_001, estimate: undefined },
    { name: '消息时间早于开始推送', end: 100_000, reply: 99_000, estimate: undefined },
    { name: '已经收到停止推送', end: 110_000, reply: 120_000, estimate: undefined, stopped: true },
  ])('$name', ({ end, reply, estimate, stopped = false }) => {
    const event: InputStatusEventWire = {
      id: 1,
      uid: 'u_peer',
      at: 100_000,
      endedAt: end,
      sampleCount: end === 100_000 ? 1 : 2,
      stopped,
    };
    const messages = [
      makeMessage('earlier_self', 'u_me', 90_000),
      makeMessage('self', 'u_me', 104_000),
      makeMessage('poke', 'u_peer', 105_000, true),
      makeMessage('peer', 'u_peer', reply),
    ].sort((a, b) => a.createdAt!.localeCompare(b.createdAt!));
    const merged = mergeInputStatusEventsIntoTimeline(
      messages,
      [event],
      'u_peer',
      'all',
      200_000,
      true,
    );
    const tip = merged.find((m) => m.id === 'input-status-event:1');
    expect(tip?.qqElements?.[0]?.data).toMatchObject({ ...event, estimatedEndAt: estimate });
  });

  it('按 endedAt + 30s 判定未发送，连续打长文后发送不会被误判', () => {
    const longDraft: InputStatusEventWire = {
      id: 1,
      uid: 'u_peer',
      at: 100_000,
      endedAt: 220_000,
      sampleCount: 5,
      stopped: true,
    };
    const sent = [makeMessage('m1', 'u_peer', 222_000)];
    expect(
      mergeInputStatusEventsIntoTimeline(sent, [longDraft], 'u_peer', 'unsent', 400_000, true),
    ).toBe(sent);

    const allMerged = mergeInputStatusEventsIntoTimeline(
      sent,
      [longDraft],
      'u_peer',
      'all',
      400_000,
      true,
    );
    expect(allMerged.map((m) => m.id)).toEqual(['input-status-event:1', 'm1']);
    expect(allMerged[0]!.qqElements?.[0]?.data).toMatchObject({ status: 'sent' });
  });

  it('乱序 2s 容错、戳一戳灰条不算回复、未满 30s 暂为待定并给出到期时间', () => {
    const base = 1_000_000;
    const reordered: InputStatusEventWire = {
      id: 1,
      uid: 'u_peer',
      at: base + 1_000,
      endedAt: base + 1_000,
      sampleCount: 1,
      stopped: false,
    };
    const messages = [
      makeMessage('m_reply', 'u_peer', base, false),
      makeMessage('m_poke', 'u_peer', base + 100_000, true),
    ];
    const unsent: InputStatusEventWire = {
      id: 2,
      uid: 'u_peer',
      at: base + 90_000,
      endedAt: base + 95_000,
      sampleCount: 2,
      stopped: true,
    };
    const pending: InputStatusEventWire = {
      id: 3,
      uid: 'u_peer',
      at: base + 200_000,
      endedAt: base + 210_000,
      sampleCount: 2,
      stopped: false,
    };
    const now = base + 225_000;
    const merged = mergeInputStatusEventsIntoTimeline(
      messages,
      [reordered, unsent, pending],
      'u_peer',
      'unsent',
      now,
      true,
    );
    expect(merged.map((m) => m.id)).toEqual(['m_reply', 'input-status-event:2', 'm_poke']);
    expect(merged[1]!.qqElements?.[0]?.data).toMatchObject({ status: 'unsent' });
    expect(
      nextPendingInputStatusExpiryMs(
        [reordered, unsent, pending],
        messages,
        'u_peer',
        'unsent',
        now,
        true,
      ),
    ).toBe(base + 210_000 + 30_000 + 50);
  });

  it('非最新页边缘 30s 内不误判为未发送', () => {
    const edge: InputStatusEventWire = {
      id: 1,
      uid: 'u_peer',
      at: 100_000,
      endedAt: 100_000,
      sampleCount: 1,
      stopped: false,
    };
    const messages = [makeMessage('m1', 'u_peer', 120_000)];
    // m1 在 120s，但 m1 不是回复 edge（若 m1 是对方消息在窗口内就已 sent；这里用己方消息制造页尾）
    const selfTail = [makeMessage('s1', 'u_me', 120_000)];
    expect(
      mergeInputStatusEventsIntoTimeline(selfTail, [edge], 'u_peer', 'unsent', 500_000, false),
    ).toBe(selfTail);
    expect(
      mergeInputStatusEventsIntoTimeline(messages, [edge], 'u_peer', 'unsent', 500_000, false),
    ).toBe(messages);
  });

  it('all 模式不提前把 pending 渲染成「对方曾输入」，定论后再落灰条', () => {
    const typing: InputStatusEventWire = {
      id: 10,
      uid: 'u_peer',
      at: 100_000,
      endedAt: 104_000,
      sampleCount: 2,
      stopped: false,
    };
    const messages = [makeMessage('prev', 'u_peer', 50_000)];
    expect(
      mergeInputStatusEventsIntoTimeline(messages, [typing], 'u_peer', 'all', 120_000, true),
    ).toBe(messages);
    const settled = mergeInputStatusEventsIntoTimeline(
      messages,
      [typing],
      'u_peer',
      'all',
      135_000,
      true,
    );
    expect(settled.map((m) => m.id)).toEqual(['prev', 'input-status-event:10']);
    expect(settled[1]!.qqElements?.[0]?.data).toMatchObject({ status: 'unsent' });
  });

  it('新段锚定 afterMsgAt/afterMsgRandoms 后不被前一条消息吞掉，同秒新回复仍可匹配', () => {
    const messages = [
      makeMessage('m_prev', 'u_peer', 10_000, false, 'r_prev'),
      makeMessage('m_same_sec_reply', 'u_peer', 10_000, false, 'r_new'),
    ];
    // 刚收到 r_prev 后立刻开始输入又取消：不能误匹配 r_prev，也不得排到 m_prev 前面
    const abortedAfterPrev: InputStatusEventWire = {
      id: 1,
      uid: 'u_peer',
      at: 10_900,
      endedAt: 19_000,
      sampleCount: 2,
      stopped: true,
      afterMsgAt: 10_000,
      afterMsgRandoms: ['r_prev'],
    };
    const onlyPrev = [messages[0]!];
    const unsentMerged = mergeInputStatusEventsIntoTimeline(
      onlyPrev,
      [abortedAfterPrev],
      'u_peer',
      'unsent',
      60_000,
      true,
    );
    expect(unsentMerged.map((m) => m.id)).toEqual(['m_prev', 'input-status-event:1']);
    expect(unsentMerged[1]!.qqElements?.[0]?.data).toMatchObject({ status: 'unsent' });

    // 同秒真正的新回复 r_new 仍能命中
    const sentMerged = mergeInputStatusEventsIntoTimeline(
      messages,
      [abortedAfterPrev],
      'u_peer',
      'all',
      60_000,
      true,
    );
    expect(sentMerged[0]!.id).toBe('m_prev');
    expect(
      sentMerged.find((m) => m.id === 'input-status-event:1')?.qqElements?.[0]?.data,
    ).toMatchObject({
      status: 'sent',
    });

    // 无锚点的旧记录：已被前一段消费且早于新段 at 的消息不再被复用
    const legacyFirst: InputStatusEventWire = {
      id: 2,
      uid: 'u_peer',
      at: 5_000,
      endedAt: 8_000,
      sampleCount: 1,
      stopped: true,
    };
    const legacySecond: InputStatusEventWire = {
      id: 3,
      uid: 'u_peer',
      at: 11_000,
      endedAt: 18_000,
      sampleCount: 1,
      stopped: true,
    };
    const legacyMerged = mergeInputStatusEventsIntoTimeline(
      onlyPrev,
      [legacyFirst, legacySecond],
      'u_peer',
      'unsent',
      60_000,
      true,
    );
    expect(legacyMerged.map((m) => m.id)).toEqual(['m_prev', 'input-status-event:3']);
  });

  it('合并同 id 实时更新并按窗口过滤', () => {
    const range = inputStatusTimeWindow([{ sendTime: '100' }, { sendTime: '200' }], false);
    expect(range).toEqual({ minTime: 100_000, maxTime: 200_999 });
    expect(inputStatusTimeWindow([{ sendTime: '100' }], true)).toEqual({
      minTime: 100_000,
      maxTime: Number.MAX_SAFE_INTEGER,
    });
    const combined = combineInputStatusEvents(
      [{ id: 1, uid: 'u_peer', at: 110_000, endedAt: 110_000, sampleCount: 1, stopped: false }],
      [
        { id: 1, uid: 'u_peer', at: 110_000, endedAt: 125_000, sampleCount: 3, stopped: true },
        { id: 2, uid: 'u_other', at: 120_000, endedAt: 120_000, sampleCount: 1, stopped: false },
      ],
      'u_peer',
      'unsent',
      range,
      false,
    );
    expect(combined).toEqual([
      { id: 1, uid: 'u_peer', at: 110_000, endedAt: 125_000, sampleCount: 3, stopped: true },
    ]);
  });

  it('会话首条消息的窗口包含发消息前的输入段', () => {
    expect(inputStatusTimeWindow([{ sendTime: '100' }], false, false)).toEqual({
      minTime: 70_000,
      maxTime: 100_999,
    });
  });

  it('灰条正文不写时间且无内联展开，改由 data-time-detail 浮层承载起止时间并供菜单复用', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const render = (data: InputStatusEventTipData) =>
      act(() => root.render(createElement(InputStatusEventTip, { data })));
    try {
      const start = Date.UTC(2026, 11, 20, 1, 0, 0);
      const ranged: InputStatusEventTipData = {
        id: 1,
        uid: 'u_peer',
        at: start,
        endedAt: start + 45_000,
        sampleCount: 3,
        stopped: true,
        status: 'unsent',
      };
      render(ranged);
      const tip = host.querySelector('.weq-graytip')!;
      expect(tip.textContent).toBe('对方曾输入（未发送，约 45 秒）');
      expect(tip.querySelector('button')).toBeNull();
      expect(tip.querySelector('.weq-graytip-time-detail')).toBeNull();
      const hint = tip.querySelector<HTMLElement>('[data-time-detail]')!;
      expect(hint.getAttribute('tabindex')).toBe('0');
      expect(hint.hasAttribute('data-hover-delay')).toBe(false);
      expect(hint.getAttribute('title')).toContain('–');
      expect(hint.getAttribute('title')).toContain('（北京时间）');
      expect(
        inputStatusTimeRange({ qqElements: [{ type: 'inputStatusEvent', data: ranged }] }),
      ).toContain('–');
      expect(inputStatusTimeRange({ qqElements: [{ type: 'text', data: { text: 'hi' } }] })).toBe(
        null,
      );

      render({
        id: 2,
        uid: 'u_peer',
        at: start,
        endedAt: start,
        sampleCount: 1,
        stopped: false,
        status: 'unsent',
      });
      const single = host.querySelector('.weq-graytip')!;
      const singleHint = single.querySelector<HTMLElement>('[data-time-detail]')!;
      expect(single.textContent).toBe('对方曾输入（未发送）');
      expect(singleHint.getAttribute('title')).toBeTruthy();
      expect(singleHint.getAttribute('title')).not.toContain('–');
      expect(singleHint.getAttribute('title')).toContain('（北京时间）');

      render({
        id: 3,
        uid: 'u_peer',
        at: start,
        endedAt: start,
        sampleCount: 1,
        stopped: false,
        status: 'sent',
        estimatedEndAt: start + 12_000,
      });
      expect(host.textContent).toBe('对方曾输入（约 12 秒）');
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
