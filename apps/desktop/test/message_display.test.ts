import { createElement } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MessageMetaDisplayMode } from '@weq/service/client-preferences';
import { MessageProvenance } from '../src/renderer/src/components/MessageProvenance';
import {
  ShowMessageDateContext,
  ShowMessageDeviceContext,
  ShowMessageRoamingContext,
  ShowMessageSeqContext,
  ShowMessageTimeContext,
} from '../src/renderer/src/components/MessageProvenance.shared';
import {
  beijingDay,
  daySeconds,
  messageDensity,
  pickCalendarRange,
} from '../src/renderer/src/lib/messageCalendar';
import { visibleListRange } from '../src/renderer/src/components/WindowedList.shared';
import { WindowedList } from '../src/renderer/src/components/WindowedList';

function metadata(
  seq: MessageMetaDisplayMode,
  time: MessageMetaDisplayMode,
  system = false,
  date: MessageMetaDisplayMode = 'off',
  createdAt: string | undefined = '2026-10-16T17:02:03Z',
  alwaysShowTime = false,
  roaming: MessageMetaDisplayMode = 'off',
  device: MessageMetaDisplayMode = 'off',
  extra: {
    source?: 'roaming';
    deviceSource?: import('../src/shared/message_device_source').MessageDeviceSourceWire;
  } = {},
) {
  return renderToStaticMarkup(
    createElement(
      ShowMessageSeqContext.Provider,
      { value: seq },
      createElement(
        ShowMessageTimeContext.Provider,
        { value: time },
        createElement(
          ShowMessageDateContext.Provider,
          { value: date },
          createElement(
            ShowMessageRoamingContext.Provider,
            { value: roaming },
            createElement(
              ShowMessageDeviceContext.Provider,
              { value: device },
              createElement(MessageProvenance, {
                system,
                placement: alwaysShowTime ? 'heading' : 'side',
                alwaysShowTime,
                message: { msgSeq: '42', createdAt, ...extra },
              }),
            ),
          ),
        ),
      ),
    ),
  );
}

