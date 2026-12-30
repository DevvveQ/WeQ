// @vitest-environment node
import type { MouseEvent as ReactMouseEvent } from 'react';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ForceClickRequest } from '../src/shared/force_click';
import { installForceClick } from '../src/renderer/src/lib/forceClick';
import {
  activateProfile,
  trackProfileTouch,
  type ProfileShortcut,
} from '../src/renderer/src/lib/profileClick';
import { grayTipProfileTarget } from '../src/renderer/src/lib/grayTipProfile';
import { directPokePeerId } from '../src/renderer/src/lib/chatNavigation';
import { createTemplateDemoData } from './support/templateDemoData';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function createGestureFixture({
  orientation = 'portrait',
}: {
  orientation?: 'portrait' | 'landscape';
} = {}) {
  const win = new Window({
    width: orientation === 'landscape' ? 1024 : 390,
    height: orientation === 'landscape' ? 600 : 844,
  });
  win.setTimeout = globalThis.setTimeout.bind(globalThis) as typeof win.setTimeout;
  win.clearTimeout = globalThis.clearTimeout.bind(globalThis) as typeof win.clearTimeout;
  vi.stubGlobal('MouseEvent', win.MouseEvent);
  vi.stubGlobal('PointerEvent', win.PointerEvent);
  vi.stubGlobal('Text', win.Text);
  vi.stubGlobal('getComputedStyle', win.getComputedStyle.bind(win));

  const matchMedia = (query: string) =>
    ({
      matches:
        query === '(orientation: landscape)'
          ? orientation === 'landscape'
          : query === '(any-hover: hover)',
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }) as unknown as MediaQueryList;
  win.matchMedia = matchMedia;

  const doc = win.document;
  doc.body.innerHTML = `<button id="avatar" data-weq-force-click="profile">头像</button>`;
  const avatar = doc.getElementById('avatar')!;
  avatar.getBoundingClientRect = () =>
    ({
      left: 80,
      top: 80,
      right: 120,
      bottom: 120,
      width: 40,
      height: 40,
      x: 80,
      y: 80,
      toJSON() {},
    }) as DOMRect;
  (doc as unknown as { elementFromPoint: () => Element }).elementFromPoint = () => avatar;

  let forceHandler: ((request: ForceClickRequest) => boolean) | undefined;
  const stopTouch = trackProfileTouch(doc as unknown as Document);
  const stopForce = installForceClick(win as unknown as globalThis.Window, (cb) => {
    forceHandler = cb;
    return () => {
      forceHandler = undefined;
    };
  });

  const openProfile = vi.fn();
  const openChat = vi.fn();
  const poke = vi.fn();
  let shortcut: ProfileShortcut | undefined = { openChat, poke };

  avatar.addEventListener('click', (nativeEvent) => {
    const synthetic = {
      currentTarget: avatar,
      target: avatar,
      nativeEvent,
      detail: (nativeEvent as MouseEvent).detail,
      clientX: (nativeEvent as MouseEvent).clientX,
      clientY: (nativeEvent as MouseEvent).clientY,
      timeStamp: nativeEvent.timeStamp,
      stopPropagation: () => nativeEvent.stopPropagation(),
      preventDefault: () => nativeEvent.preventDefault(),
    } as unknown as ReactMouseEvent<Element>;
    activateProfile(synthetic, openProfile, shortcut);
  });

  const trust = <T extends Event>(event: T, timeStamp: number): T => {
    Object.defineProperty(event, 'isTrusted', { value: true });
    Object.defineProperty(event, 'timeStamp', { value: timeStamp });
    return event;
  };

  const tapOrClick = (
    pointerType: 'mouse' | 'pen' | 'touch',
    {
      x = 100,
      y = 100,
      timeStamp = 1000,
      detail = 1,
      clickPointerType = pointerType,
    }: {
      x?: number;
      y?: number;
      timeStamp?: number;
      detail?: number;
      clickPointerType?: string;
    } = {},
  ) => {
    const down = trust(
      new win.PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        pointerType,
        button: 0,
        clientX: x,
        clientY: y,
      }),
      timeStamp,
    );
    avatar.dispatchEvent(down);
    const up = trust(
      new win.PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        pointerType,
        button: 0,
        clientX: x,
        clientY: y,
      }),
      timeStamp + 10,
    );
    avatar.dispatchEvent(up);
    const click = trust(
      new win.MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        button: 0,
        detail,
        clientX: x,
        clientY: y,
      }),
      timeStamp + 15,
    );
    Object.defineProperty(click, 'pointerType', { value: clickPointerType });
    avatar.dispatchEvent(click);
  };

  const forceClick = (x = 100, y = 100) => {
    avatar.dispatchEvent(
      trust(
        new win.PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          pointerId: 1,
          pointerType: 'mouse',
          button: 0,
          clientX: x,
          clientY: y,
        }),
        1000,
      ),
    );
    return forceHandler?.({ id: 1, x, y, deadline: Date.now() + 250 }) ?? false;
  };

  return {
    win,
    openProfile,
    openChat,
    poke,
    setShortcut: (next: ProfileShortcut | undefined) => {
      shortcut = next;
    },
    tapOrClick,
    forceClick,
    cleanup: () => {
      stopTouch();
      stopForce();
      win.close();
    },
  };
}

