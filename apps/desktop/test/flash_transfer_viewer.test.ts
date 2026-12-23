import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { FlashTransferViewer } from '../src/renderer/src/components/FlashTransferViewer';
import { useWorkspaceMenu } from '../src/renderer/src/state/workspaceMenu';

const fixture = vi.hoisted(() => ({
  direct: vi.fn(async (resolve: () => Promise<unknown>, _signal: AbortSignal) =>
    Boolean(await resolve()),
  ),
  cached: vi.fn(async () => {}),
  prepare: vi.fn(async (_input: unknown): Promise<unknown> => null),
  start: vi.fn(
    async (
      _input: unknown,
    ): Promise<{ started: number; errors: string[]; cancelled: boolean; taskId?: string }> => ({
      started: 2,
      errors: [],
      cancelled: false,
      taskId: 'batch-a',
    }),
  ),
  list: vi.fn(async (_input: unknown) => [] as unknown[]),
  directory: vi.fn(async (_input: unknown) => ({
    files: ['a.txt', 'b.txt'].map((name) => ({
      name,
      fileId: name,
      physicalId: name,
      status: 2,
      fileSize: 100,
      isDir: false,
    })),
  })),
  background: vi.fn(async (_input: unknown) => true),
  pause: vi.fn(async (_input: unknown) => true),
  shareLink: vi.fn(
    async (_input: unknown): Promise<{ ok: true; shareUrl: string }> => ({
      ok: true,
      shareUrl: 'https://qfile.qq.com/q/fixture',
    }),
  ),
  changeRecords: vi.fn(async (_input: unknown) => [] as unknown[]),
  toast: vi.fn(),
}));
vi.mock('../src/renderer/src/lib/taskDownload', () => ({ downloadTaskFile: fixture.cached }));
vi.mock('../src/renderer/src/lib/remoteDirect', () => ({ tryRemoteDirect: fixture.direct }));
vi.mock('../src/renderer/src/components/Dialog', async () => {
  const { createElement } = await import('react');
  return {
    Modal: ({
      children,
      presentation,
      title,
    }: {
      children: ReactNode;
      presentation?: string;
      title?: string;
    }) =>
      createElement(
        'div',
        { 'data-modal-title': title, 'data-modal-presentation': presentation },
        children,
      ),
  };
});
vi.mock('../src/renderer/src/components/Toast', () => ({
  useToastApi: () => ({ push: fixture.toast }),
  useToast: () => fixture.toast,
}));
vi.mock('../src/renderer/src/components/Toast.shared', () => ({
  useToastApi: () => ({ push: fixture.toast }),
  useToast: () => fixture.toast,
}));
vi.mock('../src/renderer/src/lib/resourceUrl', () => ({
  fileIconUrl: (name: string) => name,
  mediaUrl: (kind: string, params: Record<string, string>) =>
    `/${kind}?${new URLSearchParams(params).toString()}`,
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      getAccountConfig: { query: async () => ({ uin: '10001', configId: 'source' }) },
      flashViewDownloads: { query: fixture.list },
      flashBackgroundDownload: { mutate: fixture.background },
      flashPauseDownloadTask: { mutate: fixture.pause },
      flashListFiles: { query: fixture.directory },
      flashPrepareDownload: { mutate: fixture.prepare },
      flashStartDownloads: { mutate: fixture.start },
      getFlashShareLink: { mutate: fixture.shareLink },
      flashChangeRecords: { query: fixture.changeRecords },
    },
  },
}));

afterEach(() => {
  vi.clearAllMocks();
  fixture.list.mockResolvedValue([]);
  vi.unstubAllGlobals();
});

