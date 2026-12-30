import { describe, expect, it, vi } from 'vitest';
import * as rawCodec from '@weq/codec/raw';
import { ProtoMsg } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { MsgEmoji } from '@weq/codec/proto/msg/40062';
import { rowToC2cMessage } from '@weq/codec/domain';
import { decodeBody, decodeEmoji } from '../src/msg/util';

const bodyCodec = new ProtoMsg(MsgBody);
const emojiCodec = new ProtoMsg(MsgEmoji);

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

describe('optimistic protobuf decodeBody / decodeEmoji', () => {
  it('valid MsgBody decodes directly without calling sanitizeBytes', () => {
    const valid = bodyCodec.encode({
      elements: [{ elementType: 1, textContent: 'hello world' }],
    });
    const spy = vi.spyOn(rawCodec, 'sanitizeBytes');
    try {
      const elements = decodeBody(valid);
      expect(elements).toHaveLength(1);
      expect(elements[0]).toMatchObject({ kind: 'text', textContent: 'hello world' });
      expect(spy).not.toHaveBeenCalled();

      const msg = rowToC2cMessage({ '40800': valid });
      expect(msg.elements).toHaveLength(1);
      expect(msg.elements[0]).toMatchObject({ kind: 'text', textContent: 'hello world' });
    } finally {
      spy.mockRestore();
    }
  });

  it('malformed wire-type conflict falls back to sanitizeBytes and recovers intact elements', () => {
    const valid = bodyCodec.encode({
      elements: [{ elementType: 1, textContent: 'surviving text' }],
    });
    // Tag 40800 (elements) = wire type 2, containing an element where tag 45002 (elementType, varint)
    // is mistakenly encoded as wire type 2 (LEN), which causes protobuf-ts direct decode to throw.
    const badElemKey = rawCodec.writeVarint((45002n << 3n) | 2n);
    const badElemPayload = concatBytes(badElemKey, new Uint8Array([3, 1, 2, 3]));
    const outerKey = rawCodec.writeVarint((40800n << 3n) | 2n);
    const malformed = concatBytes(
      valid,
      outerKey,
      rawCodec.writeVarint(BigInt(badElemPayload.length)),
      badElemPayload,
    );

    const spy = vi.spyOn(rawCodec, 'sanitizeBytes');
    try {
      const elements = decodeBody(malformed);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(elements.some((el) => el.kind === 'text' && el.textContent === 'surviving text')).toBe(
        true,
      );

      const msg = rowToC2cMessage({ '40800': malformed });
      expect(
        msg.elements.some((el) => el.kind === 'text' && el.textContent === 'surviving text'),
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('valid MsgEmoji decodes without sanitizeBytes and malformed emoji falls back cleanly', () => {
    const valid = emojiCodec.encode({
      stickers: [{ emojiId: '128077', emojiNum: 2, isSelfSet: 1 }],
    });
    const spy = vi.spyOn(rawCodec, 'sanitizeBytes');
    try {
      expect(decodeEmoji(valid)).toEqual([{ emojiId: '128077', setNum: 2, isSelfSet: true }]);
      expect(spy).not.toHaveBeenCalled();

      // Append wire-type conflict on tag 40062 (expected LEN=2, send VARINT=0)
      const conflicting = concatBytes(
        valid,
        rawCodec.writeVarint((40062n << 3n) | 0n),
        new Uint8Array([1]),
      );
      expect(decodeEmoji(conflicting)).toEqual([{ emojiId: '128077', setNum: 2, isSelfSet: true }]);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects silent wire-type mismatches (BOOL 45512 as LEN, STRING 80824 as VARINT) via decodeStrict and drops them via sanitizeBytes', () => {
    const outerKey = rawCodec.writeVarint((40800n << 3n) | 2n);
    const wrapElement = (elemBytes: Uint8Array) =>
      concatBytes(outerKey, rawCodec.writeVarint(BigInt(elemBytes.length)), elemBytes);

    // Case A: BOOL 45512 (fileFlag45512, expected wire 0) encoded as wire 2 STRING "0a" and ""
    const elemTypeText = concatBytes(
      rawCodec.writeVarint((45002n << 3n) | 0n),
      new Uint8Array([1]),
    );
    const textBytes = new TextEncoder().encode('ok');
    const textField = concatBytes(
      rawCodec.writeVarint((45101n << 3n) | 2n),
      rawCodec.writeVarint(BigInt(textBytes.length)),
      textBytes,
    );
    const str0a = new TextEncoder().encode('0a');
    const badBoolNonEmpty = wrapElement(
      concatBytes(
        elemTypeText,
        textField,
        rawCodec.writeVarint((45512n << 3n) | 2n),
        rawCodec.writeVarint(BigInt(str0a.length)),
        str0a,
      ),
    );
    const badBoolEmpty = wrapElement(
      concatBytes(
        elemTypeText,
        textField,
        rawCodec.writeVarint((45512n << 3n) | 2n),
        new Uint8Array([0]),
      ),
    );

    // Case B: STRING 80824 (encryptKey, expected wire 2) encoded as wire 0 UINT32 0
    const badStringAsVarint = wrapElement(
      concatBytes(
        elemTypeText,
        textField,
        rawCodec.writeVarint((80824n << 3n) | 0n),
        new Uint8Array([0]),
      ),
    );

    expect(() => bodyCodec.decodeStrict(badBoolNonEmpty)).toThrow(/Wire type mismatch/);
    expect(() => bodyCodec.decodeStrict(badBoolEmpty)).toThrow(/Wire type mismatch/);
    expect(() => bodyCodec.decodeStrict(badStringAsVarint)).toThrow(/Wire type mismatch/);

    const spy = vi.spyOn(rawCodec, 'sanitizeBytes');
    try {
      for (const blob of [badBoolNonEmpty, badBoolEmpty, badStringAsVarint]) {
        const sanitized = bodyCodec.decode(rawCodec.sanitizeBytes(blob, MsgBody));
        expect(sanitized.elements?.[0]?.fileFlag45512).toBeUndefined();
        expect(sanitized.elements?.[0]?.encryptKey).toBeUndefined();

        spy.mockClear();
        const elements = decodeBody(blob);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(elements).toHaveLength(1);
        expect(elements[0]).toMatchObject({ kind: 'text', textContent: 'ok' });

        const msg = rowToC2cMessage({ '40800': blob });
        expect(msg.elements).toHaveLength(1);
        expect(msg.elements[0]).toMatchObject({ kind: 'text', textContent: 'ok' });
      }
    } finally {
      spy.mockRestore();
    }
  });
});