describe('消息元信息', () => {
  it('序号与精确到秒的时间支持三态，系统灰条不显示序号', () => {
    expect(metadata('off', 'off')).toBe('');
    const seq = document.createElement('div');
    seq.innerHTML = metadata('always', 'off');
    expect(seq.textContent).toBe('seq 42');
    expect(seq.querySelector('.weq-message-seq button.weq-message-seq-copy')?.textContent).toBe(
      'seq 42',
    );
    expect(seq.querySelector('.weq-message-seq .weq-number')?.textContent).toBe('42');
    expect(metadata('always', 'off')).not.toContain('<time');
    expect(metadata('off', 'always')).toContain('01:02:03');
    expect(metadata('off', 'always')).not.toContain('seq 42');
    expect(metadata('hover', 'off')).toContain('is-hover-only');
    expect(metadata('hover', 'always')).toContain('weq-meta-hover-group');
    expect(metadata('hover', 'always')).toContain('weq-meta-always-group');
    expect(metadata('always', 'always', true)).toBe('');
    expect(metadata('always', 'always', true)).not.toContain('seq 42');
  });

  it('日期独立三态，按北京时间以 yyyy-mm-dd 显示并可与时间组合', () => {
    expect(metadata('off', 'off', false, 'always')).toContain('>2026-10-17</time>');
    expect(metadata('off', 'always', false, 'always')).toContain('>2026-10-17 01:02:03</time>');
    expect(metadata('always', 'always', true, 'always')).toBe('');
    expect(metadata('off', 'off', false, 'always', '2026-01-02T03:04:05Z')).toContain(
      '>2026-01-02</time>',
    );
    expect(metadata('off', 'off', false, 'always', '2026-10-16T15:59:59Z')).toContain(
      '>2026-10-16</time>',
    );
    expect(metadata('off', 'always', false, 'always', 'invalid')).toBe('');
    expect(metadata('off', 'always', false, 'always', '')).toBe('');
  });

  it('独立结果行强制显示北京时间且漫游与设备来源跟随设置，picker 保持关闭', () => {
    const html = metadata('always', 'off', false, 'off', undefined, true, 'always', 'always', {
      source: 'roaming',
      deviceSource: { fromAppId: 1001, fromInstId: 537391628 },
    });
    const box = document.createElement('div');
    box.innerHTML = html;
    expect(box.textContent).toContain('seq 42');
    expect(html).toContain('>01:02:03</time>');
    expect(html).toContain('漫游');
    expect(html).toContain('weq-message-device-icon');
    const pickerHtml = renderToStaticMarkup(
      createElement(
        ShowMessageSeqContext.Provider,
        { value: 'always' },
        createElement(
          ShowMessageRoamingContext.Provider,
          { value: 'always' },
          createElement(
            ShowMessageDeviceContext.Provider,
            { value: 'always' },
            createElement(MessageProvenance, {
              placement: 'heading',
              surface: 'picker',
              alwaysShowDate: true,
              alwaysShowTime: true,
              message: {
                msgSeq: '42',
                createdAt: '2026-10-16T17:02:03Z',
                source: 'roaming',
                deviceSource: { fromAppId: 1001, fromInstId: 537391628 },
              },
            }),
          ),
        ),
      ),
    );
    expect(pickerHtml).toContain('>2026-10-17 01:02:03</time>');
    expect(pickerHtml).not.toContain('seq 42');
    expect(pickerHtml).not.toContain('漫游');
    expect(pickerHtml).not.toContain('weq-message-device-icon');
    expect(metadata('always', 'off', true, 'always', undefined, true)).toContain(
      '>2026-10-17 01:02:03</time>',
    );
    expect(metadata('always', 'off', true, 'always', undefined, true)).not.toContain('seq 42');
    expect(metadata('off', 'off', false, 'off', '', true)).toBe('');
  });

  it('主聊天流设备来源仅展示图标且无可见文字（含未知占位、离线回落与机器人留空）', () => {
    const recognized = metadata('off', 'off', false, 'off', undefined, false, 'off', 'always', {
      deviceSource: { fromAppId: 1001, fromInstId: 537391628 },
    });
    const box = document.createElement('div');
    box.innerHTML = recognized;
    expect(box.querySelector('.weq-message-device-icon')?.getAttribute('aria-label')).toContain(
      'Windows QQ',
    );
    expect(box.textContent).toBe('');

    box.innerHTML = metadata('off', 'off', false, 'off', undefined, false, 'off', 'always', {
      deviceSource: { sequenceHint: { platform: 'desktop' } },
    });
    expect(box.querySelector('.weq-message-device-icon')?.getAttribute('title')).toBe(
      '桌面端（推测）',
    );
    expect(box.textContent).toBe('');
    expect(box.querySelector('.weq-message-device-icon[data-inferred]')).not.toBeNull();
    const unknown = metadata('off', 'off', false, 'off', undefined, false, 'off', 'always', {
      deviceSource: { fromAppId: 1001, fromInstId: 537405222 },
    });
    box.innerHTML = unknown;
    expect(box.querySelector('.weq-message-device-icon')?.getAttribute('aria-label')).toBe(
      '未知端 537405222',
    );
    expect(box.textContent).toBe('');

    const fallback = metadata('off', 'off', false, 'off', undefined, false, 'off', 'always', {
      offlineDeviceCluster: 'ios-ipad',
    });
    box.innerHTML = fallback;
    expect(box.querySelector('.weq-message-device-icon')?.getAttribute('aria-label')).toBe(
      'iOS / iPad',
    );
    expect(box.querySelector('.weq-message-device-icon[data-inferred="weak"]')).not.toBeNull();
    expect(box.textContent).toBe('');

    const ipad = metadata('off', 'off', false, 'off', undefined, false, 'off', 'always', {
      deviceSource: { fromAppId: 1001, fromInstId: 537397083 },
    });
    box.innerHTML = ipad;
    expect(
      box.querySelector('.weq-message-device-icon.is-pad')?.getAttribute('aria-label'),
    ).toContain('iPad QQ');
    expect(box.querySelector('.weq-message-device-icon[data-inferred]')).toBeNull();

    const androidPad = metadata('off', 'off', false, 'off', undefined, false, 'off', 'always', {
      deviceSource: { fromAppId: 1001, fromInstId: 537164888 },
    });
    box.innerHTML = androidPad;
    expect(
      box.querySelector('.weq-message-device-icon.is-pad')?.getAttribute('aria-label'),
    ).toContain('Android 平板 QQ');
    expect(box.querySelector('.weq-message-device-icon[data-inferred]')).toBeNull();

    const bot = metadata('off', 'off', false, 'off', undefined, false, 'off', 'always', {
      deviceSource: { fromAppId: 3091 },
    });
    expect(bot).toBe('');
  });

  it('主聊天流设备来源图标传入回调时可点击并阻止冒泡', () => {
    const reactEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previousActEnv = reactEnv.IS_REACT_ACT_ENVIRONMENT;
    reactEnv.IS_REACT_ACT_ENVIRONMENT = true;
    const onOpenDeviceDetails = vi.fn();
    const onParentClick = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      act(() => {
        root.render(
          createElement(
            'div',
            { onClick: onParentClick },
            createElement(
              ShowMessageDeviceContext.Provider,
              { value: 'always' },
              createElement(MessageProvenance, {
                placement: 'side',
                message: { deviceSource: { fromAppId: 1001, fromInstId: 537391628 } },
                onOpenDeviceDetails,
              }),
            ),
          ),
        );
      });
      const iconButton = host.querySelector<HTMLButtonElement>('button.weq-message-device-icon');
      expect(iconButton).not.toBeNull();
      expect(iconButton?.getAttribute('aria-label')).toContain('Windows QQ');
      act(() => iconButton?.click());
      expect(onOpenDeviceDetails).toHaveBeenCalledOnce();
      expect(onParentClick).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
      reactEnv.IS_REACT_ACT_ENVIRONMENT = previousActEnv;
    }
  });
});