it('取消保存目录后保留勾选，不关闭浏览弹窗或打开任务面板', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fixture.start.mockResolvedValueOnce({ started: 0, errors: [], cancelled: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const onClose = vi.fn();
  const before = useWorkspaceMenu.getState().taskOpenRequest;
  try {
    await act(async () =>
      root.render(h(FlashTransferViewer, { filesetId: 'fixture', title: '合成资料', onClose })),
    );
    act(() => host.querySelector<HTMLInputElement>('.weq-ft-select-all input')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('.weq-ft-btn-primary')!.click());
    expect(fixture.direct).not.toHaveBeenCalled();
    expect(host.textContent).toContain('已选 2 项');
    expect(onClose).not.toHaveBeenCalled();
    expect(useWorkspaceMenu.getState().taskOpenRequest).toBe(before);
  } finally {
    act(() => root.unmount());
  }
});

it('多选只提交一批，页内可交给后台，关闭时只暂停剩余前台批次', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const onClose = vi.fn();
  const before = useWorkspaceMenu.getState().taskOpenRequest;
  try {
    await act(async () =>
      root.render(h(FlashTransferViewer, { filesetId: 'fixture', title: '合成资料', onClose })),
    );
    act(() => host.querySelector<HTMLInputElement>('.weq-ft-select-all input')!.click());
    expect(host.textContent).toContain('已选 2 项');
    fixture.list.mockResolvedValue([
      {
        id: 'batch-a',
        foreground: true,
        status: 'downloading',
        fileSize: 200,
        downloadedBytes: 60,
        files: [{ id: 'a', relativePath: 'a.txt', status: 'downloading' }],
      },
      {
        id: 'batch-b',
        foreground: true,
        status: 'downloading',
        fileSize: 200,
        downloadedBytes: 80,
        files: [{ id: 'b', relativePath: 'b.txt', status: 'downloading' }],
      },
    ]);
    await act(async () => host.querySelector<HTMLButtonElement>('.weq-ft-btn-primary')!.click());
    expect(fixture.start).toHaveBeenCalledOnce();
    expect(fixture.start.mock.calls[0]).toEqual([
      expect.objectContaining({
        viewFilesetId: 'fixture',
        selections: expect.arrayContaining([
          expect.objectContaining({ name: 'a.txt' }),
          expect.objectContaining({ name: 'b.txt' }),
        ]),
      }),
    ]);
    expect(useWorkspaceMenu.getState().taskOpenRequest).toBe(before);
    expect(onClose).not.toHaveBeenCalled();
    expect(host.querySelectorAll('[aria-label="本批次下载进度"]')).toHaveLength(2);
    fixture.start.mockResolvedValueOnce({
      started: 2,
      errors: [],
      cancelled: false,
      taskId: 'batch-b',
    });
    act(() => host.querySelector<HTMLInputElement>('.weq-ft-select-all input')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('.weq-ft-btn-primary')!.click());
    const first = host.querySelector('[aria-label="下载 a.txt"]')!;
    const backgroundButton = [...first.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('后台进行'),
    )!;
    await act(async () => backgroundButton.click());
    expect(fixture.background).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'batch-a' }));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
    expect(onClose).toHaveBeenCalledOnce();
    expect(fixture.pause.mock.calls).toEqual([
      [expect.objectContaining({ taskId: 'batch-b', foregroundOnly: true })],
    ]);
  } finally {
    act(() => root.unmount());
  }
});

it('无可下载文件时不跳转，也不提示创建成功', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fixture.start.mockResolvedValueOnce({ started: 0, errors: [], cancelled: false });
  const host = document.createElement('div');
  const root = createRoot(host);
  const onClose = vi.fn();
  const before = useWorkspaceMenu.getState().taskOpenRequest;
  try {
    await act(async () =>
      root.render(h(FlashTransferViewer, { filesetId: 'fixture', title: '合成资料', onClose })),
    );
    act(() => host.querySelector<HTMLInputElement>('.weq-ft-select-all input')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('.weq-ft-btn-primary')!.click());
    expect(useWorkspaceMenu.getState().taskOpenRequest).toBe(before);
    expect(onClose).not.toHaveBeenCalled();
    expect(fixture.toast).toHaveBeenCalledWith({ tone: 'warning', message: '没有可下载的文件' });
  } finally {
    act(() => root.unmount());
  }
});

it('过滤已删除的历史条目，不计入列表和全选', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fixture.directory.mockResolvedValueOnce({
    files: [
      {
        name: '保留.txt',
        fileId: 'keep',
        physicalId: 'physical-keep',
        status: 2,
        fileSize: 100,
        isDir: false,
      },
      {
        name: '未知文件',
        fileId: 'deleted-1',
        physicalId: '',
        status: 4,
        fileSize: 2433,
        isDir: false,
      },
      {
        name: '未知文件',
        fileId: 'deleted-2',
        physicalId: '',
        status: 4,
        fileSize: 5119,
        isDir: false,
      },
    ],
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(FlashTransferViewer, { filesetId: 'fixture', title: '合成资料', onClose: vi.fn() }),
      ),
    );
    expect(host.querySelectorAll('.weq-ft-card')).toHaveLength(1);
    expect(host.textContent).toContain('保留.txt');
    expect(host.textContent).not.toContain('未知文件');
    expect(host.textContent).toContain('1 项');
    act(() => host.querySelector<HTMLInputElement>('.weq-ft-select-all input')!.click());
    expect(host.textContent).toContain('已选 1 项');
  } finally {
    act(() => root.unmount());
  }
});

