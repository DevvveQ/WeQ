import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationActionsMenu } from '@renderer/components/ConversationActionsMenu';
import { AvatarContextMenu } from '@renderer/im-template/template/avatarContextMenu';
import { MessageContextMenu } from '@renderer/im-template/template/messageContextMenu';
import { createTemplateDemoData } from './support/templateDemoData';
import { AccountSelector } from '@renderer/views/bootstrap/AccountSelector';
import { OverlayLayer } from '@renderer/components/OverlayLayer';

let root: Root;
let host: HTMLDivElement;

function press(target: Element, pointerType = 'mouse') {
  act(() => {
    target.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType }),
    );
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

describe('右键菜单外部点击', () => {
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it.each(['mouse', 'touch', 'pen'])(
    '会话菜单在 %s 点击被阻止冒泡的外部控件时关闭',
    (pointerType) => {
      const close = vi.fn();
      const action = vi.fn();
      act(() => {
        root.render(
          createElement(
            'div',
            null,
            createElement('button', {
              className: 'outside',
              onPointerDown: (event) => event.stopPropagation(),
              onMouseDown: (event) => event.stopPropagation(),
            }),
            createElement(ConversationActionsMenu, {
              x: 20,
              y: 20,
              actions: [{ label: '操作', icon: null, action }],
              onClose: close,
            }),
          ),
        );
      });

      const menuButton = document.querySelector('.weq-conversation-actions-menu button')!;
      press(menuButton, pointerType);
      expect(close).toHaveBeenCalledOnce();
      expect(action).toHaveBeenCalledOnce();
      close.mockClear();

      press(host.querySelector('.outside')!, pointerType);
      expect(close).toHaveBeenCalledOnce();
    },
  );

  it('头像菜单点外关闭，禁言子菜单仍可操作', () => {
    const close = vi.fn();
    const mute = vi.fn();
    act(() => {
      root.render(
        createElement(AvatarContextMenu, {
          state: {
            x: 20,
            y: 20,
            sender: {
              id: 'sample',
              identityLabel: 'QQ',
              identityValue: '10000',
              username: '示例',
              displayName: '示例',
              avatarUrl: null,
            },
          },
          onClose: close,
          onMention: vi.fn(),
          onPoke: vi.fn(),
          showMute: true,
          showUnmute: true,
          onUnmute: () => mute('unmute'),
          onMute: mute,
        }),
      );
    });
    press(document.querySelector('button[title="设置禁言"]')!);
    expect(close).not.toHaveBeenCalled();
    const duration = [...document.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('10 分钟'),
    )!;
    press(duration);
    expect(mute).toHaveBeenCalledOnce();
    expect(
      [...document.querySelectorAll('.avatar-context-submenu button')].map(
        (button) => button.textContent,
      ),
    ).toEqual(['10 分钟', '1 小时', '12 小时', '1 天']);
    press(document.querySelector('button[title="解除禁言"]')!);
    expect(mute).toHaveBeenLastCalledWith('unmute');
    expect(close).not.toHaveBeenCalled();
    press(host);
    expect(close).toHaveBeenCalledOnce();
  });

  it('头像菜单触控点击 @Ta 关闭后渲染透明遮罩并吞掉同手势尾随兼容 click，不影响下一次主动点击', () => {
    vi.useFakeTimers();
    try {
      const openProfile = vi.fn();
      const close = vi.fn();
      const mention = vi.fn(() => {
        act(() => render(false));
      });
      const render = (open: boolean) =>
        root.render(
          createElement(
            'div',
            null,
            createElement('button', {
              className: 'message-avatar-button',
              onClick: openProfile,
            }),
            open
              ? createElement(AvatarContextMenu, {
                  state: {
                    x: 20,
                    y: 20,
                    anchor: null,
                    sender: {
                      id: 'sample',
                      identityLabel: 'QQ',
                      identityValue: '10000',
                      username: '示例',
                      displayName: '示例',
                      avatarUrl: null,
                    },
                  },
                  onClose: close,
                  onMention: mention,
                  onPoke: vi.fn(),
                })
              : null,
          ),
        );
      act(() => render(true));
      expect(document.querySelector('.avatar-context-menu-scrim')).not.toBeNull();
      const mentionButton = document.querySelector<HTMLButtonElement>(
        '.avatar-context-menu button[title="在输入框里 @ 这个人"]',
      )!;
      const avatarButton = host.querySelector<HTMLButtonElement>('.message-avatar-button')!;
      press(mentionButton, 'touch');
      expect(mention).toHaveBeenCalledOnce();
      expect(document.querySelector('.avatar-context-menu-scrim')).toBeNull();

      // 菜单卸载后 iOS WKWebView 若向底层头像补发兼容 click（无新 pointerdown），必须被吞掉。
      act(() => {
        avatarButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(openProfile).not.toHaveBeenCalled();

      // 下一次主动轻点（带新的主 pointerdown）正常打开名片。
      act(() => render(true));
      press(
        document.querySelector('.avatar-context-menu button[title="在输入框里 @ 这个人"]')!,
        'touch',
      );
      act(() => {
        avatarButton.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            pointerType: 'touch',
            isPrimary: true,
          }),
        );
        avatarButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(openProfile).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('消息菜单点外关闭，复制按钮正常执行', () => {
    const close = vi.fn();
    const copy = vi.fn();
    act(() => {
      root.render(
        createElement(
          'div',
          null,
          createElement('section', {
            className: 'weq-forward-window',
            role: 'dialog',
            style: { zIndex: 1200 },
            'aria-label': '聊天记录',
          }),
          createElement(MessageContextMenu, {
            state: { message: createTemplateDemoData().messages[0]!, x: 20, y: 20 },
            onCopy: copy,
            onClose: close,
          }),
        ),
      );
    });
    press(document.querySelector('.message-context-menu [aria-label="复制"]')!);
    expect(copy).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    press(host.querySelector('[aria-label="聊天记录"]')!);
    expect(close).toHaveBeenCalledOnce();
  });

  it('账号菜单在外部控件阻止冒泡时也关闭', () => {
    const account = {
      key: 'sample',
      configId: 'sample',
      uin: '10000',
      name: '示例账号',
      hasName: true,
      avatarUrl: null,
    };
    act(() => {
      root.render(
        createElement(AccountSelector, {
          accounts: [account, { ...account, key: 'other', uin: '10001' }],
          selected: account,
          onSelect: vi.fn(),
          onDeleteAccount: vi.fn(),
        }),
      );
    });
    act(() => {
      document
        .querySelector('.weq-account-select')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[role="menu"][aria-label="账号操作"]')).not.toBeNull();
    host.addEventListener('pointerdown', (event) => event.stopPropagation());
    host.addEventListener('mousedown', (event) => event.stopPropagation());
    press(host);
    expect(document.querySelector('[role="menu"][aria-label="账号操作"]')).toBeNull();
  });

  it('点击父层只关闭菜单，不关闭父窗或触发背后的按钮', () => {
    const parentClose = vi.fn();
    const close = vi.fn();
    const action = vi.fn();
    act(() => {
      root.render(
        createElement(
          OverlayLayer,
          { onClose: parentClose },
          createElement('button', { className: 'parent-action', onClick: action }),
          createElement(ConversationActionsMenu, {
            x: 20,
            y: 20,
            actions: [],
            onClose: close,
          }),
        ),
      );
    });
    press(document.querySelector('.parent-action')!);
    expect(close).toHaveBeenCalledOnce();
    expect(parentClose).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  });

  it('无关容器或退出快照滚动不会误关菜单，仅包含锚点的容器或根文档滚动才关闭', () => {
    const closeWithoutAnchor = vi.fn();
    const unrelated = document.createElement('div');
    const exiting = document.createElement('div');
    exiting.className = 'weq-surface-exiting';
    const exitingScroll = document.createElement('div');
    exiting.append(exitingScroll);
    host.append(unrelated, exiting);

    act(() => {
      root.render(
        createElement(ConversationActionsMenu, {
          x: 20,
          y: 20,
          actions: [{ label: '重要消息', icon: null, action: vi.fn() }],
          onClose: closeWithoutAnchor,
        }),
      );
    });
    act(() => {
      unrelated.dispatchEvent(new Event('scroll'));
      exitingScroll.dispatchEvent(new Event('scroll'));
    });
    expect(closeWithoutAnchor).not.toHaveBeenCalled();
    act(() => {
      document.dispatchEvent(new Event('scroll'));
    });
    expect(closeWithoutAnchor).toHaveBeenCalledOnce();

    const closeWithAnchor = vi.fn();
    const list = document.createElement('div');
    const row = document.createElement('button');
    list.append(row);
    host.append(list);
    act(() => {
      root.render(
        createElement(ConversationActionsMenu, {
          x: 20,
          y: 20,
          scrollAnchor: row,
          actions: [{ label: '置顶', icon: null, action: vi.fn() }],
          onClose: closeWithAnchor,
        }),
      );
    });
    act(() => {
      unrelated.dispatchEvent(new Event('scroll'));
      exitingScroll.dispatchEvent(new Event('scroll'));
    });
    expect(closeWithAnchor).not.toHaveBeenCalled();
    act(() => {
      list.dispatchEvent(new Event('scroll'));
    });
    expect(closeWithAnchor).toHaveBeenCalledOnce();
  });
});
