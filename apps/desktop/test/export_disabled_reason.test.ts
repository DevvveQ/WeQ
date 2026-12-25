import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExportLightbox } from '../src/renderer/src/views/export/ExportLightbox';
import { PhoneBackupManager } from '../src/renderer/src/components/PhoneBackupManager';
import { DEFAULT_OPTIONS } from '../src/renderer/src/views/export/types';

const state = vi.hoisted(() => ({
  saveBinding: { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' } as {
    expectedAccountUin: string;
    expectedAccountConfigId: string;
  } | null,
  savePicking: false,
  records: [
    {
      id: 'bk-1',
      dirPath: '/synthetic/backup/ABCDEF0123456789ABCDEF0123456789',
      dirName: 'ABCDEF0123456789ABCDEF0123456789',
      backupTime: 1700000000000,
      addedAt: 1700000010000,
      sizeBytes: 1024,
      conversationCount: 2,
      totalMessages: 20,
      databaseCount: 1,
      cachePresent: true,
    },
  ],
}));

vi.mock('../src/renderer/src/trpc/client', () => {
  const noopQuery = () => ({
    data: undefined,
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
  });
  return {
    trpc: {
      useUtils: () => ({
        phoneBackup: { overview: { invalidate: vi.fn() } },
      }),
      bootstrap: {
        localModelResources: { useQuery: noopQuery },
      },
      account: {
        exportCalendar: { useQuery: noopQuery },
      },
      phoneBackup: {
        overview: {
          useQuery: () => ({
            data: {
              account: { uin: '10001', qqOnline: true },
              current: { rootPaths: [], candidates: [] },
              records: state.records,
              activeId: null,
            },
            isFetching: false,
            error: null,
            refetch: vi.fn(),
          }),
        },
      },
    },
    client: {
      account: {
        getGroupAlbumAccessState: {
          query: vi.fn(async () => ({
            qqOnline: true,
            attachEnabled: true,
            hasA2: true,
            hasD2: true,
            hasD2Key: true,
            hasGuid: true,
          })),
        },
      },
      wonderfulTools: {
        captureSupport: { query: vi.fn(async () => ({ available: false, elevated: false })) },
      },
      bootstrap: {
        getSettings: { query: vi.fn(async () => ({})) },
      },
      phoneBackup: {
        startExport: { mutate: vi.fn() },
      },
    },
  };
});

vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => ({
    binding: state.saveBinding,
    picking: state.savePicking,
    serverLocation: null,
    chooseServerLocation: vi.fn(),
    prepareSave: vi.fn(),
    isCurrent: () => true,
  }),
}));

vi.mock('../src/renderer/src/components/PageSnapshots.shared', () => ({
  usePageState: <T>(_key: string, initial: T | (() => T)) => {
    const React = require('react') as typeof import('react');
    return React.useState(initial);
  },
}));

vi.mock('../src/renderer/src/components/Dialog.shared', () => ({
  useDialog: (selector: (s: { confirm: ReturnType<typeof vi.fn> }) => unknown) =>
    selector({ confirm: vi.fn(async () => true) }),
}));

vi.mock('../src/renderer/src/components/Toast.shared', () => ({
  useToast: (selector: (s: { push: ReturnType<typeof vi.fn> }) => unknown) =>
    selector({ push: vi.fn() }),
  useToastApi: () => ({ push: vi.fn() }),
}));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.saveBinding = { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' };
  state.savePicking = false;
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('导出按钮置灰原因提示', () => {
  it('ExportLightbox 在外部 disabled 时展示 disabledReason 与无障碍关联，且校验错误优先', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(ExportLightbox, {
            embedded: true,
            variant: 'full',
            headline: '批量导出',
            summary: '1 个会话',
            initialOptions: DEFAULT_OPTIONS,
            initialFormats: ['json'],
            disabled: true,
            disabledReason: '账号资料尚未就绪，请稍候',
            onClose: vi.fn(),
            onConfirm: vi.fn(),
          }),
        ),
      );
      const confirm = host.querySelector<HTMLButtonElement>('.weq-exp-btn.is-primary')!;
      const note = host.querySelector<HTMLElement>('.weq-exp-dialog-foot-note')!;
      expect(confirm.disabled).toBe(true);
      expect(confirm.title).toBe('账号资料尚未就绪，请稍候');
      expect(note.textContent).toBe('账号资料尚未就绪，请稍候');
      expect(note.getAttribute('role')).toBe('status');
      expect(confirm.getAttribute('aria-describedby')).toBe(note.id);

      // 未传自定义原因时给出清晰默认兜底文案
      act(() =>
        root.render(
          h(ExportLightbox, {
            embedded: true,
            variant: 'full',
            headline: '批量导出',
            summary: '1 个会话',
            initialOptions: DEFAULT_OPTIONS,
            initialFormats: ['json'],
            disabled: true,
            onClose: vi.fn(),
            onConfirm: vi.fn(),
          }),
        ),
      );
      expect(confirm.title).toBe('当前暂不可开始导出');
      expect(note.textContent).toBe('当前暂不可开始导出');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('PhoneBackupManager 导出弹窗在未选格式、未就绪与选目录中均展示明确置灰原因', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const renderManager = () =>
      act(() =>
        root.render(
          h(PhoneBackupManager, {
            onClose: vi.fn(),
            onOpenRecord: vi.fn(),
          }),
        ),
      );
    try {
      renderManager();
      const openExportBtn = host.querySelector<HTMLButtonElement>('.weq-phone-backup-export-btn')!;
      act(() => openExportBtn.click());

      const startBtn = () =>
        [
          ...document.querySelectorAll<HTMLButtonElement>(
            '.weq-phone-backup-export-actions button',
          ),
        ].find((b) => b.textContent?.includes('开始导出'))!;
      const note = () => document.querySelector<HTMLElement>('.weq-phone-backup-export-note')!;

      expect(startBtn().disabled).toBe(false);
      expect(note().textContent).toContain('1 种格式');

      // 取消唯一已选格式 -> 提示“请至少选择一种导出格式”
      const checkedFormat = document.querySelector<HTMLButtonElement>(
        '.weq-phone-backup-export-format[aria-checked="true"]',
      )!;
      act(() => checkedFormat.click());
      expect(startBtn().disabled).toBe(true);
      expect(startBtn().title).toBe('请至少选择一种导出格式');
      expect(note().textContent).toBe('请至少选择一种导出格式');
      expect(note().getAttribute('role')).toBe('status');
      expect(startBtn().getAttribute('aria-describedby')).toBe(note().id);

      // 恢复选中格式，切到账号未就绪态
      act(() => checkedFormat.click());
      state.saveBinding = null;
      renderManager();
      expect(startBtn().disabled).toBe(true);
      expect(note().textContent).toBe('账号资料尚未就绪，请稍候');

      // 选目录中
      state.saveBinding = { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' };
      state.savePicking = true;
      renderManager();
      expect(startBtn().disabled).toBe(true);
      expect(note().textContent).toBe('正在选择保存位置，请稍候');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