it('按上传批次显示上传时间和上传者', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const timestamp = Date.now();
  fixture.directory.mockResolvedValueOnce({
    files: [
      {
        name: 'libapng.so',
        fileId: 'apng',
        physicalId: 'p-apng',
        status: 2,
        fileSize: 91672,
        isDir: false,
        uploaderId: 'uploader-1',
        uploadBatchId: 'batch-1',
        createTimestamp: timestamp,
      },
      {
        name: 'libaudiohelper.so',
        fileId: 'audio',
        physicalId: 'p-audio',
        status: 2,
        fileSize: 17816,
        isDir: false,
        uploaderId: 'uploader-1',
        uploadBatchId: 'batch-1',
        createTimestamp: timestamp,
      },
      {
        name: '516.png',
        fileId: 'png',
        physicalId: 'p-png',
        status: 2,
        fileSize: 135975,
        isDir: false,
        uploaderId: 'uploader-2',
        uploadBatchId: 'batch-2',
        createTimestamp: timestamp,
      },
    ],
    uploaders: [
      {
        id: 'uploader-1',
        nickname: 'H3CoF6',
        avatarUrl: 'https://thirdqq.qlogo.cn/g?b=sdk&s=100&nk=10001',
      },
      { id: 'uploader-2', nickname: 'eSTKim', avatarUrl: '' },
    ],
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(FlashTransferViewer, { filesetId: 'fixture', title: '合成资料', onClose: vi.fn() }),
      ),
    );
    const groups = host.querySelectorAll('.weq-ft-batch-group');
    expect(groups).toHaveLength(2);
    expect(groups[0].querySelectorAll('.weq-ft-card')).toHaveLength(2);
    expect(groups[1].querySelectorAll('.weq-ft-card')).toHaveLength(1);
    expect(groups[0].textContent).toContain('H3CoF6 添加');
    expect(groups[1].textContent).toContain('eSTKim 添加');
    expect(groups[0].textContent).toMatch(/今天 \d{2}:\d{2}/);
    expect(groups[1].textContent).toMatch(/今天 \d{2}:\d{2}/);
    const avatar = groups[0].querySelector('.weq-ft-batch-avatar');
    expect(avatar?.getAttribute('title')).toBe('H3CoF6');
    expect(avatar?.querySelector('img')).not.toBeNull();
    expect(groups[1].querySelector('.weq-ft-batch-avatar')?.textContent).toBe('e');
  } finally {
    act(() => root.unmount());
  }
});

it('分享按钮复制分享链接并提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  fixture.shareLink.mockResolvedValueOnce({
    ok: true,
    shareUrl: 'https://qfile.qq.com/q/share-fixture',
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(FlashTransferViewer, { filesetId: 'fixture', title: '合成资料', onClose: vi.fn() }),
      ),
    );
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="复制分享链接"]')!.click(),
    );
    expect(writeText).toHaveBeenCalledWith('https://qfile.qq.com/q/share-fixture');
    expect(fixture.toast).toHaveBeenCalledWith({
      tone: 'success',
      message: '已复制分享链接',
      detail: 'https://qfile.qq.com/q/share-fixture',
    });
  } finally {
    act(() => root.unmount());
  }
});

