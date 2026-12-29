import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { PageSnapshots } from '../src/renderer/src/components/PageSnapshots';
import { AnnualReportStage } from '../src/renderer/src/views/annual-report/AnnualReportStage';
import { AnnualReportView } from '../src/renderer/src/views/annual-report/AnnualReportView';

const report = vi.hoisted(() => ({
  pages: [
    { id: 'first', title: '第一张' },
    { id: 'second', title: '第二张' },
  ],
  query: vi.fn<(_input: { year: number; pageId: string }) => Promise<unknown>>(async () => ({
    status: 'error',
  })),
  cancel: vi.fn(async () => undefined),
  demote: vi.fn(async () => undefined),
  promote: vi.fn(async () => undefined),
  lastEndSummary: undefined as
    | { total: number; ready: number; pending: number; failed: number }
    | undefined,
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    account: {
      annualReport: {
        getManifest: {
          useQuery: ({ year = 2025 }: { year?: number }) => ({
            data: { year, availableYears: [2024, 2025], pages: report.pages },
          }),
        },
      },
    },
  },
  client: {
    account: {
      annualReport: {
        getPageData: { query: report.query },
        cancelPageData: { mutate: report.cancel },
        demotePageData: { mutate: report.demote },
        promotePageData: { mutate: report.promote },
      },
    },
  },
}));
vi.mock('../src/renderer/src/views/annual-report/pageRegistry.shared', async () => {
  const { useReportView } = await import('../src/renderer/src/views/annual-report/reportContext');
  function MockEndPage() {
    const view = useReportView();
    report.lastEndSummary = view.deckSummary;
    return createElement('div', { 'data-report-page': 'end' }, 'end');
  }
  return {
    renderReportPage: (page: { id: string }) =>
      page.id === 'end'
        ? createElement(MockEndPage)
        : createElement('div', { 'data-report-page': page.id }, page.id),
  };
});

afterEach(() => {
  report.query.mockReset();
  report.query.mockImplementation(async () => ({ status: 'error' }));
  report.cancel.mockClear();
  report.demote.mockClear();
  report.promote.mockClear();
  report.lastEndSummary = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('切离年度报告后恢复年份及当前报告页，按页身份适应新目录顺序', async () => {
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (visible: boolean) =>
    act(async () =>
      root.render(
        createElement(
          PageSnapshots,
          { scope: 'report-account-source' },
          visible ? createElement(AnnualReportView) : null,
        ),
      ),
    );
  const pages = report.pages;
  try {
    await render(true);
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="2024 年"]')!.click());
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="第 2 页：第二张"]')!.click(),
    );
    await render(false);
    report.pages = [...pages].reverse();
    await render(true);
    expect(host.querySelector('.weq-report-brand-year')?.textContent).toBe('2024');
    expect(host.querySelector('[aria-label="第 1 页：第二张"]')?.getAttribute('aria-current')).toBe(
      'true',
    );
  } finally {
    act(() => root.unmount());
    host.remove();
    report.pages = pages;
  }
});

it('切离年度报告后返回复用已加载页面缓存，同目录刷新也不重置进度', async () => {
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  report.query.mockImplementation(async ({ pageId }) =>
    pageId === 'first' ? { status: 'ok', data: { ok: true } } : { status: 'unavailable' },
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (visible: boolean) =>
    act(async () =>
      root.render(
        createElement(
          PageSnapshots,
          { scope: 'report-cache-restore' },
          visible ? createElement(AnnualReportView) : null,
        ),
      ),
    );
  const pages = report.pages;
  try {
    await render(true);
    await act(async () => host.querySelector<HTMLButtonElement>('.weq-entry-cta')!.click());
    expect(host.querySelector('[data-report-page="first"]')).not.toBeNull();
    // 后台刷新返回新数组引用但目录内容一致，不能把已加载页面清回 0/N。
    report.pages = pages.map((page) => ({ ...page }));
    await render(true);
    expect(host.querySelector('[data-report-page="first"]')).not.toBeNull();
    expect(host.querySelector('.weq-report-page-status')).toBeNull();
    report.query.mockClear();
    // 切走再切回：直接命中页数据缓存，不再显示 0/N 排队态，也不重查已完成的页。
    await render(false);
    await render(true);
    expect(host.querySelector('[data-report-page="first"]')).not.toBeNull();
    expect(host.querySelector('.weq-report-page-status')).toBeNull();
    expect(report.query).not.toHaveBeenCalledWith(expect.objectContaining({ pageId: 'first' }));
  } finally {
    act(() => root.unmount());
    host.remove();
    report.pages = pages;
  }
});

it('阅读模式先滚动内容，下一次边缘滑动才翻页，按钮和多指不误翻', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: () => void) {}
      observe() {
        this.callback();
      }
      disconnect() {}
    },
  );
  const bounds = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockReturnValue({ width: 400, height: 700 } as DOMRect);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const change = vi.fn();
  const touch = (element: Element, type: string, y: number, count = 1) => {
    const point = { identifier: 1, clientX: 100, clientY: y };
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      touches: { value: type === 'touchend' ? [] : Array.from({ length: count }, () => point) },
      changedTouches: { value: [point] },
    });
    act(() => element.dispatchEvent(event));
  };
  try {
    act(() =>
      root.render(
        createElement(
          AnnualReportStage,
          { index: 1, count: 4, onIndexChange: change },
          createElement(
            'div',
            { className: 'weq-report-slide', style: { overflowY: 'auto' } },
            createElement('p', null, '报告正文'),
            createElement('button', null, '分享'),
          ),
        ),
      ),
    );
    expect(host.querySelector('[data-layout="reading"]')).not.toBeNull();
    const page = host.querySelector<HTMLElement>('.weq-report-slide')!;
    const text = page.querySelector('p')!;
    Object.defineProperties(page, { scrollHeight: { value: 1000 }, clientHeight: { value: 400 } });
    page.scrollTop = 500;
    touch(text, 'touchstart', 180);
    page.scrollTop = 600;
    touch(text, 'touchmove', 100);
    touch(text, 'touchend', 100);
    expect(change).not.toHaveBeenCalled();
    touch(text, 'touchstart', 180);
    touch(text, 'touchmove', 100);
    touch(text, 'touchend', 100);
    expect(change).toHaveBeenCalledWith(2);
    change.mockClear();
    const button = page.querySelector('button')!;
    touch(button, 'touchstart', 180);
    touch(button, 'touchend', 100);
    touch(text, 'touchstart', 180, 2);
    touch(text, 'touchend', 100);
    expect(change).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    bounds.mockRestore();
  }
});

