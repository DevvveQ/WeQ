import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAllFixtureDbs, createSqliteStub } from '@weq/testkit';
import {
  classifyEmptyProtocolRaw,
  classifyLocalEmptyMessage,
  isDeletedGroupObservationRaw,
} from '../src/common/empty_message';
import { RoamMsgCacheDb } from '../src/account/roam_msg_cache';

const roots: string[] = [];
afterEach(() => {
  closeAllFixtureDbs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pbVarint(tag: number, val: number): Buffer {
  const bytes: number[] = [];
  let key = (tag << 3) | 0;
  while (key >= 0x80) {
    bytes.push((key & 0x7f) | 0x80);
    key >>>= 7;
  }
  bytes.push(key);
  let v = val;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function pbBytes(tag: number, payload: Buffer): Buffer {
  const header: number[] = [];
  let key = (tag << 3) | 2;
  while (key >= 0x80) {
    header.push((key & 0x7f) | 0x80);
    key >>>= 7;
  }
  header.push(key);
  let len = payload.length;
  while (len >= 0x80) {
    header.push((len & 0x7f) | 0x80);
    len >>>= 7;
  }
  header.push(len);
  return Buffer.concat([Buffer.from(header), payload]);
}

describe('empty_message classification', () => {
  it('classifies body-less c2c control packet as placeholder', () => {
    const contentHead = Buffer.concat([pbVarint(1, 166), pbVarint(3, 11), pbVarint(13, 4)]);
    const raw = pbBytes(2, contentHead);
    expect(classifyEmptyProtocolRaw(raw)).toBe('placeholder');
  });

  it('classifies empty richText with contentHead.tag13=1 as recalled', () => {
    const contentHead = Buffer.concat([pbVarint(1, 166), pbVarint(3, 11), pbVarint(13, 1)]);
    const body = pbBytes(1, Buffer.alloc(0));
    const raw = Buffer.concat([pbBytes(2, contentHead), pbBytes(3, body)]);
    expect(classifyEmptyProtocolRaw(raw)).toBe('recalled');
  });

  it('classifies non-empty richText with no decoded elements as unsupported', () => {
    const contentHead = Buffer.concat([pbVarint(1, 82), pbVarint(3, 1)]);
    const body = pbBytes(1, pbBytes(2, Buffer.from([0x08, 0x01])));
    const raw = Buffer.concat([pbBytes(2, contentHead), pbBytes(3, body)]);
    expect(classifyEmptyProtocolRaw(raw)).toBe('unsupported');
  });

  it('recognizes group [已删除] observation raw and projects deleted slots from cache', async () => {
    const deletedText = Buffer.from('[已删除]', 'utf8');
    const deletedRaw = Buffer.concat([
      pbBytes(2, Buffer.concat([pbVarint(1, 82), pbVarint(5, 639820)])),
      pbBytes(3, pbBytes(1, pbBytes(2, pbBytes(1, pbBytes(1, deletedText))))),
    ]);
    expect(isDeletedGroupObservationRaw(deletedRaw)).toBe(true);
    expect(isDeletedGroupObservationRaw(pbBytes(2, pbVarint(1, 82)))).toBe(false);

    const root = mkdtempSync(join(tmpdir(), 'weq-empty-slot-'));
    roots.push(root);
    const cache = new RoamMsgCacheDb(createSqliteStub(), join(root, 'roam.db'));
    await cache.storeProtocolObservations([
      {
        kind: 'group',
        conv: '1026390204',
        msgSeq: 639820,
        reason: 'missing_message_identity',
        protocolRaw: deletedRaw.toString('base64'),
      },
      {
        kind: 'group',
        conv: '1026390204',
        msgSeq: 639821,
        reason: 'missing_message_identity',
        protocolRaw: pbBytes(2, pbVarint(1, 82)).toString('base64'),
      },
    ]);

    const slots = await cache.queryDeletedGroupSlots('1026390204', 639800, 639830);
    expect(slots).toHaveLength(1);
    expect(slots[0]).toMatchObject({
      kind: 'group',
      conv: '1026390204',
      msgSeq: '639820',
      msgId: 'deleted-slot:639820',
      emptyKind: 'deleted',
      elements: [],
    });
  });

  it('classifies local empty messages by msgType/subType', () => {
    expect(classifyLocalEmptyMessage(1n, 0n)).toBe('placeholder');
    expect(classifyLocalEmptyMessage(1n, 1n)).toBe('placeholder');
    expect(classifyLocalEmptyMessage(1n, 1n, true)).toBe('syncPlaceholder');
    expect(classifyLocalEmptyMessage(2n, 1n)).toBe('unsupported');
    expect(classifyLocalEmptyMessage(undefined, undefined)).toBe('unsupported');
  });
});