it('变更记录按钮紧邻分享按钮，打开后显示操作者头像与时间', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const timestamp = Math.floor(Date.now() / 1000);
  fixture.changeRecords.mockResolvedValueOnce([
    {
      actor: {
        nickname: 'H3CoF6',
        avatarUrl: 'https://thirdqq.qlogo.cn/g?b=sdk&s=100&nk=10001',
      },
      description: '添加文件：1 项 · 共 4.01 MB',
      action: 2,
      timestamp,
      batchId: '1798025884307',
    },
    {
      actor: { nickname: 'eSTKim', avatarUrl: '' },
      description: '删除文件：1 项 · 共 336.83 KB',
      action: 3,
      timestamp,
      batchId: '',
    },
  ]);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(FlashTransferViewer, { filesetId: 'fixture', title: '合成资料', onClose: vi.fn() }),
      ),
    );
    const historyButton = host.querySelector<HTMLButtonElement>('[aria-label="变更记录"]');
    expect(historyButton).not.toBeNull();
    const actions = [...host.querySelectorAll('.weq-ft-actions button')];
    const historyIndex = actions.indexOf(historyButton!);
    const shareIndex = actions.findIndex(
      (button) => button.getAttribute('aria-label') === '复制分享链接',
    );
    expect(historyIndex).toBeGreaterThanOrEqual(0);
    expect(shareIndex).toBe(historyIndex + 1);

    await act(async () => historyButton!.click());
    expect(fixture.changeRecords).toHaveBeenCalledWith({ filesetId: 'fixture' });
    const viewerModal = host.querySelector('[data-modal-title="闪传文件"]');
    const historyModal = host.querySelector('[data-modal-title="变更记录"]');
    expect(viewerModal).not.toBeNull();
    expect(historyModal?.getAttribute('data-modal-presentation')).toBe('floating');
    expect(viewerModal!.contains(historyModal!)).toBe(false);
    expect(host.querySelector('.weq-ft')!.contains(historyModal!)).toBe(false);
    const items = host.querySelectorAll('.weq-ft-change-item');
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain('添加文件：1 项 · 共 4.01 MB');
    expect(items[0].textContent).toContain('H3CoF6');
    expect(items[0].textContent).toMatch(/今天 \d{2}:\d{2}/);
    expect(items[0].querySelector('.weq-ft-change-avatar')?.getAttribute('title')).toBe('H3CoF6');
    expect(items[0].querySelector('.weq-ft-change-avatar img')).not.toBeNull();
    expect(items[1].textContent).toContain('eSTKim');
    expect(items[1].querySelector('.weq-ft-change-avatar')?.textContent).toBe('e');
    expect(historyButton!.getAttribute('aria-expanded')).toBe('true');

    await act(async () =>
      historyModal!.querySelector<HTMLButtonElement>('[aria-label="关闭变更记录"]')!.click(),
    );
    expect(host.querySelector('[data-modal-title="变更记录"]')).toBeNull();
    expect(historyButton!.getAttribute('aria-expanded')).toBe('false');
  } finally {
    act(() => root.unmount());
  }
});

it('返回已读目录立即显示缓存，刷新失败保留旧文件', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const directory = { name: '下级目录', fileId: 'child', status: 2, fileSize: 0, isDir: true };
  fixture.directory.mockResolvedValueOnce({ files: [directory] });
  fixture.directory.mockResolvedValueOnce({
    files: [{ ...directory, name: '子目录文件.txt', fileId: 'child-file', isDir: false }],
  });
  let failRefresh!: (error: Error) => void;
  fixture.directory.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        failRefresh = reject;
      }),
  );
  try {
    await act(async () =>
      root.render(
        h(FlashTransferViewer, {
          filesetId: 'fixture',
          title: '合成资料',
          onClose() {},
        }),
      ),
    );
    await act(async () => host.querySelector<HTMLElement>('.weq-ft-card')!.click());
    expect(host.textContent).toContain('子目录文件.txt');

    await act(async () => host.querySelector<HTMLElement>('.weq-ft-crumb-link')!.click());
    expect(host.textContent).toContain('下级目录');
    expect(host.textContent).not.toContain('子目录文件.txt');
    expect(host.querySelector('[aria-label="正在读取文件"]')).toBeNull();

    await act(async () => failRefresh(new Error('目录读取失败')));
    expect(host.textContent).toContain('目录读取失败');
    expect(host.textContent).toContain('下级目录');
  } finally {
    await act(async () => root.unmount());
  }
});

it.each(['direct', 'fallback', 'cancel', 'cached'])('单选闪传按手机结果处理 %s', async (mode) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(FlashTransferViewer, { filesetId: 'fixture', title: '合成资料', onClose: vi.fn() }),
      ),
    );
    if (mode === 'cached')
      fixture.prepare.mockResolvedValueOnce({ kind: 'cached', url: '/_download/sample' });
    if (mode === 'direct')
      fixture.prepare.mockResolvedValueOnce({
        kind: 'flash',
        url: 'https://fixture.invalid',
        name: 'a.txt',
      });
    if (mode === 'cancel') {
      fixture.direct.mockImplementationOnce(
        async (_, signal) =>
          new Promise((resolve) => signal.addEventListener('abort', () => resolve(false))),
      );
    }
    act(() => host.querySelector<HTMLInputElement>('[aria-label="选择 a.txt"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('.weq-ft-btn-primary')!.click());
    if (mode === 'cancel') {
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click());
      expect(fixture.direct.mock.calls[0]![1].aborted).toBe(true);
    } else {
      expect(fixture.prepare.mock.calls[0]![0]).toMatchObject({
        expectedAccountUin: '10001',
        expectedAccountConfigId: 'source',
        selection: { physicalId: 'a.txt', filesetId: 'fixture' },
      });
    }
    expect(fixture.cached).toHaveBeenCalledTimes(mode === 'cached' ? 1 : 0);
    expect(fixture.start).toHaveBeenCalledTimes(mode === 'fallback' ? 1 : 0);
  } finally {
    act(() => root.unmount());
  }
});

