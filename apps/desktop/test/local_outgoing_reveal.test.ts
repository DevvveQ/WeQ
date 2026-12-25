import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  remote: false,
  locations: [] as Array<{ kind: 'local' | 'saved'; key: string; available: boolean }>,
  revealDownload: vi.fn(async () => ({ ok: true })),
  revealMedia: vi.fn(async () => undefined),
  pushToast: vi.fn(),
}));

vi.mock('../src/renderer/src/lib/remoteClient', () => ({
  useRemoteClient: () => mocks.remote,
}));

vi.mock('../src/renderer/src/components/Toast.shared', () => ({
  useToast: (selector: (s: { push: typeof mocks.pushToast }) => unknown) =>
    selector({ push: mocks.pushToast }),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    account: {
      mediaResource: {
        messageLocations: {
          useQuery: () => ({ data: mocks.locations, isInitialLoading: false }),
        },
      },
    },
  },
  client: {
    account: {
      fileResource: {
        download: {
          reveal: { mutate: mocks.revealDownload },
        },
      },
      mediaResource: {
        revealMessageMedia: { mutate: mocks.revealMedia },
      },
    },
  },
}));

import { MessageMediaRevealAction } from '../src/renderer/src/components/MessageMediaRevealAction';

const target = {
  kind: 'file' as const,
  t: 1760000000000,
  name: 'live.sqlite',
  token: '',
  md5: '',
  msgId: 'optimistic-1',
  conv: '777',
  pack: '',
  hash: '',
  label: 'live.sqlite',
};

const binding = { expectedAccountUin: '10000', expectedAccountConfigId: 'cfg-1' };

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.remote = false;
  mocks.locations = [];
  mocks.revealDownload.mockClear();
  mocks.revealMedia.mockClear();
  mocks.pushToast.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('本地发送/失败文件消息右键「在文件夹中显示」', () => {
  it('桌面端在无库内定位时为带本地路径的待发/失败文件展示「在文件夹中显示」', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onClose = vi.fn();
    try {
      act(() =>
        root.render(
          h(MessageMediaRevealAction, {
            target,
            binding,
            localFilePath: '/tmp/live.sqlite',
            onClose,
          }),
        ),
      );
      const btn = host.querySelector<HTMLButtonElement>('button[aria-label="在文件夹中显示"]');
      expect(btn).not.toBeNull();
      await act(async () => btn!.click());
      expect(onClose).toHaveBeenCalledOnce();
      expect(mocks.revealDownload).toHaveBeenCalledWith({ path: '/tmp/live.sqlite' });
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('Remote 客户端下隐藏「在文件夹中显示」', () => {
    mocks.remote = true;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(MessageMediaRevealAction, {
            target,
            binding,
            localFilePath: '/tmp/live.sqlite',
            onClose: vi.fn(),
          }),
        ),
      );
      expect(host.querySelector('button')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
