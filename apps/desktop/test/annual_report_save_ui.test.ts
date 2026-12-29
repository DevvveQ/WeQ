import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ExportSavePolicy, ReportPageManifest } from '@weq/service';
import { EndPage } from '../src/renderer/src/views/annual-report/pages/EndPage';
import { QzoneShareLightbox } from '../src/renderer/src/views/annual-report/QzoneShareLightbox';
import type { ExportSlide } from '../src/renderer/src/views/annual-report/exportHtml';
import { annualReportExportOutput } from '../src/shared/annual_report_export';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const state = vi.hoisted(() => ({
  year: 2025,
  web: false,
  accountGateway: false,
  albumAccess: vi.fn(async () => ({ qqOnline: false })),
  configId: 'source-a',
  slides: [] as ExportSlide[],
  reportFontId: 0,
  deckSummary: undefined as
    | { total: number; ready: number; pending: number; failed: number }
    | undefined,
  scope: { expectedAccountUin: '10001', expectedAccountConfigId: 'source-a' },
  overlay: { current: null as HTMLDivElement | null },
  prepare: vi.fn(
    async (_intent?: ExportSavePolicy, _output?: unknown): Promise<ExportSavePolicy | null> => ({
      mode: 'before',
      directory: '/fixture/export',
    }),
  ),
  html: vi.fn(async (_input: unknown): Promise<string | null> => 'html-task'),
  pdf: vi.fn(async (_input: unknown): Promise<string | null> => 'pdf-task'),
  png: vi.fn(async (_input: unknown): Promise<string | null> => 'png-task'),
  shareQzone: vi.fn(async (_input: unknown) => ({ taskId: 'share-task' })),
  preload: vi.fn(
    async (
      _slides: unknown[],
      _resolve: (url: string) => Promise<string | null>,
      _isCurrent?: () => boolean,
      _options?: unknown,
    ) => new Map<string, string>(),
  ),
  buildHtml: vi.fn(
    (year: number, _slides?: unknown, _assets?: unknown, _options?: unknown) =>
      `<html>report-${year}</html>`,
  ),
  toast: vi.fn(),
}));
vi.mock('../src/renderer/src/lib/target', () => ({
  get IS_WEB() {
    return state.web;
  },
}));
vi.mock('../src/renderer/src/lib/target.shared', () => ({
  get IS_WEB() {
    return state.web;
  },
}));
vi.mock('../src/renderer/src/lib/accountGateway', () => ({
  get isAccountGateway() {
    return state.accountGateway;
  },
}));
vi.mock('../src/renderer/src/lib/clientPreferences', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/lib/clientPreferences')>()),
  accountBinding: () => ({
    expectedAccountUin: '10001',
    expectedAccountConfigId: state.configId,
  }),
}));
vi.mock('../src/renderer/src/views/annual-report/useSelfFace', () => ({
  useSelfFace: () => ({ avatarUrl: '', pendantUrl: '', nick: '测试用户' }),
}));
vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => {
    const configId = state.configId;
    return {
      binding: { expectedAccountUin: '10001', expectedAccountConfigId: configId },
      settings: { isLoading: false },
      chooseServerLocation: vi.fn(),
      prepareSave: state.prepare,
      isCurrent: () => configId === state.configId,
    };
  },
}));
vi.mock('../src/renderer/src/views/annual-report/reportContext', () => ({
  useReportView: () => ({
    year: state.year,
    slides: state.slides,
    readScope: state.scope,
    overlayHostRef: state.overlay,
    reportFontId: state.reportFontId,
    deckSummary: state.deckSummary,
  }),
}));
vi.mock('../src/renderer/src/views/annual-report/exportHtml', () => ({
  preloadReportAssets: state.preload,
  buildReportHtml: state.buildHtml,
}));
vi.mock('../src/renderer/src/components/Toast', () => ({
  useToastApi: () => ({ push: state.toast }),
  useToast: () => state.toast,
}));
vi.mock('../src/renderer/src/components/Toast.shared', () => ({
  useToastApi: () => ({ push: state.toast }),
  useToast: () => state.toast,
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      getGroupAlbumAccessState: { query: state.albumAccess },
      annualReport: {
        exportHtml: { mutate: state.html },
        exportPdf: { mutate: state.pdf },
        exportLongImage: { mutate: state.png },
        shareQzone: { mutate: state.shareQzone },
      },
    },
  },
}));
const page: ReportPageManifest = {
  id: 'end',
  title: '结尾',
  description: '',
  order: 99,
  version: '1',
  apiVersion: 1,
  category: 'end',
  enabledByDefault: true,
};
function makeSlide(id: string, title: string, data: unknown = {}): ExportSlide {
  return {
    page: {
      id,
      title,
      description: `${title}摘要`,
      order: 1,
      version: '1',
      apiVersion: 1,
      category: id.toUpperCase(),
      enabledByDefault: true,
    },
    data,
  };
}
const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.year = 2025;
  state.web = false;
  state.accountGateway = false;
  state.albumAccess.mockReset().mockResolvedValue({ qqOnline: false });
  state.configId = 'source-a';
  state.slides = [];
  state.reportFontId = 0;
  state.deckSummary = undefined;
  state.prepare.mockReset().mockResolvedValue({ mode: 'before', directory: '/fixture/export' });
  state.html.mockClear();
  state.pdf.mockClear();
  state.png.mockClear();
  state.shareQzone.mockClear();
  state.toast.mockClear();
  state.preload.mockReset().mockResolvedValue(new Map());
  state.buildHtml.mockClear();
});
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  vi.unstubAllGlobals();
});
async function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const portal = document.createElement('div');
  document.body.append(portal);
  state.overlay.current = portal;
  const root = createRoot(host);
  const render = () =>
    act(async () => root.render(h(EndPage, { page, data: { year: state.year }, active: true })));
  cleanup.push(() => {
    act(() => root.unmount());
    host.remove();
    portal.remove();
    state.overlay.current = null;
  });
  await render();
  const layout = process.env.WEQ_REPORT_SAVE_LAYOUT;
  if (layout) {
    mkdirSync(layout, { recursive: true });
    const styles = [
      'index.css',
      'annual-report.css',
      'export-save-actions.css',
      'annual-report-save.css',
    ]
      .map(
        (file) => `<link rel="stylesheet" href="/@fs${resolve('src/renderer/src/styles', file)}">`,
      )
      .join('');
    writeFileSync(
      resolve(layout, state.web ? 'report-web.html' : 'report-desktop.html'),
      `<!doctype html><html lang="zh-CN"><meta charset="utf-8">${styles}<style>html,body{margin:0;width:100%;height:100%;font-family:system-ui}*,*::before,*::after{box-sizing:border-box}</style><body><main class="weq-report-root">${host.innerHTML}</main></body></html>`,
    );
  }
  return { host, portal, render };
}
async function exportClick(host: HTMLElement, label: string) {
  await act(async () =>
    [...host.querySelectorAll<HTMLButtonElement>('.weq-end-take-btn')]
      .find((node) => node.querySelector('.weq-end-take-name')?.textContent === label)!
      .click(),
  );
}
it.each([
  ['HTML', 'html'],
  ['PDF', 'pdf'],
  ['长图', 'png'],
] as const)('%s 使用真实单文件形态与公共保存，提交后给非阻塞任务提示', async (label, format) => {
  const view = await mount();
  await exportClick(view.host, label);
  const output = annualReportExportOutput(2025, format);
  expect(state.prepare).toHaveBeenCalledWith(undefined, {
    kind: 'file',
    name: output.name,
    format,
  });
  expect(state[format]).toHaveBeenCalledWith({
    ...state.scope,
    year: 2025,
    html: '<html>report-2025</html>',
    savePolicy: { mode: 'before', directory: '/fixture/export' },
  });
  expect(state.toast).toHaveBeenCalledWith(
    expect.objectContaining({
      tone: 'info',
      title: `已提交 ${label} 导出任务`,
      action: expect.objectContaining({ label: '查看任务' }),
    }),
  );
});
it('报告只保留保存按钮，取消位置选择不创建任务', async () => {
  const view = await mount();
  state.prepare.mockResolvedValueOnce(null);
  expect(view.host.querySelector('.weq-save-options')).toBeNull();
  await exportClick(view.host, 'HTML');
  expect(state.prepare.mock.calls[0]![0]).toBeUndefined();
  expect(state.html).not.toHaveBeenCalled();
  expect(state.preload).not.toHaveBeenCalled();
  expect(state.toast).not.toHaveBeenCalled();
});
it('准备位置期间切换来源，不提交旧报告，也不把晚到结果提示给新来源', async () => {
  const view = await mount();
  state.prepare.mockImplementationOnce(async () => {
    state.configId = 'source-b';
    return { mode: 'before', directory: '/fixture/export' };
  });
  await exportClick(view.host, 'HTML');
  expect(state.html).not.toHaveBeenCalled();
  await view.render();
  expect(view.host.querySelector<HTMLButtonElement>('.weq-end-take-btn')!.disabled).toBe(true);
});
it('观看结尾页不读导出图片，换年份后丢弃正在准备的旧导出', async () => {
  const view = await mount();
  expect(state.preload).not.toHaveBeenCalled();
  const oldExport = Promise.withResolvers<Map<string, string>>();
  state.preload.mockReturnValueOnce(oldExport.promise);
  await exportClick(view.host, 'HTML');
  expect(state.preload).toHaveBeenCalledOnce();
  state.year = 2024;
  await view.render();
  await act(async () => oldExport.resolve(new Map()));
  expect(state.html).not.toHaveBeenCalled();
  await exportClick(view.host, 'HTML');
  expect(state.html).toHaveBeenCalledWith(
    expect.objectContaining({ year: 2024, html: '<html>report-2024</html>' }),
  );
});
it('独立 Web 保留 HTML 保存，不显示需离屏渲染的导出和分享', async () => {
  state.web = true;
  state.albumAccess.mockResolvedValue({ qqOnline: true });
  const view = await mount();
  expect(view.host.querySelectorAll('.weq-end-take-hint')[0]?.textContent).toBe('保存到服务器');
  expect(view.host.querySelector('.weq-save-options')).toBeNull();
  expect(
    [...view.host.querySelectorAll('.weq-end-take-name')].map((node) => node.textContent),
  ).toEqual(['HTML']);
  expect(state.albumAccess).not.toHaveBeenCalled();
  await exportClick(view.host, 'HTML');
  expect(state.html).toHaveBeenCalledOnce();
});
it('桌面内置 Web 保留 PDF 导出和在线时的空间分享，离线时按钮常驻但禁用', async () => {
  state.web = true;
  state.accountGateway = true;
  state.albumAccess.mockResolvedValue({ qqOnline: false });
  const offlineView = await mount();
  const offlineShare = [
    ...offlineView.host.querySelectorAll<HTMLButtonElement>('.weq-end-take-btn'),
  ].find((node) => node.querySelector('.weq-end-take-name')?.textContent === '分享到空间');
  expect(offlineShare).toBeDefined();
  expect(offlineShare?.disabled).toBe(true);

  state.albumAccess.mockResolvedValue({ qqOnline: true });
  const view = await mount();
  const onlineShare = [...view.host.querySelectorAll<HTMLButtonElement>('.weq-end-take-btn')].find(
    (node) => node.querySelector('.weq-end-take-name')?.textContent === '分享到空间',
  );
  expect(onlineShare).toBeDefined();
  expect(onlineShare?.disabled).toBe(false);
  await exportClick(view.host, 'PDF');
  expect(state.prepare.mock.calls[0]![0]).toBeUndefined();
  expect(state.pdf).toHaveBeenCalledOnce();
});
it('末页内容过高时优先保留原生滚动，到边缘后再交给报告翻页', async () => {
  const view = await mount();
  const canvas = view.host.querySelector<HTMLElement>('.weq-report-canvas')!;
  Object.defineProperties(canvas, { scrollHeight: { value: 500 }, clientHeight: { value: 100 } });
  canvas.scrollTop = 10;
  const stage = vi.fn();
  view.host.addEventListener('wheel', stage);
  const first = new WheelEvent('wheel', { deltaY: 20, bubbles: true, cancelable: true });
  view.host.querySelector('.weq-end')!.dispatchEvent(first);
  expect(stage).not.toHaveBeenCalled();
  expect(first.defaultPrevented).toBe(false);
  canvas.scrollTop = 400;
  view.host
    .querySelector('.weq-end')!
    .dispatchEvent(new WheelEvent('wheel', { deltaY: 20, bubbles: true, cancelable: true }));
  expect(stage).toHaveBeenCalledOnce();
});

