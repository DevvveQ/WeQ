// @vitest-environment jsdom
import { Window as HappyWindow } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';
import {
  getInputModality,
  installInputModality,
  setInputModality,
} from '../src/renderer/src/lib/inputModality';
import { focusToolPopup, openToolPopup } from '../src/renderer/src/hooks/useCompositionWindow';

const modality = (doc: Document = document) => doc.documentElement.dataset.weqInputModality;
const key = (key: string, shiftKey = false) =>
  document.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true }));

afterEach(() => {
  setInputModality('pointer');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('Esc 和 Enter 不把鼠标操作切成键盘导航，Tab 才点亮焦点提示', () => {
  setInputModality('pointer');
  key('Escape');
  key('Enter');
  expect(modality()).toBe('pointer');
  key('Tab');
  expect(modality()).toBe('keyboard');
  key('Enter');
  key('Escape');
  expect(modality()).toBe('keyboard');
});

it('Shift+Tab 同样启用键盘提示，下次指针操作恢复无外圈状态', () => {
  for (const eventName of ['pointerdown', 'mousedown', 'contextmenu']) {
    setInputModality('pointer');
    key('Tab', true);
    expect(modality(), eventName).toBe('keyboard');
    document.dispatchEvent(new MouseEvent(eventName, { bubbles: true }));
    expect(modality(), eventName).toBe('pointer');
  }
});

it('独立工具窗口继承当前输入模态，独立响应 Tab 与指针且再次聚焦同步主窗口模态', () => {
  const popup = new HappyWindow();
  const popupDoc = popup.document as unknown as Document;
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  setInputModality('pointer');
  document.documentElement.dataset.theme = 'dark';
  try {
    const opened = openToolPopup('weq-compose', 800, 600);
    expect(opened).toBe(popup);
    expect(popupDoc.documentElement.dataset.theme).toBe('dark');
    expect(getInputModality(popupDoc)).toBe('pointer');

    const cleanup = installInputModality(popupDoc, getInputModality(document));
    popupDoc.dispatchEvent(new popup.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(modality(popupDoc)).toBe('keyboard');
    expect(modality()).toBe('pointer');

    focusToolPopup('weq-compose', opened);
    expect(modality(popupDoc)).toBe('pointer');

    popupDoc.dispatchEvent(new popup.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(modality(popupDoc)).toBe('keyboard');
    popupDoc.dispatchEvent(new popup.Event('pointerdown', { bubbles: true }));
    expect(modality(popupDoc)).toBe('pointer');
    cleanup();
  } finally {
    delete document.documentElement.dataset.theme;
    popup.close();
  }
});