it('逐级展开嵌套文件夹与压缩包内部目录并选择文件', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const dir = (name: string, fileId: string, cliFileId = fileId) => ({
    name,
    fileId,
    cliFileId,
    physicalId: '',
    status: 2,
    fileSize: 6976,
    isDir: true,
    filesetId: 'fixture',
  });
  const file = (name: string, fileId: string, physicalId: string, cliFileId = fileId) => ({
    name,
    fileId,
    cliFileId,
    physicalId,
    status: 2,
    fileSize: 138546,
    isDir: false,
    filesetId: 'fixture',
  });
  fixture.directory
    .mockResolvedValueOnce({ files: [dir('test2', 'dir-test2')] })
    .mockResolvedValueOnce({ files: [dir('test3', 'dir-test3')] })
    .mockResolvedValueOnce({
      files: [file('516.zip', 'zip-srv', 'zip-physical', 'zip-cli')],
    })
    .mockResolvedValueOnce({ files: [dir('516', 'zipped_node_516')] })
    .mockResolvedValueOnce({ files: [dir('apng', 'zipped_node_apng')] })
    .mockResolvedValueOnce({
      files: [file('516.png', 'zipped_node_leaf', 'png-physical')],
    });
  fixture.start.mockResolvedValueOnce({
    started: 1,
    errors: [],
    cancelled: false,
    taskId: 'batch-zip',
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(FlashTransferViewer, { filesetId: 'fixture', title: 'test1', onClose: vi.fn() }),
      ),
    );
    await act(async () => host.querySelector<HTMLElement>('.weq-ft-card')!.click());
    expect(fixture.directory).toHaveBeenLastCalledWith({
      filesetId: 'fixture',
      parentId: 'dir-test2',
      zipFileId: '',
    });
    expect(host.textContent).toContain('test3');

    await act(async () => host.querySelector<HTMLElement>('.weq-ft-card')!.click());
    expect(fixture.directory).toHaveBeenLastCalledWith({
      filesetId: 'fixture',
      parentId: 'dir-test3',
      zipFileId: '',
    });
    expect(host.textContent).toContain('516.zip');

    // 进入压缩包时用 cli_fileid 作为 GetCompressedFileFolder 的上下文。
    await act(async () => host.querySelector<HTMLElement>('.weq-ft-card')!.click());
    expect(fixture.directory).toHaveBeenLastCalledWith({
      filesetId: 'fixture',
      parentId: '',
      zipFileId: 'zip-cli',
    });
    expect(host.textContent).toContain('516');
    expect(host.textContent).toContain('正在浏览压缩包内容');

    await act(async () => host.querySelector<HTMLElement>('.weq-ft-card')!.click());
    expect(fixture.directory).toHaveBeenLastCalledWith({
      filesetId: 'fixture',
      parentId: 'zipped_node_516',
      zipFileId: 'zip-cli',
    });
    expect(host.textContent).toContain('apng');

    await act(async () => host.querySelector<HTMLElement>('.weq-ft-card')!.click());
    expect(fixture.directory).toHaveBeenLastCalledWith({
      filesetId: 'fixture',
      parentId: 'zipped_node_apng',
      zipFileId: 'zip-cli',
    });
    expect(host.textContent).toContain('516.png');
    expect(host.textContent).toContain('135 KB');

    act(() => host.querySelector<HTMLInputElement>('[aria-label="选择 516.png"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('.weq-ft-btn-primary')!.click());
    expect(fixture.start).toHaveBeenCalledWith(
      expect.objectContaining({
        selections: [
          expect.objectContaining({
            name: '516.png',
            fileId: 'zipped_node_leaf',
            physicalId: 'png-physical',
            isDir: false,
            isZipContent: true,
            zipFileId: 'zip-cli',
            path: 'test2/test3/516.zip/516/apng/516.png',
          }),
        ],
      }),
    );
  } finally {
    act(() => root.unmount());
  }
});
