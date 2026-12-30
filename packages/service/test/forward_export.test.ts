import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN,
  PLACEHOLDER_FORWARD_NICK,
  PLACEHOLDER_FORWARD_SENDER_UID,
  PLACEHOLDER_FORWARD_SENDER_UIN,
} from '@weq/codec';
import { expandForwards, liftForwardRecords } from '../src/account/export/forward_expand';
import { exportAvatars } from '../src/account/export/avatar_export';
import {
  annotateExportPaths,
  collectFaceIds,
  elementsToText,
} from '../src/account/export/element_text';
import { mediaDirsFromNtDataDir, scanConvMedia } from '../src/account/export/media_scan';
import type { MsgService, RenderGroupMsg } from '../src/account/msg';
import type { ExportedMessage } from '../src/account/export/types';
import type { FetchedForwardRecord } from '../src/account/forward';
import type { RenderElement } from '../src/account/msg_view';
import { downloadMissingVideos } from '../src/account/export/media_export';
import { exportConversationToTxt } from '../src/account/export/txt_exporter';
import { exportGroupToJson } from '../src/account/export/json_exporter';
import { exportGroupToJsonl } from '../src/account/export/jsonl_exporter';
import { exportJsonConversation } from '../src/account/export/json_meta_exporter';
import { exportToHtml } from '../src/account/export/html_exporter';
import { exportToChatlab } from '../src/account/export/chatlab_exporter';
import { exportGroupToCsv } from '../src/account/export/csv_exporter';
import { exportToXlsx } from '../src/account/export/xlsx_exporter';
import { MessageJournal } from '../src/account/export/message_journal';
import ExcelJS from 'exceljs';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const card = (resId: string): RenderElement => ({
  type: 'multiMsg',
  data: { resId, sessionId: '', xmlContent: '' },
});
const message = (): ExportedMessage => ({
  msgId: '1',
  msgSeq: '1',
  sendTime: 1,
  senderUid: 'u_fixture',
  senderUin: '123',
  elements: [card('outer')],
});

