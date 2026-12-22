// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GrayTipFoldRow } from '../src/renderer/src/components/GrayTipFoldRow';
import { SystemMessageContent } from '../src/renderer/src/components/MessageProvenance';
import {
  ShowMessageDateContext,
  ShowMessageDeviceContext,
  ShowMessageRoamingContext,
  ShowMessageSeqContext,
  ShowMessageTimeContext,
} from '../src/renderer/src/components/MessageProvenance.shared';
import type { GrayTipFoldGroup } from '../src/renderer/src/im-template/template/grayTipFold';
import type { Message } from '../src/renderer/src/im-template/template/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeGroup(expanded = false): GrayTipFoldGroup {
  const members: Message[] = Array.from({ length: 5 }, (_, index) => ({
    id: `s${index + 1}`,
    msgId: `s${index + 1}`,
    msgSeq: String(index + 1),
    conversationId: '88888',
    senderId: 'u_alice',
    body: '',
    createdAt: '2026-12-22T06:38:53.000Z',
    emptyKind: 'syncPlaceholder',
  }));
  return {
    id: 'fold:s1',
    members,
    memberIds: members.map((m) => m.id),
    summary: { text: '5 条同步水位占位', count: 5, hasCallout: false },
    expanded,
  };
}

describe('GrayTipFoldRow 与 syncPlaceholder 设备图标 DOM 契约', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('普通折叠态点击整行或展开按钮触发 onExpand；长图静态模式隐去展开按钮', () => {
    const onExpand = vi.fn();
    const group = makeGroup(false);
    act(() => {
      root.render(createElement(GrayTipFoldRow, { mode: 'collapsed', group, onExpand }));
    });
    const row = host.querySelector<HTMLElement>('[data-weq-fold-role="collapsed"]')!;
    expect(row.dataset.messageId).toBe('fold:s1');
    expect(row.textContent).toContain('5 条同步水位占位');
    expect(row.textContent).toContain('展开');
    act(() => {
      row.click();
    });
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(onExpand).toHaveBeenCalledWith('fold:s1');

    act(() => {
      root.render(
        createElement(GrayTipFoldRow, { mode: 'collapsed', group, forImage: true, onExpand }),
      );
    });
    expect(host.textContent).toContain('5 条同步水位占位');
    expect(host.querySelector('button')).toBeNull();
    expect(host.querySelector('[data-message-id]')).toBeNull();
  });

  it('多选态下点击主体切换整组选中而不展开，点击独立「展开」按钮仅展开不触发选中；支持半选计数', () => {
    const onExpand = vi.fn();
    const onToggleSelect = vi.fn();
    const group = makeGroup(false);
    act(() => {
      root.render(
        createElement(GrayTipFoldRow, {
          mode: 'collapsed',
          group,
          selectionMode: true,
          selectionState: 'partial',
          selectedCount: 2,
          onExpand,
          onToggleSelect,
        }),
      );
    });
    const row = host.querySelector<HTMLElement>('[data-weq-fold-role="collapsed"]')!;
    expect(row.classList.contains('is-indeterminate')).toBe(true);
    expect(row.textContent).toContain('已选 2/5');
    expect(row.dataset.weqSelectId).toBe('fold:s1');

    const line = host.querySelector<HTMLElement>('.weq-graytip-fold-line span')!;
    act(() => {
      line.click();
    });
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
    expect(onExpand).not.toHaveBeenCalled();

    const expandBtn = host.querySelector<HTMLButtonElement>('[data-weq-fold-toggle]')!;
    act(() => {
      expandBtn.click();
    });
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
  });

  it('展开态组首／组尾按钮调用 onCollapse，且不带多选标记属性', () => {
    const onCollapse = vi.fn();
    const group = makeGroup(true);
    act(() => {
      root.render(createElement(GrayTipFoldRow, { mode: 'header', group, onCollapse }));
    });
    const row = host.querySelector<HTMLElement>('[data-weq-fold-role="header"]')!;
    expect(row.dataset.weqSelectId).toBeUndefined();
    expect(row.textContent).toContain('已展开 5 条提示');
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-weq-fold-toggle]')!.click();
    });
    expect(onCollapse).toHaveBeenCalledWith('fold:s1');
  });

  it('syncPlaceholder 在 showDevice=false 时绝不渲染设备来源图标，但保留时间与 seq', () => {
    const message = {
      msgSeq: '42',
      createdAt: '2026-12-22T06:38:53.000Z',
      sendType: '1',
      offlineDeviceCluster: 'android-main' as const,
      deviceSource: {
        kind: 'android' as const,
        platformLabel: 'Android',
        matchKind: 'verified' as const,
      },
    };
    const render = (showDevice: boolean) =>
      createElement(
        ShowMessageDeviceContext.Provider,
        { value: 'always' },
        createElement(
          ShowMessageTimeContext.Provider,
          { value: 'always' },
          createElement(
            ShowMessageSeqContext.Provider,
            { value: 'always' },
            createElement(
              ShowMessageDateContext.Provider,
              { value: 'off' },
              createElement(
                ShowMessageRoamingContext.Provider,
                { value: 'off' },
                createElement(
                  SystemMessageContent,
                  { message, showMetadata: true, showDevice },
                  createElement('span', null, '同步水位占位'),
                ),
              ),
            ),
          ),
        ),
      );

    act(() => root.render(render(false)));
    expect(host.querySelector('.weq-message-device-icon')).toBeNull();
    expect(host.textContent).toContain('seq 42');
    expect(host.textContent).toContain('14:38:53');

    // 对照：showDevice=true 时（非 syncPlaceholder）仍正常显示设备图标。
    act(() => root.render(render(true)));
    expect(host.querySelector('.weq-message-device-icon')).not.toBeNull();
  });
});
