import { act, createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { PageSnapshots } from '../src/renderer/src/components/PageSnapshots';
import { usePageState } from '../src/renderer/src/components/PageSnapshots.shared';
import { pageValue } from '../src/renderer/src/lib/pageSnapshots';
import { RetainedTabs, TabActivity } from '../src/renderer/src/components/RetainedTabs';
import { useTabActive } from '../src/renderer/src/components/RetainedTabs.shared';
import {
  WorkspaceContent,
  WorkspacePage,
  WorkspacePages,
} from '../src/renderer/src/components/WorkspacePages';

afterEach(() => vi.unstubAllGlobals());

it('设置覆盖基础页时卸载旧组件，返回时从磁盘恢复草稿与滚动', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal('localStorage', new Storage());
  let setOpen: (open: boolean) => void = () => {};
  function Probe() {
    const active = useTabActive();
    const [draft, setDraft] = usePageState('draft', '草稿', pageValue.string, true);
    return h(
      'div',
      {
        'data-scroll': true,
        ref: (element: HTMLDivElement | null) => {
          if (element) Object.defineProperty(element, 'scrollHeight', { value: 1000 });
        },
      },
      h('input', {
        'data-active': String(active),
        value: draft,
        onInput: (event) => setDraft(event.currentTarget.value),
      }),
    );
  }
  function View() {
    const [open, update] = useState(false);
    setOpen = update;
    return h(
      PageSnapshots,
      { scope: 'account-a' },
      h(
        WorkspacePages,
        { navigationKey: 'messages' },
        h(WorkspaceContent, null, h(RetainedTabs, { activeKey: 'messages' }, h(Probe))),
        open && h(WorkspacePage, { title: '设置' }, '设置'),
      ),
    );
  }
  try {
    act(() => root.render(h(View)));
    const input = host.querySelector('input')!;
    const scroll = host.querySelector<HTMLElement>('[data-scroll]')!;
    act(() => {
      input.value = '未发送草稿';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      scroll.scrollTop = 75;
      scroll.dispatchEvent(new Event('scroll'));
    });
    expect(input.dataset.active).toBe('true');
    act(() => setOpen(true));
    expect(host.querySelector('input')).toBeNull();
    expect(input.isConnected).toBe(false);
    act(() => setOpen(false));
    const restored = host.querySelector('input')!;
    expect(restored).not.toBe(input);
    expect(restored.value).toBe('未发送草稿');
    expect(restored.dataset.active).toBe('true');
    const restoredScroll = host.querySelector<HTMLElement>('[data-scroll]')!;
    expect(restoredScroll.scrollTop).toBe(75);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('内层保留标签不能覆盖祖先的非活动状态', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  function Probe() {
    return h('span', null, String(useTabActive()));
  }
  try {
    act(() =>
      root.render(
        h(TabActivity, { active: false }, h(RetainedTabs, { activeKey: 'chat' }, h(Probe))),
      ),
    );
    expect(host.querySelector('span')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('单栏工作区仅保活紧邻顶层的 1 层底层并冻结活动态，拉宽后自动卸载还原', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  let narrow = true;
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('matchMedia', (query: string) =>
    Object.assign(new EventTarget(), {
      matches: narrow && query.includes('max-width'),
      media: query,
    }),
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let setDepth: (depth: 0 | 1 | 2) => void = () => {};
  function Probe({ id }: { id: string }) {
    const active = useTabActive();
    return h('span', { [`data-probe-${id}`]: String(active) }, id);
  }
  function View() {
    const [depth, update] = useState<0 | 1 | 2>(0);
    setDepth = update;
    return h(
      PageSnapshots,
      { scope: 'account-mobile' },
      h(
        WorkspacePages,
        { navigationKey: 'messages' },
        h(
          WorkspaceContent,
          null,
          h(RetainedTabs, { activeKey: 'messages' }, h(Probe, { id: 'base' })),
          h(
            TabActivity,
            { active: false },
            h(RetainedTabs, { activeKey: 'hidden' }, h(Probe, { id: 'inactive-child' })),
          ),
        ),
        depth >= 1 && h(WorkspacePage, { title: '一级页' }, h(Probe, { id: 'first' })),
        depth >= 2 && h(WorkspacePage, { title: '二级页' }, h(Probe, { id: 'second' })),
      ),
    );
  }
  try {
    act(() => root.render(h(View)));
    const baseProbe = host.querySelector('[data-probe-base]')!;
    expect(baseProbe.getAttribute('data-probe-base')).toBe('true');
    expect(host.querySelector('[data-probe-inactive-child]')).toBeNull();

    // 第 1 层打开：底层 base 保活挂载且 inert + useTabActive()=false；内部非活动分支不复活。
    act(() => setDepth(1));
    const baseEl = host.querySelector<HTMLElement>('.weq-workspace-base')!;
    expect(baseEl.hidden).toBe(false);
    expect(baseEl.inert).toBe(true);
    expect(host.querySelector('[data-probe-base]')).toBe(baseProbe);
    expect(baseProbe.getAttribute('data-probe-base')).toBe('false');
    expect(host.querySelector('[data-probe-inactive-child]')).toBeNull();
    expect(host.querySelector('[data-probe-first]')?.getAttribute('data-probe-first')).toBe('true');

    // 第 2 层打开：base 卸载，紧邻的 1 层 page 保活且 inert + useTabActive()=false。
    const firstProbe = host.querySelector('[data-probe-first]')!;
    act(() => setDepth(2));
    expect(baseEl.hidden).toBe(true);
    expect(host.querySelector('[data-probe-base]')).toBeNull();
    expect(host.querySelector('[data-probe-first]')).toBe(firstProbe);
    expect(firstProbe.getAttribute('data-probe-first')).toBe('false');
    expect(firstProbe.closest<HTMLElement>('.weq-workspace-page')?.inert).toBe(true);
    expect(host.querySelector('[data-probe-second]')?.getAttribute('data-probe-second')).toBe(
      'true',
    );

    // 拉宽到双栏：不再保留单栏 underlay，自动卸载且不残留 inert。
    act(() => {
      narrow = false;
      vi.stubGlobal('innerWidth', 1200);
      window.dispatchEvent(new Event('resize'));
    });
    expect(host.querySelector('[data-probe-first]')).toBeNull();
    expect(host.querySelector('.weq-workspace-page[data-mobile-underlay]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