it('聊天记录专属导出锁定命中的卡片，不导出同消息的文字或其他卡片', async () => {
  const fetch = vi.fn(
    async (resId: string): Promise<FetchedForwardRecord[]> => [
      {
        msgId: '9',
        sendNick: '内部作者',
        senderUin: '456',
        sendTime: '42',
        elements: [{ type: 'text', data: { textContent: `正文 ${resId}` } }],
      },
    ],
  );
  const msgs = {
    exportFilter: { messageIds: ['1'], forwardTarget: { elementIndex: 2, resId: 'selected' } },
    listForward: async () => [{ elements: [{ elementType: 1, textContent: '不能归属的缓存' }] }],
    exportFetchForward: fetch,
  } as unknown as MsgService;
  const exported = message();
  exported.elements = [
    { type: 'text', data: { textContent: '外层文字' } },
    card('other'),
    card('selected'),
  ];
  await expandForwards(msgs, 'group', exported);
  expect(exported.elements).toHaveLength(1);
  expect(elementsToText(exported.elements)).toContain('正文 selected');
  expect(elementsToText(exported.elements)).not.toContain('外层文字');
  expect(elementsToText(exported.elements)).not.toContain('不能归属的缓存');
  const selected = exported.elements[0];
  if (selected?.type !== 'multiMsg') throw new Error('fixture');
  expect(selected.data.forwardMessages?.[0]).toMatchObject({
    senderName: '内部作者',
    senderUin: '456',
    sendTime: 42,
  });
  await expandForwards(msgs, 'group', exported);
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(['root', 'nested', 'cycle'])(
  '专属导出 %s 内容缺失时失败，不输出占位卡片冒充完整记录',
  async (failure) => {
    const msgs = {
      exportFilter: { messageIds: ['1'], forwardTarget: { elementIndex: 0, resId: 'outer' } },
      listForward: async () => [],
      exportFetchForward: async (resId: string): Promise<FetchedForwardRecord[]> => {
        if (failure === 'root' || resId === 'inner') throw new Error('offline');
        return [{ msgId: '2', elements: [card(failure === 'cycle' ? 'outer' : 'inner')] }];
      },
    } as unknown as MsgService;
    await expect(expandForwards(msgs, 'group', message())).rejects.toThrow('重试');
  },
);

it('专属导出支持 Ark 聊天记录，本地嵌套缓存完整时无需联网', async () => {
  const exported = message();
  exported.elements = [
    {
      type: 'ark',
      data: {
        arkData: JSON.stringify({
          app: 'com.tencent.multimsg',
          meta: { detail: { resid: 'outer' } },
        }),
      },
    } as RenderElement,
  ];
  const msgs = {
    exportFilter: { messageIds: ['1'], forwardTarget: { elementIndex: 0, resId: 'outer' } },
    listForward: async () => [
      {
        sendNick: '本地作者',
        sendTime: 42,
        elements: [{ elementType: 1, textContent: '缓存正文' }],
      },
    ],
    exportFetchForward: vi.fn(),
  } as unknown as MsgService;
  await expandForwards(msgs, 'c2c', exported);
  expect(elementsToText(exported.elements)).toContain('缓存正文');
  expect(msgs.exportFetchForward).not.toHaveBeenCalled();
});

it('转发精确选择优先复用原来源，重排后只恢复唯一同源记录', async () => {
  const recordIdentity = `remote:${'a'.repeat(64)}`;
  const forwardTarget = {
    elementIndex: 0,
    resId: 'outer',
    records: [{ index: 0, msgId: '9', recordIdentity }],
  };
  const selected: FetchedForwardRecord = {
    msgId: '9',
    recordIdentity,
    elements: [{ type: 'text', data: { textContent: '选中的远端快照' } }],
  };
  const other: FetchedForwardRecord = { msgId: '9', elements: [] };
  const fetch = vi.fn(async () => [other, selected]);
  const msgs = {
    exportFilter: { messageIds: ['1'], forwardTarget },
    listForward: async () => [{ msgId: 9n, elements: [] }],
    exportFetchForward: fetch,
  } as unknown as MsgService;
  const exported = message();
  await expect(expandForwards(msgs, 'group', exported)).resolves.toBeUndefined();
  expect(elementsToText(exported.elements)).toContain('选中的远端快照');
  expect(fetch).toHaveBeenCalledOnce();

  fetch.mockResolvedValueOnce([other, selected, selected]);
  await expect(expandForwards(msgs, 'group', message())).rejects.toThrow('所选消息已变化');
  fetch.mockResolvedValueOnce([]);
  await expect(expandForwards(msgs, 'group', message())).rejects.toThrow('所选消息已变化');
});

it('嵌套记录按所选位置导出，重复 ID 不合并，也不下载未选卡片', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-record-selection-'));
  roots.push(root);
  const outer = card('outer');
  const buildRecord = (msgId: string, elements: RenderElement[]): FetchedForwardRecord => ({
    msgId,
    sendNick: '作者',
    sendTime: '1700000000',
    elements,
  });
  const text = (value: string): RenderElement => ({ type: 'text', data: { textContent: value } });
  const fetch = vi.fn(async (resId: string) => {
    if (resId === 'outer')
      return [buildRecord('8', [card('unselected')]), buildRecord('8', [card('inner')])];
    if (resId === 'inner')
      return [
        buildRecord('9', [text('不导出中间的重复 ID')]),
        buildRecord('9', [text('选中的第一条')]),
        buildRecord('9', [card('unselected')]),
        buildRecord('9', [text('选中的第二条')]),
      ];
    throw new Error('未选卡片不应被请求');
  });
  const row = {
    msgId: 1n,
    msgSeq: 1n,
    senderUid: 'u_carrier',
    senderUin: 123n,
    sendTime: 1n,
    elements: [outer],
  };
  const forwardTarget = {
    elementIndex: 0,
    resId: 'outer',
    path: [{ elementIndex: 0, resId: 'inner', record: { index: 1, msgId: '8' } }],
    records: [
      { index: 3, msgId: '9' },
      { index: 1, msgId: '9' },
    ],
  };
  const msgs = {
    exportFilter: { messageIds: ['1'], forwardTarget },
    getC2cAfter: async () => [row],
    getC2cSeqlessAfterRowId: async () => [],
    listForward: async () => [],
    exportFetchForward: fetch,
    exportJournal: new MessageJournal(join(root, 'messages.jsonl'), undefined, true),
  } as unknown as MsgService;
  const outputPath = join(root, 'record.txt');
  const result = await exportConversationToTxt(msgs, { kind: 'c2c', conv: 'peer', outputPath });
  const output = readFileSync(outputPath, 'utf8');
  expect(result.messageCount).toBe(2);
  expect(output).toMatch(/选中的第一条[\s\S]+选中的第二条/);
  expect(output).not.toContain('不导出中间的重复 ID');
  expect(fetch.mock.calls.map(([id]) => id)).toEqual(['outer', 'inner']);
  forwardTarget.records[0]!.msgId = 'changed';
  await expect(expandForwards(msgs, 'c2c', message())).rejects.toThrow('所选消息已变化');
});

it('实际 TXT 文件直接输出内部消息，不保留承载消息的作者、时间或卡片包装', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-record-txt-'));
  roots.push(root);
  const row = {
    msgId: 1n,
    msgSeq: 1n,
    senderUid: 'u_carrier',
    senderUin: 123n,
    sendTime: 1n,
    elements: [{ type: 'text', data: { textContent: '不应导出的外层文字' } }, card('outer')],
  };
  const msgs = {
    exportFilter: { messageIds: ['1'], forwardTarget: { elementIndex: 1, resId: 'outer' } },
    getC2cAfter: async () => [row],
    getC2cSeqlessAfterRowId: async () => [],
    listForward: async () => [],
    exportFetchForward: async (resId: string): Promise<FetchedForwardRecord[]> => [
      {
        msgId: resId === 'outer' ? '2' : '3',
        sendNick: '内部作者',
        senderUin: '456',
        sendTime: '1700000000',
        elements:
          resId === 'outer'
            ? [card('inner')]
            : [{ type: 'text', data: { textContent: '深层完整正文' } }],
      },
    ],
  } as unknown as MsgService;
  const outputPath = join(root, 'record.txt');
  const result = await exportConversationToTxt(msgs, { kind: 'c2c', conv: 'peer', outputPath });
  const output = readFileSync(outputPath, 'utf8');
  expect(output).toContain('内部作者');
  expect(output).toContain('深层完整正文');
  expect(output).toContain('2023');
  expect(output).not.toContain('不应导出的外层文字');
  expect(output).not.toContain('123');
  expect(output).not.toContain('1970');
  expect(output.match(/\[聊天记录\]/g)).toHaveLength(1);
  expect(result.messageCount).toBe(1);
});

