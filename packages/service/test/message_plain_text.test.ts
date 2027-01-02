import { describe, expect, it } from 'vitest';
import {
  plainMessageText,
  plainContentText,
  plainSenderText,
} from '../src/common/message_plain_text';

describe('统一消息纯文本', () => {
  it('只格式化应用生成的单位，正文、昵称与文件名保留原始混排', () => {
    const original = '2026年11月16日，3秒后打开QQ12345';
    expect(plainContentText([{ type: 'text', data: { textContent: original } }])).toBe(original);
    expect(plainSenderText({ name: '小明123', uin: '12345' })).toBe('小明123 (12345)');
    expect(plainContentText([{ type: 'pic', data: { fileName: '截图2026年.png' } }])).toBe(
      '[图片: 截图2026年.png]',
    );
  });
  it('固定北京时间，不受机器时区影响，保留正文换行与空行', () => {
    expect(
      plainMessageText({
        name: '小明',
        uin: '123456789',
        time: new Date('2026-11-06T06:30:00Z'),
        elements: [{ type: 'text', data: { textContent: '第一行\n\n第三行' } }],
      }),
    ).toBe('小明 (123456789)  2026-11-06 14:30:00\n第一行\n\n第三行');
  });
  it('缺失身份不输出空括号，不重复数字名称，不把 0 当 QQ 号', () => {
    expect(plainSenderText({ name: '小明' })).toBe('小明');
    expect(plainSenderText({ name: '12345', uin: '12345' })).toBe('12345');
    expect(plainSenderText({ uin: '0' })).toBe('未知发送者');
    expect(plainMessageText({ time: new Date('bad'), body: '正文' })).toBe(
      '未知发送者  时间未知\n正文',
    );
  });
  it('引用不截断，使用真实原发送者，不用外层发送者替代', () => {
    expect(
      plainContentText([
        {
          type: 'reply',
          data: {
            origSenderUin: 12345,
            origElements: [{ type: 'text', data: { textContent: `${'长'.repeat(50)}\n下一行` } }],
          },
        },
        { type: 'text', data: { textContent: '收到' } },
      ]),
    ).toBe(`> 12345\n> ${'长'.repeat(50)}\n> 下一行\n收到`);
  });
  it('图文按顺序换行，路径独立成行，不泄漏本地缓存路径', () => {
    expect(
      plainContentText([
        { type: 'text', data: { textContent: '看这里' } },
        {
          type: 'pic',
          data: { fileName: 'a.png', exportPath: 'media/image/a.png', localPath: '/private/cache' },
        },
        { type: 'text', data: { textContent: '后续文字' } },
        { type: 'ptt', data: { pttDuration: 5, pttTranscript: '好\n收到' } },
      ]),
    ).toBe(
      '看这里\n[图片: a.png]\n附件：media/image/a.png\n后续文字\n[语音: 5 秒]\n[语音转写]\n好\n收到',
    );
  });
  it('卡片保留标题、描述、链接，但不重复兼容文本', () => {
    expect(
      plainContentText([
        {
          type: 'ark',
          data: {
            arkData: {
              app: 'com.tencent.structmsg',
              meta: {
                news: {
                  title: '校园活动',
                  desc: '本周安排',
                  jumpUrl: 'https://example.com/events',
                  preview: 'https://example.com/private?token=secret',
                },
              },
            },
          },
        },
        { type: 'text', data: { textContent: '兼容摘要' } },
      ]),
    ).toBe('[链接卡片]\n标题：校园活动\n描述：本周安排\n链接：https://example.com/events');
  });
  it('转发递归展开、缩进全部正文；循环输入有界', () => {
    const forward = {
      type: 'multiMsg',
      data: {
        forwardMessages: [
          {
            senderName: '小王',
            senderUin: '112233445',
            sendTime: 1793942400,
            elements: [{ type: 'text', data: { textContent: '第一行\n第二行' } }],
          },
        ],
      },
    };
    expect(plainContentText([forward])).toBe(
      '[聊天记录]\n  小王 (112233445)  2026-11-06 13:20:00\n  第一行\n  第二行\n[/聊天记录]',
    );
    const cyclic: { type: string; data: Record<string, unknown> } = { type: 'reply', data: {} };
    cyclic.data.origElements = [cyclic];
    expect(plainContentText([cyclic]).length).toBeLessThan(500);
  });
  it('灰条 JSON 文本和明确纯文本在 TXT 与复制里一致，无正文才回退', () => {
    const tipJson = JSON.stringify({
      items: [
        { type: 'url', txt: '甲的消息', jp: 'https://private.invalid' },
        { type: 'nor', txt: '被设为了' },
        { type: 'url', txt: '精华消息' },
      ],
    });
    expect(plainContentText([{ type: 'grayTipPoke', data: { tipJson } }])).toBe(
      '甲的消息被设为了精华消息',
    );
    expect(
      plainContentText([{ type: 'grayTipPoke', data: { tipJson, grayTipPlainText: '明确正文' } }]),
    ).toBe('明确正文');
    expect(plainContentText([{ type: 'grayTipPoke', data: { tipJson: '{broken' } }])).toBe(
      '[戳一戳]',
    );
  });
  it('群事件结构化正文用于 TXT 和复制，未知事件仍回退', () => {
    expect(
      plainContentText([
        {
          type: 'grayTipGroup',
          data: { groupTipType: 5, user1Nick: '甲', groupTipGroupName: '新群名' },
        },
      ]),
    ).toBe('甲 修改群名为 新群名');
    expect(plainContentText([{ type: 'grayTipGroup', data: { groupTipType: 999 } }])).toBe(
      '[群提示]',
    );
    expect(
      plainContentText([
        { type: 'grayTipXml', data: { grayTipXmlContent: '<gtip><nor>系统正文</nor></gtip>' } },
      ]),
    ).toBe('系统正文');
  });
  it('将 QQ 文本里的裸 \\r 和 \\r\\n 归一化为 \\n', () => {
    expect(
      plainContentText([
        {
          type: 'reply',
          data: { origElements: [{ type: 'text', data: { textContent: '引用甲\r引用乙' } }] },
        },
        { type: 'text', data: { textContent: 'A. 第一项\rB. 第二项\r\nC. 第三项' } },
      ]),
    ).toBe('> 引用甲\n> 引用乙\nA. 第一项\nB. 第二项\nC. 第三项');
  });
  it('QQ 动态卡片不泄露 subDesc 颜色码，且支持多段正文与新好友资料卡摘要', () => {
    const text = plainContentText([
      {
        type: 'qqDynamic',
        data: {
          dynamicType: 2,
          dynamicDesc: { mainDesc: '发布了动态', subDesc: '#8C8C8C' },
          dynamicContents: [
            { mainDesc: '第一段', subDesc: '#1A1C1E' },
            { mainDesc: '第二段', subDesc: '#2F71DF' },
          ],
        },
      },
    ]);
    expect(text).toBe('[说说动态]\n发布了动态\n第一段第二段');
    expect(text).not.toContain('#8C8C8C');
    expect(text).not.toContain('#1A1C1E');
  });
});