describe('activateProfile 按输入源分流（不受横竖屏与 Remote 影响）', () => {
  it.each(['portrait', 'landscape'] as const)(
    '鼠标在 %s 视口下单击立开名片、双击进会话且不触发戳一戳',
    (orientation) => {
      const f = createGestureFixture({ orientation });
      try {
        f.tapOrClick('mouse', { timeStamp: 1000, detail: 1 });
        expect(f.openProfile).toHaveBeenCalledTimes(1);
        expect(f.openChat).not.toHaveBeenCalled();
        expect(f.poke).not.toHaveBeenCalled();

        f.tapOrClick('mouse', { timeStamp: 1120, detail: 2 });
        expect(f.openChat).toHaveBeenCalledTimes(1);
        expect(f.poke).not.toHaveBeenCalled();
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(['portrait', 'landscape'] as const)(
    '触控笔在 %s 视口下归入指针侧（含 WebKit 把 click 标为空串的场景）',
    (orientation) => {
      const f = createGestureFixture({ orientation });
      try {
        f.tapOrClick('pen', { timeStamp: 1000, detail: 1, clickPointerType: '' });
        expect(f.openProfile).toHaveBeenCalledTimes(1);

        f.tapOrClick('pen', { timeStamp: 1120, detail: 2, clickPointerType: '' });
        expect(f.openChat).toHaveBeenCalledTimes(1);
        expect(f.poke).not.toHaveBeenCalled();
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(['portrait', 'landscape'] as const)(
    '触屏在 %s 视口下支持戳一戳时等待双击窗再开名片，双击仅发戳一戳不进会话',
    (orientation) => {
      vi.useFakeTimers();
      const f = createGestureFixture({ orientation });
      try {
        f.tapOrClick('touch', { timeStamp: 1000, detail: 1, clickPointerType: 'mouse' });
        expect(f.openProfile).not.toHaveBeenCalled();

        vi.advanceTimersByTime(380);
        expect(f.openProfile).toHaveBeenCalledTimes(1);

        f.tapOrClick('touch', { timeStamp: 2000, detail: 1, clickPointerType: 'mouse' });
        f.tapOrClick('touch', { x: 110, y: 100, timeStamp: 2200, detail: 2, clickPointerType: '' });
        expect(f.poke).toHaveBeenCalledTimes(1);
        expect(f.openChat).not.toHaveBeenCalled();
        expect(f.openProfile).toHaveBeenCalledTimes(1);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(['portrait', 'landscape'] as const)(
    '触屏在 %s 视口下无戳一戳动作时单击 0 延迟开名片，双击不退化为进会话',
    (orientation) => {
      const f = createGestureFixture({ orientation });
      try {
        f.setShortcut({ openChat: f.openChat });
        f.tapOrClick('touch', { timeStamp: 1000, detail: 1, clickPointerType: '' });
        expect(f.openProfile).toHaveBeenCalledTimes(1);

        f.tapOrClick('touch', { timeStamp: 1150, detail: 2, clickPointerType: '' });
        expect(f.openChat).not.toHaveBeenCalled();
        expect(f.poke).not.toHaveBeenCalled();
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(['portrait', 'landscape'] as const)(
    'macOS 触控板重按在 %s 视口下均直接进入会话',
    (orientation) => {
      const f = createGestureFixture({ orientation });
      try {
        expect(f.forceClick()).toBe(true);
        expect(f.openChat).toHaveBeenCalledTimes(1);
        expect(f.openProfile).not.toHaveBeenCalled();
        expect(f.poke).not.toHaveBeenCalled();

        f.setShortcut({ poke: f.poke });
        expect(f.forceClick()).toBe(false);
        expect(f.poke).not.toHaveBeenCalled();
      } finally {
        f.cleanup();
      }
    },
  );
  it('非主指针的 pointerdown/pointerup 不擦除主触屏松手记录', () => {
    vi.useFakeTimers();
    const f = createGestureFixture({ orientation: 'landscape' });
    try {
      const avatar = f.win.document.getElementById('avatar')!;
      const dispatch = (
        type: 'pointerdown' | 'pointerup',
        pointerType: 'touch' | 'mouse',
        isPrimary: boolean,
        pointerId: number,
        timeStamp: number,
      ) => {
        const event = new f.win.PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          isPrimary,
          pointerId,
          pointerType,
          button: 0,
          clientX: 100,
          clientY: 100,
        });
        Object.defineProperty(event, 'isTrusted', { value: true });
        Object.defineProperty(event, 'timeStamp', { value: timeStamp });
        avatar.dispatchEvent(event);
      };
      dispatch('pointerdown', 'touch', true, 1, 1000);
      dispatch('pointerup', 'touch', true, 1, 1010);
      // 副指针（双指/掌压）在主指针松手和合成 click 之间触发，不应清空触屏记录。
      dispatch('pointerdown', 'touch', false, 2, 1012);
      dispatch('pointerup', 'touch', false, 2, 1013);
      const click = new f.win.MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        button: 0,
        detail: 1,
        clientX: 100,
        clientY: 100,
      });
      Object.defineProperty(click, 'isTrusted', { value: true });
      Object.defineProperty(click, 'timeStamp', { value: 1015 });
      Object.defineProperty(click, 'pointerType', { value: '' });
      avatar.dispatchEvent(click);

      expect(f.openProfile).not.toHaveBeenCalled();
      vi.advanceTimersByTime(380);
      expect(f.openProfile).toHaveBeenCalledTimes(1);
    } finally {
      f.cleanup();
    }
  });
});

describe('grayTipProfileTarget 与 directPokePeerId 私聊上下文', () => {
  it('私聊灰条携带对端 pokePeerId，数据线与克隆会话不携带 pokePeerId', () => {
    const demo = createTemplateDemoData();
    const direct = demo.conversations.find((item) => item.type === 'direct')!;
    const self = { ...demo.user, id: 'self:10001', uid: 'u_self', identityValue: '10001' };
    const peer = { ...direct.otherUser, id: 'u_peer', identityLabel: 'QQ', identityValue: '10004' };
    const target = grayTipProfileTarget(
      ['self:10001'],
      '你',
      { ...direct, otherUser: peer },
      undefined,
      self,
    );
    expect(target).toMatchObject({
      identity: 'u_self',
      uin: '10001',
      pokePeerId: '10004',
    });

    const dataline = {
      ...direct,
      id: 'dataline:u_phone',
      otherUser: { ...peer, id: 'u_phone', identityLabel: '设备', identityValue: '我的手机' },
    };
    expect(directPokePeerId(dataline)).toBeUndefined();
    expect(
      grayTipProfileTarget(['self:10001'], '你', dataline, undefined, self)?.pokePeerId,
    ).toBeUndefined();

    const cloneDirect = {
      ...direct,
      otherUser: { ...peer, clone: true },
    };
    expect(directPokePeerId(cloneDirect)).toBeUndefined();
  });
});
