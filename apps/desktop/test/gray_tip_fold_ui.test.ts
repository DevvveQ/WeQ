// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GrayTipFoldRow } from '../src/renderer/src/components/GrayTipFoldRow';
import { SystemMessageContent } from '../src/renderer/src/components/MessageProvenance';
import { ReplyJumpContext } from '../src/renderer/src/state/messageContext';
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
    summary: {
      parts: [{ kind: 'text', text: '5 条同步水位占位' }],
      text: '5 条同步水位占位',
      count: 5,
    },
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

  it('结构化摘要渲染表情、时间跨度与消息链接：点击消息链接不误触展开，多选与长图退化为静态文字', () => {
    const onExpand = vi.fn();
    const jumpToMessage = vi.fn();
    const group: GrayTipFoldGroup = {
      ...makeGroup(false),
      summary: {
        parts: [
          { kind: 'person', name: '小明', identities: ['u_alice'], isSelf: false },
          { kind: 'text', text: ' 用 ' },
          {
            kind: 'face',
            key: 'unicode:128077',
            faceId: 128077,
            emojiType: 2,
            unicode: '👍',
            label: '👍',
          },
          { kind: 'text', text: ' 回应了你的' },
          { kind: 'messageLink', label: '消息', targetSeq: '9007199254740993' },
        ],
        text: '小明 用 👍 回应了你的消息（14:00–14:15）',
        timeSpan: { startMs: 1, endMs: 2, label: '14:00–14:15' },
        count: 5,
      },
    };
    act(() => {
      root.render(
        createElement(
          ReplyJumpContext.Provider,
          { value: jumpToMessage },
          createElement(GrayTipFoldRow, { mode: 'collapsed', group, onExpand }),
        ),
      );
    });
    expect(host.textContent).toContain('👍');
    expect(host.textContent).toContain('14:00–14:15');
    const linkBtn = host.querySelector<HTMLButtonElement>(
      '.weq-graytip-message-link:not([data-weq-fold-toggle])',
    )!;
    expect(linkBtn).not.toBeNull();
    expect(linkBtn.hasAttribute('data-weq-fold-inner-action')).toBe(true);
    act(() => {
      linkBtn.click();
    });
    expect(jumpToMessage).toHaveBeenCalledWith({ seq: '9007199254740993' });
    expect(onExpand).not.toHaveBeenCalled();

    // 长图导出：保留静态表情与时间跨度，去除全部按钮
    act(() => {
      root.render(
        createElement(GrayTipFoldRow, { mode: 'collapsed', group, forImage: true, onExpand }),
      );
    });
    expect(host.textContent).toContain('👍');
    expect(host.textContent).toContain('14:00–14:15');
    expect(host.querySelector('button')).toBeNull();
  });
});
