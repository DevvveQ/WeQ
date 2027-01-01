import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { fetchedForwardRecordToWire, forwardRecordToWire } from '../src/main/ipc/serde';
import { roamingMsgToWire } from '../src/main/ipc/roaming_message_wire';
import { forwardMessage } from '../src/renderer/src/lib/forwardRecordActions';
import { MessageRow } from '../src/renderer/src/im-template/template/messageRow';
import {
  MESSAGE_META_SURFACE_POLICY,
  ShowMessageDateContext,
  ShowMessageDeviceContext,
  ShowMessageRoamingContext,
  ShowMessageSeqContext,
  ShowMessageTimeContext,
} from '../src/renderer/src/components/MessageProvenance.shared';
import { createTemplateDemoData } from './support/templateDemoData';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: undefined, isLoading: false });
        if (key === 'useMutation') return () => ({ mutate: () => undefined, isLoading: false });
        return proxy();
      },
    });
  return { trpc: proxy(), client: proxy() };
});

const appRoot = resolve(import.meta.dirname, '..');
const srcRoot = resolve(appRoot, 'src/renderer/src');

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v > 0) byte |= 0x80;
    bytes.push(byte);
  } while (v > 0);
  return bytes;
}

function encodePbField(tag: number, wireType: 0 | 2, payload: number | Uint8Array): Uint8Array {
  const header = encodeVarint((tag << 3) | wireType);
  if (wireType === 0) return Uint8Array.from([...header, ...encodeVarint(payload as number)]);
  const body = payload as Uint8Array;
  return Uint8Array.from([...header, ...encodeVarint(body.length), ...body]);
}

function listTsxFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) files.push(...listTsxFiles(full));
    else if (name.endsWith('.tsx')) files.push(full);
  }
  return files;
}