it('历史以来（year=0）使用自然中文文案，且透传 reportFontId 与超长图轻提示', async () => {
  state.year = 0;
  state.reportFontId = 55;
  state.slides = Array.from({ length: 14 }, (_, i) => makeSlide(`p${i}`, `第${i + 1}页`));
  const view = await mount();
  expect(view.host.querySelector('.weq-end-take-label')?.textContent).toBe('把这份历史回忆带走');
  await exportClick(view.host, '长图');
  expect(state.preload).toHaveBeenCalledWith(
    expect.any(Array),
    expect.any(Function),
    expect.any(Function),
    expect.objectContaining({ reportFontId: 55 }),
  );
  expect(state.buildHtml).toHaveBeenCalledWith(
    0,
    expect.any(Array),
    expect.any(Map),
    expect.objectContaining({ reportFontId: 55 }),
  );
  expect(state.toast).toHaveBeenCalledWith(
    expect.objectContaining({
      tone: 'info',
      summary: expect.stringContaining('预计高约'),
    }),
  );
});

it('报告未全部就绪时先弹明确确认，点再等等不导出，点仍要导出再继续', async () => {
  state.deckSummary = { total: 16, ready: 3, pending: 10, failed: 3 };
  const view = await mount();
  expect(view.host.querySelector('.weq-end-deck-notice')?.textContent).toContain('3 / 16');
  await exportClick(view.host, 'PDF');
  expect(state.prepare).not.toHaveBeenCalled();
  const dialog = document.querySelector('.weq-end-incomplete-dialog');
  expect(dialog?.textContent).toContain('报告尚未全部就绪');
  expect(dialog?.textContent).toContain('3 / 16');

  const cancelBtn = [
    ...document.querySelectorAll<HTMLButtonElement>('.weq-end-incomplete-actions button'),
  ].find((btn) => btn.textContent === '再等等')!;
  await act(async () => cancelBtn.click());
  expect(state.pdf).not.toHaveBeenCalled();

  await exportClick(view.host, 'PDF');
  const confirmBtn = [
    ...document.querySelectorAll<HTMLButtonElement>('.weq-end-incomplete-actions button'),
  ].find((btn) => btn.textContent === '仍要导出')!;
  await act(async () => confirmBtn.click());
  expect(state.pdf).toHaveBeenCalledOnce();
});

