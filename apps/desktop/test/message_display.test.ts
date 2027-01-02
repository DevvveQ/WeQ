import { createElement } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MessageMetaDisplayMode } from '@weq/service/client-preferences';
import {
  MessageProvenance,
  MessageSideSlot,
} from '../src/renderer/src/components/MessageProvenance';
import {
  defaultMessageDeviceDirectory,
  MessageDeviceDirectoryContext,
  resolveMessageDeviceView,
  ShowMessageDateContext,
  ShowMessageDeviceContext,
  ShowMessageRoamingContext,
  ShowMessageSeqContext,
  ShowMessageTimeContext,
  chooseSideMetaLayout,
  messageLocatorText,
} from '../src/renderer/src/components/MessageProvenance.shared';
import type { Conversation } from '../src/renderer/src/im-template/template/types';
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
    expect(metadata('off', 'always', false, 'always')).toContain('>2026-10-17 01:02</time>');
    expect(metadata('off', 'always', false, 'always')).toContain(
      'title="2026-10-17 01:02:03（北京时间）"',
    );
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
    expect(html).toContain('>01:02</time>');
    expect(html).toContain('title="2026-10-17 01:02:03（北京时间）"');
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
    expect(pickerHtml).toContain('>2026-10-17 01:02</time>');
    expect(pickerHtml).toContain('title="2026-10-17 01:02:03（北京时间）"');
    expect(pickerHtml).not.toContain('seq 42');
    expect(pickerHtml).not.toContain('漫游');
    expect(pickerHtml).not.toContain('weq-message-device-icon');
    expect(metadata('always', 'off', true, 'always', undefined, true)).toContain(
      '>2026-10-17 01:02</time>',
    );
    expect(metadata('always', 'off', true, 'always', undefined, true)).toContain(
      'title="2026-10-17 01:02:03（北京时间）"',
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
      deviceSource: { fromAppId: 1001, fromInstId: 537405695 },
    });
    box.innerHTML = unknown;
    expect(box.querySelector('.weq-message-device-icon')?.getAttribute('aria-label')).toBe(
      '未知端 537405695',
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
      deviceSource: { fromAppId: 1001, fromInstId: 537407186 },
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

  it('当前会话发送成功占位提前衔接宿主设备图标，且不影响历史记录与失败占位', () => {
    const directory = { ...defaultMessageDeviceDirectory, hostPlatform: 'macos' as const };
    expect(
      resolveMessageDeviceView({ optimistic: 'sent' }, directory, true).presentation,
    ).toMatchObject({ iconKind: 'macos', matchKind: 'host-platform' });
    expect(
      resolveMessageDeviceView({ optimistic: 'sending' }, directory, true).presentation,
    ).toBeNull();
    expect(
      resolveMessageDeviceView({ optimistic: 'failed' }, directory, true).presentation,
    ).toBeNull();
    expect(
      resolveMessageDeviceView({ optimistic: 'sent', optimisticRejected: true }, directory, true)
        .presentation,
    ).toBeNull();
    // 历史本地记录未记录宿主系统时仍回落本机 QQ，不借用当前运行电脑平台。
    expect(
      resolveMessageDeviceView({ localSent: true }, directory, true).presentation,
    ).toMatchObject({ iconKind: 'desktop', matchKind: 'local-client' });
    // 仅当前会话刚回读的 outgoingId 在缺少宿主字段时保持宿主图标一致。
    expect(
      resolveMessageDeviceView({ localSent: true, outgoingId: 'optimistic-msg-1' }, directory, true)
        .presentation,
    ).toMatchObject({ iconKind: 'macos', matchKind: 'host-platform' });

    const renderSide = (device: MessageMetaDisplayMode, time: MessageMetaDisplayMode) =>
      renderToStaticMarkup(
        createElement(
          MessageDeviceDirectoryContext.Provider,
          { value: directory },
          createElement(
            ShowMessageDeviceContext.Provider,
            { value: device },
            createElement(
              ShowMessageTimeContext.Provider,
              { value: time },
              createElement(MessageSideSlot, {
                sendingState: { outgoingToHost: false },
                animate: true,
                message: { optimistic: 'sending', createdAt: '2026-10-16T17:02:03Z' },
              }),
            ),
          ),
        ),
      );

    // 仅开启设备来源常驻时，发送圈也直接落位在设备槽位内。
    const deviceOnlyDoc = new DOMParser().parseFromString(renderSide('always', 'off'), 'text/html');
    expect(
      deviceOnlyDoc.querySelector(
        '.weq-meta-always-group > .weq-message-device-slot .weq-message-sending',
      ),
    ).not.toBeNull();
    // 元数据全关时退回侧边独立槽位，保持垂直居中。
    const bareDoc = new DOMParser().parseFromString(renderSide('off', 'off'), 'text/html');
    expect(bareDoc.querySelector('.weq-message-side > .weq-message-sending')).not.toBeNull();
  });

  it('seq 点击复制单行定位串，界面文案保持 seq <序号>', async () => {
    const groupConv = {
      type: 'group',
      id: 'group:123456789',
      title: '测试群',
      avatarUrl: null,
      otherUser: null,
      group: {
        id: 'g1',
        name: '测试群',
        identityLabel: '群号',
        identityValue: '123456789',
        avatarUrl: null,
        announcement: null,
        memberCount: 1,
        role: 'member',
      },
      members: [],
      updatedAt: '',
      lastMessage: null,
    } satisfies Conversation;
    const directConv = (id: string, identityValue: string, extra?: Partial<Conversation>) =>
      ({
        type: 'direct',
        id,
        title: '好友',
        avatarUrl: null,
        otherUser: {
          id: id.replace(/^service:/, ''),
          identityLabel: 'QQ',
          identityValue,
          username: 'peer',
          displayName: '好友',
          avatarUrl: null,
        },
        group: null,
        members: [],
        updatedAt: '',
        lastMessage: null,
        ...extra,
      }) as Conversation;

    expect(
      messageLocatorText(
        '42',
        { id: '7669105866341663773', msgId: '7669105866341663773' },
        groupConv,
      ),
    ).toBe('group:123456789 seq:42 msgId:7669105866341663773');
    expect(messageLocatorText('42', { id: 'opt:temp', msgId: undefined }, groupConv)).toBe(
      'group:123456789 seq:42',
    );
    expect(messageLocatorText('42', { id: '0', msgId: '0' }, groupConv)).toBe(
      'group:123456789 seq:42',
    );
    expect(
      messageLocatorText(
        '42',
        { id: '123', msgId: '7669105866341663773' },
        directConv('u_alice', '10001'),
      ),
    ).toBe('c2c:u_alice(10001) seq:42 msgId:7669105866341663773');
    expect(messageLocatorText('42', { id: '123' }, directConv('u_alice', 'u_alice'))).toBe(
      'c2c:u_alice seq:42 msgId:123',
    );
    expect(messageLocatorText('42', { id: '123' }, directConv('10001', '10001'))).toBe(
      'c2c:10001 seq:42 msgId:123',
    );
    expect(
      messageLocatorText(
        '42',
        { id: '123' },
        directConv('service:999', '999', { directoryKind: 'service' }),
      ),
    ).toBe('service:999 seq:42 msgId:123');
    expect(
      messageLocatorText(
        '42',
        { id: '123' },
        directConv('u_off', '20002', { directoryKind: 'official' }),
      ),
    ).toBe('official:u_off(20002) seq:42 msgId:123');
    expect(
      messageLocatorText(
        '42',
        { id: '123' },
        directConv('guild:node_1', 'node_1', { directoryKind: 'guild' }),
      ),
    ).toBe('guild:node_1 seq:42 msgId:123');
    expect(
      messageLocatorText(
        '42',
        { id: '123' },
        directConv('u_ai', 'u_ai', {
          directoryKind: 'aiAssistant',
          aiAssistantSessionId: 'sess_1',
        }),
      ),
    ).toBe('aiAssistant:sess_1 seq:42 msgId:123');
    expect(
      messageLocatorText(
        '42',
        {
          id: '123',
          forwardSnapshot: { kind: 'group', conv: '123456789', carrierId: '999999' },
        },
        null,
      ),
    ).toBe('group:123456789 carrier:999999 seq:42 msgId:123');
    expect(messageLocatorText('42', { id: '123' }, directConv('virtual:tip', '10001'))).toBe(
      'seq 42',
    );
    expect(
      messageLocatorText(
        '42',
        { id: '123' },
        directConv('u_clone', '10001', { generated: { kind: 'clone', id: 'c1' } as never }),
      ),
    ).toBe('seq 42');
    expect(messageLocatorText('42', { id: '123' }, undefined)).toBe('seq 42');

    const reactEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previousActEnv = reactEnv.IS_REACT_ACT_ENVIRONMENT;
    reactEnv.IS_REACT_ACT_ENVIRONMENT = true;
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(
            ShowMessageSeqContext.Provider,
            { value: 'always' },
            createElement(MessageProvenance, {
              placement: 'side',
              conversation: groupConv,
              message: { id: '7669105866341663773', msgId: '7669105866341663773', msgSeq: '42' },
            }),
          ),
        );
      });
      const button = host.querySelector<HTMLButtonElement>('button.weq-message-seq-copy');
      expect(button?.textContent).toBe('seq 42');
      expect(button?.getAttribute('title')).toBe(
        '复制消息定位信息：group:123456789 seq:42 msgId:7669105866341663773',
      );
      await act(async () => button?.click());
      expect(writeText.mock.calls).toEqual([['group:123456789 seq:42 msgId:7669105866341663773']]);
    } finally {
      act(() => root.unmount());
      host.remove();
      writeText.mockRestore();
      reactEnv.IS_REACT_ACT_ENVIRONMENT = previousActEnv;
    }
  });

  it('单栏侧边元信息排布优先横排、允许不超消息高度的竖叠，否则落到下方', () => {
    const icon = { width: 16, height: 16 };
    const time = { width: 48, height: 14 };
    const seq = { width: 46, height: 14 };
    const roaming = { width: 22, height: 14 };

    // 短气泡有充足宽度：单行横排
    expect(
      chooseSideMetaLayout({
        availableWidth: 120,
        messageHeight: 39,
        items: [icon, time],
      }),
    ).toEqual({ mode: 'inline' });

    // 中等气泡放不下横排（70px）但放得下两行竖叠（48px，32+2=34px <= 39px）
    expect(
      chooseSideMetaLayout({
        availableWidth: 56,
        messageHeight: 39,
        items: [icon, time],
      }),
    ).toEqual({ mode: 'stacked', stackedWidth: 49 });

    // 长气泡宽度不足以容纳最宽单项：落到下方
    expect(
      chooseSideMetaLayout({
        availableWidth: 40,
        messageHeight: 39,
        items: [icon, time],
      }),
    ).toEqual({ mode: 'below' });

    // 单行气泡 + 3 项需折成 3 行（48+2=50px > 39px）：不得撑高气泡，落到下方
    expect(
      chooseSideMetaLayout({
        availableWidth: 60,
        messageHeight: 39,
        items: [icon, seq, time],
      }),
    ).toEqual({ mode: 'below' });

    // 图片等高气泡（124px）+ 4 项竖叠仍远小于消息高度：保留在侧边
    expect(
      chooseSideMetaLayout({
        availableWidth: 60,
        messageHeight: 124,
        items: [icon, roaming, seq, time],
      }),
    ).toEqual({ mode: 'stacked', stackedWidth: 49 });

    // 极矮气泡（24px）放不下竖叠（34px）且宽度不足横排：落到下方
    expect(
      chooseSideMetaLayout({
        availableWidth: 56,
        messageHeight: 24,
        items: [icon, time],
      }),
    ).toEqual({ mode: 'below' });

    // 极矮气泡（16px）连底部 2px 留白后都会超出：即便够宽也落到下方
    expect(
      chooseSideMetaLayout({
        availableWidth: 120,
        messageHeight: 16,
        items: [icon, time],
      }),
    ).toEqual({ mode: 'below' });

    // 预留 +1 按钮宽度与高度：总宽足够时保持横排，不够时自动降级
    expect(
      chooseSideMetaLayout({
        availableWidth: 110,
        messageHeight: 39,
        items: [icon, time],
        actionWidth: 30,
        actionHeight: 22,
      }),
    ).toEqual({ mode: 'inline' });
    expect(
      chooseSideMetaLayout({
        availableWidth: 92,
        messageHeight: 39,
        items: [icon, time],
        actionWidth: 30,
        actionHeight: 22,
      }),
    ).toEqual({ mode: 'stacked', stackedWidth: 49 });
    expect(
      chooseSideMetaLayout({
        availableWidth: 78,
        messageHeight: 39,
        items: [icon, time],
        actionWidth: 30,
        actionHeight: 22,
      }),
    ).toEqual({ mode: 'below' });
  });

  it('悬停快捷条并排外置在 .weq-message-side 中与同侧元信息共存，且悬停元信息与快捷条共用同一触发与过渡节奏', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const hoverCss = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/styles/message-hover-actions.css'),
      'utf8',
    );
    const metaCss = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/styles/message-metadata.css'),
      'utf8',
    );
    expect(hoverCss).not.toMatch(/\.weq-message-provenance\.is-side[\s\S]*?opacity:\s*0/);
    expect(hoverCss).toContain('.weq-message-side > .weq-msg-hover-bar');
    expect(hoverCss).toContain("data-hover-bar-edge='above'");
    expect(hoverCss).not.toContain('qq-voice-transcribe-btn');
    expect(metaCss).not.toContain('qq-voice-transcribe-btn');

    // 侧边悬停元信息与悬停工具栏使用同一气泡/侧栏/工具栏触发条件与 --weq-motion-enter 过渡，不再裸绑 .message-line:hover
    const sharedTrigger = '> :is(.message-content, .weq-collapsible-wrap, .weq-message-side):hover';
    expect(hoverCss).toContain(sharedTrigger);
    expect(metaCss).toContain(sharedTrigger);
    expect(metaCss).toContain('> .weq-message-side > .weq-msg-hover-bar:hover');
    expect(metaCss).toContain(":where(:root:not([data-weq-input-modality='pointer']))");
    expect(metaCss).toContain('> .weq-message-side > .weq-msg-hover-bar:focus-within');
    expect(metaCss).toContain('opacity var(--weq-motion-enter');
    expect(metaCss).not.toContain('.message-line:hover .weq-message-provenance.is-side');

    const html = renderToStaticMarkup(
      createElement(
        ShowMessageTimeContext.Provider,
        { value: 'hover' },
        createElement(MessageSideSlot, {
          message: { msgSeq: '42', createdAt: '2026-10-16T17:02:03Z' },
          hoverActions: createElement('div', { className: 'weq-msg-hover-bar', role: 'toolbar' }),
        }),
      ),
    );
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(
      doc.querySelector('.weq-message-side > .weq-message-provenance.is-side.is-hover-only'),
    ).not.toBeNull();
    expect(doc.querySelector('.weq-message-side > .weq-msg-hover-bar')).not.toBeNull();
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