it.each([true, false])(
  'JSON（旧格式=%s）把内部消息作为独立记录并正确计数',
  async (legacyFormat) => {
    const root = mkdtempSync(join(tmpdir(), 'weq-record-json-'));
    roots.push(root);
    const msgs = {
      exportFilter: { messageIds: ['1'], forwardTarget: { elementIndex: 0, resId: 'outer' } },
      getC2cAfter: async () => [
        {
          msgId: 1n,
          msgSeq: 1n,
          senderUid: 'u_carrier',
          senderUin: 123n,
          sendTime: 1n,
          elements: [card('outer')],
        },
      ],
      getC2cSeqlessAfterRowId: async () => [],
      listForward: async () => [],
      exportFetchForward: async (): Promise<FetchedForwardRecord[]> => [
        {
          msgId: '9',
          senderUid: 'u_inside',
          senderUin: '456',
          sendNick: '内部作者',
          sendTime: '42',
          elements: [{ type: 'text', data: { textContent: '第一条正文' } }],
        },
        {
          msgId: '',
          senderUin: '789',
          sendNick: '另一作者',
          sendTime: '43',
          elements: [{ type: 'text', data: { textContent: '第二条正文' } }],
        },
      ],
      exportSourceRows: vi.fn(async () => {
        throw new Error('内部消息不能按承载会话查询原始行');
      }),
    } as unknown as MsgService;
    const outputPath = join(root, 'record.json');
    const result = await exportJsonConversation(msgs, {
      kind: 'c2c',
      conv: 'peer',
      outputPath,
      format: 'json',
      legacyFormat,
    });
    const output = readFileSync(outputPath, 'utf8');
    expect(result.messageCount).toBe(2);
    expect(output).toContain('第一条正文');
    expect(output).toContain('第二条正文');
    expect(output).toContain('内部作者');
    expect(output).toContain('另一作者');
    expect(output).not.toContain('u_carrier');
    expect(output).not.toContain('multiMsg');
    expect(msgs.exportSourceRows).not.toHaveBeenCalled();
    if (legacyFormat) {
      const records = JSON.parse(output).messages;
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({
        msgId: '9',
        senderUid: 'u_inside',
        senderUin: '456',
        senderName: '内部作者',
        sendTime: 42,
        msgSeq: '0',
      });
      expect(records[1].msgId).not.toBe(records[0].msgId);
    }
  },
);