it('QzoneShareLightbox：默认仅自己可见、排除 end、实时同步新页、可视化九宫格、继承自定义字体与 WeQ 文案', async () => {
  state.reportFontId = 88;
  state.deckSummary = { total: 16, ready: 2, pending: 14, failed: 0 };
  const initialSlides: ExportSlide[] = [
    makeSlide('overview', '年度总览', {
      year: 2026,
      totalSent: 12345,
      c2cSent: 7000,
      groupSent: 5345,
    }),
    makeSlide('end', '结尾', { year: 2026 }),
  ];
  const onClose = vi.fn();
  const getHtml = vi.fn(async () => '<html>share</html>');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  cleanup.push(() => {
    act(() => root.unmount());
    host.remove();
  });

  await act(async () =>
    root.render(h(QzoneShareLightbox, { year: 2026, slides: initialSlides, getHtml, onClose })),
  );

  // 非全屏挂在 body 时继承自定义字体上下文
  const scrim = document.querySelector<HTMLElement>('.weq-qzshare-scrim')!;
  expect(scrim.dataset.reportFont).toBe('yes');
  expect(scrim.style.getPropertyValue('--rp-serif')).toContain('weq-report-dress-88');

  // 未全就绪提醒
  expect(document.querySelector('.weq-qzshare-notice')?.textContent).toContain('2 / 16');

  // 默认文案统一 WeQ 大小写
  const textarea = document.querySelector<HTMLTextAreaElement>('.weq-qzshare-text')!;
  expect(textarea.value).toContain('WeQ');
  expect(textarea.value).not.toContain('WEQ');

  // 默认权限为「仅自己可见」（ugcRight = 64）
  const activeRight = document.querySelector<HTMLButtonElement>('.weq-qzshare-right.is-active');
  expect(activeRight?.textContent).toContain('仅自己可见');

  // 默认勾选排除 end 页，且九宫格呈现真实页面缩略图（含页名与主数据）
  const filledCells = document.querySelectorAll('.weq-qzshare-grid-cell.is-filled');
  expect(filledCells.length).toBe(1);
  expect(filledCells[0]?.textContent).toContain('年度总览');
  expect(filledCells[0]?.textContent).toContain('12,345');

  // 实时同步新就绪页面：自动补选非 end 页
  const updatedSlides: ExportSlide[] = [
    ...initialSlides.slice(0, 1),
    makeSlide('rhythm', '我的作息', {
      year: 2026,
      label: { word: '夜猫子' },
      peakHour: 23,
      hourly: [1, 2, 3],
    }),
    initialSlides[1]!,
  ];
  await act(async () =>
    root.render(h(QzoneShareLightbox, { year: 2026, slides: updatedSlides, getHtml, onClose })),
  );
  const syncedCells = document.querySelectorAll('.weq-qzshare-grid-cell.is-filled');
  expect(syncedCells.length).toBe(2);
  expect(syncedCells[1]?.textContent).toContain('夜猫子');

  // 提交发表：立即给 Toast「已提交到任务列表」且传递 ugcRight = 64 与同步后的索引 [0, 1]
  const sendBtn = document.querySelector<HTMLButtonElement>('.weq-qzshare-send')!;
  await act(async () => sendBtn.click());
  expect(onClose).toHaveBeenCalledOnce();
  expect(state.toast).toHaveBeenCalledWith(
    expect.objectContaining({
      tone: 'info',
      title: '已提交到任务列表',
    }),
  );
  expect(state.shareQzone).toHaveBeenCalledWith(
    expect.objectContaining({
      ugcRight: 64,
      slideIndexes: [0, 1],
      content: expect.stringContaining('WeQ'),
    }),
  );
});