describe('统一消息视图与元信息契约', () => {
  it('策略表让主聊天/转发/预览/只读合成转发完全一致，且仅 picker/system/composer-edit 关闭元数据', () => {
    expect(MESSAGE_META_SURFACE_POLICY.forward).toEqual(MESSAGE_META_SURFACE_POLICY.timeline);
    expect(MESSAGE_META_SURFACE_POLICY.preview).toEqual(MESSAGE_META_SURFACE_POLICY.timeline);
    expect(MESSAGE_META_SURFACE_POLICY['composer-readonly']).toEqual(
      MESSAGE_META_SURFACE_POLICY.timeline,
    );
    expect(MESSAGE_META_SURFACE_POLICY.independent).toMatchObject({
      placement: 'side',
      time: 'always',
      seq: 'follow',
      roaming: 'follow',
      device: 'follow',
    });
    expect(MESSAGE_META_SURFACE_POLICY.picker).toMatchObject({
      placement: 'heading',
      seq: 'off',
      roaming: 'off',
      device: 'off',
    });
    expect(MESSAGE_META_SURFACE_POLICY['composer-edit']).toMatchObject({
      date: 'off',
      time: 'off',
      seq: 'off',
      roaming: 'off',
      device: 'off',
    });
  });

  it('全仓 MessageProvenance 调用均显式声明 placement，且设备解析单源化', () => {
    for (const file of listTsxFiles(srcRoot)) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/<MessageProvenance\b([\s\S]*?)\/>/g)) {
        expect(match[1], `${file} 存在缺少 placement 的 <MessageProvenance>`).toMatch(
          /\bplacement=/,
        );
      }
    }
    const provenance = readFileSync(resolve(srcRoot, 'components/MessageProvenance.tsx'), 'utf8');
    const contextMenu = readFileSync(
      resolve(srcRoot, 'im-template/template/messageContextMenu.tsx'),
      'utf8',
    );
    expect(provenance).toContain('resolveMessageDeviceView(');
    expect(contextMenu).toContain('resolveMessageDeviceView(');
    expect(provenance).not.toContain('resolveDeviceSourcePresentation(');
    expect(contextMenu).not.toContain('resolveDeviceSourcePresentation(');
  });

  it('forwardRecordToWire 保留 sendType/msgSubType 并从 40801 解出离线端簇与机器人身份', () => {
    const botBlob = encodePbField(
      40801,
      2,
      Uint8Array.from([
        ...encodePbField(41502, 0, 22),
        ...encodePbField(52346, 2, encodePbField(29101, 0, 1)),
      ]),
    );
    const wire = forwardRecordToWire(
      {
        msgId: 123n,
        msgSeq: 45,
        chatType: 2,
        msgType: 2,
        msgSubType: 1,
        sendType: 0,
        senderUid: 'u_bot',
        senderUin: 10086,
        sendTime: 1700000000,
        sendNick: '机器人',
        elements: [],
        proto40801: botBlob,
      } as never,
      'group',
    ) as Record<string, unknown>;
    expect(wire.msgSubType).toBe(1);
    expect(wire.sendType).toBe('0');
    expect(wire.offlineDeviceCluster).toBe('bot');
    expect(wire.offlineDeviceHint).toMatchObject({ kind: 'bot', botType: 1 });

    const projected = forwardMessage(
      { id: 1, rootMsgId: '1', kind: 'group', conv: '20001' },
      {
        id: 'forward:1:0',
        index: 0,
        record: wire as never,
        sendTimeMs: 1700000000 * 1000,
        showTime: false,
      },
    );
    expect(projected.offlineDeviceCluster).toBe('bot');
    expect(projected.sendType).toBe('0');
    expect(projected.sender?.kind).toBe('bot');
  });

  it('forwardRecordToWire、fetchedForwardRecordToWire 与 roamingMsgToWire 在 IPC 边界清洗 elements 中的 bigint', () => {
    const localForward = forwardRecordToWire(
      {
        msgId: 123n,
        msgSeq: 45,
        chatType: 2,
        msgType: 2,
        sendTime: 1700000000,
        senderUid: 'u_peer',
        senderUin: 10002n,
        elements: [
          {
            elementType: 7,
            elementId: 9007199254740993n,
            origMsgSeq: 12,
            origMsgId: 76543210987654321n,
            origSenderUid: 'u_orig',
            origSenderUin: 10001,
            origMsgTime: 1699999999,
            origElements: [{ elementType: 1, elementId: 9007199254740994n, textContent: '原话' }],
          },
          { elementType: 1, elementId: 9007199254740995n, textContent: '回复正文' },
        ],
      } as never,
      'group',
    ) as { elements: Array<{ type: string; data: Record<string, unknown> }> };
    expect(() => JSON.stringify(localForward)).not.toThrow();
    expect(localForward.elements[0]?.data.elementId).toBe('9007199254740993');
    expect(localForward.elements[0]?.data.origMsgId).toBe('76543210987654321');
    const origElements = localForward.elements[0]?.data.origElements as
      | Array<{ data: Record<string, unknown> }>
      | undefined;
    expect(origElements?.[0]?.data.elementId).toBe('9007199254740994');
    expect(localForward.elements[1]?.data.elementId).toBe('9007199254740995');

    const remoteForward = fetchedForwardRecordToWire({
      msgId: '456',
      elements: [
        {
          type: 'reply',
          data: {
            elementId: 111n,
            origMsgId: 222n,
            replyOrigMsgIdRef: 333n,
            origSenderUid: 'u_orig',
            origMsgSeq: 1,
            origSenderUin: 10001,
            origMsgTime: 1700000000,
            origMsgIndex: 1,
            origElements: [{ type: 'text', data: { elementId: 444n, textContent: '引用' } }],
          },
        },
      ],
    });
    expect(() => JSON.stringify(remoteForward)).not.toThrow();
    expect(remoteForward.elements[0]).toMatchObject({
      type: 'reply',
      data: { elementId: '111', origMsgId: '222', replyOrigMsgIdRef: '333' },
    });

    const roaming = roamingMsgToWire({
      kind: 'group',
      conv: '20001',
      msgId: '789',
      msgSeq: '99',
      senderUid: 'u_peer',
      senderUin: '10002',
      sendTime: '1700000000',
      elements: [
        {
          type: 'reply',
          data: {
            elementId: 555n,
            origMsgId: 666n,
            origSenderUid: 'u_orig',
            origMsgSeq: 2,
            origSenderUin: 10001,
            origMsgTime: 1699999990,
            origMsgIndex: 2,
            origElements: [],
          },
        },
      ],
    } as never);
    expect(() => JSON.stringify(roaming)).not.toThrow();
    expect((roaming.elements[0] as { data: Record<string, unknown> }).data).toMatchObject({
      elementId: '555',
      origMsgId: '666',
    });
  });

  it('MessageRow 支持 align="start" 保留我方装扮标记、plain 变体与续条元信息', () => {
    const demo = createTemplateDemoData();
    const user = { ...demo.user, id: 'self:10001', identityValue: '10001', uid: 'u_self' };
    const direct = demo.conversations.find((item) => item.type === 'direct')!;
    const msg = {
      ...demo.messages[0]!,
      senderId: user.id,
      sender: user,
      msgSeq: '99',
      createdAt: '2026-10-16T17:02:03Z',
      source: 'roaming' as const,
      offlineDeviceCluster: 'ios-ipad' as const,
    };

    const wrap = (node: ReturnType<typeof createElement>) =>
      renderToStaticMarkup(
        createElement(
          ShowMessageSeqContext.Provider,
          { value: 'always' },
          createElement(
            ShowMessageTimeContext.Provider,
            { value: 'always' },
            createElement(
              ShowMessageDateContext.Provider,
              { value: 'off' },
              createElement(
                ShowMessageRoamingContext.Provider,
                { value: 'always' },
                createElement(ShowMessageDeviceContext.Provider, { value: 'always' }, node),
              ),
            ),
          ),
        ),
      );

    const forwardCont = wrap(
      createElement(MessageRow, {
        message: msg,
        conversation: direct,
        user,
        groupPosition: 'middle',
        align: 'start',
        variant: 'compact',
        surface: 'forward',
        embeddedInItem: true,
        intentEnabled: false,
      }),
    );
    const forwardDoc = new DOMParser().parseFromString(forwardCont, 'text/html');
    expect(forwardCont).toContain('class="message-line theirs"');
    expect(forwardCont).toContain('data-weq-dress-mine="true"');
    expect(forwardCont).toContain('data-message-variant="compact"');
    expect(forwardCont).not.toContain(`data-message-id="${msg.id}"`);
    expect(forwardCont).toContain('weq-message-provenance is-side');
    expect(forwardDoc.body.textContent).toContain('seq 99');
    expect(forwardDoc.body.textContent).toContain('01:02');
    expect(forwardDoc.querySelector('time')?.getAttribute('title')).toContain('01:02:03');
    expect(forwardDoc.body.textContent).toContain('漫游');
    expect(forwardCont).toContain('weq-message-device-icon');

    const independentCont = wrap(
      createElement(MessageRow, {
        message: msg,
        conversation: direct,
        user,
        groupPosition: 'middle',
        surface: 'independent',
        alwaysShowTime: true,
        variant: 'plain',
        embeddedInItem: true,
        intentEnabled: false,
        onOpenDeviceDetails: () => {},
      }),
    );
    const independentDoc = new DOMParser().parseFromString(independentCont, 'text/html');
    expect(independentCont).toContain('data-message-variant="plain"');
    expect(independentCont).toContain('weq-message-heading is-continuation');
    expect(independentDoc.body.textContent).toContain('seq 99');
    expect(independentDoc.body.textContent).toContain('漫游');
    expect(
      independentDoc.querySelector('.weq-message-heading button.weq-message-device-icon'),
    ).not.toBeNull();

    const independentBubble = wrap(
      createElement(MessageRow, {
        message: msg,
        conversation: direct,
        user,
        surface: 'independent',
        alwaysShowSenderName: true,
        alwaysShowTime: true,
        embeddedInItem: true,
        intentEnabled: false,
      }),
    );
    const bubbleDoc = new DOMParser().parseFromString(independentBubble, 'text/html');
    expect(bubbleDoc.querySelector('.weq-message-heading .weq-message-provenance')).toBeNull();
    expect(
      bubbleDoc.querySelector(
        '.weq-repeat-content > .weq-message-side > .weq-message-provenance.is-side',
      ),
    ).not.toBeNull();
    expect(bubbleDoc.body.textContent).toContain('seq 99');
    expect(bubbleDoc.body.textContent).toContain('01:02');
    expect(bubbleDoc.querySelector('time')?.getAttribute('title')).toContain('01:02:03');
    expect(bubbleDoc.body.textContent).toContain('漫游');
    expect(independentBubble).toContain('weq-message-device-icon');
  });

  it('MessageContextMenu 与 MessageProvenance 读出口统一覆盖', () => {
    const accountRouter = readFileSync(resolve(appRoot, 'src/main/ipc/routers/account.ts'), 'utf8');
    const historyPage = readFileSync(
      resolve(appRoot, 'src/main/ipc/routers/message_history_page.ts'),
      'utf8',
    );
    const calendarRouter = readFileSync(
      resolve(appRoot, 'src/main/ipc/routers/conversation_calendar.ts'),
      'utf8',
    );
    const searchTypes = readFileSync(resolve(srcRoot, 'components/search/types.ts'), 'utf8');
    expect(accountRouter).toContain('finalizeMessageWires(');
    expect(accountRouter).not.toContain('withMessageDeviceSources');
    expect(historyPage).toContain('finalizeMessageWires(');
    expect(calendarRouter).toContain('finalizeMessageWires(');
    for (const key of [
      'localSent',
      'sentFromWeq',
      'livePush',
      'deviceSource',
      'offlineDeviceCluster',
      'sendType',
    ]) {
      expect(searchTypes).toContain(`'${key}'`);
    }
  });
});
