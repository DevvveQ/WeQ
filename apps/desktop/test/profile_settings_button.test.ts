import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ProfilePageHeader } from '../src/renderer/src/components/contactProfile/ProfilePageHeader';
import {
  ConversationSettingsNavigationContext,
  type ConversationSettingsRequest,
} from '../src/renderer/src/lib/conversationSettingsNavigation';
import { syncResponsiveLayout } from '../src/renderer/src/lib/responsiveLayout';

vi.mock('../src/renderer/src/components/ConversationSettingsDialog', () => ({
  ConversationSettingsDialog: () => null,
}));
const initialWidth = window.innerWidth;
const initialMatchMedia = window.matchMedia;
function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: query.includes('max-width: 760px') ? width <= 760 : false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  syncResponsiveLayout();
}
afterEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: initialWidth });
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: initialMatchMedia });
  syncResponsiveLayout();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
it.each(['c2c', 'group'] as const)(
  '%s 资料页桌面端右上角不显示关闭按钮，仅保留设置按钮且点击不离开资料',
  (kind) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    setViewportWidth(1200);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const navigate = vi.fn();
    const close = vi.fn();
    const request: ConversationSettingsRequest = {
      kind,
      conv: kind === 'group' ? '12345' : 'u_friend',
      title: '资料',
    };
    act(() =>
      root.render(
        h(
          ConversationSettingsNavigationContext.Provider,
          { value: navigate },
          h(ProfilePageHeader, {
            title: '资料',
            identity: '身份',
            onClose: close,
            conversationSettings: request,
          }),
        ),
      ),
    );
    const buttons = host.querySelectorAll<HTMLButtonElement>('.weq-profile-page-toolbar button');
    expect([...buttons].map((button) => button.title)).toEqual(['会话设置']);
    act(() => buttons[0].click());
    expect(close).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ ...request, anchor: buttons[0] }),
    );
    act(() => root.unmount());
  },
);
it('资料页单栏模式在标题左侧显示返回按钮并触发关闭', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setViewportWidth(390);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const close = vi.fn();
  act(() =>
    root.render(
      h(ProfilePageHeader, {
        title: '联系人资料',
        identity: '身份',
        onClose: close,
        closeLabel: '关闭资料',
      }),
    ),
  );
  const back = host.querySelector<HTMLButtonElement>('.weq-profile-page-back');
  expect(back).not.toBeNull();
  expect(back?.getAttribute('aria-label')).toBe('关闭资料');
  expect(back?.nextElementSibling?.tagName).toBe('STRONG');
  act(() => back!.click());
  expect(close).toHaveBeenCalledOnce();
  act(() => root.unmount());
});
