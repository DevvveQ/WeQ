import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { C2cMsgDb, GroupMsgDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

function varint(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v > 0) byte |= 0x80;
    bytes.push(byte);
  } while (v > 0);
  return bytes;
}

function fieldVarint(tag: number, value: number): number[] {
  return [...varint((tag << 3) | 0), ...varint(value)];
}

function fieldLen(tag: number, payload: number[]): number[] {
  return [...varint((tag << 3) | 2), ...varint(payload.length), ...payload];
}

function wrap40801(...entries: number[][]): Uint8Array {
  return Uint8Array.from(entries.flatMap((entry) => fieldLen(40801, entry)));
}

let root = '';
afterEach(() => {
  closeAllFixtureDbs();
  if (root) {
    rmSync(root, { recursive: true, force: true });
    root = '';
  }
});

describe('tallyClientClusters 离线 40801 参考端簇聚合', () => {
  it('按好友聚合私聊 2/1 并按合并分项聚合群聊 2/1 与 9/33，排除本人发送与图片/转发', async () => {
    root = mkdtempSync(join(tmpdir(), 'weq-device-tally-'));
    const dbPath = join(root, 'msg.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`
      CREATE TABLE c2c_msg_table (
        "40021" TEXT,
        "40011" INTEGER,
        "40012" INTEGER,
        "40013" INTEGER,
        "40050" INTEGER,
        "40801" BLOB
      );
      CREATE TABLE group_msg_table (
        "40011" INTEGER,
        "40012" INTEGER,
        "40013" INTEGER,
        "40050" INTEGER,
        "40801" BLOB
      );
    `);

    const c2cAndroid = wrap40801([
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41523, 1),
    ]);
    const c2cIos = wrap40801([...fieldVarint(41511, 0), ...fieldVarint(41512, 0)]);
    const c2cDesktop = wrap40801([...fieldVarint(41511, 0)]);

    const insertC2c = sql.prepare(
      'INSERT INTO c2c_msg_table ("40021","40011","40012","40013","40050","40801") VALUES (?,?,?,?,?,?)',
    );
    insertC2c.run('u_a', 2, 1, 0, 1000, c2cAndroid);
    insertC2c.run('u_a', 2, 1, 0, 1010, c2cAndroid);
    insertC2c.run('u_a', 2, 1, 0, 1020, c2cDesktop);
    insertC2c.run('u_b', 2, 1, 0, 1030, c2cIos);
    // 本人发送、图片和超窗行必须排除
    insertC2c.run('u_a', 2, 1, 1, 1040, c2cAndroid);
    insertC2c.run('u_a', 2, 2, 0, 1050, c2cAndroid);
    insertC2c.run('u_b', 2, 1, 0, 9999, c2cIos);

    const badge = fieldVarint(41502, 2);
    const groupAndroid = wrap40801(badge, [
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41521, 0),
      ...fieldVarint(41532, 0),
    ]);
    const groupIos41532 = wrap40801(badge, [
      ...fieldVarint(41502, 0),
      ...fieldVarint(41511, 0),
      ...fieldVarint(41512, 0),
      ...fieldVarint(41532, 0),
    ]);
    const groupDesktop = wrap40801(badge, [...fieldVarint(41502, 0), ...fieldVarint(41531, 0)]);
    const groupBot = wrap40801(badge, [
      ...fieldVarint(41502, 22),
      ...fieldLen(52346, fieldVarint(29101, 1)),
    ]);

    const insertGroup = sql.prepare(
      'INSERT INTO group_msg_table ("40011","40012","40013","40050","40801") VALUES (?,?,?,?,?)',
    );
    insertGroup.run(2, 1, 0, 1000, groupAndroid);
    insertGroup.run(9, 33, 0, 1010, groupIos41532);
    insertGroup.run(2, 1, 0, 1020, groupDesktop);
    insertGroup.run(2, 1, 0, 1030, groupBot);
    // 排除图片/表情包/本人发送
    insertGroup.run(2, 2, 0, 1040, groupDesktop);
    insertGroup.run(2, 4096, 0, 1050, groupDesktop);
    insertGroup.run(2, 1, 2, 1060, groupAndroid);

    const nt = createSqliteStub();
    const c2c = new C2cMsgDb(nt, { dbPath });
    const group = new GroupMsgDb(nt, { dbPath });

    const c2cResult = await c2c.tallyClientClusters({ startTime: 500, endTime: 5000 });
    expect(c2cResult.totals).toEqual({ android: 2, ios: 1, desktop: 1, bot: 0 });
    expect(c2cResult.peers).toEqual(
      expect.arrayContaining([
        { peerUid: 'u_a', android: 2, ios: 0, desktop: 1, bot: 0 },
        { peerUid: 'u_b', android: 0, ios: 1, desktop: 0, bot: 0 },
      ]),
    );

    const groupResult = await group.tallyClientClusters({ startTime: 500, endTime: 5000 });
    expect(groupResult.totals).toEqual({ android: 1, ios: 1, desktop: 1, bot: 1 });
  });

  it('缺少 40013 列时安全返回空统计', async () => {
    root = mkdtempSync(join(tmpdir(), 'weq-device-tally-legacy-'));
    const dbPath = join(root, 'msg.db');
    const sql = fixtureDb(dbPath);
    sql.exec(`
      CREATE TABLE c2c_msg_table (
        "40021" TEXT,
        "40011" INTEGER,
        "40012" INTEGER,
        "40050" INTEGER,
        "40801" BLOB
      );
    `);
    const nt = createSqliteStub();
    const c2c = new C2cMsgDb(nt, { dbPath });
    expect(await c2c.tallyClientClusters()).toEqual({
      totals: { android: 0, ios: 0, desktop: 0, bot: 0 },
      peers: [],
    });
  });
});