it.each(['txt', 'html', 'csv', 'xlsx', 'chatlab', 'jsonl', 'archive-jsonl'] as const)(
  '%s 导出以内部消息为顶层，重复消息 ID 和同作者不同昵称不丢失',
  async (format) => {
    const root = mkdtempSync(join(tmpdir(), 'weq-record-formats-'));
    roots.push(root);
    const row = {
      msgId: 1n,
      msgSeq: 1n,
      targetGroupCode: '777',
      senderUid: 'u_carrier',
      senderUin: 123n,
      sendTime: 1n,
      msgRandom: 99n,
      elements: [card('outer')],
    };
    const records: FetchedForwardRecord[] = ['第一位作者', '第二个昵称'].map((sendNick, index) => ({
      msgId: '9',
      senderUid: 'u_inside',
      senderUin: '456',
      sendNick,
      sendTime: String(42 + index),
      elements: [{ type: 'text', data: { textContent: `内部正文${index}` } }],
    }));
    const msgs = {
      exportFilter: { messageIds: ['1'], forwardTarget: { elementIndex: 0, resId: 'outer' } },
      getGroupAfter: async () => [row],
      getGroupSeqlessAfterRowId: async () => [],
      listForward: async () => [],
      exportFetchForward: async () => records,
      // 格式器会重放封存后的进度文件，不能再次把内部记录当承载消息展开。
      exportJournal: new MessageJournal(join(root, 'messages.jsonl'), undefined, true),
    } as unknown as MsgService;
    const outputPath = join(root, `record.${format === 'xlsx' ? 'xlsx' : 'txt'}`);
    const opts = { kind: 'group' as const, conv: '777', groupCode: '777', outputPath };
    const result =
      format === 'txt'
        ? await exportConversationToTxt(msgs, opts)
        : format === 'html'
          ? await exportToHtml(msgs, opts)
          : format === 'csv'
            ? await exportGroupToCsv(msgs, opts)
            : format === 'xlsx'
              ? await exportToXlsx(msgs, opts)
              : format === 'chatlab'
                ? await exportToChatlab(msgs, { ...opts, format: 'json' })
                : await exportJsonConversation(msgs, {
                    ...opts,
                    format: 'jsonl',
                    legacyFormat: format === 'jsonl',
                    archive: { profile: 'full' },
                  });
    expect(result.messageCount).toBe(2);
    let output: string;
    if (format === 'xlsx') {
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(outputPath);
      const sheet = workbook.worksheets[0]!;
      expect(sheet.rowCount).toBe(3);
      expect(sheet.getRow(2).getCell(2).value).toBe('456');
      output = JSON.stringify(sheet.getSheetValues());
    } else output = readFileSync(outputPath, 'utf8');
    expect(output).toContain('内部正文0');
    expect(output).toContain('内部正文1');
    expect(output).not.toContain('u_carrier');
    expect(output).not.toContain('multiMsg');
    if (format !== 'csv' && format !== 'xlsx') {
      expect(output).toContain('第一位作者');
      expect(output).toContain('第二个昵称');
    }
    if (format === 'archive-jsonl') {
      const messages = output
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.record?.kind === 'message');
      expect(messages).toHaveLength(2);
      expect(messages[0].record.id).not.toBe(messages[1].record.id);
      expect(output).not.toContain('msgRandom');
    }
    expect(msgs.exportJournal?.count).toBe(1);
  },
);

it('普通会话导出仍保留承载消息及完整的聊天记录卡片', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-record-normal-'));
  roots.push(root);
  const msgs = {
    getC2cAfter: async () => [
      {
        msgId: 1n,
        msgSeq: 1n,
        senderUid: 'u_carrier',
        senderUin: 123n,
        sendTime: 1n,
        elements: [card('outer')],
      },
    ],
    getC2cSeqlessAfterRowId: async () => [],
    listForward: async () => [
      { sendNick: '内部作者', elements: [{ elementType: 1, textContent: '内部正文' }] },
    ],
  } as unknown as MsgService;
  const outputPath = join(root, 'normal.txt');
  const result = await exportConversationToTxt(msgs, { kind: 'c2c', conv: 'peer', outputPath });
  const output = readFileSync(outputPath, 'utf8');
  expect(result.messageCount).toBe(1);
  expect(output).toContain('123');
  expect(output).toContain('[聊天记录]');
  expect(output).toContain('内部正文');
});

it.each(['official', 'service'] as const)('%s 的 Ark 卡片仍只导出选中的记录', async (kind) => {
  const root = mkdtempSync(join(tmpdir(), 'weq-record-ark-'));
  roots.push(root);
  const page = async () =>
    ['other', 'outer'].map((resId, index) => ({
      msgId: BigInt(index),
      msgSeq: BigInt(index + 1),
      senderUid: 'u_carrier',
      senderUin: 123n,
      sendTime: 1n,
      elements: [
        {
          type: 'ark',
          data: {
            arkData: JSON.stringify({
              app: 'com.tencent.multimsg',
              meta: { detail: { resid: resId } },
            }),
          },
        },
      ],
    }));
  const fetch = vi.fn(
    async (resId: string): Promise<FetchedForwardRecord[]> => [
      {
        msgId: '9',
        senderUin: '456',
        sendNick: '内部作者',
        sendTime: '42',
        elements: [{ type: 'text', data: { textContent: `选中的正文 ${resId}` } }],
      },
    ],
  );
  const msgs = {
    exportFilter: { messageIds: ['1'], forwardTarget: { elementIndex: 0, resId: 'outer' } },
    getC2cAfter: page,
    getServiceAfter: page,
    getC2cSeqlessAfterRowId: async () => [],
    getServiceSeqlessAfterRowId: async () => [],
    listForward: async () => [],
    exportFetchForward: fetch,
  } as unknown as MsgService;
  const outputPath = join(root, 'record.txt');
  const result = await exportConversationToTxt(msgs, { kind, conv: 'peer', outputPath });
  expect(result.messageCount).toBe(1);
  expect(readFileSync(outputPath, 'utf8')).toContain('内部作者');
  expect(fetch.mock.calls.every((args) => args[0] === 'outer')).toBe(true);
});

