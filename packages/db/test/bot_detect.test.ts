/**
 * Bot detection — the offline twin of the old `tools/verify_bot_detect.ts`.
 *
 * `ProfileInfoDb.botUids()` prefilters with `instr("21000", x'E29A0E')` — the
 * literal wire key of tag 29100 (botMark) — then confirms by actually decoding
 * the 21000 ext blob. This fixture encodes real `ProfileExtBody` blobs via
 * @weq/codec, so both stages of that pipeline are exercised:
 *
 *  - a row whose 21000 carries `{miscFlags:{botMark:{botType}}}` → detected;
 *  - a row with a normal ext (no botMark) → not detected;
 *  - a row whose 21000 is garbage bytes → not detected (decode bails).
 *
 * It also pins the uin-range fallback (`BOT_UIN_RANGES`): a real bot whose
 * 21000 was never backfilled still gets detected from its QQ number alone.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProtoMsg } from '@weq/codec';
import { ProfileExtBody } from '@weq/codec/proto/profile/21000';
import { ProfileInfoDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

const extCodec = new ProtoMsg(ProfileExtBody);

let dir: string;
let dbPath: string;
let db: ProfileInfoDb;

afterEach(() => {
  db.close();
  closeAllFixtureDbs();
  rmSync(dir, { recursive: true, force: true });
});

function extBlob(value: Record<string, unknown>): Uint8Array {
  const encoded = extCodec.encode(value);
  return encoded instanceof Uint8Array ? encoded : new TextEncoder().encode(encoded as string);
}

function createFixture(): void {
  dir = mkdtempSync(join(tmpdir(), 'weq-bot-'));
  dbPath = join(dir, 'profile_info.db');
  const sql = fixtureDb(dbPath);
  // Full column set read by `SELECT_COLUMNS` (so `getProfileByUin` works too);
  // only uid / uin / 21000 are populated — the rest stay NULL.
  sql.exec(
    `CREATE TABLE profile_info_v6 ("1000" TEXT, "1001" TEXT, "1002" INTEGER, "20002" TEXT,
      "20004" TEXT, "20006" INTEGER, "20007" INTEGER, "20008" INTEGER, "20009" TEXT,
      "20011" TEXT, "20014" INTEGER, "20057" BLOB, "20070" INTEGER, "20072" BLOB,
      "24103" INTEGER, "24104" INTEGER, "21000" BLOB, "20083" INTEGER)`,
  );
  const ins = sql.prepare(`INSERT INTO profile_info_v6 ("1000","1002","21000") VALUES (?,?,?)`);
  ins.run('u_bot_ai', 66600000n, extBlob({ ext: { miscFlags: { botMark: { botType: 2 } } } }));
  ins.run('u_bot_third', 4010057831n, extBlob({ ext: { miscFlags: { botMark: { botType: 1 } } } }));
  // 号段内但 21000 从没回写过 —— 只能靠 uin 兜底认出来。
  ins.run('u_bot_range_only', 3889001776n, null);
  ins.run('u_human', 1707889225n, extBlob({ ext: { nick: '路人' } }));
  ins.run('u_garbage', 123456789n, new Uint8Array([0x00, 0xff, 0x00, 0xfe]));

  db = new ProfileInfoDb(createSqliteStub(), { dbPath });
}

describe('ProfileInfoDb.botUids (offline fixture)', () => {
  it('detects botMark rows + uin-range rows, skips humans / garbage', async () => {
    createFixture();

    const bots = await db.botUids();
    expect(bots.has('u_bot_ai')).toBe(true);
    expect(bots.has('u_bot_third')).toBe(true);
    expect(bots.has('u_bot_range_only')).toBe(true);
    expect(bots.has('u_human')).toBe(false);
    expect(bots.has('u_garbage')).toBe(false);
    expect(bots.size).toBe(3);
  });

  it('marks isBot from the uin range when botMark is absent', async () => {
    createFixture();

    const rangeBot = await db.getProfileByUin(3889001776n);
    expect(rangeBot?.isBot).toBe(true);
    // 21000 为空，extInfo 也不存在 —— isBot 只能来自号段，且来源归为未知来源机器人而非第三方。
    expect(rangeBot?.extInfo?.botType).toBeUndefined();
    expect(rangeBot?.botClassification?.source).toBe('unknown-bot');

    const human = await db.getProfileByUin(1707889225n);
    expect(human?.isBot).toBe(false);
    expect(human?.botClassification?.source).toBe('human');
  });

  it('does not default-fill missing or zero botType into third-party bot', async () => {
    createFixture();
    const sql = fixtureDb(dbPath);
    const ins = sql.prepare(`INSERT INTO profile_info_v6 ("1000","1002","21000") VALUES (?,?,?)`);
    ins.run('u_bot_default_missing', 3889008888n, extBlob({ ext: { miscFlags: { botMark: {} } } }));
    ins.run(
      'u_bot_default_zero',
      199000001n,
      extBlob({ ext: { miscFlags: { botMark: { botType: 0 } } } }),
    );

    const missing = await db.getProfile('u_bot_default_missing');
    expect(missing?.isBot).toBe(true);
    expect(missing?.extInfo?.botMarkPresent).toBe(true);
    expect(missing?.extInfo?.botType).toBeUndefined();
    expect(missing?.botClassification?.source).toBe('unknown-bot');
    expect(
      missing?.botClassification?.conflicts.some((c) => c.kind === 'default-fill-ambiguous'),
    ).toBe(true);

    const zero = await db.getProfile('u_bot_default_zero');
    expect(zero?.isBot).toBe(true);
    expect(zero?.extInfo?.botMarkPresent).toBe(true);
    expect(zero?.extInfo?.rawBotType).toBe(0);
    expect(zero?.extInfo?.botType).toBeUndefined();
    expect(zero?.botClassification?.source).toBe('unknown-bot');

    const candidates = await db.botCandidates();
    const byUid = new Map(candidates.map((c) => [c.uid, c]));
    expect(byUid.get('u_bot_ai')?.classification.source).toBe('xiaoq');
    expect(byUid.get('u_bot_third')?.classification.source).toBe('third-party');
    expect(byUid.get('u_bot_default_missing')?.classification.source).toBe('unknown-bot');
    expect(byUid.get('u_bot_default_zero')?.classification.source).toBe('unknown-bot');
  });
});

it('不读资料正文也能按 UID 批量复核号码，忽略空号码并保留同 UID 多号码冲突', async () => {
  createFixture();
  const sql = fixtureDb(dbPath);
  sql.exec(`ALTER TABLE profile_info_v6 DROP COLUMN "21000";
    INSERT INTO profile_info_v6 ("1000","1002") VALUES
      ('u_repeat',0), ('u_repeat',50005), ('u_repeat',50005),
      ('u_reused',NULL), ('u_reused',50007), ('u_reused',50006), ('u_empty',NULL);`);
  expect(await db.botProfileIdentities([])).toEqual(new Map());
  const found = await db.botProfileIdentities([
    'u_repeat',
    'u_reused',
    'u_empty',
    ...Array.from({ length: 1200 }, (_, i) => 'u_absent' + i),
  ]);
  expect(found).toEqual(
    new Map([
      ['u_repeat', { uin: 50005n, identityConflict: false }],
      ['u_reused', { uin: 50006n, identityConflict: true }],
    ]),
  );
});

it('名录忽略互斥类型，空标记与未知类型不会被补成第三方', async () => {
  createFixture();
  const ins = fixtureDb(dbPath).prepare(
    'INSERT INTO profile_info_v6 ("1000","1002","21000") VALUES (?,?,?)',
  );
  const mark = (botMark: object) => extBlob({ ext: { miscFlags: { botMark } } });
  ins.run('u_empty', 10001n, mark({}));
  ins.run('u_unknown', 10002n, mark({ botType: 9 }));
  ins.run('u_outside', 10003n, mark({ botType: 1 }));
  ins.run('u_conflict', 10004n, mark({ botType: 1 }));
  ins.run('u_conflict', 10004n, mark({ botType: 2 }));
  const profiles = new Map((await db.botCandidates()).map((p) => [p.uid, p]));
  expect(await db.memberNamesByUids(['u_bot_ai'])).toMatchObject([
    { uid: 'u_bot_ai', uin: 66600000n },
  ]);
  expect(profiles.get('u_bot_ai')?.rawBotType).toBe(2);
  expect(profiles.get('u_empty')?.botMarkPresent).toBe(true);
  expect(profiles.get('u_empty')?.rawBotType).toBeUndefined();
  expect(profiles.get('u_unknown')?.rawBotType).toBe(9);
  expect(profiles.get('u_conflict')?.identityConflict).toBe(true);
  expect((await db.getProfileByUin(10001n))?.botClassification?.source).toBe('unknown-bot');
  expect((await db.getProfileByUin(10001n))?.extInfo?.botType).toBeUndefined();
  const uids = await db.botUids();
  expect(uids.has('u_outside')).toBe(true);
  expect(uids.has('u_conflict')).toBe(false);
});
