import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement as h, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocationShareMap, type MapView } from '@renderer/im-template/template/locationShareMap';
import { LocationShareJoystick } from '@renderer/im-template/template/locationShareJoystick';
import { LocationPicker } from '@renderer/im-template/template/locationPicker';
import { LocationSharePanel } from '@renderer/im-template/template/locationSharePanel';
import { QqMessageContent } from '@renderer/components/QqMessageContent';
import { isLegacyShareLocationText } from '@renderer/components/QqShareLocation.shared';
import {
  ForwardCarrierContext,
  LocationShareEntryContext,
  type LocationShareEntryAction,
} from '@renderer/state/messageContext';

const start = vi.hoisted(() => vi.fn());
const stop = vi.hoisted(() => vi.fn());
const report = vi.hoisted(() => vi.fn());
const query = vi.hoisted(() => vi.fn());

vi.mock('@renderer/trpc/client', () => ({
  client: {
    account: {
      locationShareStop: { mutate: stop },
      locationShareStart: { mutate: start },
      locationShareReport: { mutate: report },
      locationShareQuery: { query },
    },
  },
}));

afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

function stubResizeObserver(width = 420, height = 280) {
  class FakeResizeObserver {
    constructor(private readonly cb: ResizeObserverCallback) {}
    observe(target: Element) {
      Object.defineProperty(target, 'clientWidth', { configurable: true, value: width });
      Object.defineProperty(target, 'clientHeight', { configurable: true, value: height });
      this.cb([], this as unknown as ResizeObserver);
    }
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
}

describe('LocationShareMap 缩放与成员交互', () => {
  it('点击 +/- 缩放按钮不会被地图 pointer capture 拦截，且瓦片始终使用整数 zoom', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubResizeObserver(400, 260);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onViewChange = vi.fn();
    let currentView: MapView = { lng: 116.397428, lat: 39.90923, zoom: 15.4 };

    try {
      act(() => {
        root.render(
          h(LocationShareMap, {
            view: currentView,
            onViewChange: (next) => {
              currentView = next;
              onViewChange(next);
            },
            members: [],
          }),
        );
      });

      const mapEl = host.querySelector<HTMLDivElement>('.lbs-map')!;
      const captureSpy = vi.fn();
      mapEl.setPointerCapture = captureSpy;

      // 即使传入小数 zoom，瓦片地址也必须使用整数 z=15，并保持平滑缩放矩阵
      const tiles = [...host.querySelectorAll<HTMLImageElement>('.lbs-map-tile')];
      expect(tiles.length).toBeGreaterThan(0);
      for (const tile of tiles) {
        expect(tile.src).toContain('z=15&');
      }
      const tileLayer = host.querySelector<HTMLElement>('.lbs-map-tiles')!;
      expect(tileLayer.style.transform).toContain('scale(');

      const plusBtn = host.querySelector<HTMLButtonElement>('button[title="放大"]')!;
      const minusBtn = host.querySelector<HTMLButtonElement>('button[title="缩小"]')!;
      act(() => {
        plusBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
        plusBtn.click();
      });
      expect(captureSpy).not.toHaveBeenCalled();
      expect(onViewChange).toHaveBeenCalledWith(expect.objectContaining({ zoom: 16 }));

      // 模拟宿主不更新 prop 的单测场景时，viewRef 已先同步为 16，再次点缩小应回落到 15；
      // 同步回传 15.4 后再点缩小应落到 14。
      act(() => {
        root.render(
          h(LocationShareMap, {
            view: { lng: 116.397428, lat: 39.90923, zoom: 15.4 },
            onViewChange: (next) => {
              currentView = next;
              onViewChange(next);
            },
            members: [],
          }),
        );
      });
      act(() => {
        minusBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
        minusBtn.click();
      });
      expect(captureSpy).not.toHaveBeenCalled();
      expect(onViewChange).toHaveBeenLastCalledWith(expect.objectContaining({ zoom: 14 }));
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('双击空白地图放大一级；纯横向滚轮(deltaY=0)不触发缩放，触控板捏合与滚轮连续无极缩放', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubResizeObserver(400, 260);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let currentView: MapView = { lng: 116.397428, lat: 39.90923, zoom: 15 };
    const onViewChange = vi.fn((next: MapView) => {
      currentView = next;
    });
    const renderMap = (pickEnabled = false) => {
      root.render(
        h(LocationShareMap, {
          view: currentView,
          onViewChange: (next) => {
            onViewChange(next);
            renderMap(pickEnabled);
          },
          members: [],
          pickEnabled,
        }),
      );
    };

    try {
      act(() => renderMap(false));
      const mapEl = host.querySelector<HTMLDivElement>('.lbs-map')!;
      const horizEvent = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaX: 40,
        deltaY: 0,
      });
      act(() => {
        mapEl.dispatchEvent(horizEvent);
      });
      expect(horizEvent.defaultPrevented).toBe(false);
      expect(onViewChange).not.toHaveBeenCalled();

      // 触控板双指捏合（ctrlKey=true）小步连续输入：立即生效，无阈值积压与冷却吞事件
      const makePinchWheel = (deltaY: number) => {
        const ev = new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          deltaY,
        });
        if (!ev.ctrlKey) {
          Object.defineProperty(ev, 'ctrlKey', { value: true });
        }
        return ev;
      };
      const pinchWheel1 = makePinchWheel(-10);
      const pinchWheel2 = makePinchWheel(-15);
      act(() => {
        mapEl.dispatchEvent(pinchWheel1);
        mapEl.dispatchEvent(pinchWheel2);
      });
      expect(pinchWheel1.defaultPrevented).toBe(true);
      expect(pinchWheel2.defaultPrevented).toBe(true);
      expect(currentView.zoom).toBeCloseTo(15.25, 4);

      // 普通纵向滚轮：连续缩放 0.5 级
      const vertEvent = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaY: -120,
      });
      act(() => {
        mapEl.dispatchEvent(vertEvent);
      });
      expect(vertEvent.defaultPrevented).toBe(true);
      expect(currentView.zoom).toBeCloseTo(15.75, 4);

      // Safari 触控板 gesturestart/gesturechange 同样连续无极缩放
      const makeGesture = (type: string, scale: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperties(ev, {
          scale: { value: scale },
          clientX: { value: 200 },
          clientY: { value: 130 },
        });
        return ev;
      };
      const gStart = makeGesture('gesturestart', 1);
      const gChange = makeGesture('gesturechange', 1.25);
      const gEnd = makeGesture('gestureend', 1.25);
      act(() => {
        mapEl.dispatchEvent(gStart);
        mapEl.dispatchEvent(gChange);
        mapEl.dispatchEvent(gEnd);
      });
      expect(gStart.defaultPrevented).toBe(true);
      expect(gChange.defaultPrevented).toBe(true);
      expect(currentView.zoom).toBeCloseTo(15.75 + Math.log2(1.25), 4);

      // 回到整数级后双击空白放大一级
      currentView = { lng: 116.397428, lat: 39.90923, zoom: 15 };
      act(() => renderMap(false));
      const callsBeforeDbl = onViewChange.mock.calls.length;
      act(() => {
        mapEl.dispatchEvent(
          new MouseEvent('dblclick', { bubbles: true, clientX: 200, clientY: 130 }),
        );
      });
      expect(onViewChange).toHaveBeenCalledTimes(callsBeforeDbl + 1);
      expect(currentView.zoom).toBe(16);

      // 选点模式下双击不触发放大
      act(() => renderMap(true));
      act(() => {
        mapEl.dispatchEvent(
          new MouseEvent('dblclick', { bubbles: true, clientX: 200, clientY: 130 }),
        );
      });
      expect(onViewChange).toHaveBeenCalledTimes(callsBeforeDbl + 1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('点击成员头像弹出详情卡（昵称、距离、新鲜度、逆地理大概地址）并支持触发跟随', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubResizeObserver(400, 260);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onFollow = vi.fn();
    const resolveAddress = vi.fn().mockResolvedValue('上海市黄浦区人民广场');
    let selectedId: string | null = null;

    const members = [
      {
        id: 'self',
        name: '我',
        longitude: 121.4737,
        latitude: 31.2304,
        isSelf: true,
      },
      {
        id: '20002',
        name: '小明',
        longitude: 121.4757,
        latitude: 31.2314,
        ageSeconds: 15,
      },
    ];

    const renderMap = () => {
      root.render(
        h(LocationShareMap, {
          view: { lng: 121.4747, lat: 31.2309, zoom: 16 },
          onViewChange: vi.fn(),
          members,
          selfPosition: { longitude: 121.4737, latitude: 31.2304 },
          selectedMemberId: selectedId,
          onSelectMember: (m) => {
            selectedId = m ? m.id : null;
            renderMap();
          },
          onFollowMember: onFollow,
          resolveAddress,
        }),
      );
    };

    try {
      act(() => renderMap());
      const memberBtns = [...host.querySelectorAll<HTMLButtonElement>('.lbs-map-member')];
      const peerBtn = memberBtns.find((btn) => btn.textContent?.includes('小明'))!;
      expect(peerBtn).toBeTruthy();

      await act(async () => {
        peerBtn.click();
      });

      const card = host.querySelector('.lbs-map-member-card')!;
      expect(card).toBeTruthy();
      expect(card.textContent).toContain('小明');
      expect(card.textContent).toContain('距我');
      expect(card.textContent).toContain('15 秒前更新');
      expect(card.textContent).toContain('上海市黄浦区人民广场');

      const followBtn = card.querySelector<HTMLButtonElement>('.lbs-map-card-btn')!;
      act(() => followBtn.click());
      expect(onFollow).toHaveBeenCalledWith(expect.objectContaining({ id: '20002', name: '小明' }));
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe('LocationSharePanel 初始选点、成员列表与收起保活', () => {
  it('idle 态自动静默探查房间（无「查房间」按钮与双按钮），可搜地点选定初始点并上报所选坐标', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    stubResizeObserver(440, 260);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const suggest = vi.fn().mockResolvedValue([
      {
        id: 'poi-1',
        title: '上海虹桥站',
        address: '申贵路1500号',
        region: '上海市闵行区',
        latitude: 31.19412,
        longitude: 121.32045,
      },
    ]);
    const reverse = vi.fn().mockResolvedValue({
      title: '上海虹桥站',
      address: '申贵路1500号',
      region: '上海市闵行区',
    });
    start.mockResolvedValue({ ok: true });
    stop.mockResolvedValue({ ok: true });
    report.mockResolvedValue({ ok: true, interval: 2 });
    query.mockResolvedValue({
      ok: true,
      status: 1,
      interval: 5,
      members: [{ uin: 20002, longitude: 121.325, latitude: 31.196, joinedAt: 1, reportedAt: 0 }],
    });

    try {
      await act(async () => {
        root.render(
          h(LocationSharePanel, {
            scene: 'c2c',
            peer: 20002,
            selfUin: 10001,
            selfName: '我',
            conversationName: '小明',
            members: [{ id: 'u_2', identityValue: '20002', displayName: '小明', avatarUrl: null }],
            location: { suggest, reverse },
          }),
        );
      });

      // 默认提示用户尚未选择初始位置，且不再存在手动「查房间」按钮和双发起按钮
      expect(host.querySelector('.lbs-start-point')?.textContent).toContain('北京天安门');
      expect(host.querySelector('.lbs-probe-btn')).toBeNull();
      expect(host.querySelectorAll('.lbs-idle-actions button')).toHaveLength(2);

      // 自动静默探查完成后，状态条与成员胶囊合一展示（不重复人名/人数），并把唯一主按钮切为「加入位置共享」
      expect(query).toHaveBeenCalledTimes(1);
      const statusBar = host.querySelector<HTMLElement>('.lbs-room-status')!;
      expect(statusBar.classList.contains('has-members')).toBe(true);
      expect(statusBar.querySelector('.lbs-room-status-text')?.textContent).toBe('正在共享位置');
      expect(statusBar.querySelector('.lbs-idle-members')?.textContent).toContain('小明');
      expect(statusBar.textContent?.match(/小明/g)).toHaveLength(1);
      const primaryBtn = host.querySelector<HTMLButtonElement>('.lbs-primary')!;
      expect(primaryBtn.textContent).toContain('加入位置共享');

      // 搜索并选择「上海虹桥站」
      const input = host.querySelector<HTMLInputElement>('.lbs-search input')!;
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, '虹桥');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(suggest).toHaveBeenCalled();

      const item = host.querySelector<HTMLButtonElement>('.lbs-suggest-item')!;
      act(() => item.click());
      expect(host.querySelector('.lbs-start-point')?.textContent).toContain('上海虹桥站');

      // 点击唯一主按钮，发送的是上海虹桥站坐标且自动走 join: true
      await act(async () => {
        primaryBtn.click();
      });
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          join: true,
          longitude: 121.32045,
          latitude: 31.19412,
        }),
      );
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('共享进行中展示等待坐标成员、默认折叠摇杆，收起浮层保持心跳且 stopRef 可显式停止', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    stubResizeObserver(440, 260);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const stopRef = createRef<(() => void) | null>();
    const onActiveChange = vi.fn();

    start.mockResolvedValue({ ok: true });
    stop.mockResolvedValue({ ok: true });
    report.mockResolvedValue({ ok: true, interval: 2 });
    query.mockResolvedValue({
      ok: true,
      status: 1,
      interval: 5,
      members: [
        { uin: 10001, longitude: 121.47, latitude: 31.23, joinedAt: 1, reportedAt: 0 },
        { uin: 20002, longitude: 121.49, latitude: 31.24, joinedAt: 1, reportedAt: 0 },
        { uin: 30003, longitude: 0, latitude: 0, joinedAt: 1, reportedAt: 0 },
      ],
    });

    const renderPanel = (collapsed: boolean) => {
      root.render(
        h(LocationSharePanel, {
          scene: 'group',
          peer: 70001,
          selfUin: 10001,
          selfName: '我',
          conversationName: '测试群',
          members: [
            { id: 'u_2', identityValue: '20002', displayName: '小红', avatarUrl: null },
            { id: 'u_3', identityValue: '30003', displayName: '小蓝', avatarUrl: null },
          ],
          collapsed,
          onActiveChange,
          stopRef,
        }),
      );
    };

    try {
      await act(async () => renderPanel(false));
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.lbs-primary')!.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });

      // 摇杆默认折叠；展开后同时渲染无极速度滑条并支持连续调速且持久化
      expect(host.querySelector('.lbs-joystick')).toBeNull();
      const joystickToggle = [...host.querySelectorAll<HTMLButtonElement>('.lbs-map-action')].find(
        (btn) => btn.textContent?.includes('摇杆'),
      )!;
      act(() => joystickToggle.click());
      expect(host.querySelector('.lbs-joystick')).not.toBeNull();
      const speedSlider = host.querySelector<HTMLInputElement>('.lbs-speed-slider')!;
      expect(speedSlider).not.toBeNull();
      expect(host.querySelector('.lbs-speed-readout')?.textContent).toContain('km/h');
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(speedSlider, '850');
        speedSlider.dispatchEvent(new Event('input', { bubbles: true }));
        speedSlider.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(Number(window.localStorage.getItem('weq:location-share:speed'))).toBeGreaterThan(20);

      // 参与成员栏包含自己、已定位的小红、等待上报的小蓝
      const chips = [...host.querySelectorAll<HTMLButtonElement>('.lbs-member-chip')];
      expect(chips.length).toBe(3);
      const waitingChip = chips.find((c) => c.textContent?.includes('小蓝'))!;
      expect(waitingChip.textContent).toContain('等待上报');
      act(() => waitingChip.click());
      expect(host.querySelector('.lbs-waiting-note')?.textContent).toContain(
        '正在等待 小蓝 上报位置',
      );

      // 首次拿到他人坐标后已自动适配视野并取消「跟随我」高亮
      const recenterBtn = [...host.querySelectorAll<HTMLButtonElement>('.lbs-map-action')].find(
        (btn) => btn.textContent?.includes('回到我'),
      )!;
      expect(recenterBtn.classList.contains('is-on')).toBe(false);

      // 点「回到我」重新跟随，点击 +/- 缩放按钮保持跟随，再点「看全部」应同步取消跟随且瓦片 zoom 为整数
      act(() => recenterBtn.click());
      expect(recenterBtn.classList.contains('is-on')).toBe(true);
      const plusBtn = host.querySelector<HTMLButtonElement>('button[title="放大"]')!;
      act(() => plusBtn.click());
      expect(recenterBtn.classList.contains('is-on')).toBe(true);

      const fitAllBtn = [...host.querySelectorAll<HTMLButtonElement>('.lbs-map-action')].find(
        (btn) => btn.textContent?.includes('看全部'),
      )!;
      act(() => fitAllBtn.click());
      expect(recenterBtn.classList.contains('is-on')).toBe(false);
      const tileImgs = [...host.querySelectorAll<HTMLImageElement>('.lbs-map-tile')];
      expect(tileImgs.length).toBeGreaterThan(0);
      for (const img of tileImgs) {
        expect(img.src).toMatch(/z=\d+&/);
      }

      // 下一次查询中小蓝上报了有效坐标，waitingHint 应自动消失
      query.mockResolvedValue({
        ok: true,
        status: 1,
        interval: 5,
        members: [
          { uin: 10001, longitude: 121.47, latitude: 31.23, joinedAt: 1, reportedAt: 0 },
          { uin: 20002, longitude: 121.49, latitude: 31.24, joinedAt: 1, reportedAt: 0 },
          { uin: 30003, longitude: 121.48, latitude: 31.235, joinedAt: 1, reportedAt: 0 },
        ],
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5100);
      });
      expect(host.querySelector('.lbs-waiting-note')).toBeNull();

      expect(onActiveChange).toHaveBeenLastCalledWith({ active: true, memberCount: 3 });

      // 注入真实 location-share.css 校验收起时 computed display 确实为 none（不被 .is-active 覆盖）
      const styleEl = document.createElement('style');
      styleEl.textContent = readFileSync(
        resolve(process.cwd(), 'src/renderer/src/im-template/styles/location-share.css'),
        'utf8',
      );
      document.head.appendChild(styleEl);
      try {
        const panelEl = host.querySelector<HTMLElement>('.lbs-panel')!;
        expect(getComputedStyle(panelEl).display).toBe('flex');

        // 收起浮层：不发 stop，真正隐藏，且继续周期上报
        const reportCountBeforeCollapse = report.mock.calls.length;
        act(() => renderPanel(true));
        expect(panelEl.classList.contains('is-collapsed')).toBe(true);
        expect(getComputedStyle(panelEl).display).toBe('none');
        expect(stop).not.toHaveBeenCalled();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(2500);
        });
        expect(report.mock.calls.length).toBeGreaterThan(reportCountBeforeCollapse);
      } finally {
        styleEl.remove();
      }

      // 通过顶部状态条暴露的 stopRef 显式停止
      await act(async () => {
        stopRef.current?.();
      });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(onActiveChange).toHaveBeenLastCalledWith({ active: false, memberCount: 0 });
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('停止共享后清理陈旧 roomProbe 快照与选点搜索词；idle 点击房间成员胶囊可预览位置而不篡改起点', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    stubResizeObserver(440, 260);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    start.mockResolvedValue({ ok: true });
    stop.mockResolvedValue({ ok: true });
    report.mockResolvedValue({ ok: true, interval: 2 });
    query.mockResolvedValue({
      ok: true,
      status: 1,
      interval: 5,
      members: [{ uin: 20002, longitude: 121.4737, latitude: 31.2304, joinedAt: 1, reportedAt: 0 }],
    });

    try {
      await act(async () => {
        root.render(
          h(LocationSharePanel, {
            scene: 'c2c',
            peer: 20002,
            selfUin: 10001,
            selfName: '我',
            conversationName: '小明',
            members: [{ id: 'u_2', identityValue: '20002', displayName: '小明', avatarUrl: null }],
            location: {
              suggest: vi.fn().mockResolvedValue([]),
              reverse: vi.fn().mockResolvedValue({ title: '', address: '', region: '' }),
            },
          }),
        );
      });

      // idle 态自动探查后，可点击已定位成员胶囊预览位置，但起点仍是默认起点
      const idleMemberBtn = host.querySelector<HTMLButtonElement>('button.lbs-idle-member-pill')!;
      expect(idleMemberBtn).toBeTruthy();
      act(() => idleMemberBtn.click());
      expect(host.querySelector('.lbs-start-point')?.textContent).toContain('北京天安门');

      // 点击主按钮进入共享 -> 打开「设位置」输入搜索词 -> 取消选点 -> 停止共享
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.lbs-primary')!.click();
      });
      const pickBtn = [...host.querySelectorAll<HTMLButtonElement>('.lbs-map-action')].find((btn) =>
        btn.textContent?.includes('设位置'),
      )!;
      act(() => pickBtn.click());
      const activeSearch = host.querySelector<HTMLInputElement>('.lbs-search input')!;
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(activeSearch, '外滩');
        activeSearch.dispatchEvent(new Event('input', { bubbles: true }));
      });
      // 取消选点后重开「设位置」，旧搜索词已清空
      act(() => pickBtn.click());
      act(() => pickBtn.click());
      expect(host.querySelector<HTMLInputElement>('.lbs-search input')?.value).toBe('');

      // 停止共享回到 idle 后，不再残留旧的 roomProbe 成员胶囊
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.lbs-stop')!.click();
      });
      expect(host.querySelector('.lbs-idle-members')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe('LocationShareJoystick 触屏滑远与抗中断', () => {
  it('触屏大幅滑出底座且捕获不可用时仍经 window 连续追踪，忽略副手指并在抬手/取消时归零', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onMove = vi.fn();

    try {
      act(() => {
        root.render(h(LocationShareJoystick, { onMove }));
      });
      const joy = host.querySelector<HTMLDivElement>('.lbs-joystick')!;
      expect(joy.hasAttribute('data-no-swipe-back')).toBe(true);
      expect(joy.hasAttribute('data-no-touch-context-menu')).toBe(true);

      vi.spyOn(joy, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 200, 96, 96));
      // 模拟部分 WebView setPointerCapture 抛错的场景
      joy.setPointerCapture = vi.fn(() => {
        throw new Error('NotSupportedError');
      });

      // 主手指在圆心按下
      act(() => {
        joy.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            pointerId: 11,
            pointerType: 'touch',
            isPrimary: true,
            clientX: 148,
            clientY: 248,
          }),
        );
      });
      expect(joy.classList.contains('is-dragging')).toBe(true);

      // 副手指同时触碰应被忽略，不影响主手指
      act(() => {
        joy.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            pointerId: 22,
            pointerType: 'touch',
            isPrimary: false,
            clientX: 100,
            clientY: 200,
          }),
        );
      });

      // 主手指瞬间大幅滑出圆盘外（向右远超 5 倍半径）：window 级监听仍准确输出 (1, 0)
      act(() => {
        window.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            pointerId: 11,
            pointerType: 'touch',
            isPrimary: true,
            clientX: 600,
            clientY: 248,
          }),
        );
      });
      expect(onMove).toHaveBeenLastCalledWith(1, 0);

      // 再甩到很远的上方：应平稳切到 (0, -1)
      act(() => {
        window.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            pointerId: 11,
            pointerType: 'touch',
            isPrimary: true,
            clientX: 148,
            clientY: -300,
          }),
        );
      });
      expect(onMove).toHaveBeenLastCalledWith(0, -1);

      // 副手指抬起不打断主手指
      act(() => {
        window.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            pointerId: 22,
            pointerType: 'touch',
          }),
        );
      });
      expect(joy.classList.contains('is-dragging')).toBe(true);

      // 主手指抬手（即使在窗口外）立即释放并归零
      act(() => {
        window.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            pointerId: 11,
            pointerType: 'touch',
          }),
        );
      });
      expect(joy.classList.contains('is-dragging')).toBe(false);
      expect(onMove).toHaveBeenLastCalledWith(0, 0);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe('位置共享消息入口识别与点击加入', () => {
  it('识别 [位置共享]请在新版手机QQ查看。 兼容文本', () => {
    expect(isLegacyShareLocationText('[位置共享]请在新版手机QQ查看。')).toBe(true);
    expect(isLegacyShareLocationText('  [位置共享] 请在新版手机QQ查看  ')).toBe(true);
    expect(isLegacyShareLocationText('普通文本消息')).toBe(false);
    expect(isLegacyShareLocationText('[位置共享] 大家好')).toBe(false);
  });

  it('兼容文本和 SHARE_LOCATION 卡片均可点击打开位置共享，合并转发内降级为只读展示', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const open = vi.fn();
    const entry: LocationShareEntryAction = { open, active: false, disabledReason: null };

    try {
      // 1) 纯文本兼容提示 [位置共享]请在新版手机QQ查看。
      act(() => {
        root.render(
          h(
            LocationShareEntryContext.Provider,
            { value: entry },
            h(QqMessageContent, {
              elements: [{ type: 'text', data: { textContent: '[位置共享]请在新版手机QQ查看。' } }],
              sendTimeMs: 1700000000000,
              msgId: 'm1',
            }),
          ),
        );
      });
      const legacyCard = host.querySelector<HTMLElement>(
        '.weq-share-location-card.is-interactive',
      )!;
      expect(legacyCard).toBeTruthy();
      expect(legacyCard.textContent).toContain('点击加入共享');
      act(() => legacyCard.click());
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'join' }));

      // 2) SHARE_LOCATION + 重复兜底文本只渲染一张卡片
      act(() => {
        root.render(
          h(
            LocationShareEntryContext.Provider,
            { value: entry },
            h(QqMessageContent, {
              elements: [
                { type: 'shareLocation', data: { shareLocationText: '发起了位置共享' } },
                { type: 'text', data: { textContent: '[位置共享]请在新版手机QQ查看。' } },
              ],
              sendTimeMs: 1700000000000,
              msgId: 'm2',
            }),
          ),
        );
      });
      const cards = host.querySelectorAll('.weq-share-location-card');
      expect(cards.length).toBe(1);
      act(() => (cards[0] as HTMLElement).click());
      expect(open).toHaveBeenCalledTimes(2);

      // 3) 合并转发详情内不触发当前会话加入
      act(() => {
        root.render(
          h(
            ForwardCarrierContext.Provider,
            { value: { msgId: 'carrier-1', kind: 'group' } },
            h(
              LocationShareEntryContext.Provider,
              { value: entry },
              h(QqMessageContent, {
                elements: [
                  { type: 'shareLocation', data: { shareLocationText: '发起了位置共享' } },
                ],
                sendTimeMs: 1700000000000,
                msgId: 'm3',
              }),
            ),
          ),
        );
      });
      const forwardedCard = host.querySelector<HTMLElement>('.weq-share-location-card')!;
      expect(forwardedCard.classList.contains('is-interactive')).toBe(false);
      act(() => forwardedCard.click());
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('LocationShareMap 双指连续捏合松手不回弹、跨级保留底图过渡，且松手回落单指不误触发选点', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubResizeObserver();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let currentView: MapView = { lng: 116.397428, lat: 39.90923, zoom: 15 };
    const onPick = vi.fn();

    const renderMap = () => {
      root.render(
        h(LocationShareMap, {
          view: currentView,
          onViewChange: (next) => {
            currentView = next;
            renderMap();
          },
          members: [
            {
              id: 'self',
              name: '我',
              longitude: 116.397428,
              latitude: 39.90923,
              isSelf: true,
            },
          ],
          pickEnabled: true,
          onPick,
        }),
      );
    };

    try {
      act(renderMap);
      const mapEl = host.querySelector<HTMLElement>('.lbs-map')!;
      vi.spyOn(mapEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300));
      Object.defineProperty(mapEl, 'clientWidth', { configurable: true, value: 400 });
      Object.defineProperty(mapEl, 'clientHeight', { configurable: true, value: 300 });
      mapEl.setPointerCapture = vi.fn();
      mapEl.hasPointerCapture = vi.fn(() => true);
      mapEl.releasePointerCapture = vi.fn();

      const dispatchPointer = (
        type: string,
        pointerId: number,
        clientX: number,
        clientY: number,
      ) => {
        const ev = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
        Object.defineProperties(ev, {
          pointerId: { value: pointerId },
          pointerType: { value: 'touch' },
          button: { value: 0 },
          clientX: { value: clientX },
          clientY: { value: clientY },
        });
        mapEl.dispatchEvent(ev);
      };

      // 先让 z=15 初始瓦片加载完成，以便跨级时验证 underlay 垫底过渡
      act(() => {
        for (const img of host.querySelectorAll<HTMLImageElement>('.lbs-map-tile')) {
          img.dispatchEvent(new Event('load'));
        }
      });

      // 双指落下：间距 100px，外扩到 135px（非整数倍率 ~15.43）
      act(() => {
        dispatchPointer('pointerdown', 1, 150, 150);
        dispatchPointer('pointerdown', 2, 250, 150);
        dispatchPointer('pointermove', 2, 285, 150);
      });
      const expectedMidZoom = 15 + Math.log2(1.35);
      expect(currentView.zoom).toBeCloseTo(expectedMidZoom, 4);

      // 停在非整数级松手：必须稳定停留在 ~15.43，不能回弹回 15
      act(() => {
        dispatchPointer('pointerup', 2, 285, 150);
        dispatchPointer('pointerup', 1, 150, 150);
      });
      expect(currentView.zoom).toBeCloseTo(expectedMidZoom, 4);
      expect(onPick).not.toHaveBeenCalled();

      // 继续双指外扩跨越 15.65 迟滞阈值到 ~16.2：活跃层切到 z=16，旧层 z=15 作为 underlay 垫底
      act(() => {
        dispatchPointer('pointerdown', 3, 150, 150);
        dispatchPointer('pointerdown', 4, 250, 150);
        dispatchPointer('pointermove', 3, 115, 150);
        dispatchPointer('pointermove', 4, 285, 150);
      });
      expect(currentView.zoom).toBeGreaterThan(16);
      const activeLayer = host.querySelector<HTMLElement>('.lbs-map-tiles:not(.is-underlay)')!;
      const underlayLayer = host.querySelector<HTMLElement>('.lbs-map-tiles.is-underlay');
      expect(activeLayer.querySelector<HTMLImageElement>('.lbs-map-tile')?.src).toContain('z=16&');
      expect(underlayLayer).not.toBeNull();
      expect(underlayLayer?.querySelector<HTMLImageElement>('.lbs-map-tile')?.src).toContain(
        'z=15&',
      );

      // 新层全部加载完成后自动撤掉 underlay
      act(() => {
        for (const img of activeLayer.querySelectorAll<HTMLImageElement>('.lbs-map-tile')) {
          img.dispatchEvent(new Event('load'));
        }
      });
      expect(host.querySelector('.lbs-map-tiles.is-underlay')).toBeNull();

      // 先松开一指，剩下一指继续平移再松开：保持连续 zoom 不回弹、平移生效且不误触发 onPick
      const zoomBeforeRelease = currentView.zoom;
      const lngBeforeSinglePan = currentView.lng;
      act(() => {
        dispatchPointer('pointerup', 4, 285, 150);
        dispatchPointer('pointermove', 3, 155, 150);
        dispatchPointer('pointerup', 3, 155, 150);
      });
      expect(currentView.zoom).toBeCloseTo(zoomBeforeRelease, 5);
      expect(currentView.lng).not.toBeCloseTo(lngBeforeSinglePan, 6);
      expect(onPick).not.toHaveBeenCalled();

      // 捏合中途 pointercancel 清理指针态，不破坏当前缩放且不误触发 onPick
      act(() => {
        dispatchPointer('pointerdown', 5, 150, 150);
        dispatchPointer('pointerdown', 6, 250, 150);
        dispatchPointer('pointermove', 6, 270, 150);
      });
      const zoomBeforeCancel = currentView.zoom;
      act(() => {
        dispatchPointer('pointercancel', 6, 270, 150);
        dispatchPointer('pointercancel', 5, 150, 150);
      });
      expect(currentView.zoom).toBeCloseTo(zoomBeforeCancel, 5);
      expect(onPick).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('LocationShareMap 触屏双击紧接兼容性 dblclick 时只放大一级', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubResizeObserver();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let currentView: MapView = { lng: 116.397428, lat: 39.90923, zoom: 14 };

    const renderMap = () => {
      root.render(
        h(LocationShareMap, {
          view: currentView,
          onViewChange: (next) => {
            currentView = next;
            renderMap();
          },
          members: [],
          pickEnabled: false,
        }),
      );
    };

    try {
      act(renderMap);
      const mapEl = host.querySelector<HTMLElement>('.lbs-map')!;
      vi.spyOn(mapEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300));
      mapEl.setPointerCapture = vi.fn();
      mapEl.hasPointerCapture = vi.fn(() => true);
      mapEl.releasePointerCapture = vi.fn();

      const tap = (pointerId: number) => {
        for (const type of ['pointerdown', 'pointerup']) {
          const ev = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
          Object.defineProperties(ev, {
            pointerId: { value: pointerId },
            pointerType: { value: 'touch' },
            button: { value: 0 },
            clientX: { value: 200 },
            clientY: { value: 150 },
          });
          mapEl.dispatchEvent(ev);
        }
      };

      act(() => {
        tap(1);
        tap(2);
        mapEl.dispatchEvent(
          new MouseEvent('dblclick', {
            bubbles: true,
            cancelable: true,
            clientX: 200,
            clientY: 150,
          }),
        );
      });
      expect(currentView.zoom).toBe(15);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('LocationPicker 选点地图支持双指捏合缩放，且中途禁用会清理缩放态与指针', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubResizeObserver();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onPick = vi.fn();
    const renderPicker = (disabled: boolean) => {
      root.render(
        h(LocationPicker, {
          latitude: '39.909230',
          longitude: '116.397428',
          onPick,
          disabled,
        }),
      );
    };

    try {
      act(() => renderPicker(false));
      const mapEl = host.querySelector<HTMLElement>('.ark-map')!;
      vi.spyOn(mapEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 150));
      Object.defineProperty(mapEl, 'clientWidth', { configurable: true, value: 320 });
      Object.defineProperty(mapEl, 'clientHeight', { configurable: true, value: 150 });
      mapEl.setPointerCapture = vi.fn();
      mapEl.hasPointerCapture = vi.fn(() => true);
      mapEl.releasePointerCapture = vi.fn();

      const dispatchPointer = (
        type: string,
        pointerId: number,
        clientX: number,
        clientY: number,
      ) => {
        const ev = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
        Object.defineProperties(ev, {
          pointerId: { value: pointerId },
          pointerType: { value: 'touch' },
          button: { value: 0 },
          clientX: { value: clientX },
          clientY: { value: clientY },
        });
        mapEl.dispatchEvent(ev);
      };

      const initialSrc = host.querySelector<HTMLImageElement>('.ark-map-tile')?.src ?? '';
      expect(initialSrc).toContain('z=15');

      act(() => {
        dispatchPointer('pointerdown', 1, 110, 75);
        dispatchPointer('pointerdown', 2, 210, 75);
      });
      act(() => {
        dispatchPointer('pointermove', 1, 50, 75);
        dispatchPointer('pointermove', 2, 270, 75);
      });
      const activeLayer = host.querySelector<HTMLElement>('.ark-map-tiles:not(.is-underlay)')!;
      expect(activeLayer.querySelector<HTMLImageElement>('.ark-map-tile')?.src ?? '').toContain(
        'z=16&',
      );
      const transformBeforeRelease = activeLayer.style.transform;
      expect(transformBeforeRelease).toContain('scale(');

      // 松手后保留当前连续缩放倍率（不回弹），且不误触发落点
      act(() => {
        dispatchPointer('pointerup', 2, 270, 75);
        dispatchPointer('pointerup', 1, 50, 75);
      });
      expect(onPick).not.toHaveBeenCalled();
      expect(activeLayer.style.transform).toBe(transformBeforeRelease);

      // 触控板捏合 wheel（ctrlKey=true）连续无极缩放立即生效
      const trackpadPinch = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -15,
      });
      act(() => {
        mapEl.dispatchEvent(trackpadPinch);
      });
      expect(trackpadPinch.defaultPrevented).toBe(true);
      expect(activeLayer.style.transform).not.toBe(transformBeforeRelease);

      // 捏合中途切为 disabled=true：清理手势指针，重新启用后单指落点恢复正常
      act(() => {
        dispatchPointer('pointerdown', 3, 120, 75);
        dispatchPointer('pointerdown', 4, 200, 75);
        dispatchPointer('pointermove', 4, 224, 75);
      });
      act(() => renderPicker(true));
      act(() => renderPicker(false));
      act(() => {
        dispatchPointer('pointerdown', 5, 160, 75);
        dispatchPointer('pointerup', 5, 160, 75);
      });
      expect(onPick).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
