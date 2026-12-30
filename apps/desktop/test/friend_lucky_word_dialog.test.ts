// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import FriendLuckyWordDialog from '../src/renderer/src/components/FriendLuckyWordDialog';

const fixture = vi.hoisted(() => ({
  binding: { expectedAccountUin: '20002', expectedAccountConfigId: 'fixture' },
  available: true,
  listData: {
    cards: [],
    currentId: null as string | null,
    remaining: 2,
    friendRemaining: 2,
  },
  draw: vi.fn(),
  equip: vi.fn(),
}));

vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({
    binding: fixture.binding,
    available: fixture.available,
    availabilityPending: false,
  }),
}));

vi.mock('../src/renderer/src/trpc/client', async () => {
  const React = await import('react');
  return {
    trpc: {
      account: {
        qqActions: {
          friendLuckyWordList: {
            useQuery: () => ({
              data: fixture.listData,
              isLoading: false,
              isError: false,
              isFetching: false,
              error: null,
              refetch: async () => ({ data: fixture.listData }),
            }),
          },
          friendLuckyWordCatalog: {
            useQuery: () => ({
              data: undefined,
              isLoading: false,
              isError: false,
              isFetching: false,
              error: null,
              refetch: async () => ({}),
            }),
          },
          friendLuckyWordDraw: {
            useMutation: () => {
              const [data, setData] = React.useState<unknown>(null);
              const [isLoading, setLoading] = React.useState(false);
              return {
                data,
                isLoading,
                reset: () => setData(null),
                mutateAsync: async (input: unknown) => {
                  setLoading(true);
                  try {
                    const result = await fixture.draw(input);
                    setData(result);
                    return result;
                  } finally {
                    setLoading(false);
                  }
                },
              };
            },
          },
          friendLuckyWordEquip: {
            useMutation: () => ({ isLoading: false, mutateAsync: fixture.equip }),
          },
        },
      },
    },
  };
});

vi.mock('../src/renderer/src/components/ProfileDetailSurface', () => ({
  ProfileDetailSurface: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('../src/renderer/src/lib/resourceUrl', () => ({
  resourceUrl: (url: string) => url,
  dressUrl: (url: string) => url,
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('私聊未抽中不再展示服务端“明天再来”，可直接再抽一次', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fixture.draw
    .mockResolvedValueOnce({
      card: null,
      description: '明天再来',
      limitReached: false,
    })
    .mockResolvedValueOnce({
      card: { id: '100018', name: 'minded', image: '' },
      description: '',
      limitReached: false,
    });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const flush = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((node) => node.textContent === label);
  try {
    await act(async () => {
      root.render(
        createElement(FriendLuckyWordDialog, {
          friendUin: '10001',
          name: '测试好友',
          onClose: vi.fn(),
        }),
      );
    });
    await flush();

    const drawButton = host.querySelector<HTMLButtonElement>('.weq-lucky-word-draw');
    expect(drawButton?.classList.contains('weq-set-btn')).toBe(true);
    expect(drawButton?.classList.contains('weq-set-btn-primary')).toBe(true);
    await act(async () => drawButton!.click());
    await flush();
    expect(fixture.draw).toHaveBeenCalledTimes(1);
    const miss = host.querySelector('[role="dialog"]')?.textContent ?? '';
    expect(miss).toContain('这次没抽中');
    expect(miss).toContain('再抽一次试试，可能就中了。');
    expect(miss).not.toContain('明天再来');

    const retry = button('再抽一次');
    expect(retry).toBeDefined();
    expect(retry?.classList.contains('weq-set-btn')).toBe(true);
    expect(retry?.classList.contains('weq-set-btn-primary')).toBe(true);
    await act(async () => retry!.click());
    await flush();
    expect(fixture.draw).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('抽中了 minded');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
