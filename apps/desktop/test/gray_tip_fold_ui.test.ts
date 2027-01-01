// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GrayTipFoldRow } from '../src/renderer/src/components/GrayTipFoldRow';
import { GrayTipFoldContextMenu } from '../src/renderer/src/components/GrayTipFoldContextMenu';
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
    firstMemberIndex: 0,
    effectiveCount: 5,
    syncPlaceholderCount: 5,
    summary: {
      parts: [{ kind: 'text', text: '5 条同步水位占位' }],
      text: '5 条同步水位占位',
      count: 5,
      effectiveCount: 5,
      syncPlaceholderCount: 5,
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
    expect(host.textContent).toContain('14:38');
    expect(host.querySelector('time')?.getAttribute('title')).toContain('14:38:53');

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
        effectiveCount: 5,
        syncPlaceholderCount: 0,
      },
      effectiveCount: 5,
      syncPlaceholderCount: 0,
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
    expect(host.textContent).not.toContain('14:00–14:15');
    const collapsedRow = host.querySelector<HTMLElement>('[data-weq-fold-role="collapsed"]')!;
    expect(collapsedRow.getAttribute('aria-label')).toContain('14:00–14:15');
    expect(collapsedRow.getAttribute('title')).toContain('14:00–14:15');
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

    // 长图导出：保留静态表情，不渲染可见时间跨度，去除全部按钮与悬停提示
    act(() => {
      root.render(
        createElement(GrayTipFoldRow, { mode: 'collapsed', group, forImage: true, onExpand }),
      );
    });
    expect(host.textContent).toContain('👍');
    expect(host.textContent).not.toContain('14:00–14:15');
    expect(
      host.querySelector<HTMLElement>('[data-weq-fold-role="collapsed"]')?.getAttribute('title'),
    ).toBeNull();
    expect(host.querySelector('button')).toBeNull();
  });

  it('混合组折叠态显示有效条数与轻量占位附注，展开态组首采用对称细线分隔并显示有效计数', () => {
    const members: Message[] = Array.from({ length: 8 }, (_, index) => ({
      id: `m${index + 1}`,
      msgId: `m${index + 1}`,
      msgSeq: String(index + 1),
      conversationId: '88888',
      senderId: 'u_alice',
      body: '',
      createdAt: '2026-12-22T06:38:53.000Z',
      ...(index % 2 === 0 ? { emptyKind: 'syncPlaceholder' as const } : {}),
    }));
    const mixedGroup: GrayTipFoldGroup = {
      id: 'fold:m1',
      members,
      memberIds: members.map((m) => m.id),
      firstMemberIndex: 2,
      effectiveCount: 4,
      syncPlaceholderCount: 4,
      summary: {
        parts: [{ kind: 'text', text: '小明等 2 人回应了你的消息' }],
        text: '小明等 2 人回应了你的消息（含 4 条同步水位占位）',
        count: 8,
        effectiveCount: 4,
        syncPlaceholderCount: 4,
      },
      expanded: false,
    };
    const onExpand = vi.fn();
    const onCollapse = vi.fn();
    act(() => {
      root.render(
        createElement(GrayTipFoldRow, { mode: 'collapsed', group: mixedGroup, onExpand }),
      );
    });
    expect(host.querySelector('.weq-graytip-fold-pill')).not.toBeNull();
    expect(host.textContent).toContain('含 4 条占位');
    expect(host.textContent).toContain('展开 4 条');

    act(() => {
      root.render(
        createElement(GrayTipFoldRow, {
          mode: 'header',
          group: { ...mixedGroup, expanded: true },
          onCollapse,
        }),
      );
    });
    expect(host.querySelector('.weq-graytip-fold-divider')).not.toBeNull();
    expect(host.textContent).toContain('已展开 4 条提示');
    expect(host.textContent).toContain('含 4 条占位');
    expect(host.textContent).toContain('收起');
  });

  it('多段摘要逐段成行且不渲染 · 拼接符，展开按钮位于摘要容器之后独占末行', () => {
    const onExpand = vi.fn();
    const base = makeGroup(false);
    const multiGroup: GrayTipFoldGroup = {
      ...base,
      summary: {
        parts: [{ kind: 'text', text: '第一段；第二段' }],
        segments: [
          [
            { kind: 'person', name: '小明', identities: ['u_alice'], isSelf: false },
            { kind: 'text', text: '用 ' },
            { kind: 'face', key: 'unicode:128077', unicode: '👍', label: '👍' },
            { kind: 'text', text: '回应了小红的消息' },
          ],
          [
            { kind: 'person', name: '小红', identities: ['u_bob'], isSelf: false },
            { kind: 'text', text: '用 ' },
            { kind: 'face', key: 'unicode:128514', unicode: '😂', label: '😂' },
            { kind: 'text', text: '回应了小明的消息' },
          ],
        ],
        text: '小明用 👍回应了小红的消息；小红用 😂回应了小明的消息',
        count: 5,
        effectiveCount: 5,
        syncPlaceholderCount: 0,
      },
      effectiveCount: 5,
      syncPlaceholderCount: 0,
    };

    act(() => {
      root.render(
        createElement(GrayTipFoldRow, { mode: 'collapsed', group: multiGroup, onExpand }),
      );
    });
    const pill = host.querySelector<HTMLElement>('.weq-graytip-fold-pill')!;
    expect(pill.classList.contains('is-multiline')).toBe(true);
    const segs = pill.querySelectorAll('.weq-graytip-fold-segment');
    expect(segs).toHaveLength(2);
    expect(pill.textContent).not.toContain(' · ');
    expect(pill.children).toHaveLength(2);
    expect(pill.children[0]?.classList.contains('weq-graytip-fold-summary')).toBe(true);
    expect(pill.children[1]?.hasAttribute('data-weq-fold-toggle')).toBe(true);

    // 单段对照：不加 is-multiline，维持单行可并排形态
    act(() => {
      root.render(createElement(GrayTipFoldRow, { mode: 'collapsed', group: base, onExpand }));
    });
    const singlePill = host.querySelector<HTMLElement>('.weq-graytip-fold-pill')!;
    expect(singlePill.classList.contains('is-multiline')).toBe(false);
    expect(singlePill.querySelectorAll('.weq-graytip-fold-segment')).toHaveLength(0);
    expect(singlePill.children).toHaveLength(2);
  });

  it('已屏蔽成员折叠行复用胶囊结构但应用低调 is-shielded 修饰，右键菜单不展示关闭自动折叠', () => {
    const onExpand = vi.fn();
    const onCollapse = vi.fn();
    const base = makeGroup(false);
    const shieldedSingle: GrayTipFoldGroup = {
      ...base,
      id: 'fold:shield:m1',
      kind: 'shielded-member',
      members: [base.members[0]!],
      memberIds: ['m1'],
      effectiveCount: 1,
      syncPlaceholderCount: 0,
      summary: {
        parts: [{ kind: 'text', text: '已屏蔽成员的消息' }],
        segments: [[{ kind: 'text', text: '已屏蔽成员的消息' }]],
        text: '已屏蔽成员的消息',
        count: 1,
        effectiveCount: 1,
        syncPlaceholderCount: 0,
      },
    };
    act(() => {
      root.render(
        createElement(GrayTipFoldRow, { mode: 'collapsed', group: shieldedSingle, onExpand }),
      );
    });
    const row = host.querySelector<HTMLElement>('.weq-graytip-fold-row')!;
    expect(row.classList.contains('is-shielded')).toBe(true);
    expect(row.dataset.weqFoldKind).toBe('shielded-member');
    expect(host.querySelector('.weq-graytip-fold-pill.is-shielded')).not.toBeNull();
    expect(host.querySelector('.weq-graytip-fold-shield-icon')).not.toBeNull();
    const btn = host.querySelector<HTMLButtonElement>('[data-weq-fold-toggle]')!;
    expect(btn.textContent).toContain('查看');

    const shieldedMulti: GrayTipFoldGroup = {
      ...shieldedSingle,
      members: base.members.slice(0, 3),
      memberIds: ['m1', 'm2', 'm3'],
      effectiveCount: 3,
      summary: {
        parts: [{ kind: 'text', text: '已屏蔽成员的 3 条消息' }],
        segments: [[{ kind: 'text', text: '已屏蔽成员的 3 条消息' }]],
        text: '已屏蔽成员的 3 条消息',
        count: 3,
        effectiveCount: 3,
        syncPlaceholderCount: 0,
      },
    };
    act(() => {
      root.render(
        createElement(GrayTipFoldRow, { mode: 'collapsed', group: shieldedMulti, onExpand }),
      );
    });
    expect(host.textContent).toContain('已屏蔽成员的 3 条消息');
    expect(host.querySelector<HTMLButtonElement>('[data-weq-fold-toggle]')!.textContent).toContain(
      '展开 3 条',
    );

    act(() => {
      root.render(
        createElement(GrayTipFoldRow, {
          mode: 'header',
          group: { ...shieldedMulti, expanded: true },
          onCollapse,
        }),
      );
    });
    expect(host.textContent).toContain('已展开 3 条屏蔽消息');
    expect(host.querySelector('.weq-graytip-fold-row.is-shielded')).not.toBeNull();

    // 右键菜单：屏蔽组隐藏「关闭自动折叠」项
    act(() => {
      root.render(
        createElement(GrayTipFoldContextMenu, {
          state: { group: shieldedMulti, x: 20, y: 20, anchor: null },
          selectionState: 'none',
          onClose: vi.fn(),
          onExpand,
          onCollapse,
          onToggleSelectGroup: vi.fn(),
          onDisableFolding: vi.fn(),
        }),
      );
    });
    const menu = document.body.querySelector<HTMLElement>('.message-context-menu')!;
    expect(menu.textContent).toContain('展开这 3 条屏蔽消息');
    expect(menu.textContent).not.toContain('关闭自动折叠');
  });
});
