import './support/development-features.stub';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CollectionDialog } from '../src/renderer/src/components/CollectionDialog';
import { PageSnapshots } from '../src/renderer/src/components/PageSnapshots';
import { SearchDropdown } from '../src/renderer/src/components/search/SearchDropdown';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const rpc = vi.hoisted(() => ({
  item: vi.fn(),
  list: vi.fn(),
  detail: vi.fn(),
  sync: vi.fn(),
  listMedia: vi.fn(),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      localCollectionItem: { query: rpc.item },
      listCollections: {
        query: (...args: unknown[]) =>
          rpc.list.getMockImplementation()
            ? rpc.list(...args)
            : Promise.resolve({ items: [], hasMore: false }),
      },
      collectionDetail: { query: rpc.detail },
      syncCollectionDetails: { mutate: rpc.sync },
      listCollectionMedia: {
        query: (...args: unknown[]) =>
          rpc.listMedia.getMockImplementation() ? rpc.listMedia(...args) : Promise.resolve([]),
      },
    },
  },
}));

const item = {
  cid: 'cid-fixture',
  kind: 'text',
  type: 1,
  createTime: 1,
  collectTime: 1,
  authorName: '合成作者',
  authorUin: '10001',
  groupName: '',
  text: '本地收藏的命中正文',
  contentStatus: 'cached',
  fullContent: '本地收藏的完整正文',
  fullContentFormat: 'text',
  link: null,
  gallery: null,
  audio: null,
  video: null,
  file: null,
  location: null,
  richMedia: null,
};

