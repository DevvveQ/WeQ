import './support/development-features.stub';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollectionDisplayMediaItem } from '@weq/service';
import { CollectionAttachments } from '../src/renderer/src/components/CollectionAttachments';
import { mediaErrorText } from '../src/renderer/src/components/CollectionAttachments.shared';

const rpc = vi.hoisted(() => ({
  listMedia: vi.fn(),
  saveItem: vi.fn(),
  cancelMedia: vi.fn(),
  pickDir: vi.fn(),
  archiveMedia: vi.fn(),
  revealSaved: vi.fn(),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      listCollectionMedia: { query: rpc.listMedia },
      saveCollectionMediaItem: { mutate: rpc.saveItem },
      cancelCollectionMedia: { mutate: rpc.cancelMedia },
      pickCollectionMediaSaveDirectory: { mutate: rpc.pickDir },
      archiveCollectionMedia: { mutate: rpc.archiveMedia },
      revealSavedCollectionMedia: { mutate: rpc.revealSaved },
    },
  },
}));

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

const sampleImage: CollectionDisplayMediaItem = {
  id: 'a'.repeat(64),
  kind: 'image',
  name: '图片 1',
  bytes: 128 * 1024,
  previewUri: 'https://shp.qpic.cn/collector/demo/1',
  cached: false,
  available: true,
  needsOnlineQq: false,
  role: 'original',
  integrityWarning: false,
  integrityDetail: null,
};

