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

  it('空库读取不创建文件；写入支持幂等去重、范围查询、仅自己筛选与最近贴表情时间点查', () => {
    root = mkdtempSync(join(tmpdir(), 'weq-reaction-events-'));
    const path = join(root, 'reaction-events.sqlite');
    const store = new ReactionEventStore(path);

    expect(store.listInRange('70001', 0, 2_000_000_000)).toEqual([]);
    expect(store.latestAddedTimes('70001', 100, '76').size).toBe(0);
    expect(existsSync(path)).toBe(false);

    const first = store.record({
      groupCode: '70001',
      targetSeq: 100,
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
      targetSeq: 100,
      emojiCode: '76',
      operatorUid: 'u_alice',
      added: true,
      targetIsSelf: true,
    });

    // 同事件重复推送应幂等忽略
    expect(
      store.record({
        groupCode: '70001',
        targetSeq: 100,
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
    store.record({
      groupCode: '70001',
      targetSeq: 100,
      emojiCode: '76',
      operatorUid: 'u_alice',
      added: false,
      eventTime: 1700000120,
      targetSenderUid: 'u_self',
      targetSenderUin: '10001',
      targetIsSelf: true,
    });
    store.record({
      groupCode: '70001',
      targetSeq: 101,
      emojiCode: '128516',
      operatorUid: 'u_bob',
      added: true,
      eventTime: 1700000150,
      targetSenderUid: 'u_charlie',
      targetSenderUin: '10002',
      targetIsSelf: false,
    });

    expect(store.listInRange('70001', 1700000000, 1700000200, false)).toHaveLength(3);
    expect(store.listInRange('70001', 1700000000, 1700000200, true)).toHaveLength(2);
    // latestAddedTimes 只取 added=1 的精确时间
    expect(store.latestAddedTimes('70001', 100, '76').get('u_alice')).toBe(1700000100);
    store.dispose();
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
      1700000350,
    );
    expect(range?.minTime).toBe(1700000100);
    expect(range?.maxTime).toBeGreaterThanOrEqual(1700000350);

    const events = combineReactionEvents(
      [
        {
          id: 1,
          groupCode: '70001',
          targetSeq: 1,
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
          targetSeq: 2,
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
      'all',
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
          targetSeq: 74512,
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
          targetSeq: 74512,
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
          targetSeq: 74512,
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
          targetSeq: 74512,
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
          targetSeq: 74512,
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