it('40900 本地黄金样本展开嵌套正文，不依赖在线接口', async () => {
  const fetch = vi.fn();
  const msgs = {
    listForward: async () => [
      {
        msgId: 88n,
        senderUin: 456,
        sendNick: '本地转发者',
        sendTime: 2,
        elements: [{ elementType: 16, resId: 'inner', xmlContent: '', sessionId: '' }],
        subMsgs: [
          {
            msgId: 89n,
            senderUin: 789,
            sendNick: '内部作者',
            sendTime: 1,
            elements: [{ elementType: 1, textContent: '本地深层正文' }],
          },
        ],
      },
    ],
    exportFetchForward: fetch,
  } as unknown as MsgService;
  const exported = message();
  await expandForwards(msgs, 'group', exported);
  expect(elementsToText(exported.elements)).toContain('本地深层正文');
  expect(fetch).not.toHaveBeenCalled();
});

it('本地缓存缺失时复用在线合并转发接口，递归导出内部正文且不重复拉取已展开卡片', async () => {
  const fetch = vi.fn(
    async (resId: string): Promise<FetchedForwardRecord[]> => [
      {
        msgId: '2',
        sendNick: '转发者',
        sendTime: '2',
        elements:
          resId === 'outer'
            ? [card('inner')]
            : [{ type: 'text', data: { textContent: '深层转发正文' } }],
      },
    ],
  );
  const msgs = { listForward: async () => [], exportFetchForward: fetch } as unknown as MsgService;
  const exported = message();
  await expandForwards(msgs, 'group', exported);
  expect(elementsToText(exported.elements)).toContain('深层转发正文');
  await expandForwards(msgs, 'group', exported);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('递归资源循环有界，离线或请求失败仍保留合并转发卡片', async () => {
  const fetch = vi.fn(
    async (): Promise<FetchedForwardRecord[]> => [{ msgId: '2', elements: [card('outer')] }],
  );
  const msgs = { listForward: async () => [], exportFetchForward: fetch } as unknown as MsgService;
  const exported = message();
  await expandForwards(msgs, 'group', exported);
  expect(fetch).toHaveBeenCalledOnce();
  expect(elementsToText(exported.elements)).toContain('[合并转发]');
  msgs.exportFetchForward = async () => {
    throw new Error('offline');
  };
  await expect(expandForwards(msgs, 'group', message())).resolves.toBeUndefined();
});

it('转发内部媒体进入扫描、路径标注和系统表情收集', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-forward-export-'));
  roots.push(root);
  const pic = {
    type: 'pic',
    data: {
      fileName: 'inside.jpg',
      fileToken: '',
      originalUrl: '',
      uploadTime: 0,
      uploadTimestamp: 0,
      fileTTL: 0,
    },
  } as RenderElement;
  const exported = message();
  const forward = exported.elements[0]!;
  if (forward.type !== 'multiMsg') throw new Error('fixture');
  forward.data.forwardMessages = [
    {
      senderName: '内部发言者',
      senderUin: '456',
      sendTime: 2,
      elements: [pic, { type: 'face', data: { faceId: 14 } } as RenderElement],
    },
  ];
  const row = {
    ...exported,
    msgId: 1n,
    msgSeq: 1n,
    sendTime: 1n,
    senderUin: 123n,
    targetGroupCode: '777',
  } as RenderGroupMsg;
  const msgs = {
    getGroupAfter: async () => [row],
    getGroupSeqlessAfterRowId: async () => [],
    listForward: async () => [],
  } as unknown as MsgService;
  const scan = await scanConvMedia(msgs, 'group', '777', mediaDirsFromNtDataDir(root));
  expect(scan.totalRefs).toBe(1);
  expect(scan.missing[0]?.msgId).toBe('1');
  annotateExportPaths(exported.elements);
  expect(pic.data).toHaveProperty('exportPath', 'media/image/inside.jpg');
  const faces = new Set<string>();
  collectFaceIds(exported.elements, faces);
  expect(faces.has('14')).toBe(true);
});

it('在线转发内部的视频复用渲染元素转换，不错误下载承载消息自己的附件', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-forward-video-'));
  roots.push(root);
  const exported = message();
  const forward = exported.elements[0]!;
  if (forward.type !== 'multiMsg') throw new Error('fixture');
  forward.data.forwardMessages = [
    {
      msgId: '88',
      senderName: '内部发言者',
      senderUin: '456',
      sendTime: 2,
      elements: [
        {
          type: 'video',
          data: {
            fileName: 'forward.mp4',
            fileToken: 'forward-token',
            uploadTime: 0,
            uploadTimestamp: 0,
            fileTTL: 0,
            expireTimestamp: 0,
          },
        } as RenderElement,
      ],
    },
  ];
  const getRawElements = vi.fn(async () => null);
  const msgs = {
    getGroupAfter: async () => [
      { ...exported, msgId: 1n, msgSeq: 1n, sendTime: 1n, senderUin: 123n, targetGroupCode: '777' },
    ],
    getGroupSeqlessAfterRowId: async () => [],
    getRawElements,
    listForward: async () => [],
    findForwardedMediaElement: async () => null,
  } as unknown as MsgService;
  const scan = await scanConvMedia(msgs, 'group', '777', mediaDirsFromNtDataDir(root));
  expect(scan.downloadList[0]?.forwardMsgId).toBe('88');
  const resolve = vi.fn(async () => '');
  const mediaUrl = { getGroupVideoUrlFromElement: resolve } as unknown as Parameters<
    typeof downloadMissingVideos
  >[2]['mediaUrl'];
  await downloadMissingVideos(scan, root, { msgs, mediaUrl, kind: 'group', conv: '777' });
  expect(resolve).toHaveBeenCalledWith(
    777,
    expect.objectContaining({ fileToken: 'forward-token', fileName: 'forward.mp4' }),
  );
  expect(getRawElements).not.toHaveBeenCalled();
});

