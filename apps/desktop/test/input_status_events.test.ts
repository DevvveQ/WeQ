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
import type { Message } from '../src/renderer/src/im-template/template/types';

function makeMessage(id: string, senderUid: string, ms: number, grayTip = false): Message {
  return {
    id,
    msgId: id,
    conversationId: 'u_peer',
    senderId: senderUid,
    senderUid,
    body: grayTip ? '' : id,
    createdAt: new Date(ms).toISOString(),
    ...(grayTip ? { qqElements: [{ type: 'grayTipPoke', data: {} }] } : {}),
  };
}

describe('inputStatusEvents', () => {
  it('只在有真实跨度时返回粗略时长', () => {
    expect(formatInputStatusDuration(1_000, 1_000, 1, false)).toBeNull();
    expect(formatInputStatusDuration(1_000, 10_000, 1, false)).toBeNull();
    expect(formatInputStatusDuration(1_000, 1_500, 2, true)).toBeNull();
    expect(formatInputStatusDuration(1_000, 46_000, 3, false)).toBe('约 45 秒');
    expect(formatInputStatusDuration(1_000, 12_000, 1, true)).toBe('约 11 秒');
    expect(formatInputStatusDuration(0, 120_000, 4, false)).toBe('约 2 分钟');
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

  it('合并同 id 实时更新并按窗口过滤', () => {
    const range = inputStatusTimeWindow([{ sendTime: '100' }, { sendTime: '200' }], false);
    expect(range).toEqual({ minTime: 100_000, maxTime: 200_000 });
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

  it('灰条正文不写时间，悬停 title 保留时间，有跨度才显示粗略时长', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const render = (data: InputStatusEventTipData) =>
      act(() => root.render(createElement(InputStatusEventTip, { data })));
    try {
      const start = Date.UTC(2026, 11, 20, 1, 0, 0);
      render({
        id: 1,
        uid: 'u_peer',
        at: start,
        endedAt: start + 45_000,
        sampleCount: 3,
        stopped: true,
        status: 'unsent',
      });
      const tip = host.querySelector('.weq-graytip')!;
      expect(tip.textContent).toBe('对方曾输入（未发送，约 45 秒）');
      expect(tip.getAttribute('title')).toContain('–');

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
      expect(single.textContent).toBe('对方曾输入（未发送）');
      expect(single.getAttribute('title')).toBeTruthy();
      expect(single.getAttribute('title')).not.toContain('–');
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
