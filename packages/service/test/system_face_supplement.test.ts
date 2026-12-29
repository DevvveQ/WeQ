import { existsSync, mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import watchFaces from '../../../resources/emoji/watch_faces.json';
import { EmojiService } from '../src/account/emoji';
import { exportToChatlab } from '../src/account/export/chatlab_exporter';
import { collectContentResources } from '../src/account/export/content_resources';
import { elementToText } from '../src/account/export/element_text';
import { exportToHtml } from '../src/account/export/html_exporter';
import { exportSysFaces, localFaceVariants } from '../src/account/export/sysface_export';
import type { MsgService } from '../src/account/msg';
import { SysEmojiDownloadService } from '../src/account/sys_emoji_download';
import { fallbackSysEmojiUrls } from '../src/account/sys_emoji_fallback';
import { plainElementText } from '../src/common/message_plain_text';
import {
  bundledSystemFaceCatalog,
  bundledSystemFaceText,
  systemFaceLabel,
} from '../src/common/system_face_text';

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

it('手表 QQ 补充系统表情具备名称解析、静态图与离线导出兜底，且不污染面板或在线下载表', async () => {
  const classicDir = fileURLToPath(new URL('../../../resources/emoji/classic', import.meta.url));
  const fallbackUrls = fallbackSysEmojiUrls();
  const catalogById = new Map(bundledSystemFaceCatalog().map((item) => [item.id, item]));
  const panelIds = new Set(
    (await new EmojiService(session, platform).listPanelFaces()).flatMap((group) =>
      group.items.map((item) => item.id),
    ),
  );

  expect(watchFaces.length).toBe(37);
  for (const { id, desc } of watchFaces) {
    expect(desc.startsWith('/')).toBe(true);
    expect(bundledSystemFaceText(id)).toBe(desc);
    expect(systemFaceLabel(Number(id))).toBe(`[${desc.slice(1)}]`);
    expect(catalogById.get(id)).toMatchObject({ id, desc, hidden: true });
    expect(panelIds.has(id)).toBe(false);
    expect(fallbackUrls.has(id)).toBe(false);
    const pngPath = join(classicDir, `${id}.png`);
    expect(existsSync(pngPath), `missing classic/${id}.png`).toBe(true);
    expect(readFileSync(pngPath).subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
  }

  expect(elementToText({ type: 'face', data: { faceId: 50 } } as never)).toBe('[钱]');
  expect(elementToText({ type: 'face', data: { faceId: 195 } } as never)).toBe('[啊]');
  expect(elementToText({ type: 'face', data: { faceId: 220 } } as never)).toBe('[拽炸天]');
  expect(plainElementText({ type: 'face', data: { faceId: 242 } })).toBe('[头撞击]');

  const dir = mkdtempSync(join(tmpdir(), 'weq-watch-faces-export-'));
  try {
    const qqDir = join(dir, 'qq');
    const media = join(dir, 'media');
    mkdirSync(join(qqDir, '50', 'apng'), { recursive: true });
    writeFileSync(join(qqDir, '50', 'apng', '50.png'), 'qq-apng-override');

    const result = await exportSysFaces(
      ['50', '135', '195', '220', '242'],
      [qqDir, classicDir],
      media,
    );
    expect(result).toEqual({ total: 5, ok: 5, failed: 0 });
    // 本机 QQ 目录仍优先于随包静态图
    expect(readFileSync(join(media, 'face', '50.png'), 'utf8')).toBe('qq-apng-override');
    // 本机目录缺失时回退随包静态图，导出完整 PNG
    for (const id of ['135', '195', '220', '242']) {
      expect(readFileSync(join(media, 'face', `${id}.png`))).toEqual(
        readFileSync(join(classicDir, `${id}.png`)),
      );
      expect(await localFaceVariants(classicDir, id)).toEqual([join(classicDir, `${id}.png`)]);
    }

    // 端到端 HTML / ChatLab / 归档资源导出：无本机 QQ 目录时仍能完整输出名称与静态图
    const sampleMsgs = [
      {
        msgId: 1001n,
        msgSeq: 1n,
        sendTime: 1700000000n,
        senderUid: 'u_watch',
        senderUin: 10001n,
        sendNick: '手表用户',
        targetGroupCode: '12345',
        elements: [
          { type: 'face', data: { faceId: 50 } },
          { type: 'face', data: { faceId: 195 } },
          { type: 'face', data: { faceId: 220 } },
          { type: 'face', data: { faceId: 242 } },
        ],
      },
    ];
    const fakeMsgs = {
      getGroupAfter: async (_groupCode: string, afterSeq: bigint) =>
        afterSeq === 0n ? sampleMsgs : [],
      getGroupSeqlessAfterRowId: async () => [],
      listForward: async () => [],
    } as unknown as MsgService;
    const htmlPath = join(dir, 'chat.html');
    const htmlFaces = new Set<string>();
    await exportToHtml(
      fakeMsgs,
      {
        kind: 'group',
        conv: '12345',
        name: '手表表情测试群',
        outputPath: htmlPath,
        collectFaces: htmlFaces,
      },
      {},
    );
    const html = readFileSync(htmlPath, 'utf8');
    expect(html).toContain('media/face/50.png');
    expect(html).toContain('[钱]');
    expect(html).toContain('[啊]');
    expect(html).toContain('[拽炸天]');
    expect(html).toContain('[头撞击]');
    expect([...htmlFaces].sort()).toEqual(['195', '220', '242', '50']);

    const chatlabPath = join(dir, 'chat.chatlab.json');
    await exportToChatlab(
      fakeMsgs,
      {
        kind: 'group',
        conv: '12345',
        name: '手表表情测试群',
        outputPath: chatlabPath,
        format: 'json',
      },
      {},
    );
    const chatlab = JSON.parse(readFileSync(chatlabPath, 'utf8'));
    expect(chatlab.messages[0].content).toBe('[钱][啊][拽炸天][头撞击]');

    const archiveRoot = join(dir, 'archive');
    const resources = await collectContentResources(
      archiveRoot,
      {
        images: 'none',
        videos: 'none',
        voice: 'none',
        files: 'none',
        avatar: 'none',
        qqFaces: 'local',
        details: { qqFaceVariants: 'local' },
      } as never,
      {
        faces: ['50', '242'],
        emojiDir: null,
        emojiCacheDir: undefined,
        emojiBundledDir: classicDir,
      },
    );
    const variantEntry = resources.find((entry) => entry.sourceId === 'qq-face:242');
    expect(variantEntry?.variants).toHaveLength(1);
    expect(readFileSync(join(archiveRoot, variantEntry!.variants![0]!.path))).toEqual(
      readFileSync(join(classicDir, '242.png')),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
