/**
 * 导出文本层的单测 —— 元素 → 文本片段、合并转发缩进、时间格式化。
 * 这些字符串直接进 TXT / CSV / XLSX 导出产物，格式一旦漂移用户对比两次导出
 * 就会 diff 满屏，所以把形状钉死。
 */

import { describe, expect, it } from 'vitest';
import {
  elementsToText,
  formatTime,
  forwardToText,
  messageToText,
  TABLE_HEADERS,
} from '../src/account/export/element_text';
import type { ExportedMessage } from '../src/account/export/types';
import { toRenderElements, type ForwardMessage, type RenderElement } from '../src/account/msg_view';
import { GrayTipSubType, TipGroupElementType } from '@weq/codec';

describe('elementToText / elementsToText', () => {
  it('text / at 直接给正文', () => {
    const els: RenderElement[] = [
      { type: 'text', data: { textContent: '你好' } } as RenderElement,
      { type: 'at', data: { textContent: '@某人 ' } } as RenderElement,
    ];
    expect(elementsToText(els)).toBe('你好@某人 ');
  });

  it('face 有 faceText 时给 [faceText]', () => {
    const els: RenderElement[] = [
      { type: 'face', data: { faceText: '微笑' } } as RenderElement,
      { type: 'face', data: {} } as RenderElement,
    ];
    expect(elementsToText(els)).toBe('[微笑][表情]');
  });

  it('pic / video / ptt 给标签；有 exportPath 时追加 → 路径', () => {
    const els: RenderElement[] = [
      { type: 'pic', data: { subType: 0 } } as RenderElement,
      { type: 'pic', data: { subType: 1 } } as RenderElement,
      { type: 'video', data: { exportPath: 'media/v.mp4' } } as RenderElement,
      { type: 'ptt', data: {} } as RenderElement,
    ];
    expect(elementsToText(els)).toBe('[图片][表情][视频 → media/v.mp4][语音]');
  });

  // 语音标签带上文件名，是给「转写回写」用的锚点：转写最后跑完，靠这个键把
  // `[语音: 名字]` 换成 `[语音] 转写文本`（voice_rewrite）。没有文件名时保持旧形状。
  it('ptt 带文件名（无文件名为旧形状）；有 exportPath 时路径保留', () => {
    const els: RenderElement[] = [
      { type: 'ptt', data: { fileName: 'a.silk' } } as RenderElement,
      {
        type: 'ptt',
        data: { fileName: 'b.silk', exportPath: 'media/record/b.wav' },
      } as RenderElement,
    ];
    expect(elementsToText(els)).toBe('[语音: a.silk][语音: b.silk → media/record/b.wav]');
  });

  // 导出包内路径是 `exportPath`，**不是** `localPath` —— 后者是 PIC / FACE 元素
  // 自带的 wire 值（45004，本机 QQ 缓存里的绝对路径）。两个含义两个键，混用会
  // 让导出把所有媒体路径改写成无效的 `media/...` 相对路径。
  it('wire 级 localPath 不参与导出路径渲染', () => {
    const els: RenderElement[] = [
      {
        type: 'pic',
        data: { subType: 0, localPath: '/home/x/.config/QQ/nt_data/Pic/2026-09/Ori/a.png' },
      } as RenderElement,
    ];
    expect(elementsToText(els)).toBe('[图片]');
  });

  it('file / onlineFile 带文件名（空名回退）', () => {
    const els: RenderElement[] = [
      { type: 'file', data: { fileName: '报告.pdf' } } as RenderElement,
      { type: 'onlineFile', data: { fileName: '' } } as RenderElement,
    ];
    expect(elementsToText(els)).toBe('[文件: 报告.pdf][文件: ]');
  });

  it('reply 引用原元素摘要并截断到 30 字', () => {
    const els: RenderElement[] = [
      {
        type: 'reply',
        data: { origElements: [{ type: 'text', data: { textContent: '啊'.repeat(40) } }] },
      } as unknown as RenderElement,
    ];
    const out = elementsToText(els);
    expect(out).toBe(`[回复: ${'啊'.repeat(30)}…] `);
  });

  it('reply 原元素为空 → [回复] ', () => {
    const els: RenderElement[] = [{ type: 'reply', data: {} } as RenderElement];
    expect(elementsToText(els)).toBe('[回复] ');
  });

  it('grayTip 撤回 / 戳一戳 / 群提示', () => {
    const els: RenderElement[] = [
      { type: 'grayTipRevoke', data: { recallDisplayText: '对方撤回了一条消息' } } as RenderElement,
      { type: 'grayTipRevoke', data: {} } as RenderElement,
      { type: 'grayTipPoke', data: {} } as RenderElement,
      { type: 'grayTipGroup', data: {} } as RenderElement,
    ];
    expect(elementsToText(els)).toBe('[对方撤回了一条消息][撤回了一条消息][戳一戳][群提示]');
  });

  it('JSON 灰条摘要保留群精华正文与原序，不把链接或坏项输出', () => {
    const tipJson = JSON.stringify({
      align: 'center',
      items: [
        { type: 'url', col: '3', jp: 'mqqapi://private?token=hidden', txt: '甲的消息' },
        { type: 'nor', txt: '被设为了' },
        null,
        { type: 'img', src: 'https://private.invalid/image' },
        { type: 'url', jp: 'https://private.invalid/?token=hidden', txt: '精华消息' },
      ],
    });
    expect(elementsToText([{ type: 'grayTipPoke', data: { tipJson } } as RenderElement])).toBe(
      '甲的消息被设为了精华消息',
    );
    for (const invalid of ['{invalid', 'null', '{"items":{}}', '{"items":[null,{}]}']) {
      expect(
        elementsToText([{ type: 'grayTipPoke', data: { tipJson: invalid } } as RenderElement]),
      ).toBe('[戳一戳]');
    }
  });

  it('灰条明确纯文本优先，XML 可退到正文并解码实体，缺失仍回退', () => {
    const tipJson = JSON.stringify({ items: [{ type: 'nor', txt: 'JSON 正文' }] });
    const grayTipXmlContent = '<gtip><nor txt="XML &amp; 正文"/></gtip>';
    expect(
      elementsToText([
        {
          type: 'grayTipPoke',
          data: { grayTipPlainText: '明确正文', grayTipXmlContent, tipJson },
        } as RenderElement,
      ]),
    ).toBe('明确正文');
    expect(
      elementsToText([
        { type: 'grayTipPoke', data: { grayTipXmlContent, tipJson } } as RenderElement,
      ]),
    ).toBe('XML & 正文');
    expect(
      elementsToText([
        { type: 'grayTipPoke', data: { grayTipXmlContent: '<gtip/>', tipJson } } as RenderElement,
      ]),
    ).toBe('JSON 正文');
    const [rendered] = toRenderElements([
      { kind: 'grayTipPoke', subType: GrayTipSubType.JSON, grayTipPlainText: '透传正文' },
    ]);
    expect(rendered).toMatchObject({ type: 'grayTipPoke', data: { grayTipPlainText: '透传正文' } });
    expect(elementsToText([rendered!])).toBe('透传正文');
  });

  it('已知群事件保留正文，未知编号仍回退，XML 提示不丢文字', () => {
    const group = (groupTipType: number, data: Record<string, unknown> = {}): RenderElement =>
      ({ type: 'grayTipGroup', data: { groupTipType, ...data } }) as RenderElement;
    expect(
      elementsToText([
        group(TipGroupElementType.KMEMBERADD, {
          user1Nick: '甲',
          user2Uid: 'u_operator',
          user2Nick: '乙',
        }),
      ]),
    ).toBe('甲 加入了群聊（乙 审核通过）');
    expect(
      elementsToText([
        group(TipGroupElementType.KSHUTUP, {
          user1Nick: '甲',
          muteInfo: { duration: 3600, mutedUser: { groupNick: '乙' } },
        }),
      ]),
    ).toBe('乙 被 甲 禁言了 1 小时');
    expect(
      elementsToText([
        group(TipGroupElementType.KSHUTUP, { user1Nick: '甲', muteInfo: { duration: 0 } }),
      ]),
    ).toBe('甲 关闭了全员禁言');
    expect(elementsToText([group(999)])).toBe('[群提示]');
    expect(
      elementsToText([
        {
          type: 'grayTipXml',
          data: { grayTipXmlContent: '<gtip><nor txt="系统 &amp; 正文"/></gtip>' },
        } as RenderElement,
      ]),
    ).toBe('系统 & 正文');
  });

  it('unknown 元素给空串（不产出垃圾）', () => {
    expect(elementsToText([{ type: 'unknown', data: {} } as RenderElement])).toBe('');
  });
});