const sampleFile: CollectionDisplayMediaItem = {
  id: 'b'.repeat(64),
  kind: 'file',
  name: '年度汇总.pdf',
  bytes: 2 * 1024 * 1024,
  previewUri: null,
  cached: false,
  available: true,
  needsOnlineQq: true,
  role: 'original',
  integrityWarning: false,
  integrityDetail: null,
};

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe('收藏附件交互（CollectionAttachments）', () => {
  it('无附件时不渲染附件区块', async () => {
    rpc.listMedia.mockResolvedValue([]);
    const f = mount();
    try {
      await act(async () => {
        f.root.render(
          createElement(CollectionAttachments, {
            cid: 'cid-text',
            contentRevision: 'cached:text:10',
            networkEnabled: true,
            detailPending: false,
            detailError: null,
          }),
        );
      });
      expect(f.host.querySelector('.weq-col-attachments')).toBeNull();
    } finally {
      f.close();
    }
  });

  it('单条保存成功后显示直达成品的「显示文件」，桌面保存框取消时安静复原且不报错', async () => {
    rpc.listMedia.mockResolvedValue([sampleImage]);
    rpc.saveItem
      .mockResolvedValueOnce({
        cancelled: true,
        downloadUrl: null,
        revealToken: null,
        name: '图片 1.jpg',
        bytes: 0,
        role: 'unverified',
        integrityWarning: false,
        integrityDetail: null,
      })
      .mockResolvedValueOnce({
        cancelled: false,
        downloadUrl: null,
        revealToken: 'reveal-file-1',
        name: '图片 1.png',
        bytes: 128 * 1024,
        role: 'original',
        integrityWarning: false,
        integrityDetail: null,
      });
    rpc.revealSaved.mockResolvedValue({ ok: true });

    const f = mount();
    try {
      await act(async () => {
        f.root.render(
          createElement(CollectionAttachments, {
            cid: 'cid-img',
            contentRevision: 'cached:html:10',
            networkEnabled: true,
            detailPending: false,
            detailError: null,
          }),
        );
      });

      const saveBtn = f.host.querySelector<HTMLButtonElement>('button[aria-label="保存 图片 1"]')!;
      expect(saveBtn).not.toBeNull();
      expect(f.host.textContent).toContain('128 KB');
      // 仅 1 个附件时不渲染多余的「全部保存」按钮
      expect(f.host.textContent).not.toContain('全部保存');

      // 第一次在系统保存框点取消：安静回退，不出现错误提示
      await act(async () => {
        saveBtn.click();
      });
      expect(f.host.querySelector('.weq-col-attachment-row-error')).toBeNull();
      expect(f.host.textContent).not.toContain('已保存');

      // 第二次保存成功：显示「已保存」和「显示文件」
      await act(async () => {
        f.host.querySelector<HTMLButtonElement>('button[aria-label="保存 图片 1"]')!.click();
      });
      expect(f.host.textContent).toContain('已保存');
      const revealBtn = Array.from(f.host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('显示文件'),
      );
      expect(revealBtn).toBeDefined();
      await act(async () => {
        revealBtn!.click();
      });
      expect(rpc.revealSaved).toHaveBeenCalledWith({ token: 'reveal-file-1' });
    } finally {
      f.close();
    }
  });

  it('离线模式下禁用需本机 QQ 在线的未缓存文件，已缓存附件不受影响', async () => {
    const cachedFile: CollectionDisplayMediaItem = {
      ...sampleFile,
      id: 'c'.repeat(64),
      name: '已缓存.pdf',
      cached: true,
      needsOnlineQq: false,
    };
    rpc.listMedia.mockResolvedValue([sampleFile, cachedFile]);
    const f = mount();
    try {
      await act(async () => {
        f.root.render(
          createElement(CollectionAttachments, {
            cid: 'cid-offline',
            contentRevision: 'cached:html:10',
            networkEnabled: false,
            detailPending: false,
            detailError: null,
          }),
        );
      });

      const blockedBtn = f.host.querySelector<HTMLButtonElement>(
        'button[aria-label="保存 年度汇总.pdf"]',
      )!;
      const cachedBtn = f.host.querySelector<HTMLButtonElement>(
        'button[aria-label="保存 已缓存.pdf"]',
      )!;
      expect(blockedBtn.disabled).toBe(true);
      expect(cachedBtn.disabled).toBe(false);
      expect(f.host.textContent).toContain('需本机 QQ 在线');
      expect(f.host.textContent).toContain('本地已缓存');
    } finally {
      f.close();
    }
  });

  it('批量保存展示逐项进度，中途停止后保留前序已保存项与打开文件夹入口', async () => {
    rpc.listMedia.mockResolvedValue([sampleImage, sampleFile]);
    rpc.pickDir.mockResolvedValue({ dirToken: 'dir-1', revealToken: 'reveal-dir-1' });
    let resolveSecond!: (value: unknown) => void;
    let rejectSecond!: (reason?: unknown) => void;
    rpc.saveItem
      .mockResolvedValueOnce({
        cancelled: false,
        downloadUrl: null,
        revealToken: 'reveal-file-a',
        name: '图片 1.png',
        bytes: 128 * 1024,
        role: 'original',
        integrityWarning: false,
        integrityDetail: null,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            resolveSecond = resolve;
            rejectSecond = reject;
          }),
      );
    rpc.cancelMedia.mockResolvedValue({ cancelled: true });

    const f = mount();
    try {
      await act(async () => {
        f.root.render(
          createElement(CollectionAttachments, {
            cid: 'cid-batch',
            contentRevision: 'cached:html:20',
            networkEnabled: true,
            detailPending: false,
            detailError: null,
          }),
        );
      });

      const batchBtn = Array.from(f.host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('全部保存'),
      )!;
      expect(batchBtn).toBeDefined();

      // 启动批量保存（第一条立即完成，第二条挂起）
      await act(async () => {
        batchBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(f.host.textContent).toContain('1/2');
      const stopBtn = Array.from(f.host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('停止'),
      )!;
      expect(stopBtn).toBeDefined();

      // 点停止：立即进入禁用防连点并触发 cancelCollectionMedia
      await act(async () => {
        stopBtn.click();
      });
      expect(stopBtn.disabled).toBe(true);
      expect(rpc.cancelMedia).toHaveBeenCalledTimes(1);

      // 第二条因中止退出：不出现「同步已取消」或报错，且保留第一条已保存与打开保存文件夹入口
      await act(async () => {
        rejectSecond(new DOMException('收藏附件下载已取消。', 'AbortError'));
      });
      expect(f.host.textContent).not.toContain('同步已取消');
      expect(f.host.querySelector('.weq-col-attachment-row-error')).toBeNull();
      expect(f.host.textContent).toContain('显示文件');
      expect(f.host.textContent).toContain('打开保存文件夹');
      expect(resolveSecond).toBeTypeOf('function');
    } finally {
      f.close();
    }
  });

  it('错误文案与详情同步彻底解耦，失败行支持独立重试', async () => {
    expect(mediaErrorText(new Error('收藏附件下载已取消。'))).toBe('已取消下载');
    expect(mediaErrorText(new Error('完全离线模式'))).not.toContain('同步详情');
    expect(mediaErrorText(new Error('QQ 未在线'))).not.toContain('同步详情');

    rpc.listMedia.mockResolvedValue([sampleImage]);
    rpc.saveItem
      .mockRejectedValueOnce(new Error('附件下载失败（HTTP 404）。'))
      .mockResolvedValueOnce({
        cancelled: false,
        downloadUrl: null,
        revealToken: 'reveal-retry',
        name: '图片 1.png',
        bytes: 128 * 1024,
        role: 'original',
        integrityWarning: false,
        integrityDetail: null,
      });

    const f = mount();
    try {
      await act(async () => {
        f.root.render(
          createElement(CollectionAttachments, {
            cid: 'cid-retry',
            contentRevision: 'cached:html:30',
            networkEnabled: true,
            detailPending: false,
            detailError: null,
          }),
        );
      });

      await act(async () => {
        f.host.querySelector<HTMLButtonElement>('button[aria-label="保存 图片 1"]')!.click();
      });
      expect(f.host.querySelector('.weq-col-attachment-row-error')?.textContent).toContain(
        'HTTP 404',
      );

      // 点击行内重试：先清旧错误，成功后转为已保存
      await act(async () => {
        f.host.querySelector<HTMLButtonElement>('button[aria-label="重试保存 图片 1"]')!.click();
      });
      expect(f.host.querySelector('.weq-col-attachment-row-error')).toBeNull();
      expect(f.host.textContent).toContain('已保存');
    } finally {
      f.close();
    }
  });

  it('选目录弹窗期间锁住重入，卸载后弹窗才返回时不启动幽灵批量下载', async () => {
    rpc.listMedia.mockResolvedValue([sampleImage, sampleFile]);
    let resolvePick!: (value: unknown) => void;
    rpc.pickDir.mockReturnValue(
      new Promise((resolve) => {
        resolvePick = resolve;
      }),
    );

    const f = mount();
    try {
      await act(async () => {
        f.root.render(
          createElement(CollectionAttachments, {
            cid: 'cid-pick-lock',
            contentRevision: 'cached:html:40',
            networkEnabled: true,
            detailPending: false,
            detailError: null,
          }),
        );
      });

      const batchBtn = Array.from(f.host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('全部保存'),
      )!;
      await act(async () => {
        batchBtn.click();
      });

      expect(batchBtn.disabled).toBe(true);
      expect(
        f.host.querySelector<HTMLButtonElement>('button[aria-label="保存 图片 1"]')!.disabled,
      ).toBe(true);

      // 弹窗未返回前卸载组件，随后弹窗返回：不应触发任何 saveCollectionMediaItem
      f.close();
      await act(async () => {
        resolvePick({ dirToken: 'dir-late', revealToken: 'reveal-late' });
        await Promise.resolve();
      });
      expect(rpc.saveItem).not.toHaveBeenCalled();
    } finally {
      if (f.host.isConnected) f.close();
    }
  });

  it('宿主机只读档位返回 onlineQqBlocked 时即使前端联网也禁用下载，且按 aliasIds 保留行态', async () => {
    const blockedByHost: CollectionDisplayMediaItem = {
      ...sampleFile,
      onlineQqBlocked: true,
    };
    const summaryPic: CollectionDisplayMediaItem = {
      ...sampleImage,
      id: 'd'.repeat(64),
    };
    const detailPic: CollectionDisplayMediaItem = {
      ...sampleImage,
      id: 'e'.repeat(64),
      aliasIds: ['d'.repeat(64)],
    };
    rpc.listMedia
      .mockResolvedValueOnce([summaryPic, blockedByHost])
      .mockResolvedValueOnce([detailPic, blockedByHost]);
    rpc.saveItem.mockResolvedValueOnce({
      cancelled: false,
      downloadUrl: null,
      revealToken: 'reveal-migrated',
      name: '图片 1.png',
      bytes: 128 * 1024,
      role: 'original',
      integrityWarning: false,
      integrityDetail: null,
    });

    const f = mount();
    try {
      await act(async () => {
        f.root.render(
          createElement(CollectionAttachments, {
            cid: 'cid-host-block',
            contentRevision: 'summary:0',
            networkEnabled: true,
            detailPending: false,
            detailError: null,
          }),
        );
      });

      expect(
        f.host.querySelector<HTMLButtonElement>('button[aria-label="保存 年度汇总.pdf"]')!.disabled,
      ).toBe(true);

      await act(async () => {
        f.host.querySelector<HTMLButtonElement>('button[aria-label="保存 图片 1"]')!.click();
      });
      expect(f.host.textContent).toContain('显示文件');

      // 详情补齐触发刷新、图片主 ID 从 d 切到 e，按 aliasIds 迁移保留「已保存」与「显示文件」
      await act(async () => {
        f.root.render(
          createElement(CollectionAttachments, {
            cid: 'cid-host-block',
            contentRevision: 'cached:100',
            networkEnabled: true,
            detailPending: false,
            detailError: null,
          }),
        );
      });
      expect(f.host.textContent).toContain('已保存');
      expect(f.host.textContent).toContain('显示文件');
    } finally {
      f.close();
    }
  });
});