function mount() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  return {
    host,
    root,
    close() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function captureLayout(host: HTMLElement, name = 'collection-search') {
  const output = process.env.WEQ_COLLECTION_LAYOUT_DIR;
  if (!output) return;
  mkdirSync(output, { recursive: true });
  const styles = [
    'collection-search.css',
    'search-scope.css',
    'workspace-tools.css',
    'workspace-surfaces.css',
    'page-chrome.css',
    'index.css',
  ]
    .map((name) => `<link rel="stylesheet" href="/@fs${resolve('src/renderer/src/styles', name)}">`)
    .join('\n');
  writeFileSync(
    resolve(output, `${name}.html`),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8">${styles}<style>html,body{margin:0;font-family:system-ui}*,*::before,*::after{box-sizing:border-box}.weq-search-dropdown{position:relative;inset:auto;width:100%;max-height:100dvh}body{padding:8px;background:var(--weq-bg-surface);color:var(--weq-fg-primary)}main{width:min(720px,100%);margin:auto}</style><body><main>${host.innerHTML}</main></body></html>`,
  );
}
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe('收藏全局搜索定位', () => {
  it.each([false, true])('标题栏布局不受全局样式后加载影响（全局后加载：%s）', (globalLast) => {
    const styles = ['index.css', 'collection-search.css'];
    if (globalLast) styles.reverse();
    const sheet = document.createElement('style');
    sheet.textContent = styles
      .map((name) => readFileSync(resolve('src/renderer/src/styles', name), 'utf8'))
      .join('\n');
    document.head.append(sheet);
    const f = mount();
    try {
      act(() =>
        f.root.render(
          createElement(CollectionDialog, { open: true, embedded: true, onClose: vi.fn() }),
        ),
      );
      const header = f.host.querySelector<HTMLElement>('.weq-collection-head')!;
      const search = f.host.querySelector<HTMLElement>('.weq-collection-search')!;
      expect(getComputedStyle(header).flexDirection).toBe('row');
      expect(getComputedStyle(search).maxWidth).toBe('none');
    } finally {
      f.close();
      sheet.remove();
    }
  });

  it('列表搜索与标题共用顶部栏，清空按钮可重置关键词', async () => {
    const f = mount();
    try {
      await act(async () =>
        f.root.render(
          createElement(
            'div',
            { className: 'weq-workspace-content' },
            createElement(CollectionDialog, { open: true, embedded: true, onClose: vi.fn() }),
          ),
        ),
      );
      const input = f.host.querySelector<HTMLInputElement>('[aria-label="搜索收藏"]')!;
      expect(input.parentElement?.parentElement).toBe(f.host.querySelector('.weq-collection-head'));
      captureLayout(f.host, 'collection-header');
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          '合成',
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(input.value).toBe('合成');
      act(() => f.host.querySelector<HTMLButtonElement>('[aria-label="清空搜索"]')!.click());
      expect(input.value).toBe('');
    } finally {
      f.close();
    }
  });

  it('收藏来源失败时仍显示助手命中，失败只出现在对应分组并可重试', () => {
    const f = mount();
    const retry = vi.fn();
    try {
      act(() =>
        f.root.render(
          createElement(SearchDropdown, {
            keyword: '合成',
            quick: null,
            quickLoading: false,
            slowLoading: false,
            slow: {
              collections: [],
              chatRecords: [],
              files: [],
              cloneMessages: [],
              assistantMessages: [
                {
                  category: 'assistantMessage',
                  kind: 'assistant',
                  ownerId: 'assistant',
                  sessionId: 's',
                  messageId: 'm',
                  title: 'WeQ 助手',
                  sessionTitle: '合成会话',
                  content: '保留的合成结果',
                  ts: 1,
                },
              ],
              failedCategories: ['collection'],
              indexStatus: 'disabled',
            },
            // 助手消息现在跟着「聊天记录」一起展示（来源=WeQ 助手），不再单独成类。
            categories: ['collection', 'chatRecord'],
            onCategoriesChange: vi.fn(),
            onSelect: vi.fn(),
            onMore: vi.fn(),
            onRetry: retry,
          }),
        ),
      );
      expect(f.host.querySelectorAll('.weq-search-failure')).toHaveLength(1);
      expect(f.host.textContent).toContain('保留的合成结果');
      captureLayout(f.host);
      act(() => f.host.querySelector<HTMLButtonElement>('[aria-label="重试收藏搜索"]')!.click());
      expect(retry).toHaveBeenCalledOnce();
    } finally {
      f.close();
    }
  });
  it('搜索结果带独立收藏类别与精确 CID，不伪装为聊天文件', () => {
    const f = mount();
    const select = vi.fn();
    const hit = {
      category: 'collection' as const,
      cid: item.cid,
      kind: 'text' as const,
      title: item.text,
      content: item.text,
      sourceName: item.authorName,
      collectTime: 1,
    };
    try {
      act(() =>
        f.root.render(
          createElement(SearchDropdown, {
            keyword: '命中',
            quick: null,
            quickLoading: false,
            slowLoading: false,
            slow: {
              collections: [hit],
              chatRecords: [],
              files: [],
              cloneMessages: [],
              assistantMessages: [],
              indexStatus: 'disabled',
            },
            categories: ['collection'],
            onCategoriesChange: vi.fn(),
            onSelect: select,
            onMore: vi.fn(),
          }),
        ),
      );
      expect(f.host.querySelector('.weq-search-section-name')?.textContent).toBe('收藏');
      captureLayout(f.host, 'collection-search-result');
      act(() => f.host.querySelector<HTMLButtonElement>('.weq-search-row')!.click());
      expect(select).toHaveBeenCalledWith(hit);
    } finally {
      f.close();
    }
  });

  it('未加载到列表的本地缓存项也能直接打开详情，已缓存正文不重新在线抓取', async () => {
    rpc.item.mockResolvedValue(item);
    rpc.detail.mockResolvedValue(null);
    const f = mount();
    try {
      await act(async () =>
        f.root.render(
          createElement(CollectionDialog, {
            open: true,
            embedded: true,
            onClose: vi.fn(),
            searchTarget: { cid: item.cid, revision: 1 },
          }),
        ),
      );
      expect(f.host.textContent).toContain('收藏详情');
      expect(f.host.textContent).toContain(item.fullContent);
      expect(rpc.item).toHaveBeenCalledWith({ cid: item.cid });
      expect(rpc.sync).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it('读取失败可重试，明确处理已消失的收藏，不停留在加载状态', async () => {
    rpc.item.mockRejectedValueOnce(new Error('合成失败')).mockResolvedValueOnce(null);
    const f = mount();
    try {
      await act(async () =>
        f.root.render(
          createElement(CollectionDialog, {
            open: true,
            embedded: true,
            onClose: vi.fn(),
            searchTarget: { cid: item.cid, revision: 2 },
          }),
        ),
      );
      expect(f.host.textContent).toContain('读取收藏失败');
      await act(async () =>
        f.host.querySelector<HTMLButtonElement>('[aria-label="重试定位收藏"]')!.click(),
      );
      expect(f.host.textContent).toContain('这条收藏已不在当前账号的本地缓存中');
      expect(f.host.textContent).not.toContain('正在定位收藏');
    } finally {
      f.close();
    }
  });

  it('切页恢复收藏详情，明确返回列表后旧搜索目标不会重新打开详情', async () => {
    rpc.item.mockResolvedValue(item);
    rpc.detail.mockResolvedValue(null);
    const f = mount();
    const dialog = createElement(CollectionDialog, {
      open: true,
      embedded: true,
      onClose: vi.fn(),
      searchTarget: { cid: item.cid, revision: 3 },
    });
    const render = (visible: boolean) =>
      act(async () =>
        f.root.render(
          createElement(PageSnapshots, { scope: 'collection-retention' }, visible ? dialog : null),
        ),
      );
    try {
      await render(true);
      expect(f.host.textContent).toContain(item.fullContent);
      await render(false);
      await render(true);
      expect(f.host.textContent).toContain(item.fullContent);
      act(() => f.host.querySelector<HTMLButtonElement>('[title="返回收藏"]')!.click());
      await render(false);
      await render(true);
      expect(f.host.textContent).not.toContain('收藏详情');
      expect(rpc.item).toHaveBeenCalledTimes(2);
    } finally {
      f.close();
    }
  });

  it('连续打开两条收藏时丢弃先前的晚到响应', async () => {
    let resolve!: (value: typeof item) => void;
    rpc.item
      .mockReturnValueOnce(
        new Promise<typeof item>((done) => {
          resolve = done;
        }),
      )
      .mockResolvedValueOnce({ ...item, cid: 'second', fullContent: '第二条正文' });
    rpc.detail.mockResolvedValue(null);
    const f = mount();
    const render = (cid: string, revision: number) =>
      act(() =>
        f.root.render(
          createElement(CollectionDialog, {
            open: true,
            embedded: true,
            onClose: vi.fn(),
            searchTarget: { cid, revision },
          }),
        ),
      );
    try {
      render(item.cid, 1);
      await act(async () => {
        render('second', 2);
      });
      await act(async () => {
        resolve(item);
      });
      expect(f.host.textContent).toContain('第二条正文');
      expect(f.host.textContent).not.toContain(item.fullContent);
    } finally {
      f.close();
    }
  });

  it('收藏详情复用卡片展示时不沿用列表卡片的文本截断样式', async () => {
    const richItem = {
      ...item,
      cid: 'cid-rich-multiline',
      kind: 'richMedia',
      type: 8,
      text: '',
      fullContent: '',
      fullContentFormat: 'binary',
      richMedia: {
        title: '',
        subTitle: '',
        brief: '首行内容\n\n\n\n\n\n\n尾部正文完整展示',
        originalUri: '',
        pics: [],
      },
    };
    rpc.item.mockResolvedValue(richItem);
    rpc.detail.mockResolvedValue(null);
    const css = readFileSync(resolve('src/renderer/src/styles/collection-dialog.css'), 'utf8');
    const sheet = document.createElement('style');
    sheet.textContent = css;
    document.head.append(sheet);
    const f = mount();
    try {
      await act(async () =>
        f.root.render(
          createElement(CollectionDialog, {
            open: true,
            embedded: true,
            onClose: vi.fn(),
            searchTarget: { cid: richItem.cid, revision: 10 },
          }),
        ),
      );
      const detailText = f.host.querySelector<HTMLElement>('.weq-col-detail .weq-col-text')!;
      expect(detailText.textContent).toContain('尾部正文完整展示');
      const detailStyle = getComputedStyle(detailText);
      expect(detailStyle.overflow).not.toBe('hidden');
      expect(detailStyle.userSelect).toBe('text');
      // 卡片多行截断必须限定在列表卡片（.weq-col-card）内，不能作用于详情页的共享类名。
      expect(css).toMatch(/\.weq-col-card\s+\.weq-col-text\s*\{[^}]*-webkit-line-clamp:\s*6/);
      expect(css).not.toMatch(/(?<!\.weq-col-card\s)\.weq-col-text\s*\{[^}]*-webkit-line-clamp/);

      const cardProbe = document.createElement('article');
      cardProbe.className = 'weq-col-card';
      cardProbe.innerHTML =
        '<p class="weq-col-text">列表卡片</p><span class="weq-col-link-brief">链接摘要</span><span class="weq-col-media-sub">转写文本</span>';
      document.body.append(cardProbe);
      try {
        expect(getComputedStyle(cardProbe.querySelector('.weq-col-text')!).overflow).toBe('hidden');
        expect(getComputedStyle(cardProbe.querySelector('.weq-col-link-brief')!).textOverflow).toBe(
          'ellipsis',
        );
        expect(getComputedStyle(cardProbe.querySelector('.weq-col-media-sub')!).overflow).toBe(
          'hidden',
        );
      } finally {
        cardProbe.remove();
      }
    } finally {
      f.close();
      sheet.remove();
    }
  });

  it('进入已缓存收藏详情不插入加载占位也不复查详情接口，并重置与恢复列表滚动位置', async () => {
    rpc.list.mockResolvedValue({ items: [item], hasMore: false });
    const f = mount();
    try {
      await act(async () =>
        f.root.render(
          createElement(CollectionDialog, { open: true, embedded: true, onClose: vi.fn() }),
        ),
      );
      const body = f.host.querySelector<HTMLElement>('.weq-collection-body')!;
      body.scrollTop = 260;

      await act(async () => {
        f.host.querySelector<HTMLButtonElement>('.weq-col-detail-open')!.click();
      });

      expect(f.host.textContent).toContain('收藏详情');
      expect(f.host.textContent).toContain(item.fullContent);
      expect(f.host.querySelector('.weq-col-detail .weq-collection-state')).toBeNull();
      expect(f.host.querySelector('button[title="下载附件"]')).toBeNull();
      expect(f.host.querySelector('.weq-col-attachments')).toBeNull();
      expect(rpc.detail).not.toHaveBeenCalled();
      expect(rpc.sync).not.toHaveBeenCalled();
      expect(body.scrollTop).toBe(0);

      await act(async () => {
        f.host.querySelector<HTMLButtonElement>('[title="返回收藏"]')!.click();
      });
      expect(f.host.textContent).not.toContain('收藏详情');
      expect(body.scrollTop).toBe(260);
    } finally {
      f.close();
    }
  });

  it('进入未缓存收藏详情首帧不闪现失败文案也不在正文上方顶出加载块，完成后原地更新正文', async () => {
    vi.useFakeTimers();
    const uncached = {
      ...item,
      cid: 'cid-uncached',
      text: '摘要预览文本',
      contentStatus: 'truncated' as const,
      fullContent: '',
      fullContentFormat: null,
    };
    let resolveSync!: (value: unknown) => void;
    rpc.list.mockResolvedValue({ items: [uncached], hasMore: false });
    rpc.detail.mockResolvedValue(null);
    rpc.sync.mockReturnValue(
      new Promise((done) => {
        resolveSync = done;
      }),
    );
    const f = mount();
    try {
      await act(async () =>
        f.root.render(
          createElement(CollectionDialog, { open: true, embedded: true, onClose: vi.fn() }),
        ),
      );
      await act(async () => {
        f.host.querySelector<HTMLButtonElement>('.weq-col-detail-open')!.click();
      });

      expect(f.host.querySelector('.weq-col-detail .weq-collection-state')).toBeNull();
      expect(f.host.textContent).toContain('摘要预览文本');
      expect(f.host.textContent).not.toContain('未能获取完整内容');
      expect(f.host.textContent).not.toContain('同步详情中');

      await act(async () => {
        vi.advanceTimersByTime(150);
      });
      expect(f.host.querySelector('.weq-collection-head .weq-collection-syncing')).not.toBeNull();
      expect(f.host.querySelector('.weq-col-detail .weq-collection-state')).toBeNull();

      await act(async () => {
        resolveSync([
          {
            cid: uncached.cid,
            contentStatus: 'cached',
            fullContent: '同步完成的完整正文',
            fullContentFormat: 'text',
          },
        ]);
      });
      expect(f.host.textContent).toContain('同步完成的完整正文');
      expect(f.host.querySelector('.weq-collection-head .weq-collection-syncing')).toBeNull();
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it('搜索定位命中已加载列表项时直接进入详情，不闪现定位条也不重复查单条接口', async () => {
    rpc.list.mockResolvedValue({ items: [item], hasMore: false });
    const f = mount();
    try {
      await act(async () =>
        f.root.render(
          createElement(CollectionDialog, { open: true, embedded: true, onClose: vi.fn() }),
        ),
      );
      await act(async () =>
        f.root.render(
          createElement(CollectionDialog, {
            open: true,
            embedded: true,
            onClose: vi.fn(),
            searchTarget: { cid: item.cid, revision: 20 },
          }),
        ),
      );
      expect(f.host.textContent).toContain('收藏详情');
      expect(f.host.textContent).toContain(item.fullContent);
      expect(f.host.querySelector('.weq-col-search-status')).toBeNull();
      expect(rpc.item).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it('已全缓存收藏不显示同步详情按钮，未缓存项同步完成后原地反馈不与按钮并排', async () => {
    vi.useFakeTimers();
    const uncached = {
      ...item,
      cid: 'cid-sync-1',
      contentStatus: 'summary' as const,
      fullContent: '',
      fullContentFormat: null,
    };
    rpc.list.mockResolvedValue({ items: [item, uncached], hasMore: false });
    rpc.sync.mockResolvedValue([
      {
        cid: uncached.cid,
        contentStatus: 'cached',
        fullContent: '补全后的详情正文',
        fullContentFormat: 'text',
      },
    ]);
    const f = mount();
    try {
      await act(async () =>
        f.root.render(
          createElement(CollectionDialog, { open: true, embedded: true, onClose: vi.fn() }),
        ),
      );
      const syncBtn = f.host.querySelector<HTMLButtonElement>('[aria-label="同步详情"]');
      expect(syncBtn).not.toBeNull();
      expect(syncBtn?.textContent).toContain('1');
      expect(f.host.textContent).not.toContain('详情已同步');

      await act(async () => {
        syncBtn!.click();
      });
      expect(f.host.querySelector('[aria-label="同步详情"]')).toBeNull();
      expect(f.host.textContent).toContain('详情已同步');

      await act(async () => {
        vi.advanceTimersByTime(3000);
      });
      expect(f.host.textContent).not.toContain('详情已同步');
      expect(f.host.querySelector('[aria-label="同步详情"]')).toBeNull();
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it('多选操作下沉至次栏，支持全选、反选与退出且不挤占顶栏', async () => {
    const second = { ...item, cid: 'cid-second', text: '第二条收藏' };
    rpc.list.mockResolvedValue({ items: [item, second], hasMore: false });
    const f = mount();
    try {
      await act(async () =>
        f.root.render(
          createElement(CollectionDialog, { open: true, embedded: true, onClose: vi.fn() }),
        ),
      );
      const head = f.host.querySelector<HTMLElement>('.weq-collection-head')!;
      act(() => f.host.querySelector<HTMLButtonElement>('[aria-label="多选收藏"]')!.click());

      expect(head.textContent).not.toContain('已选');
      const bar = f.host.querySelector<HTMLElement>('.weq-collection-filters.is-selecting')!;
      expect(bar).not.toBeNull();
      expect(bar.textContent).toContain('已选 0 条收藏');

      act(() => bar.querySelector<HTMLButtonElement>('[title="全选筛选结果"]')!.click());
      expect(bar.textContent).toContain('已选 2 条收藏');

      act(() => bar.querySelector<HTMLButtonElement>('[title="反选筛选结果"]')!.click());
      expect(bar.textContent).toContain('已选 0 条收藏');

      act(() => bar.querySelector<HTMLButtonElement>('[title="退出多选"]')!.click());
      expect(f.host.querySelector('.weq-collection-filters.is-selecting')).toBeNull();
    } finally {
      f.close();
    }
  });

  it('收藏详情内图片与视频封面保持原始比例并展示全部图片', async () => {
    const pics = Array.from({ length: 7 }, (_, i) => ({
      uri: `https://shp.qpic.cn/collector/detail-ratio-${i}/0`,
      width: i % 2 === 0 ? 540 : 1200,
      height: i % 2 === 0 ? 960 : 600,
    }));
    const galleryItem = {
      ...item,
      cid: 'cid-gallery-ratio',
      kind: 'gallery',
      type: 3,
      text: '',
      fullContent: '',
      fullContentFormat: 'binary',
      gallery: { pics },
    };
    const videoItem = {
      ...item,
      cid: 'cid-video-ratio',
      kind: 'video',
      type: 5,
      text: '',
      fullContent: '',
      fullContentFormat: 'binary',
      video: {
        title: '竖屏视频',
        duration: 18,
        cover: {
          uri: 'https://shp.qpic.cn/collector/detail-video-cover/0',
          width: 540,
          height: 960,
        },
        fileName: 'clip.mp4',
        fileSize: '10240',
      },
    };
    rpc.item.mockImplementation(async ({ cid }: { cid: string }) =>
      cid === videoItem.cid ? videoItem : galleryItem,
    );
    rpc.detail.mockResolvedValue(null);
    const css = readFileSync(resolve('src/renderer/src/styles/collection-dialog.css'), 'utf8');
    const f = mount();
    try {
      await act(async () =>
        f.root.render(
          createElement(CollectionDialog, {
            open: true,
            embedded: true,
            onClose: vi.fn(),
            searchTarget: { cid: galleryItem.cid, revision: 30 },
          }),
        ),
      );
      expect(f.host.querySelector('.weq-col-detail .weq-col-picgrid')).toBeNull();
      const detailImages = f.host.querySelectorAll<HTMLImageElement>(
        '.weq-col-detail .weq-col-detail-pics > .weq-col-detail-image img',
      );
      expect(detailImages).toHaveLength(7);
      expect(detailImages[0]?.getAttribute('width')).toBe('540');
      expect(detailImages[0]?.getAttribute('height')).toBe('960');
      expect(detailImages[1]?.getAttribute('width')).toBe('1200');
      expect(detailImages[1]?.getAttribute('height')).toBe('600');

      await act(async () =>
        f.root.render(
          createElement(CollectionDialog, {
            open: true,
            embedded: true,
            onClose: vi.fn(),
            searchTarget: { cid: videoItem.cid, revision: 31 },
          }),
        ),
      );
      const coverImg = f.host.querySelector<HTMLImageElement>(
        '.weq-col-detail .weq-col-video-cover img',
      );
      expect(coverImg?.getAttribute('width')).toBe('540');
      expect(coverImg?.getAttribute('height')).toBe('960');
      expect(css).toMatch(
        /\.weq-col-detail-image\s+img\s*\{[^}]*width:\s*auto;[^}]*height:\s*auto;/,
      );
      expect(css).toMatch(
        /\.weq-col-detail\s+\.weq-col-video-cover\s+img\s*\{[^}]*width:\s*auto;[^}]*height:\s*auto;/,
      );
    } finally {
      f.close();
    }
  });
});