describe('forwardToText', () => {
  it('空 / 缺失 → [合并转发]', () => {
    expect(forwardToText(undefined, 0)).toBe('[合并转发]');
    expect(forwardToText([], 0)).toBe('[合并转发]');
  });

  it('每行 `名字: 内容`，深度缩进为全角空格', () => {
    const msgs: ForwardMessage[] = [
      {
        senderName: '甲',
        elements: [{ type: 'text', data: { textContent: '第一层' } } as RenderElement],
      } as unknown as ForwardMessage,
      {
        senderName: '乙',
        elements: [
          {
            type: 'multiMsg',
            data: {
              forwardMessages: [
                {
                  senderName: '丙',
                  elements: [{ type: 'text', data: { textContent: '第二层' } } as RenderElement],
                } as unknown as ForwardMessage,
              ],
            },
          } as RenderElement,
        ],
      } as unknown as ForwardMessage,
    ];
    const out = forwardToText(msgs, 0);
    expect(out).toBe('[合并转发]\n甲: 第一层\n乙: [合并转发]\n　丙: 第二层');
  });
});

describe('formatTime / messageToText', () => {
  it('formatTime → 固定北京时间 YYYY-MM-DD HH:mm:ss，与运行机时区无关', () => {
    const d = new Date('2026-01-02T03:04:05Z');
    expect(formatTime(Math.floor(d.getTime() / 1000))).toBe('2026-01-02 11:04:05');
  });

  it('messageToText 与复制共用北京时间分段格式', () => {
    const d = new Date('2026-06-01T04:00:00Z');
    const m = {
      sendTime: Math.floor(d.getTime() / 1000),
      senderUin: '10001',
      elements: [{ type: 'text', data: { textContent: 'hi' } } as RenderElement],
    } as unknown as ExportedMessage;
    expect(messageToText(m)).toBe('10001 · 2026-06-01 12:00:00\nhi');
  });

  it('TABLE_HEADERS 形状（tabular 导出依赖列序）', () => {
    expect(TABLE_HEADERS).toEqual(['时间', '发送者QQ', '发送者ID', '内容', '消息ID', '序号']);
  });
});