describe('共用聊天日历', () => {
  it('使用北京时间的跨日边界，不依赖主机时区', () => {
    expect(beijingDay(new Date('2026-10-16T17:02:03Z'))).toBe('2026-10-17');
    expect(daySeconds('2026-10-17')).toBe(Date.parse('2026-10-16T16:00:00Z') / 1000);
  });
  it('密度按消息数单调分成七级，空日不着色', () => {
    expect(messageDensity(0, 10000)).toBe(0);
    const levels = [1, 10, 100, 1000, 10000].map((n) => messageDensity(n, 10000));
    expect(levels).toEqual([...levels].sort((a, b) => a - b));
    expect(levels.at(-1)).toBe(7);
    expect(new Set(levels).size).toBeGreaterThan(3);
  });
  it('范围支持正选、反选、同一天、重选与不限', () => {
    expect(pickCalendarRange('', '', '2026-10-17')).toEqual({ start: '2026-10-17', end: '' });
    expect(pickCalendarRange('2026-10-17', '', '2026-10-15')).toEqual({
      start: '2026-10-15',
      end: '2026-10-17',
    });
    expect(pickCalendarRange('2026-10-17', '', '2026-10-17').end).toBe('2026-10-17');
    expect(pickCalendarRange('2026-10-15', '2026-10-17', '2026-10-20').end).toBe('');
  });
});

describe('会话列表窗口', () => {
  it('一万会话只渲染可视区域，滚动可到末尾', () => {
    const items = Array.from({ length: 10000 }, (_, i) => `会话 ${i}`);
    const html = renderToStaticMarkup(
      createElement(WindowedList<string>, {
        items,
        rowHeight: 64,
        height: 480,
        itemKey: (item) => item,
        renderItem: (item) => createElement('button', null, item),
      }),
    );
    expect((html.match(/<button/g) ?? []).length).toBeLessThan(30);
    const buffered = visibleListRange(10000, 64, 480, 0, 1);
    expect(buffered.end - buffered.start).toBe(Math.ceil(480 / 64) * 4);
    expect(visibleListRange(10000, 64, 480, 640000 - 480).end).toBe(10000);
    expect(visibleListRange(0, 64, 480, 999999)).toEqual({ start: 0, end: 0 });
  });
});
