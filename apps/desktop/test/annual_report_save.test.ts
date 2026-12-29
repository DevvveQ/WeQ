// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ExportTaskManager, exportOutputFileName, type MsgService } from '@weq/service';
import { annualReportRouter } from '../src/main/ipc/routers/annual_report';
import { backgroundTasks } from '../src/main/background_tasks';
import { runResumableExport } from '../src/main/resumable_exports';
import {
  annualReportExportOutput,
  estimateLongImageHeightPx,
  LONG_IMAGE_COMPRESS_HEIGHT_THRESHOLD,
} from '../src/shared/annual_report_export';
import { CAPTURE_CSS } from '../src/main/html_shot';
import {
  buildReportHtml,
  preloadReportAssets,
  reportAlbumMediaUrl,
  reportDressFontUrl,
  type ExportSlide,
} from '../src/renderer/src/views/annual-report/exportHtml';
const state = vi.hoisted(() => ({
  configId: 'source-a',
  services: {} as object,
  path: null as string | null,
  root: '',
  serverRoot: undefined as string | undefined,
  afterPick: null as (() => void) | null,
  pdf: vi.fn(async (_html: string) => Buffer.from('synthetic-pdf')),
  png: vi.fn(async (_html: string) => Buffer.from('synthetic-png')),
  slides: vi.fn(async () => [Buffer.from('synthetic-slide')]),
}));
vi.mock('electron', () => ({ BrowserWindow: class {}, nativeImage: {} }));
vi.mock('../src/main/context/app_context', () => ({
  requirePlatform: () => ({ appDataRoot: () => state.root }),
  accountRuntimeCacheRoot: () => state.root,
  getAppContext: () => ({
    services: state.services,
    account: { context: { uin: '10001' }, msgDbPath: '/fixture/msg.db' },
    bootstrap: {
      userConfig: {
        getSettings: () => ({ exportSaveMode: 'preset', defaultExportDir: state.root }),
      },
    },
  }),
}));
vi.mock('@weq/service', async (original) => ({
  ...(await original<typeof import('@weq/service')>()),
  getHost: () => ({
    exportRoot: state.serverRoot,
    pickSaveTarget: async () => {
      state.afterPick?.();
      return state.path ? { path: state.path, downloadId: null } : null;
    },
    pickDirectory: async () => state.root,
    renderHtmlToPdf: state.pdf,
    renderHtmlToLongPng: state.png,
    renderHtmlToSlidesPng: state.slides,
  }),
}));
let manager: ExportTaskManager;
const input = {
  expectedAccountUin: '10001',
  expectedAccountConfigId: 'source-a',
  year: 2025,
  html: '<html>synthetic-report</html>',
};
beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), 'weq-report-save-'));
  state.path = null;
  state.afterPick = null;
  state.serverRoot = undefined;
  state.configId = 'source-a';
  state.pdf.mockReset().mockResolvedValue(Buffer.from('synthetic-pdf'));
  state.png.mockReset().mockResolvedValue(Buffer.from('synthetic-png'));
  state.slides.mockReset().mockResolvedValue([Buffer.from('synthetic-slide')]);
  manager = new ExportTaskManager({} as MsgService, join(state.root, 'tasks'));
  state.services = {
    exportManager: manager,
    accountConfig: { getRecord: () => ({ uin: '10001', configId: state.configId }) },
  };
});

it('报告捕获中断后新管理器读取原始快照，不需要重新选择或生成 HTML', async () => {
  state.pdf.mockRejectedValueOnce(new Error('合成的捕获中断'));
  const taskId = (await exporter('pdf')({
    ...input,
    savePolicy: { mode: 'before', directory: state.root },
  }))!;
  await vi.waitFor(() => expect(manager.getTask(taskId)?.status).toBe('failed'));
  const resumed = new ExportTaskManager({} as MsgService, join(state.root, 'tasks'), {
    resumeResource: (request, context) =>
      runResumableExport(
        state.services as Parameters<typeof runResumableExport>[0],
        request,
        context,
        () => {},
      ),
  });
  expect(resumed.resumeTask(taskId)).toBe(true);
  await vi.waitFor(() => expect(resumed.getTask(taskId)?.save?.status).toBe('saved'));
  expect(state.pdf.mock.calls).toEqual([[input.html], [input.html]]);
  expect(readFileSync(resumed.getTask(taskId)!.filePath!, 'utf8')).toBe('synthetic-pdf');
});

