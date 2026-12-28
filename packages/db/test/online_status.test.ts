import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { MiscDb } from '../src/profile/misc';
import { ProtoMsg } from '@weq/codec';
import { OnlineStatusBody } from '@weq/codec/proto/profile/48902';

// 按实际 wire 形状构造的脱敏黄金样本；20337 不是旧 schema 声称的天气结构。
const CUSTOM_STATUS_HEX =
  'b2f0173582f60931d03e914e92f60909755f6669787475726598f6090aa0f609d00f8af7091308a503120ce6b58be8af95e78ab6e680811801';
let dir: string;
let db: MiscDb;
afterEach(() => {
  db?.close();
  closeAllFixtureDbs();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it('精简备份缺少 misc.db 时不创建空库，补入损坏的文件后仍报告读取错误', async () => {
  dir = mkdtempSync(join(tmpdir(), 'weq-online-status-'));
  const dbPath = join(dir, 'misc.db');
  db = new MiscDb(createSqliteStub(), { dbPath });
  await expect(db.getUserOnlineStatus('u_fixture')).resolves.toBeNull();
  expect(existsSync(dbPath)).toBe(false);
  writeFileSync(dbPath, 'not a SQLite database');
  await expect(db.getUserOnlineStatus('u_fixture')).rejects.toThrow(/not a database/i);
});

it('自定义状态的数值表情字段不会触发 EOF，基础及扩展状态一并读回', async () => {
  dir = mkdtempSync(join(tmpdir(), 'weq-online-status-'));
  const dbPath = join(dir, 'misc.db');
  const sql = fixtureDb(dbPath);
  sql.exec('CREATE TABLE online_status_kv_table ("48901" TEXT PRIMARY KEY, "48902" BLOB)');
  sql
    .prepare('INSERT INTO online_status_kv_table VALUES (?, ?)')
    .run('u_fixture', Buffer.from(CUSTOM_STATUS_HEX, 'hex'));
  db = new MiscDb(createSqliteStub(), { dbPath });
  await expect(db.getUserOnlineStatus('u_fixture')).resolves.toMatchObject({
    uid: 'u_fixture',
    uin: '10001',
    type: 10,
    subType: 2000,
    customStatus: { faceId: 421, text: '测试状态', faceType: 1 },
  });
  await expect(db.getUserOnlineStatus('u_absent')).resolves.toBeNull();
});

it('未核实的扩展负载不套用自定义状态结构，不阻断基础和扩展状态', async () => {
  dir = mkdtempSync(join(tmpdir(), 'weq-online-status-'));
  const dbPath = join(dir, 'misc.db');
  const sql = fixtureDb(dbPath);
  sql.exec('CREATE TABLE online_status_kv_table ("48901" TEXT PRIMARY KEY, "48902" BLOB)');
  const blob = new ProtoMsg(OnlineStatusBody).encode({
    status: {
      detail: { uid: 'u_fixture', type: 10, subType: 1030, extendedPayload: Uint8Array.of(255) },
    },
  });
  sql
    .prepare('INSERT INTO online_status_kv_table VALUES (?, ?)')
    .run('u_fixture', Buffer.from(blob));
  db = new MiscDb(createSqliteStub(), { dbPath });
  const status = await db.getUserOnlineStatus('u_fixture');
  expect(status).toMatchObject({ type: 10, subType: 1030 });
  expect(status?.customStatus).toBeUndefined();
});

it('纯文字状态允许省略表情字段，损坏负载不吞掉在线状态', async () => {
  dir = mkdtempSync(join(tmpdir(), 'weq-online-status-'));
  const dbPath = join(dir, 'misc.db');
  const sql = fixtureDb(dbPath);
  sql.exec('CREATE TABLE online_status_kv_table ("48901" TEXT PRIMARY KEY, "48902" BLOB)');
  for (const [uid, extendedPayload] of [
    ['u_text', Uint8Array.of(18, 3, 97, 98, 99)],
    ['u_bad', Uint8Array.of(255)],
  ] as const) {
    const blob = new ProtoMsg(OnlineStatusBody).encode({
      status: { detail: { uid, type: 10, subType: 2000, extendedPayload } },
    });
    sql.prepare('INSERT INTO online_status_kv_table VALUES (?, ?)').run(uid, Buffer.from(blob));
  }
  db = new MiscDb(createSqliteStub(), { dbPath });
  await expect(db.getUserOnlineStatus('u_text')).resolves.toMatchObject({
    customStatus: { faceId: 0, faceType: 0, text: 'abc' },
  });
  await expect(db.getUserOnlineStatus('u_bad')).resolves.toMatchObject({
    type: 10,
    subType: 2000,
    customStatus: undefined,
  });
});

it('解析库内今日天气与我的电量负载，不把损坏负载当成详情', async () => {
  dir = mkdtempSync(join(tmpdir(), 'weq-online-status-'));
  const dbPath = join(dir, 'misc.db');
  const sql = fixtureDb(dbPath);
  sql.exec('CREATE TABLE online_status_kv_table ("48901" TEXT PRIMARY KEY, "48902" BLOB)');
  const weather =
    'b2f017ff0182f609e501d03ec9a4b1ae06c0e40987820492f60918755f6d47494254425737674634576f6377387a617063367798f6090aa0f6098608a8f60900b8f60901c0f60901d8f60900e0f60901e8f60901f2f60900faf6090ce6898be69cbae59ca8e7babf82f709008af709610a03e99cbe120332303818bd961f20b4b5aad9062a06e7bbb5e998b33206e6b19fe6b2b93a013240004a36e6988ee5a4a9e5a4a9e7a9bae699b4e69c97e58589e7babfe8b6b3efbc8ce5a4a9e58789e7a78be8a3a4e8a681e58aa0e8baabe3808292f7090608c8b4aad90698f70900e0f909c8b4aad906e8f90900f0f90900f89f140a80a014860892a0140098a014bab4aad906';
  const battery =
    'b2f0178d0182f6098801d03ee4f8ac8c07c0e40987820492f60918755f33484c307a784d3046657179693339445f336f44436798f6090aa0f609e807a8f60928b8f60901c0f60901d8f60900e0f60901e8f60901f2f60900faf6090ce6898be69cbae59ca8e7babf82f7090092f7090608fad1c2d70698f70900caf8090408002000e0f909fad1c2d706e8f90900f0f90900';
  sql
    .prepare('INSERT INTO online_status_kv_table VALUES (?, ?)')
    .run('u_mGIBTBW7gF4Wocw8zapc6w', Buffer.from(weather, 'hex'));
  sql
    .prepare('INSERT INTO online_status_kv_table VALUES (?, ?)')
    .run('u_3HL0zxM0Feqyi39D_3oDCg', Buffer.from(battery, 'hex'));
  const corrupt = new ProtoMsg(OnlineStatusBody).encode({
    status: {
      detail: {
        uid: 'u_bad_weather',
        type: 10,
        subType: 1030,
        extendedPayload: Uint8Array.of(255),
      },
    },
  });
  sql
    .prepare('INSERT INTO online_status_kv_table VALUES (?, ?)')
    .run('u_bad_weather', Buffer.from(corrupt));
  db = new MiscDb(createSqliteStub(), { dbPath });

  await expect(db.getUserOnlineStatus('u_mGIBTBW7gF4Wocw8zapc6w')).resolves.toMatchObject({
    uid: 'u_mGIBTBW7gF4Wocw8zapc6w',
    type: 10,
    subType: 1030,
    weather: {
      condition: '霾',
      conditionCode: '208',
      regionCode: 510781,
      observedAt: 1797954228,
      city: '绵阳',
      district: '江油',
      temperature: 2,
      tip: '明天天空晴朗光线足，天凉秋裤要加身。',
    },
  });
  await expect(db.getUserOnlineStatus('u_3HL0zxM0Feqyi39D_3oDCg')).resolves.toMatchObject({
    uid: 'u_3HL0zxM0Feqyi39D_3oDCg',
    type: 10,
    subType: 1000,
    battery: { percent: 40, charging: false },
  });
  await expect(db.getUserOnlineStatus('u_bad_weather')).resolves.toMatchObject({
    type: 10,
    subType: 1030,
  });
  expect((await db.getUserOnlineStatus('u_bad_weather'))?.weather).toBeUndefined();
});

it('批量列出在线状态时跳过损坏行，并用行键补齐缺失的 uid', async () => {
  dir = mkdtempSync(join(tmpdir(), 'weq-online-status-list-'));
  const dbPath = join(dir, 'misc.db');
  const sql = fixtureDb(dbPath);
  sql.exec('CREATE TABLE online_status_kv_table ("48901" TEXT PRIMARY KEY, "48902" BLOB)');
  const good = new ProtoMsg(OnlineStatusBody).encode({
    status: { detail: { type: 10, subType: 0, statusName: '手机在线' } },
  });
  const insert = sql.prepare('INSERT INTO online_status_kv_table VALUES (?, ?)');
  insert.run('u_fallback', Buffer.from(good));
  insert.run('u_bad', Buffer.from(Uint8Array.of(255)));
  insert.run('u_custom', Buffer.from(CUSTOM_STATUS_HEX, 'hex'));
  db = new MiscDb(createSqliteStub(), { dbPath });

  const rows = await db.listUserOnlineStatuses();
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({
    uid: 'u_fallback',
    type: 10,
    subType: 0,
    statusName: '手机在线',
  });
  expect(rows[1]).toMatchObject({
    uid: 'u_fixture',
    type: 10,
    subType: 2000,
    customStatus: { faceId: 421, text: '测试状态', faceType: 1 },
  });
});

it('缺少 misc.db 时批量在线状态返回空列表', async () => {
  dir = mkdtempSync(join(tmpdir(), 'weq-online-status-list-empty-'));
  db = new MiscDb(createSqliteStub(), { dbPath: join(dir, 'misc.db') });
  await expect(db.listUserOnlineStatuses()).resolves.toEqual([]);
});
