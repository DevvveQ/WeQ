/**
 * 21000 互动标识 31012 皮肤子块（幸运字符 mysteriousCharacter）离线解析测试。
 *
 * 构造真实 `ProfileExtBody` wire blob 写入临时 profile_info_v6，验证
 * `interactMarks` 把 31012.20606 名称和 20602/20607 素材 URL 解析到 `luckyWord`，
 * 且不干扰普通互动标识（pat）。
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
const SMALL_ICON = 'https://example.test/mutualmark/mysteriousCharacter/small.png';
const LUCKY_IMAGE = 'https://example.test/mutualmark/mysteriousCharacter/20602.png';
const LUCKY_ICON = 'https://example.test/mutualmark/mysteriousCharacter/20607.png';

let dir: string;
let db: ProfileInfoDb;

afterEach(() => {
  db?.close();
  closeAllFixtureDbs();
  rmSync(dir, { recursive: true, force: true });
});

function createFixture(): void {
  dir = mkdtempSync(join(tmpdir(), 'weq-profile-lucky-word-'));
  const dbPath = join(dir, 'profile_info.db');
  const sql = fixtureDb(dbPath);
  sql.exec(
    `CREATE TABLE profile_info_v6 ("1000" TEXT, "1001" TEXT, "1002" INTEGER, "20002" TEXT,
      "20004" TEXT, "20006" INTEGER, "20007" INTEGER, "20008" INTEGER, "20009" TEXT,
      "20011" TEXT, "20014" INTEGER, "20057" BLOB, "20070" INTEGER, "20072" BLOB,
      "24103" INTEGER, "24104" INTEGER, "21000" BLOB, "20083" INTEGER)`,
  );
  const ins = sql.prepare(`INSERT INTO profile_info_v6 ("1000","1002","21000") VALUES (?,?,?)`);
  ins.run(
    'u_lucky',
    10001n,
    extCodec.encode({
      ext: {
        interactMarks: {
          marks: [
            {
              type: 'mysteriousCharacter',
              markId: 102,
              smallIcon: SMALL_ICON,
              skin: { imageUrl: LUCKY_IMAGE, name: 'Mangata', iconUrl: LUCKY_ICON },
            },
            { type: 'pat', markId: 44, smallIcon: 'https://example.test/pat/small.png' },
          ],
        },
      },
    }),
  );
  ins.run(
    'u_icon_fallback',
    10002n,
    extCodec.encode({
      ext: {
        interactMarks: {
          marks: [
            {
              type: 'mysteriousCharacter',
              markId: 102,
              smallIcon: SMALL_ICON,
              skin: { iconUrl: LUCKY_ICON },
            },
          ],
        },
      },
    }),
  );
  db = new ProfileInfoDb(createSqliteStub(), { dbPath });
}

describe('profile_info_v6 21000 幸运字符皮肤解析', () => {
  it('解析 31012 的款名和素材 URL 到 InteractMark.luckyWord', async () => {
    createFixture();
    const profile = await db.getProfileByUin(10001n);
    expect(profile?.extInfo?.interactMarks).toHaveLength(2);
    expect(profile?.extInfo?.interactMarks[0]).toEqual({
      type: 'mysteriousCharacter',
      markId: 102,
      iconUrl: SMALL_ICON,
      luckyWord: { name: 'Mangata', iconUrl: LUCKY_IMAGE },
    });
    expect(profile?.extInfo?.interactMarks[1]).toEqual({
      type: 'pat',
      markId: 44,
      iconUrl: 'https://example.test/pat/small.png',
    });
    expect(profile?.extInfo?.interactMarks[1]?.luckyWord).toBeUndefined();
  });

  it('20602 缺失时回退 31012.20607，仍可给顶栏提供图标', async () => {
    createFixture();
    const profile = await db.getProfileByUin(10002n);
    expect(profile?.extInfo?.interactMarks[0]?.luckyWord).toEqual({
      iconUrl: LUCKY_ICON,
    });
  });
});