it('分享到空间时可以续做未提交的准备阶段，发表结果不明时保留回执', async () => {
  const uploadQzoneImage = vi.fn(async () => ({ richval: 'synthetic-richval' }));
  const publishQzone = vi.fn(async () => {
    throw new Error('合成的发表回执丢失');
  });
  Object.assign(state.services, {
    profile: { getSelfProfile: async () => ({ nick: '合成账号' }) },
    webQuery: { uploadQzoneImage, publishQzone },
  });
  state.slides.mockRejectedValueOnce(new Error('合成的渲染失败'));
  const { taskId } = await annualReportRouter.createCaller({}).shareQzone({
    ...input,
    content: '合成说说',
    slideIndexes: [0],
    ugcRight: 1,
  });
  const task = () => backgroundTasks.snapshot().find((row) => row.id === taskId);
  try {
    expect(task()).toMatchObject({ status: 'paused', actions: [{ id: 'continue' }] });
    expect(uploadQzoneImage).not.toHaveBeenCalled();
    await backgroundTasks.act(taskId, 'continue');
    await vi.waitFor(() =>
      expect(task()).toMatchObject({
        status: 'failed',
        needsConfirmation: true,
        actions: [],
      }),
    );
    expect(uploadQzoneImage).toHaveBeenCalledOnce();
    expect(publishQzone).toHaveBeenCalledOnce();
  } finally {
    backgroundTasks.remove(taskId);
  }
});
afterEach(() => rmSync(state.root, { recursive: true, force: true }));
const formats = ['html', 'pdf', 'png'] as const;
function exporter(format: (typeof formats)[number]) {
  const api = annualReportRouter.createCaller({});
  return format === 'html'
    ? api.exportHtml
    : format === 'pdf'
      ? api.exportPdf
      : api.exportLongImage;
}
it.each(formats)('%s 复用现成 HTML／捕获方法，按已选位置保存真实单文件', async (format) => {
  const id = await exporter(format)({
    ...input,
    savePolicy: { mode: 'before', directory: state.root },
  });
  await vi.waitFor(() => expect(manager.getTask(id!)?.save?.status).toBe('saved'));
  const task = manager.getTask(id!)!;
  expect(task.resource?.output).toEqual(annualReportExportOutput(input.year, format));
  expect(task.stages[0]?.label).toBe('保存报告');
  expect(task.bundleDir).toBeUndefined();
  expect(task.save?.status).toBe('saved');
  expect(readFileSync(task.filePath!, 'utf8')).toBe(
    format === 'html' ? input.html : `synthetic-${format}`,
  );
  expect(state.pdf).toHaveBeenCalledTimes(format === 'pdf' ? 1 : 0);
  expect(state.png).toHaveBeenCalledTimes(format === 'png' ? 1 : 0);
  if (format === 'pdf') expect(state.pdf).toHaveBeenCalledWith(input.html);
  if (format === 'png') expect(state.png).toHaveBeenCalledWith(input.html);
});
it.each(formats)('取消 %s 的公共位置选择不创建任务或启动渲染', async (format) => {
  expect(await exporter(format)({ ...input, savePolicy: { mode: 'before' } })).toBeNull();
  expect(manager.listTasks()).toEqual([]);
  expect(state.pdf).not.toHaveBeenCalled();
  expect(state.png).not.toHaveBeenCalled();
});
it('兼容未传策略的旧入口时采用公共默认目录，避让同名而不覆盖原件', async () => {
  const name = exportOutputFileName(annualReportExportOutput(input.year, 'html'));
  const target = join(state.root, name);
  writeFileSync(target, 'personal');
  const id = await exporter('html')(input);
  await vi.waitFor(() => expect(manager.getTask(id!)?.save?.status).toBe('saved'));
  expect(manager.getTask(id!)?.save?.path).not.toBe(target);
  expect(readFileSync(target, 'utf8')).toBe('personal');
});
it('捕获期间切换来源，不发布旧报告；旧来源也不能创建新任务', async () => {
  state.pdf.mockImplementationOnce(async () => {
    state.configId = 'source-b';
    return Buffer.from('synthetic-pdf');
  });
  const id = await exporter('pdf')({
    ...input,
    savePolicy: { mode: 'before', directory: state.root },
  });
  await vi.waitFor(() => expect(manager.getTask(id!)?.status).toBe('failed'));
  expect(manager.getTask(id!)?.filePath).toBeUndefined();
  await expect(
    exporter('html')({ ...input, savePolicy: { mode: 'before', directory: state.root } }),
  ).rejects.toThrow('数据源已切换');
});
it('选择期间切换来源，不启动 PDF 捕获', async () => {
  state.path = join(state.root, 'target.pdf');
  state.afterPick = () => {
    state.configId = 'source-b';
  };
  await expect(exporter('pdf')({ ...input, savePolicy: { mode: 'before' } })).rejects.toThrow(
    '数据源已切换',
  );
  expect(state.pdf).not.toHaveBeenCalled();
  expect(manager.listTasks()).toEqual([]);
});
it('宿主不支持捕获时保留真实失败，不另换引擎或冒称成功', async () => {
  state.png.mockRejectedValueOnce(new Error('当前平台不支持长图'));
  const id = await exporter('png')({
    ...input,
    savePolicy: { mode: 'before', directory: state.root },
  });
  await vi.waitFor(() => expect(manager.getTask(id!)?.status).toBe('failed'));
  expect(manager.getTask(id!)?.error).toContain('当前平台不支持长图');
  expect(state.pdf).not.toHaveBeenCalled();
});
it('捕获在途取消等待宿主收尾，不发布半成品或重复捕获', async () => {
  let release!: (bytes: Buffer) => void;
  state.pdf.mockImplementationOnce(
    () =>
      new Promise<Buffer>((resolve) => {
        release = resolve;
      }),
  );
  const id = await exporter('pdf')({
    ...input,
    savePolicy: { mode: 'before', directory: state.root },
  });
  await vi.waitFor(() => expect(release).toBeDefined());
  expect(manager.cancelTask(id!)).toBe(true);
  release(Buffer.from('synthetic-pdf'));
  await (manager as unknown as { queue: Promise<void> }).queue;
  expect(manager.getTask(id!)?.status).toBe('cancelled');
  expect(manager.listTasks().find((task) => task.id === id)?.canResume).toBe(true);
  expect(manager.getTask(id!)?.error).toBeUndefined();
  expect(manager.getTask(id!)?.filePath).toBeUndefined();
  expect(state.pdf).toHaveBeenCalledOnce();
  expect(manager.resumeTask(id!)).toBe(true);
  await (manager as unknown as { queue: Promise<void> }).queue;
  expect(manager.getTask(id!)?.status).toBe('completed');
  expect(state.pdf).toHaveBeenCalledTimes(2);
});
it('Web 报告只保存到服务器根内，保持实际 HTML 扩展名', async () => {
  state.serverRoot = join(state.root, 'server');
  mkdirSync(state.serverRoot);
  const id = await exporter('html')({
    ...input,
    savePolicy: { mode: 'before', directory: 'reports' },
  });
  await vi.waitFor(() => expect(manager.getTask(id!)?.save?.status).toBe('saved'));
  expect(manager.getTask(id!)?.save?.path).toBe(
    join(
      realpathSync(state.serverRoot),
      'reports',
      exportOutputFileName(annualReportExportOutput(input.year, 'html')),
    ),
  );
  await expect(
    exporter('html')({ ...input, savePolicy: { mode: 'before', directory: '/outside' } }),
  ).rejects.toThrow();
});