it('错误码翻译为友好中文，取消重页后不立刻预取同源邻页，顶栏年份可切年回封面并向结尾页传递 deckSummary', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const originalPages = report.pages;
  report.pages = [
    { id: 'at', title: '@ 与被 @' },
    { id: 'poke', title: '戳一戳' },
    { id: 'devices', title: '常用设备分布' },
    { id: 'end', title: '这一年，辛苦了' },
  ];
  let resolveAt!: (value: unknown) => void;
  let resolveDevices!: (value: unknown) => void;
  report.query.mockImplementation(({ pageId }) => {
    if (pageId === 'at') {
      return new Promise((resolve) => {
        resolveAt = resolve;
      });
    }
    if (pageId === 'devices') {
      return new Promise((resolve) => {
        resolveDevices = resolve;
      });
    }
    if (pageId === 'end') return Promise.resolve({ status: 'ok', data: { year: 2025 } });
    return Promise.resolve({
      status: 'error',
      error: { code: 'INTERNAL', message: 'database_query_execution_timeout' },
    });
  });

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        createElement(
          PageSnapshots,
          { scope: 'report-cancel-and-menu' },
          createElement(AnnualReportView),
        ),
      );
    });
    // 从封面进入第 1 页（at）
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.weq-entry-cta')!.click();
    });
    // 等 1500ms 出现「取消计算」按钮并点击
    await act(async () => {
      vi.advanceTimersByTime(1600);
    });
    const cancelBtn = host.querySelector<HTMLButtonElement>('.weq-report-page-cancel')!;
    expect(cancelBtn.textContent).toContain('取消计算');
    await act(async () => {
      cancelBtn.click();
    });
    expect(report.cancel).toHaveBeenCalledTimes(1);
    // 推进后台预取计时器：停留在刚取消的 at 页时，不能把隔壁同源重页 poke 立刻拉起来。
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(report.query).not.toHaveBeenCalledWith(expect.objectContaining({ pageId: 'poke' }));

    // 切到 devices 页，应显示专属中文加载描述，且报错时翻译 database_query_execution_timeout
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="第 3 页：常用设备分布"]')!.click();
    });
    expect(host.querySelector('.weq-report-page-status-desc')?.textContent).toContain(
      '常用设备分布',
    );
    await act(async () => {
      resolveDevices({
        status: 'error',
        error: { code: 'TIMEOUT', message: 'database_query_execution_timeout' },
      });
      await Promise.resolve();
    });
    expect(host.textContent).not.toContain('database_query_execution_timeout');
    expect(host.textContent).toContain('本地查询超时了');

    // 跳到结尾页，核对 deckSummary 如实反映就绪/未就绪/失败统计
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="第 4 页：这一年，辛苦了"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(report.lastEndSummary).toEqual({ total: 4, ready: 1, pending: 1, failed: 2 });

    // 顶栏年份菜单支持切换年份与回到封面
    const trigger = host.querySelector<HTMLButtonElement>('.weq-report-year-trigger')!;
    await act(async () => {
      trigger.click();
    });
    const menuItems = [...host.querySelectorAll<HTMLButtonElement>('.weq-report-year-option')];
    expect(menuItems.map((el) => el.textContent?.trim())).toEqual([
      '回到封面',
      '2024 年',
      '2025 年',
    ]);
    // 点击「回到封面」回到第 0 页
    await act(async () => {
      menuItems[0]!.click();
    });
    expect(host.querySelector('.weq-report-root')?.getAttribute('data-entry')).toBe('yes');
    resolveAt({ status: 'error', error: { code: 'CANCELLED', message: 'cancelled' } });
  } finally {
    act(() => root.unmount());
    host.remove();
    report.pages = originalPages;
  }
});
