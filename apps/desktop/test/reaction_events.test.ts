import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ReactionEventStore } from '../src/main/reaction_events';
import {
  combineReactionEvents,
  mergeReactionEventsIntoTimeline,
  reactionTimeWindow,
} from '../src/renderer/src/views/workspace/reactionEvents';
import { messageRecordField } from '../src/renderer/src/components/MessageDetails.shared';
import type { Message } from '../src/renderer/src/im-template/template/types';

describe('ReactionEventStore 与时间线归并', () => {
  let root = '';

  afterEach(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = '';
    }
  });

  it('空库读取不创建文件；写入支持幂等去重、范围查询、仅自己筛选与最近贴表情时间点查', async () => {
    root = mkdtempSync(join(tmpdir(), 'weq-reaction-events-'));
    const path = join(root, 'reaction-events.sqlite');
    const store = new ReactionEventStore(path);

    expect(await store.listInRange('70001', 0, 2_000_000_000)).toEqual([]);
    expect((await store.latestAddedTimes('70001', '100', '76')).size).toBe(0);
    expect(existsSync(path)).toBe(false);

    const first = await store.record({
      groupCode: '70001',
      targetSeq: '100',
      emojiCode: '76',
      operatorUid: 'u_alice',
      added: true,
      eventTime: 1700000100,
      targetSenderUid: 'u_self',
      targetSenderUin: '10001',
      targetIsSelf: true,
    });
    expect(first).toMatchObject({
      groupCode: '70001',
      targetSeq: '100',
      emojiCode: '76',
      operatorUid: 'u_alice',
      added: true,
      targetIsSelf: true,
    });

    // 同事件重复推送应幂等忽略
    expect(
      await store.record({
        groupCode: '70001',
        targetSeq: '100',
        emojiCode: '76',
        operatorUid: 'u_alice',
        added: true,
        eventTime: 1700000100,
        targetSenderUid: 'u_self',
        targetSenderUin: '10001',
        targetIsSelf: true,
      }),
    ).toBeNull();

    // 取消回应 + 另一人回应非本人消息
    await store.record({
      groupCode: '70001',
      targetSeq: '100',
      emojiCode: '76',
      operatorUid: 'u_alice',
      added: false,
      eventTime: 1700000120,
      targetSenderUid: 'u_self',
      targetSenderUin: '10001',
      targetIsSelf: true,
    });
    await store.record({
      groupCode: '70001',
      targetSeq: '101',
      emojiCode: '128516',
      operatorUid: 'u_bob',
      added: true,
      eventTime: 1700000150,
      targetSenderUid: 'u_charlie',
      targetSenderUin: '10002',
      targetIsSelf: false,
    });

    // 超过 Number.MAX_SAFE_INTEGER 的大序号无损存取
    const bigSeq = await store.record({
      groupCode: '70001',
      targetSeq: '9007199254740993',
      emojiCode: '128077',
      operatorUid: 'u_bob',
      added: true,
      eventTime: 1700000160,
      targetSenderUid: 'u_self',
      targetSenderUin: '10001',
      targetIsSelf: true,
    });
    expect(bigSeq?.targetSeq).toBe('9007199254740993');

    expect(await store.listInRange('70001', 1700000000, 1700000200, false)).toHaveLength(4);
    expect(await store.listInRange('70001', 1700000000, 1700000200, true)).toHaveLength(3);
    expect((await store.listInRange('70001', 1700000155, 1700000200, true))[0]?.targetSeq).toBe(
      '9007199254740993',
    );
    // latestAddedTimes 只取 added=1 的精确时间
    expect((await store.latestAddedTimes('70001', '100', '76')).get('u_alice')).toBe(1700000100);
    await store.dispose();
  });

  it('时间线合并在关闭/无事件时保持原数组引用，开启时按时间戳稳定插入并支持锚定最新页', () => {
    const base: Message[] = [
      {
        id: 'm1',
        msgId: '1',
        conversationId: '70001',
        senderId: 'u_a',
        body: 'hi',
        createdAt: new Date(1700000100 * 1000).toISOString(),
      },
      {
        id: 'm2',
        msgId: '2',
        conversationId: '70001',
        senderId: 'u_b',
        body: 'yo',
        createdAt: new Date(1700000300 * 1000).toISOString(),
      },
    ];
    expect(mergeReactionEventsIntoTimeline(base, [], '70001')).toBe(base);

    const range = reactionTimeWindow(
      [{ sendTime: '1700000100' }, { sendTime: '1700000300' }],
      true,
    );
    expect(range).toEqual({
      minTime: 1700000100,
      maxTime: Number.MAX_SAFE_INTEGER,
    });
    expect(
      reactionTimeWindow([{ sendTime: '1700000100' }, { sendTime: '1700000300' }], false),
    ).toEqual({ minTime: 1700000100, maxTime: 1700000300 });
    expect(reactionTimeWindow([], true)).toBeNull();

    const events = combineReactionEvents(
      [
        {
          id: 1,
          groupCode: '70001',
          targetSeq: '1',
          emojiCode: '76',
          operatorUid: 'u_b',
          added: true,
          eventTime: 1700000200,
          targetSenderUid: 'u_a',
          targetSenderUin: '10001',
          targetIsSelf: true,
        },
      ],
      [
        {
          id: 2,
          groupCode: '70001',
          targetSeq: '2',
          emojiCode: '128516',
          operatorUid: 'u_c',
          added: true,
          eventTime: 1700999999,
          targetSenderUid: 'u_b',
          targetSenderUin: '10002',
          targetIsSelf: false,
        },
      ],
      '70001',
      true,
      range,
      true,
    );
    expect(events.map((e) => e.id)).toEqual([1, 2]);
    const merged = mergeReactionEventsIntoTimeline(base, events, '70001');
    expect(merged.map((m) => m.id)).toEqual(['m1', 'reaction-event:1', 'm2', 'reaction-event:2']);
  });

  it('存在 QQ 原生 grayTipXml 表情回应灰条时按 1 对 1 去重，不误消取消回应或其他操作人', () => {
    const nativeSelfTip: Message = {
      id: 'native-1',
      msgId: '9001',
      conversationId: '70001',
      senderId: 'system',
      body: '',
      createdAt: new Date(1700000201 * 1000).toISOString(),
      qqElements: [
        {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip align="center"><qq uin="10002" col="3" nm="群友乙"/><nor txt="回应了你的"/><url jp="" msgseq="74512" col="3" txt="消息:"/><face type="1" id="297"/></gtip>',
          },
        },
      ],
    };
    const nativeUidTip: Message = {
      id: 'native-2',
      msgId: '9002',
      conversationId: '70001',
      senderId: 'system',
      body: '',
      createdAt: new Date(1700000205 * 1000).toISOString(),
      qqElements: [
        {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip align="center"><qq uin="u_charlie" col="3" nm="群友丙"/><nor txt="回应了你的"/><url jp="" msgseq="74512" col="3" txt="消息:"/><face type="1" id="297"/></gtip>',
          },
        },
      ],
    };

    const resolveIds = (uid: string) => (uid === 'u_bob' ? ['10002'] : []);
    const allCovered = mergeReactionEventsIntoTimeline(
      [nativeSelfTip, nativeUidTip],
      [
        {
          id: 11,
          groupCode: '70001',
          targetSeq: '74512',
          emojiCode: '297',
          operatorUid: 'u_bob',
          added: true,
          eventTime: 1700000200,
          targetSenderUid: 'u_self',
          targetSenderUin: '10001',
          targetIsSelf: true,
        },
        {
          id: 12,
          groupCode: '70001',
          targetSeq: '74512',
          emojiCode: '297',
          operatorUid: 'u_charlie',
          added: true,
          eventTime: 1700000205,
          targetSenderUid: 'u_self',
          targetSenderUin: '10001',
          targetIsSelf: true,
        },
      ],
      '70001',
      resolveIds,
    );
    // 全部被原生灰条覆盖时保持原数组引用，不出现成对重复灰条
    expect(allCovered.map((m) => m.id)).toEqual(['native-1', 'native-2']);

    // 另一操作人（u_dave）同期对同消息贴同表情 + 取消回应，均不得被已有原生灰条误消
    const partial = mergeReactionEventsIntoTimeline(
      [nativeUidTip],
      [
        {
          id: 12,
          groupCode: '70001',
          targetSeq: '74512',
          emojiCode: '297',
          operatorUid: 'u_charlie',
          added: true,
          eventTime: 1700000205,
          targetSenderUid: 'u_self',
          targetSenderUin: '10001',
          targetIsSelf: true,
        },
        {
          id: 13,
          groupCode: '70001',
          targetSeq: '74512',
          emojiCode: '297',
          operatorUid: 'u_dave',
          added: true,
          eventTime: 1700000206,
          targetSenderUid: 'u_self',
          targetSenderUin: '10001',
          targetIsSelf: true,
        },
        {
          id: 14,
          groupCode: '70001',
          targetSeq: '74512',
          emojiCode: '297',
          operatorUid: 'u_charlie',
          added: false,
          eventTime: 1700000208,
          targetSenderUid: 'u_self',
          targetSenderUin: '10001',
          targetIsSelf: true,
        },
      ],
      '70001',
    );
    expect(partial.map((m) => m.id)).toEqual([
      'native-2',
      'reaction-event:13',
      'reaction-event:14',
    ]);

    // 单条 XML 含多个 <face> 时按槽位 1 对 1 消费，不吞掉额外事件
    const multiFaceXmlTip: Message = {
      id: 'native-multi',
      msgId: '9003',
      conversationId: '70001',
      senderId: 'system',
      body: '',
      createdAt: new Date(1700000300 * 1000).toISOString(),
      qqElements: [
        {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip align="center"><qq uin="u_charlie" nm="群友丙"/><nor txt="回应了你的"/><url jp="" msgseq="9007199254740993" txt="消息:"/><face type="1" id="14"/><face type="1" id="76"/></gtip>',
          },
        },
      ],
    };
    const multiDeduped = mergeReactionEventsIntoTimeline(
      [multiFaceXmlTip],
      [
        {
          id: 21,
          groupCode: '70001',
          targetSeq: '9007199254740993',
          emojiCode: '14',
          emojiType: 1,
          operatorUid: 'u_charlie',
          added: true,
          eventTime: 1700000300,
          targetSenderUid: 'u_self',
          targetSenderUin: '10001',
          targetIsSelf: true,
        },
        {
          id: 22,
          groupCode: '70001',
          targetSeq: '9007199254740993',
          emojiCode: '76',
          emojiType: 1,
          operatorUid: 'u_charlie',
          added: true,
          eventTime: 1700000301,
          targetSenderUid: 'u_self',
          targetSenderUin: '10001',
          targetIsSelf: true,
        },
        {
          id: 23,
          groupCode: '70001',
          targetSeq: '9007199254740993',
          emojiCode: '76',
          emojiType: 1,
          operatorUid: 'u_charlie',
          added: true,
          eventTime: 1700000302,
          targetSenderUid: 'u_self',
          targetSenderUin: '10001',
          targetIsSelf: true,
        },
      ],
      '70001',
    );
    expect(multiDeduped.map((m) => m.id)).toEqual(['native-multi', 'reaction-event:23']);

    // 原生灰条“回应了”之后的被回应者 <qq> 不得被当成操作人误消事件；同时支持 <face> 与 Unicode 并存
    const mixedTargetAndUnicode: Message = {
      id: 'native-actor-target',
      msgId: '9004',
      conversationId: '70001',
      senderId: 'system',
      body: '',
      createdAt: new Date(1700000400 * 1000).toISOString(),
      qqElements: [
        {
          type: 'grayTipXml',
          data: {
            grayTipXmlContent:
              '<gtip align="center"><qq uin="u_alice" nm="甲"/><nor txt="回应了"/><qq uin="u_bob" nm="乙"/><nor txt="的"/><url jp="" msgseq="800" txt="消息"/><face type="1" id="76"/><nor txt="👍"/></gtip>',
          },
        },
      ],
    };
    const mixedDeduped = mergeReactionEventsIntoTimeline(
      [mixedTargetAndUnicode],
      [
        {
          id: 31,
          groupCode: '70001',
          targetSeq: '800',
          emojiCode: '76',
          operatorUid: 'u_bob', // 被回应者本人回应同消息不得误消甲的槽位
          added: true,
          eventTime: 1700000400,
          targetSenderUid: 'u_bob',
          targetSenderUin: '10002',
          targetIsSelf: false,
        },
        {
          id: 32,
          groupCode: '70001',
          targetSeq: '800',
          emojiCode: '76',
          operatorUid: 'u_alice',
          added: true,
          eventTime: 1700000401,
          targetSenderUid: 'u_bob',
          targetSenderUin: '10002',
          targetIsSelf: false,
        },
        {
          id: 33,
          groupCode: '70001',
          targetSeq: '800',
          emojiCode: '128077', // 👍 与 <face id="76"> 并存时也能独立去重
          operatorUid: 'u_alice',
          added: true,
          eventTime: 1700000402,
          targetSenderUid: 'u_bob',
          targetSenderUin: '10002',
          targetIsSelf: false,
        },
      ],
      '70001',
    );
    expect(mixedDeduped.map((m) => m.id)).toEqual(['native-actor-target', 'reaction-event:31']);
  });

  it('表情回应时间线归并时按 1 对 1 压制同事件纳秒族同步水位占位，不误消非配对或随机族占位', () => {
    const makeSyncPlaceholder = (
      id: string,
      sendTimeSec: number,
      msgRandom: string,
      msgSeq: string,
    ): Message => ({
      id,
      msgId: id,
      msgSeq,
      msgRandom,
      sendTime: String(sendTimeSec),
      emptyKind: 'syncPlaceholder',
      conversationId: '1011465061',
      senderId: 'system',
      body: '[同步水位占位]',
      createdAt: new Date(sendTimeSec * 1000).toISOString(),
      qqElements: [],
    });

    const baseMessage: Message = {
      id: 'msg-26967',
      msgId: '26967',
      msgSeq: '26967',
      sendTime: '1797937100',
      conversationId: '1011465061',
      senderId: 'u_joshua',
      body: 'hi',
      createdAt: new Date(1797937100 * 1000).toISOString(),
    };

    const messages: Message[] = [
      baseMessage,
      // 1) 与贴表情精确同秒（含同秒双占位时仅 1 对 1 消费一条）
      makeSyncPlaceholder('ph-1a', 1797937152, '1797937152228293240', '26967'),
      makeSyncPlaceholder('ph-1b-extra', 1797937152, '1797937152888000001', '26967'),
      // 2) .979s 跨秒进位：sendTime 比 eventTime 晚 1s，但 40002 纳秒秒位与 eventTime 精确一致
      makeSyncPlaceholder('ph-rollover', 1797937154, '1797937153979180904', '26967'),
      // 3) 取消回应（added=false）同样消耗 total_seq，应被抵消
      makeSyncPlaceholder('ph-cancel', 1797937160, '1797937160077485258', '26968'),
      // 4) 定时禁言等 64 位随机整数族（非纳秒时间戳），同秒不得误消
      makeSyncPlaceholder('ph-random-family', 1797937165, '8123456789012345678', '26968'),
      // 5) 占位 msgSeq 小于回应 targetSeq，不得误消
      makeSyncPlaceholder('ph-earlier-seq', 1797937170, '1797937170123456789', '26966'),
      // 6) 相差 2 秒的独立占位，不得误消
      makeSyncPlaceholder('ph-2s-away', 1797937172, '1797937172123456789', '26968'),
      // 7) 普通无正文占位（非 syncPlaceholder），不得误消
      {
        id: 'empty-normal',
        msgId: '9999',
        msgSeq: '26968',
        msgRandom: '1797937175123456789',
        sendTime: '1797937175',
        emptyKind: 'placeholder',
        conversationId: '1011465061',
        senderId: 'system',
        body: '[无正文占位]',
        createdAt: new Date(1797937175 * 1000).toISOString(),
        qqElements: [],
      },
    ];

    const merged = mergeReactionEventsIntoTimeline(
      messages,
      [
        {
          id: 101,
          groupCode: '1011465061',
          targetSeq: '26967',
          emojiCode: '476',
          operatorUid: 'u_sakura',
          added: true,
          eventTime: 1797937152,
          targetSenderUid: 'u_joshua',
          targetSenderUin: '10001',
          targetIsSelf: false,
        },
        {
          id: 102,
          groupCode: '1011465061',
          targetSeq: '26967',
          emojiCode: '10068',
          operatorUid: 'u_sakura',
          added: true,
          eventTime: 1797937153,
          targetSenderUid: 'u_joshua',
          targetSenderUin: '10001',
          targetIsSelf: false,
        },
        {
          id: 103,
          groupCode: '1011465061',
          targetSeq: '26967',
          emojiCode: '476',
          operatorUid: 'u_sakura',
          added: false,
          eventTime: 1797937160,
          targetSenderUid: 'u_joshua',
          targetSenderUin: '10001',
          targetIsSelf: false,
        },
        {
          id: 104,
          groupCode: '1011465061',
          targetSeq: '26967',
          emojiCode: '476',
          operatorUid: 'u_youyou',
          added: true,
          eventTime: 1797937165,
          targetSenderUid: 'u_joshua',
          targetSenderUin: '10001',
          targetIsSelf: false,
        },
        {
          id: 105,
          groupCode: '1011465061',
          targetSeq: '26967',
          emojiCode: '10068',
          operatorUid: 'u_youyou',
          added: true,
          eventTime: 1797937170,
          targetSenderUid: 'u_joshua',
          targetSenderUin: '10001',
          targetIsSelf: false,
        },
        {
          id: 106,
          groupCode: '1011465061',
          targetSeq: '26967',
          emojiCode: '10068',
          operatorUid: 'u_youyou',
          added: true,
          eventTime: 1797937175,
          targetSenderUid: 'u_joshua',
          targetSenderUin: '10001',
          targetIsSelf: false,
        },
      ],
      '1011465061',
    );

    expect(merged.map((m) => m.id)).toEqual([
      'msg-26967',
      'ph-1b-extra',
      'reaction-event:101',
      'reaction-event:102',
      'reaction-event:103',
      'ph-random-family',
      'reaction-event:104',
      'ph-earlier-seq',
      'reaction-event:105',
      'ph-2s-away',
      'empty-normal',
      'reaction-event:106',
    ]);

    // 原生 grayTipXml 覆盖了全部事件时，若同秒还存在对应的同步水位占位也应一并去重
    const nativeWithPlaceholder = mergeReactionEventsIntoTimeline(
      [
        {
          id: 'native-self',
          msgId: '9001',
          msgSeq: '26968',
          conversationId: '1011465061',
          senderId: 'system',
          body: '',
          createdAt: new Date(1797937200 * 1000).toISOString(),
          qqElements: [
            {
              type: 'grayTipXml',
              data: {
                grayTipXmlContent:
                  '<gtip align="center"><qq uin="u_sakura" nm="甲"/><nor txt="回应了你的"/><url jp="" msgseq="26967" txt="消息:"/><face type="1" id="476"/></gtip>',
              },
            },
          ],
        },
        makeSyncPlaceholder('ph-with-native', 1797937200, '1797937200111222333', '26968'),
      ],
      [
        {
          id: 201,
          groupCode: '1011465061',
          targetSeq: '26967',
          emojiCode: '476',
          operatorUid: 'u_sakura',
          added: true,
          eventTime: 1797937200,
          targetSenderUid: 'u_self',
          targetSenderUin: '10001',
          targetIsSelf: true,
        },
      ],
      '1011465061',
    );
    expect(nativeWithPlaceholder.map((m) => m.id)).toEqual(['native-self']);

    // 精确同秒优先匹配：t=100 的事件不得抢走 t=101 的精确占位
    const exactPriority = mergeReactionEventsIntoTimeline(
      [
        makeSyncPlaceholder('ph-101', 1797937301, '1797937301100000000', '26968'),
        makeSyncPlaceholder('ph-102', 1797937302, '1797937302100000000', '26968'),
      ],
      [
        {
          id: 301,
          groupCode: '1011465061',
          targetSeq: '26967',
          emojiCode: '476',
          operatorUid: 'u_sakura',
          added: true,
          eventTime: 1797937302,
          targetSenderUid: 'u_joshua',
          targetSenderUin: '10001',
          targetIsSelf: false,
        },
      ],
      '1011465061',
    );
    expect(exactPriority.map((m) => m.id)).toEqual(['ph-101', 'reaction-event:301']);
  });

  it('消息详情正确识别群同步水位占位标记及 40002 纳秒事件时间', () => {
    const record = {
      table: 'group_msg_table',
      columns: {
        '40002': '1797370000123456789',
        '40008': 9001,
        '40009': 1,
        '40011': 1,
        '40012': 1,
        '40800': null,
        '40900': null,
      },
      elements: [],
      cache: [],
    };
    expect(messageRecordField('40011', 1, record).display).toBe('同步水位占位标记');
    expect(messageRecordField('40008', 9001, record)).toEqual({
      name: '群事件总序号（total_seq）',
      display: '9001',
    });
    expect(messageRecordField('40002', '1797370000123456789', record).display).toContain(
      '.123456789（纳秒事件时间）',
    );
  });
});
