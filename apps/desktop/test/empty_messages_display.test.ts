import { describe, expect, it } from 'vitest';
import { messageGapCount } from '../src/renderer/src/im-template/template/messageGap.shared';
import { grayTipOf } from '../src/renderer/src/im-template/template/messageRow.shared';
import {
  isEmptyMessage,
  isRenderableMessage,
  resolveEmptyMessageKind,
} from '../src/renderer/src/views/workspace/messageProjection';
import type { Message } from '../src/renderer/src/im-template/template/types';
import type { MessageWire } from '../src/renderer/src/views/workspace/types';

function makeMsg(seq: string): Message {
  return {
    id: `m:${seq}`,
    conversationId: 'u_peer',
    senderId: 'u_peer',
    sendTime: '1797150782',
    body: 'hi',
    createdAt: '2026-12-13T08:33:02.000Z',
    msgSeq: seq,
  };
}

function makeWire(overrides: Partial<MessageWire>): MessageWire {
  return {
    msgId: '1',
    msgSeq: '20733',
    senderUid: 'u_self',
    senderUin: '10001',
    sendTime: '1797150782',
    elements: [],
    ...overrides,
  };
}

describe('empty messages display & false-gap suppression', () => {
  it('subtracts knownEmptySeqs from messageGapCount so hidden empty rows never produce false gaps', () => {
    const prev = makeMsg('20732');
    const curr = makeMsg('20734');
    // Without knownEmptySeqs and includeSingle=true (e.g. autoFetchGaps), reports 1 missing.
    expect(messageGapCount(prev, curr, true)).toBe(1);
    // When 20733 is a known hidden empty seq, gap count drops to 0.
    expect(messageGapCount(prev, curr, true, new Set(['20733']))).toBe(0);

    // Partial coverage: 20732 -> 20736 has 3 seqs in between; 1 empty leaves 2 real missing.
    expect(messageGapCount(prev, makeMsg('20736'), false, new Set(['20733']))).toBe(2);
    // Out-of-range seqs do not affect gap count.
    expect(messageGapCount(prev, makeMsg('20736'), false, new Set(['20730', '20737']))).toBe(3);
  });

  it('classifies local and roaming empty messages uniformly as non-renderable', () => {
    const localPlaceholder = makeWire({ emptyKind: 'placeholder' });
    const roamingEmpty = makeWire({ sourceFormat: 'protocol', emptyKind: 'recalled' });
    const unknownOnly = makeWire({
      sourceFormat: 'protocol',
      elements: [{ type: 'unknown', data: {} }],
    });
    const normalText = makeWire({ elements: [{ type: 'text', data: { textContent: 'hello' } }] });

    expect(isRenderableMessage(localPlaceholder)).toBe(false);
    expect(isEmptyMessage(localPlaceholder)).toBe(true);
    expect(resolveEmptyMessageKind(localPlaceholder)).toBe('placeholder');

    expect(isRenderableMessage(roamingEmpty)).toBe(false);
    expect(resolveEmptyMessageKind(roamingEmpty)).toBe('recalled');

    expect(isRenderableMessage(unknownOnly)).toBe(false);
    expect(resolveEmptyMessageKind(unknownOnly)).toBe('unsupported');

    expect(isRenderableMessage(normalText)).toBe(true);
    expect(isEmptyMessage(normalText)).toBe(false);
  });

  it('routes emptyKind messages to centered gray tip via grayTipOf', () => {
    const tip = grayTipOf({ ...makeMsg('20733'), emptyKind: 'placeholder' });
    expect(tip).toEqual({
      kind: 'emptyMessage',
      el: { type: 'emptyMessage', data: { emptyKind: 'placeholder' } },
    });
    expect(grayTipOf(makeMsg('20734'))).toBeNull();
  });
});
