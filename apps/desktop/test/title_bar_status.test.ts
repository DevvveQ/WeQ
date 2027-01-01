import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TitleBar } from '../src/renderer/src/im-template/template/TitleBar';
import { OnlineStatus } from '../src/renderer/src/components/OnlineStatus';
import type { User } from '../src/renderer/src/im-template/template/types';
import { useRestrictedMode } from '../src/renderer/src/state/restrictedMode';
import { TitleBarSearch } from '../src/renderer/src/components/TitleBarSearch';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const state = vi.hoisted(() => ({
  status: { uid: 'u_self', type: 10, typeName: '在线', subType: 0, displayStatus: '在线' } as {
    uid: string;
    type: number;
    typeName: string;
    subType: number;
    displayStatus: string;
  } | null,
  query: vi.fn(),
  available: true,
}));
vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({
    binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' },
    available: state.available,
    busy: false,
  }),
}));
vi.mock('../src/renderer/src/components/SelfOnlineStatusEditor', () => ({
  default: () => h('p', null, '统一状态编辑器'),
}));
vi.mock('../src/renderer/src/components/ProfileExtras', () => ({
  ProfileExtraDialog: ({
    uin,
    view,
    anchorPlacement,
    onClose,
  }: {
    uin: string;
    view: string;
    anchorPlacement?: string;
    onClose: () => void;
  }) =>
    h(
      'section',
      {
        'aria-label': '个性签名历史浮窗',
        'data-uin': uin,
        'data-view': view,
        'data-placement': anchorPlacement,
      },
      h('button', { type: 'button', 'aria-label': '关闭个性签名浮窗', onClick: onClose }, '关闭'),
    ),
}));
vi.mock('../src/renderer/src/components/Dialog', () => ({
  Modal: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../src/renderer/src/components/settings/SelfQQControls', () => ({
  SelfQQControls: () => null,
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    bootstrap: {
      getSettings: { useQuery: () => ({ data: { autoAttachQq: true } }) },
      getQqClientSyncStatus: { useQuery: () => ({ data: undefined }) },
    },
    // 会员徽标是独立组件，另有测试覆盖；这里让它不渲染即可。
    useUtils: () => ({ account: { getSelfVip: { invalidate: () => {} } } }),
    account: {
      getGroupAlbumAccessState: { useQuery: () => ({ data: undefined }) },
      getSelfVip: { useQuery: () => ({ data: null }) },
      onVipChanged: { useSubscription: () => {} },
      getOnlineStatus: {
        useQuery: (input: unknown, options: unknown) => {
          state.query(input, options);
          return { data: state.status };
        },
      },
    },
  },
}));
let cleanup = () => {};
function fixture() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const user: User = {
    id: 'self',
    uid: 'u_self',
    identityLabel: 'UIN',
    identityValue: '10001',
    username: '自己',
    displayName: '昵称',
    avatarUrl: null,
    signature: '个性签名',
  };
  const render = () =>
    act(() =>
      root.render(
        h(TitleBar, {
          user: { ...user },
          search: h(TitleBarSearch, { persistent: true, query: '', onQueryChange: vi.fn() }),
        }),
      ),
    );
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  render();
  return { host, user, render };
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.status = { uid: 'u_self', type: 10, typeName: '在线', subType: 0, displayStatus: '在线' };
  state.query.mockClear();
  state.available = true;
  useRestrictedMode.setState({ reasons: [], requests: [], enteringSince: null });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('标题栏在线状态', () => {
  it('整段本人状态点击打开统一编辑器，离线保持文本且不增加编辑图标', async () => {
    const f = fixture();
    const status = f.host.querySelector<HTMLButtonElement>('[aria-label="编辑在线状态"]')!;
    expect(status.classList.contains('weq-title-online-status')).toBe(true);
    expect(status.querySelector('.lucide-pencil')).toBeNull();
    await act(async () => status.click());
    expect(document.querySelector('[aria-label="修改在线状态"]')?.textContent).toContain(
      '统一状态编辑器',
    );
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="关闭在线状态"]')!.click());
    expect(document.activeElement).toBe(status);
    state.available = false;
    f.render();
    expect(f.host.querySelector('[aria-label="编辑在线状态"]')).toBeNull();
    expect(f.host.querySelector('.weq-title-online-status')?.textContent).toBe('在线');
  });
  it('状态提示组位于签名右侧、搜索框左侧，签名保留全文提示且受限状态可收拢', () => {
    const f = fixture();
    const signature = f.host.querySelector<HTMLButtonElement>('.app-title-bar-signature')!;
    const statusGroup = f.host.querySelector('.app-title-bar-status-group')!;
    const search = f.host.querySelector('.weq-titlebar-search')!;
    const dataSaver = f.host.querySelector('.weq-data-saver-entry')!;
    const restriction = f.host.querySelector('.weq-titlebar-restriction')!;
    expect(signature.tagName).toBe('BUTTON');
    expect(signature.getAttribute('title')).toBe(f.user.signature);
    expect(
      signature.compareDocumentPosition(statusGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(statusGroup.contains(dataSaver)).toBe(true);
    expect(statusGroup.contains(restriction)).toBe(true);
    expect(dataSaver.nextElementSibling).toBe(restriction);
    expect(statusGroup.nextElementSibling).toBe(search);
    const indicator = restriction.querySelector('button')!;
    expect(indicator.getAttribute('aria-hidden')).toBe('true');
    expect(indicator.disabled).toBe(true);
    act(() => useRestrictedMode.setState({ enteringSince: Date.now() }));
    expect(indicator.getAttribute('aria-hidden')).toBeNull();
    expect(indicator.textContent).toContain('正在启用 QQ 在线能力');
    act(() => useRestrictedMode.setState({ enteringSince: null }));
    expect(indicator.getAttribute('aria-hidden')).toBe('true');
    expect(restriction.querySelector('button')).toBe(indicator);
    const output = process.env.WEQ_FEATURE_SEARCH_LAYOUT_DIR;
    if (output) {
      f.user.signature =
        '这是一段很长的合成个性签名，用来检查搜索栏常驻时省略和悬停全文是否正确。'.repeat(3);
      f.render();
      mkdirSync(output, { recursive: true });
      const styles = [
        'index.css',
        'workspace-tools.css',
        'self-profile.css',
        'restricted-mode.css',
        'titlebar-search.css',
        'data-saver-menu.css',
      ]
        .map((name) => readFileSync(resolve('src/renderer/src/styles', name), 'utf8'))
        .join('\n');
      writeFileSync(
        resolve(output, 'titlebar.html'),
        `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>${styles}</style><style>body{margin:0;background:var(--background);color:var(--foreground);font-family:system-ui}.app-title-bar{box-sizing:border-box;width:100%;}</style><body>${f.host.innerHTML}</body></html>`,
      );
    }
  });
  it('多行签名压成单行并以空格替换换行，点击签名胶囊打开本人签名历史浮窗', async () => {
    const f = fixture();
    f.user.signature = '第一行签名\n第二行签名\r\n\r\n第三行签名';
    f.render();
    const signature = f.host.querySelector<HTMLButtonElement>('.app-title-bar-signature')!;
    expect(signature.tagName).toBe('BUTTON');
    expect(signature.textContent).toBe('第一行签名 第二行签名 第三行签名');
    expect(signature.getAttribute('title')).toBe('第一行签名\n第二行签名\r\n\r\n第三行签名');
    expect(signature.getAttribute('aria-haspopup')).toBe('dialog');
    expect(signature.getAttribute('aria-expanded')).toBe('false');

    await act(async () => signature.click());
    const dialog = document.querySelector('[aria-label="个性签名历史浮窗"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('data-uin')).toBe('10001');
    expect(dialog?.getAttribute('data-view')).toBe('signatures');
    expect(dialog?.getAttribute('data-placement')).toBe('below');
    expect(signature.getAttribute('aria-expanded')).toBe('true');

    act(() =>
      document.querySelector<HTMLButtonElement>('[aria-label="关闭个性签名浮窗"]')!.click(),
    );
    expect(document.querySelector('[aria-label="个性签名历史浮窗"]')).toBeNull();
    expect(signature.getAttribute('aria-expanded')).toBe('false');

    f.user.signature = '  \n\r\n  ';
    f.render();
    expect(f.host.querySelector('.app-title-bar-signature')).toBeNull();
  });
  it('在昵称与签名之间显示本人状态，并定期刷新本地记录', () => {
    const f = fixture();
    const nick = f.host.querySelector('.app-title-bar-nick')!;
    const identity = nick.closest('button')!;
    expect(identity.querySelector('.avatar')).not.toBeNull();
    expect(identity.nextElementSibling?.classList.contains('weq-title-online-status')).toBe(true);
    expect(identity.nextElementSibling?.textContent).toBe('在线');
    expect(identity.nextElementSibling?.nextElementSibling?.textContent).toBe('个性签名');
    expect(state.query).toHaveBeenCalledWith(
      { uid: 'u_self' },
      expect.objectContaining({
        staleTime: 15_000,
        refetchInterval: 15_000,
        refetchOnMount: true,
        refetchOnWindowFocus: false,
      }),
    );
  });
  it('扩展状态沿用现有图标和完整文案，更新后同步显示', () => {
    const f = fixture();
    state.status = {
      uid: 'u_self',
      type: 10,
      typeName: '在线',
      subType: 1018,
      displayStatus: '在线 - 学习中',
    };
    f.render();
    expect(f.host.querySelector('.weq-title-online-status img')?.getAttribute('src')).toContain(
      'study_3x.png',
    );
    expect(f.host.querySelector('.weq-title-online-status')?.getAttribute('title')).toBe(
      '在线 - 学习中',
    );
    state.status = { uid: 'u_self', type: 70, typeName: '勿扰', subType: 0, displayStatus: '勿扰' };
    f.render();
    expect(f.host.querySelector('.weq-title-online-status')?.textContent).toBe('勿扰');
  });
  it('缺失、未知或属于其他账号的状态不冒充本人在线，未加载 UID 不查询', () => {
    const f = fixture();
    for (const status of [
      null,
      { uid: 'u_other', type: 10, typeName: '在线', subType: 0, displayStatus: '在线' },
      { uid: 'u_self', type: 999, typeName: '未知', subType: 0, displayStatus: '未知' },
    ]) {
      state.status = status;
      f.render();
      expect(f.host.querySelector('.weq-title-online-status')).toBeNull();
    }
    state.query.mockClear();
    f.user.uid = undefined;
    f.render();
    expect(state.query).not.toHaveBeenCalled();
  });
  it('联系人列表紧凑括号形态保留点击编辑且阻止冒泡到外层行', async () => {
    const onRowClick = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(
            'div',
            { role: 'button', onClick: onRowClick },
            h(OnlineStatus, {
              uid: 'u_self',
              selfUin: '10001',
              bracketed: true,
              className: 'contact-card-status weq-contact-self-status',
            }),
          ),
        ),
      );
      const trigger = host.querySelector<HTMLButtonElement>('[aria-label="编辑在线状态"]')!;
      expect(trigger.classList.contains('contact-card-status')).toBe(true);
      expect(trigger.textContent).toBe('[在线]');
      await act(async () => trigger.click());
      expect(onRowClick).not.toHaveBeenCalled();
      expect(document.querySelector('[aria-label="修改在线状态"]')?.textContent).toContain(
        '统一状态编辑器',
      );
      act(() => document.querySelector<HTMLButtonElement>('[aria-label="关闭在线状态"]')!.click());
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
  it('隐藏全局搜索框 UI 时，仍可通过 Cmd/Ctrl+K 临时唤出搜索输入框与结果浮层', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onFocus = vi.fn();
    const onDismiss = vi.fn();
    const user: User = {
      id: 'self',
      uid: 'u_self',
      identityLabel: 'UIN',
      identityValue: '10001',
      username: '自己',
      displayName: '昵称',
      avatarUrl: null,
      signature: '个性签名',
    };
    try {
      act(() =>
        root.render(
          h(TitleBar, {
            user,
            search: h(TitleBarSearch, {
              hiddenTrigger: true,
              query: '',
              onQueryChange: () => {},
              onSearchFocus: onFocus,
              onSearchDismiss: onDismiss,
              results: h('div', { 'data-testid': 'search-results' }, '搜索结果'),
            }),
          }),
        ),
      );
      const searchEl = host.querySelector<HTMLDivElement>('.weq-titlebar-search')!;
      expect(searchEl.classList.contains('is-trigger-hidden')).toBe(true);
      const bar = host.querySelector<HTMLElement>('.app-title-bar')!;
      bar.getClientRects = () => [new DOMRect(0, 0, 800, 40)] as unknown as DOMRectList;

      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'k',
            metaKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(onFocus).toHaveBeenCalled();
      expect(searchEl.classList.contains('is-trigger-hidden-open')).toBe(true);
      expect(document.querySelector('[data-testid="search-results"]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