it('HTML 导出将裸 \\r 和 \\r\\n 文本换行转为 <br>', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-html-cr-'));
  roots.push(root);
  const outputPath = join(root, 'messages.html');
  const rows: RenderGroupMsg[] = [
    {
      msgId: 1n,
      msgSeq: 1n,
      sendTime: 1793942400n,
      senderUid: 'u_self',
      senderUin: 123456n,
      elements: [{ type: 'text', data: { textContent: 'A. 第一项\rB. 第二项\r\nC. 第三项' } }],
    } as RenderGroupMsg,
  ];
  const msgs = {
    getC2cAfter: async () => rows,
    getC2cSeqlessAfterRowId: async () => [],
    listForward: async () => [],
  } as unknown as MsgService;
  await exportToHtml(
    msgs,
    { kind: 'c2c', conv: 'u_peer', outputPath, title: '合成会话' },
    {
      self: async () => ({ uid: 'u_self', uin: '123456', nick: '小明' }),
      resolveProfile: async () => ({ uin: '654321', nick: '小红', remark: '' }),
    },
  );
  const html = readFileSync(outputPath, 'utf8');
  expect(html).toContain('A. 第一项<br>B. 第二项<br>C. 第三项');
});

it('HTML 导出复用文件原件预览图片，保留下载并区分缺失原件及普通文件', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-html-file-image-'));
  roots.push(root);
  const outputPath = join(root, 'messages.html');
  const file = (fileName: string, extra = {}): RenderElement => ({
    type: 'file',
    data: { fileName, filePath: '', fileSize: 1234, fileToken: 'file-token', ...extra },
  });
  const elements: RenderElement[] = [
    file('sample.png', { imgWidth: 1900, imgHeight: 2600 }),
    file('not-a-picture.pdf'),
    file(''),
    {
      type: 'onlineFile',
      data: { fileName: 'online.png', filePath: '', fileSize: 1234, fileToken: 'file-token' },
    } as RenderElement,
  ];
  const rows: RenderGroupMsg[] = [
    { msgId: 1n, msgSeq: 1n, sendTime: 1n, senderUid: 'u_peer', senderUin: 123n, elements },
  ] as RenderGroupMsg[];
  const msgs = {
    getC2cAfter: async () => rows,
    getC2cSeqlessAfterRowId: async () => [],
    listForward: async () => [],
  } as unknown as MsgService;
  const opts = { kind: 'c2c' as const, conv: 'u_peer', name: '会话', outputPath };
  const htmlRows = (): string => {
    const html = readFileSync(outputPath, 'utf8');
    const payload = html.match(
      /<script type="application\/json" id="log-data">([\s\S]*?)<\/script>/,
    )?.[1];
    if (!payload) throw new Error('缺少 HTML 消息数据');
    return (JSON.parse(payload) as { h: string }[]).map((row) => row.h).join('');
  };
  await exportToHtml(msgs, opts);
  const noMedia = htmlRows();
  expect(noMedia).not.toContain('<img');
  expect(noMedia).toContain('<span class="file ph">📎 sample.png');
  expect(noMedia).toContain('<span class="file ph">📎 文件');

  await exportToHtml(msgs, { ...opts, withMediaPaths: true });
  const html = htmlRows();
  expect(html).toContain('<span class="pic-wrap"><img class="media"');
  expect(html).toContain('style="width:min(205px,100%);aspect-ratio:auto 1900/2600"');
  expect(html).toContain('src="media/file/sample.png" alt="sample.png" onerror="this.remove()"');
  expect(html).toContain('<a class="file" href="media/file/sample.png" download>📎 sample.png');
  expect(html).toContain('<a class="file" href="media/file/not-a-picture.pdf" download>');
  expect(html).toContain('<a class="file" href="media/file/online.png" download>');
  expect(html).toContain('<span class="file ph">📎 文件');
  expect(html.match(/<img /g)).toHaveLength(1);
  expect(elements[0]?.type).toBe('file');
});

