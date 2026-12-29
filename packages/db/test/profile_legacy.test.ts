import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { fixtureDb, createSqliteStub, closeAllFixtureDbs } from '@weq/testkit';
import { ProfileInfoDb } from '../src/profile/profile_info';
import { resolveProfileTableSchema } from '../src/profile/profile_table';
import { QqDb } from '../src/qq_db';

const roots: string[] = [];
afterEach(() => {
  closeAllFixtureDbs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'weq-profile-v2-'));
  roots.push(dir);
  const path = join(dir, 'profile_info.db');
  const sql = fixtureDb(path);
  sql.exec(
    'CREATE TABLE profile_info_v2 ("1000" TEXT, "1002" INTEGER, "20002" TEXT); CREATE TABLE buddy_list ("1000" TEXT, "1002" INTEGER); CREATE TABLE profile_info_v99_fts (dummy TEXT)',
  );
  sql.prepare('INSERT INTO profile_info_v2 VALUES (?, ?, ?)').run('u_owner', 12345, '合成旧用户');
  sql.prepare('INSERT INTO buddy_list VALUES (?, ?)').run('u_owner', 12345);
  const nt = createSqliteStub();
  const qq = new QqDb(nt, { dbPath: path });
  const schema = await resolveProfileTableSchema(qq);
  return { sql, nt, schema, path, db: new ProfileInfoDb(nt, { dbPath: path, schema }) };
}
it('旧表和缺失列按真实 schema 读取，不把列号误当成字段值', async () => {
  const { db, schema } = await fixture();
  expect(schema.table).toBe('profile_info_v2');
  expect(await db.getProfile('u_owner')).toMatchObject({
    uid: 'u_owner',
    nick: '合成旧用户',
    intimacy: 0,
    isFriend: true,
  });
  expect((await db.getProfileByUin(12345n))?.uin).toBe(12345n);
  expect(await db.getUidByUin(12345n)).toBe('u_owner');
  expect(await db.nicksByUids(['u_owner'])).toEqual({ u_owner: '合成旧用户' });
  expect(await db.memberNamesByUids(['u_owner'])).toEqual([
    { uid: 'u_owner', uin: 12345n, nick: '合成旧用户', remark: '' },
  ]);
  expect(await db.profilesByUids(['u_owner'])).toHaveLength(1);
  expect(await db.listProfiles()).toHaveLength(1);
  expect((await db.searchFriends('旧用户')).items[0]).toMatchObject({
    uid: 'u_owner',
    remark: '',
    avatarUrl: null,
  });
  expect((await db.listFriendsByIntimacy())[0]).toMatchObject({ uid: 'u_owner', intimacy: 0 });
  expect(await db.botUids()).toEqual(new Set());
});

it('一次补齐整批空间昵称，跳过无资料、空昵称和超出 SQLite 范围的号码', async () => {
  const { db, sql, nt } = await fixture();
  const insert = sql.prepare('INSERT INTO profile_info_v2 VALUES (?, ?, ?)');
  insert.run('u_local', 12346, '  合成昵称  ');
  insert.run('u_blank', 12347, '  ');
  const query = vi.spyOn(nt, 'executeSql');
  const input = [
    ...Array.from({ length: 198 }, (_, index) => BigInt(12345 + index)),
    12345n,
    9223372036854775808n,
  ];
  expect(await db.nicksByUins(input)).toEqual({ 12345: '合成旧用户', 12346: '合成昵称' });
  expect(query).toHaveBeenCalledOnce();
});

it('namesByUins 批量返回 uid/昵称/备注，自动去重、分批并兼容缺备注列的旧表', async () => {
  const { db, sql, nt, path } = await fixture();
  const query = vi.spyOn(nt, 'executeSql');
  // 旧表缺 20009 备注列时仍能正常读取且自动分批（>400 个 uin）
  const manyUins = [
    ...Array.from({ length: 450 }, (_, index) => BigInt(12345 + index)),
    12345n,
    0n,
    -1n,
    9223372036854775808n,
  ];
  expect(await db.namesByUins(manyUins)).toEqual({
    12345: { uid: 'u_owner', nick: '合成旧用户', remark: '' },
  });
  expect(query).toHaveBeenCalledTimes(2);

  // 带 20009 备注列的新表同时返回 remark 与 nick
  sql.exec(
    'CREATE TABLE profile_info_v6 ("1000" TEXT, "1002" INTEGER, "20002" TEXT, "20009" TEXT)',
  );
  sql
    .prepare('INSERT INTO profile_info_v6 VALUES (?, ?, ?, ?)')
    .run('u_friend', 20001, '好友原昵称', '好友备注');
  sql
    .prepare('INSERT INTO profile_info_v6 VALUES (?, ?, ?, ?)')
    .run('u_nick_only', 20002, '仅昵称', '');
  const v6Db = new ProfileInfoDb(nt, { dbPath: path });
  expect(await v6Db.namesByUins([20001n, 20002n, 20001n, 99999n])).toEqual({
    20001: { uid: 'u_friend', nick: '好友原昵称', remark: '好友备注' },
    20002: { uid: 'u_nick_only', nick: '仅昵称', remark: '' },
  });
});
it('优先合法的新版本，不能让同名 FTS 或不完整表抢占资料来源', async () => {
  const { sql, nt, path } = await fixture();
  sql.exec('CREATE TABLE profile_info_v6 ("1000" TEXT)');
  const qq = new QqDb(nt, { dbPath: path });
  expect((await resolveProfileTableSchema(qq)).table).toBe('profile_info_v2');
  sql.exec('CREATE TABLE profile_info_v10 ("1000" TEXT, "1002" INTEGER, "20002" TEXT)');
  expect((await resolveProfileTableSchema(qq)).table).toBe('profile_info_v10');
});