it('CAPTURE_CSS 彻底隐藏滚动条且长图高度估算准确识别超长阈值', () => {
  expect(CAPTURE_CSS).toContain('scrollbar-width: none !important');
  expect(CAPTURE_CSS).toContain('*::-webkit-scrollbar');
  expect(CAPTURE_CSS).toContain('display: none !important');
  expect(LONG_IMAGE_COMPRESS_HEIGHT_THRESHOLD).toBe(20_000);
  expect(estimateLongImageHeightPx(5, 1)).toBeLessThan(LONG_IMAGE_COMPRESS_HEIGHT_THRESHOLD);
  expect(estimateLongImageHeightPx(11, 2)).toBeGreaterThan(35_000);
});

it('exportHtml 对齐屏幕版：装扮页字体/头像/9-slice/去重/噪声过滤与各页口径修复', async () => {
  const makePage = (id: string, title = id) => ({
    id,
    title,
    description: '',
    order: 1,
    version: '1',
    apiVersion: 1,
    category: id,
    enabledByDefault: true,
  });
  const slides: ExportSlide[] = [
    {
      page: makePage('overview', '年度总览'),
      data: {
        year: 2026,
        totalSent: 1000,
        totalReceived: 2000,
        c2cSent: 600,
        groupSent: 400,
        spanDays: 365,
      },
    },
    {
      page: makePage('dress', '装扮'),
      data: {
        year: 2026,
        totalSent: 1000,
        decorated: 500,
        outfitCount: 3,
        outfits: [
          {
            key: '11:22:33',
            bubbleId: 11,
            fontId: 22,
            widgetId: 33,
            bubbleName: '粉猫气泡',
            fontName: '焦糖布丁体',
            widgetName: '星月挂件',
            count: 320,
            samples: ['7516482138209213223', 'https://example.com/123456', '今天晚上的风真舒服呀'],
          },
        ],
        bubble: {
          distinct: 7,
          total: 500,
          items: [
            { itemId: 11, name: '粉猫气泡', count: 320 },
            { itemId: 12, name: '云朵气泡', count: 100 },
          ],
        },
        font: {
          distinct: 2,
          total: 400,
          items: [
            { itemId: 22, name: '焦糖布丁体', count: 300 },
            { itemId: 23, name: '困困手写体', count: 100 },
          ],
        },
        widget: {
          distinct: 1,
          total: 200,
          items: [{ itemId: 33, name: '星月挂件', count: 200 }],
        },
      },
    },
    {
      page: makePage('spark', '私聊火花'),
      data: {
        year: 2026,
        wallYear: 2026,
        wallDays: [{ year: 2026, month: 3, day: 15, count: 12 }],
        sentTotal: 600,
        activeDays: 100,
        longestSelfRun: 20,
      },
    },
    {
      page: makePage('friends', '好友榜'),
      data: {
        year: 2026,
        friendCount: 10,
        totalMessages: 5000,
        sparkTop: [{ peerUin: '10002', peerName: '小甲', value: 30, messages: 800 }],
        messageTop: Array.from({ length: 9 }, (_, i) => ({
          peerUin: String(20000 + i),
          peerName: `好友${i + 1}`,
          value: 1000 - i * 80,
          messages: 1000 - i * 80,
        })),
      },
    },
    {
      page: makePage('openers', '谁先开口'),
      data: {
        year: 2026,
        peerCount: 50,
        totalStarts: 2318,
        selfStarts: 695,
        peerStarts: 1623,
        selfRatio: 0.3,
      },
    },
    {
      page: makePage('home', '我的主场'),
      data: {
        year: 2026,
        activeGroupCount: 12,
        groupSentTotal: 4000,
        top: {
          groupCode: '90001',
          groupName: '一号群',
          sentCount: 1500,
          groupTotal: 8000,
          memberCount: 120,
          memberLevel: 88,
          levelName: '话痨',
          customTitle: '群宠',
          role: 'admin',
          topics: [{ word: '废弃话题词', count: 99 }],
        },
        groups: Array.from({ length: 8 }, (_, i) => ({
          groupCode: String(90001 + i),
          groupName: `群聊${i + 1}`,
          sentCount: 1500 - i * 150,
          totalCount: 5000,
          memberCount: 50 + i * 10,
          weekly: [10, 20, 30, 15],
        })),
      },
    },
    {
      page: makePage('mate', '同路人'),
      data: {
        year: 2026,
        groupCount: 20,
        personCount: 100,
        top: {
          uin: '30001',
          name: '有缘人甲',
          sharedCount: 6,
          score: 88.5,
          groups: Array.from({ length: 6 }, (_, i) => ({
            groupCode: String(80001 + i),
            groupName: `共同群${i + 1}`,
          })),
        },
        more: [
          { uin: '30002', name: '同路人乙', sharedCount: 5, score: 66.2 },
          { uin: '30003', name: '同路人丙', sharedCount: 4, score: 50.1 },
        ],
      },
    },
    {
      page: makePage('echo', '复读'),
      data: {
        year: 2026,
        runs: 12,
        messages: 66,
        participated: 0,
        mineLongest: null,
        longest: { groupName: '欢乐群', count: 9, text: '哈哈哈哈' },
      },
    },
    {
      page: makePage('qzone', 'QQ 空间回忆'),
      data: {
        year: 2026,
        total: 15,
        highlight: {
          metric: 'like',
          count: 42,
          post: {
            tid: 't1',
            time: 1700000000,
            content: '去看海啦',
            images: ['https://a.qpic.cn/sea.jpg'],
            likeCount: 42,
          },
        },
        gallery: [
          {
            tid: 't1',
            time: 1700000000,
            content: '去看海啦',
            images: ['https://a.qpic.cn/sea.jpg'],
            likeCount: 42,
          },
        ],
      },
    },
    {
      page: makePage('devices', '常用设备分布'),
      data: {
        year: 2026,
        clusterTotal: 300,
        c2cTotal: 300,
        groupTotal: 90,
        botTotal: 3,
        friendTotal: 20,
        multiDeviceFriendCount: 5,
        clusters: [
          { key: 'ios', label: 'iPhone / iPad', count: 200, share: 0.67, friendCount: 12 },
        ],
        live: { total: 0, botCount: 5, officialCount: 0, platforms: [], topBuilds: [] },
      },
    },
  ];

  const fetchedUrls: string[] = [];
  const assets = await preloadReportAssets(
    slides,
    async (url) => {
      fetchedUrls.push(url);
      if (url.includes('dressfont')) return 'data:font/ttf;base64,AAEAAA==';
      return 'data:image/png;base64,iVBORw0KGgo=';
    },
    () => true,
    { reportFontId: 22, selfUin: '10001' },
  );

  expect(fetchedUrls).toContain(reportDressFontUrl(22));
  expect(fetchedUrls).toContain(reportDressFontUrl(23));
  expect(fetchedUrls).toContain(reportAlbumMediaUrl('https://a.qpic.cn/sea.jpg'));
  expect(fetchedUrls.some((u) => u.includes('uin=10001'))).toBe(true);
  expect(fetchedUrls.some((u) => u.includes('uin=30002'))).toBe(true);
  expect(fetchedUrls.some((u) => u.includes('uid=90008'))).toBe(true);

  const html = buildReportHtml(2026, slides, assets, {
    reportFontId: 22,
    selfUin: '10001',
    selfNick: '测试号',
    bubbleSkins: new Map([
      [
        11,
        { itemId: 11, textColor: '#222222', slice: { left: 40, top: 64, right: 40, bottom: 44 } },
      ],
    ]),
  });

  // 1. 页脚格式统一为英文代号（第 1 页不再写 01）
  expect(html).toContain('2026 / OVERVIEW');
  expect(html).not.toContain('2026 / 01');

  // 2. 装扮页：内联自定义字体、各字体样本卡独立字体、用户头像、9-slice、过滤纯数字噪声、wornAs 只出现一次
  expect(html).toContain('@font-face { font-family: "weq-export-font-22"');
  expect(html).toContain('@font-face { font-family: "weq-export-font-23"');
  expect(html).toContain('--serif: "weq-export-font-22"');
  expect(html).toContain('class="avatar dr-face-img" src="data:image/png;base64,');
  expect(html).toContain('border-image-slice:64 40 44 40 fill');
  expect(html).toContain('今天晚上的风真舒服呀');
  expect(html).not.toContain('7516482138209213223');
  const wornPhrase = '气泡「粉猫气泡」、字体「焦糖布丁体」、挂件「星月挂件」';
  expect(html.split(wornPhrase).length - 1).toBe(1);
  expect(html).toContain('另有 5 款');

  // 3. 私聊火花：1-12 月份标尺 + 全宽绿墙
  expect(html).toContain('class="sp-wall-months"');
  expect(html).toContain('>12<');
  expect(html).toContain('--weeks:');

  // 4. 好友榜：柱状图严格 8 根等分网格
  expect(html).toContain('grid-template-columns:repeat(8, minmax(0, 1fr))');
  expect(html).not.toContain('好友9');

  // 5. 谁先开口：顶句用 totalStarts (2,318) 而非 selfStarts (695)
  expect(html).toContain('你们一共开启了 <b>2,318</b> 场聊天');
  expect(html).not.toContain('你鼓起勇气发起了 <b>695</b>');

  // 6. 我的主场：8 群卡片，不再渲染废弃 top.topics
  expect(html).toContain('群聊1');
  expect(html).toContain('群聊8');
  expect(html).not.toContain('废弃话题词');

  // 7. 同路人：6 个群展示 5 枚 + `+1`，第 2-3 名带真实头像 img
  expect(html).toContain('class="mt-crest-plus">+1</span>');
  expect(html).toContain('class="avatar mt-mini" src="data:image/png;base64,');

  // 8. 复读：本人 0 参与时不输出「你跟着接了 9 次」
  expect(html).not.toContain('你跟着接了 9 次');
  expect(html).toContain('群里有一句话被大家连着接了 9 次');

  // 9. QQ 空间：去除写死点赞吐槽，内联真实缩略图
  expect(html).not.toContain('它们没等来多少点赞');
  expect(html).toContain('class="qz-gem-cover"><img src="data:image/png;base64,');
  expect(html).toContain('class="qz-frame-thumb" src="data:image/png;base64,');

  // 10. 常用设备分布：口径与屏幕版对齐
  expect(html).toContain('私聊消息特征分布');
  expect(html).toContain('群聊线索不计入占比');
  expect(html).toContain('群聊设备线索');
  expect(html).toContain('5 条机器人候选（来源 3091）');
  expect(html).toContain('离线标记的机器人消息');
  expect(html).not.toContain('人类消息');
});