it('HTML 导出灰条按正文显示并转义，不输出跳转地址', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-html-gray-tip-'));
  roots.push(root);
  const outputPath = join(root, 'messages.html');
  const tipJson = JSON.stringify({
    items: [
      { type: 'url', txt: '甲的消息', jp: 'mqqapi://private?token=hidden' },
      { type: 'nor', txt: '被设为了' },
      { type: 'url', txt: '精华消息 <测试>', jp: 'https://private.invalid' },
    ],
  });
  const rows = [
    {
      msgId: 1n,
      msgSeq: 1n,
      sendTime: 1n,
      senderUid: 'u_peer',
      senderUin: 123n,
      elements: [{ type: 'grayTipPoke', data: { tipJson } }],
    },
  ] as RenderGroupMsg[];
  const msgs = {
    getC2cAfter: async () => rows,
    getC2cSeqlessAfterRowId: async () => [],
    listForward: async () => [],
  } as unknown as MsgService;
  await exportToHtml(msgs, { kind: 'c2c', conv: 'u_peer', name: '会话', outputPath });
  const html = readFileSync(outputPath, 'utf8');
  expect(html).toContain('甲的消息被设为了精华消息 &lt;测试&gt;');
  expect(html).not.toContain('private.invalid');
  expect(html).not.toContain('mqqapi://private');
});

