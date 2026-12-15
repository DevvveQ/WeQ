import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { EmojiService } from '../src/account/emoji';
import { exportSysFaces } from '../src/account/export/sysface_export';
import { SysEmojiDownloadService } from '../src/account/sys_emoji_download';
import { systemFaceLabel } from '../src/common/system_face_text';

const session = { context: { uin: '10001', dbKey: '' } } as never;
const platform = { ntDbDir: () => null, emojiResourceDir: () => null } as never;
it('无 emoji.db 也能解析新增编号，静态包和动画包保留各自时间戳', async () => {
  const emoji = new EmojiService(session, platform);
  const faces = (await emoji.listPanelFaces()).flatMap((group) => group.items);
  const urls = await new SysEmojiDownloadService(session, platform, '').listSources();
  for (let n = 485; n <= 515; n++) {
    const id = String(n);
    expect(faces.filter((item) => item.id === id)).toHaveLength(1);
    expect(urls.get(id)?.apngUrl).toContain(`/${id}_adv_`);
  }
  expect(urls.get('434')?.apngUrl).not.toEqual(
    urls.get('434')?.staticUrl.replace('_base_', '_adv_'),
  );
  expect(systemFaceLabel(485, '[表情485]')).toBe('[开学啦]');
  expect(systemFaceLabel(520)).toBe('[表情520]');
  expect(systemFaceLabel(520, '/新名称')).toBe('[新名称]');
});
it('刷新目录后保留新名称与资源地址，离线重开可用，导出能找到镜像缓存中的图片', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'weq-faces-'));
  try {
    const emoji = new EmojiService(session, platform, {} as never, undefined, dir);
    await emoji.listSystemFaces();
    const face = {
      qSid: '998',
      qDes: '/新表情',
      advUrl: 'https://wa.qq.com/998_adv_1234567890.zip',
      aniStickerPackId: 9,
      aniStickerType: 1,
      aniStickerId: 4,
    };
    vi.spyOn(emoji, 'onlineSystemFaces').mockResolvedValue([
      { emojis: [face, { ...face, qSid: '999', advUrl: 'https://invalid.invalid/test.zip' }] },
    ] as never);
    await emoji.refreshSystemFaces();
    for (const svc of [emoji, new EmojiService(session, platform, undefined, undefined, dir)]) {
      const faces = await svc.listSystemFaces();
      expect(faces.find((item) => item.id === 998)).toMatchObject({
        desc: '/新表情',
        sticker: true,
        stickerId: '4',
      });
      expect(faces.find((item) => item.id === 999)).toBeUndefined();
      const download = new SysEmojiDownloadService(session, platform, dir, undefined, svc);
      expect((await download.listSources()).get('998')?.apngUrl).toBe(face.advUrl);
    }
    mkdirSync(join(dir, '998', 'apng'), { recursive: true });
    writeFileSync(join(dir, '998', 'apng', '998.png'), 'fixture');
    const media = join(dir, 'media');
    expect(await exportSysFaces(['998'], [join(dir, 'missing'), dir], media)).toMatchObject({
      ok: 1,
      failed: 0,
    });
    expect(readFileSync(join(media, 'face', '998.png'), 'utf8')).toBe('fixture');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('缺项按编号合并，不覆盖本地描述和资源地址', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'weq-faces-'));
  try {
    const sql = fixtureDb(join(dir, 'emoji.db'));
    sql.exec(
      'CREATE TABLE base_sys_emoji_table ("81211" TEXT,"81212" TEXT,"81214" INTEGER,"81216" TEXT,"81217" TEXT,"81221" INTEGER,"81226" INTEGER,"81266" TEXT,"81229" TEXT,"81230" TEXT,"81215" INTEGER)',
    );
    const local = 'https://wa.qq.com/local.zip';
    sql
      .prepare('INSERT INTO base_sys_emoji_table VALUES (?,?,0,NULL,NULL,0,1,?,?,?,0)')
      .run('485', '/本地', '测试', '', local);
    const account = { context: { uin: '10001', dbKey: '', algos: {} } } as never;
    const source = { ntDbDir: () => dir, native: { ntHelper: createSqliteStub() } } as never;
    const emojis = await new EmojiService(account, source).listSystemFaces();
    expect(emojis.filter((item) => item.id === 485)).toMatchObject([
      { desc: '/本地', sticker: false },
    ]);
    expect(emojis.some((item) => item.id === 486)).toBe(true);
    const urls = await new SysEmojiDownloadService(account, source, dir).listSources();
    expect(urls.get('485')?.apngUrl).toBe(local);
    expect(urls.get('485')?.staticUrl).toContain('485_base_');
    expect(urls.get('486')?.apngUrl).toContain('486_adv_');
  } finally {
    closeAllFixtureDbs();
    rmSync(dir, { recursive: true, force: true });
  }
});