it('脱敏转发在导出管线中区分多作者、拦截合成键写入 platformId 且阻止下载 1094950020 头像', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weq-forward-sanitized-export-'));
  roots.push(root);
  const localRecords = [
    {
      msgId: 101n,
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      senderUin: 1094950020,
      sendNick: '甲',
      sendTime: 1700000001,
      senderInfo: { avatar: { encryptedUin: 'enc-a' } },
      elements: [{ elementType: 1, textContent: '第一人发言' }],
    },
    {
      msgId: 102n,
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      senderUin: 1094950020,
      sendNick: '',
      sendMemberName: '乙群名片',
      sendTime: 1700000002,
      senderInfo: { avatar: { encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN } },
      elements: [{ elementType: 1, textContent: '第二人发言' }],
    },
    {
      msgId: 103n,
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      senderUin: 1094950020,
      sendNick: PLACEHOLDER_FORWARD_NICK,
      sendTime: 1700000003,
      senderInfo: { avatar: { encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN } },
      elements: [{ elementType: 1, textContent: '匿名者一' }],
    },
    {
      msgId: 104n,
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      senderUin: 1094950020,
      sendNick: PLACEHOLDER_FORWARD_NICK,
      sendTime: 1700000004,
      senderInfo: { avatar: { encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN } },
      elements: [{ elementType: 1, textContent: '匿名者二' }],
    },
  ];

  // liftForwardRecords 透传 sendMemberName / senderSanitization / senderAvatarKey
  const lifted = liftForwardRecords(localRecords as never);
  expect(lifted[0]).toMatchObject({
    senderName: '甲',
    senderUin: '',
    senderSanitization: 'identity',
    senderAvatarKey: 'enc-a',
  });
  expect(lifted[1]).toMatchObject({
    senderName: '乙群名片',
    sendMemberName: '乙群名片',
    senderUin: '',
    senderSanitization: 'identity',
  });
  expect(lifted[1]?.senderAvatarKey).toBeUndefined();
  expect(lifted[2]).toMatchObject({
    senderName: 'QQ用户',
    senderUin: '',
    senderSanitization: 'full',
  });

  const carrier = {
    msgId: 1n,
    msgSeq: 1n,
    targetGroupCode: '777',
    senderUid: 'u_carrier',
    senderUin: 123n,
    sendTime: 1n,
    elements: [card('outer')],
  };
  const makeMsgs = () =>
    ({
      exportFilter: { messageIds: ['1'], forwardTarget: { elementIndex: 0, resId: 'outer' } },
      getGroupAfter: async () => [carrier],
      getGroupSeqlessAfterRowId: async () => [],
      listForward: async () => localRecords,
    }) as unknown as MsgService;

  const collectSenders = new Set<string>();
  const chatlabPath = join(root, 'sanitized.chatlab.json');
  await exportToChatlab(makeMsgs(), {
    kind: 'group',
    conv: '777',
    name: '脱敏转发',
    format: 'json',
    outputPath: chatlabPath,
    collectSenders,
  });
  const chatlab = JSON.parse(readFileSync(chatlabPath, 'utf8')) as {
    members: Array<{ platformId: string; accountName: string; avatar?: string }>;
    messages: Array<{ sender: string; accountName: string; content: string }>;
  };
  // 4 条记录对应 4 个独立成员（2 个 QQ用户 不被合并）
  expect(chatlab.members).toHaveLength(4);
  expect(chatlab.members.map((m) => m.accountName)).toEqual(['甲', '乙群名片', 'QQ用户', 'QQ用户']);
  for (const m of chatlab.members) {
    expect(m.platformId).toBe('');
    expect(m.avatar).toBeUndefined();
  }
  for (const msg of chatlab.messages) {
    expect(msg.sender).toBe('');
  }
  expect(collectSenders.has(PLACEHOLDER_FORWARD_SENDER_UIN)).toBe(false);

  const jsonPath = join(root, 'sanitized.legacy.json');
  await exportJsonConversation(makeMsgs(), {
    kind: 'group',
    conv: '777',
    name: '脱敏转发',
    format: 'json',
    legacyFormat: true,
    outputPath: jsonPath,
  });
  const jsonText = readFileSync(jsonPath, 'utf8');
  expect(jsonText).not.toContain('forward:avatar:');
  expect(jsonText).not.toContain('forward:name:');
  expect(jsonText).not.toContain('forward:record:');
  expect(jsonText).not.toContain(PLACEHOLDER_FORWARD_SENDER_UIN);

  const htmlPath = join(root, 'sanitized.html');
  await exportToHtml(makeMsgs(), {
    kind: 'group',
    conv: '777',
    name: '脱敏转发',
    outputPath: htmlPath,
  });
  const html = readFileSync(htmlPath, 'utf8');
  expect(html).not.toContain(`nk=${PLACEHOLDER_FORWARD_SENDER_UIN}`);
  expect(html).toContain('乙群名片');

  // exportAvatars 直接拦截 1094950020 头像下载
  const avatarCache = { get: vi.fn(), getLocal: vi.fn() };
  const avatarResult = await exportAvatars(
    avatarCache as never,
    [PLACEHOLDER_FORWARD_SENDER_UIN, '0', ''],
    root,
  );
  expect(avatarResult).toEqual({ total: 0, ok: 0, failed: 0 });
  expect(avatarCache.get).not.toHaveBeenCalled();

  // xlsx / txt / legacy json & jsonl（无 deps 走 runGroupExport）均过滤 0/1094950020 且清洗合成 forward:* senderUid
  const xlsxSenders = new Set<string>();
  await exportToXlsx(makeMsgs(), {
    kind: 'group',
    conv: '777',
    outputPath: join(root, 'sanitized.xlsx'),
    collectSenders: xlsxSenders,
  });
  expect(xlsxSenders.has('0')).toBe(false);
  expect(xlsxSenders.has(PLACEHOLDER_FORWARD_SENDER_UIN)).toBe(false);

  const txtSenders = new Set<string>();
  await exportConversationToTxt(makeMsgs(), {
    kind: 'group',
    conv: '777',
    outputPath: join(root, 'sanitized.txt'),
    collectSenders: txtSenders,
  });
  expect(txtSenders.has('0')).toBe(false);
  expect(txtSenders.has(PLACEHOLDER_FORWARD_SENDER_UIN)).toBe(false);

  const legacyJsonSenders = new Set<string>();
  const legacyBareJsonPath = join(root, 'sanitized.bare.legacy.json');
  await exportGroupToJson(makeMsgs(), {
    groupCode: '777',
    outputPath: legacyBareJsonPath,
    legacyFormat: true,
    collectSenders: legacyJsonSenders,
  });
  const legacyBareJsonText = readFileSync(legacyBareJsonPath, 'utf8');
  expect(legacyBareJsonText).not.toContain('forward:avatar:');
  expect(legacyBareJsonText).not.toContain('forward:name:');
  expect(legacyBareJsonText).not.toContain('forward:record:');
  expect(legacyBareJsonText).not.toContain(PLACEHOLDER_FORWARD_SENDER_UID);
  expect(legacyBareJsonText).not.toContain(PLACEHOLDER_FORWARD_SENDER_UIN);
  expect(legacyJsonSenders.has('0')).toBe(false);
  expect(legacyJsonSenders.has(PLACEHOLDER_FORWARD_SENDER_UIN)).toBe(false);

  const legacyJsonlSenders = new Set<string>();
  const legacyBareJsonlPath = join(root, 'sanitized.bare.legacy.jsonl');
  await exportGroupToJsonl(makeMsgs(), {
    groupCode: '777',
    outputPath: legacyBareJsonlPath,
    legacyFormat: true,
    collectSenders: legacyJsonlSenders,
  });
  const legacyBareJsonlText = readFileSync(legacyBareJsonlPath, 'utf8');
  expect(legacyBareJsonlText).not.toContain('forward:avatar:');
  expect(legacyBareJsonlText).not.toContain('forward:name:');
  expect(legacyBareJsonlText).not.toContain('forward:record:');
  expect(legacyBareJsonlText).not.toContain(PLACEHOLDER_FORWARD_SENDER_UID);
  expect(legacyBareJsonlText).not.toContain(PLACEHOLDER_FORWARD_SENDER_UIN);
  expect(legacyJsonlSenders.has('0')).toBe(false);
  expect(legacyJsonlSenders.has(PLACEHOLDER_FORWARD_SENDER_UIN)).toBe(false);
});
