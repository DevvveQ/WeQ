import { describe, expect, it } from 'vitest';
import { normalizeBotMarkdownElements } from '../src/common/bot_markdown';
import { plainContentText } from '../src/common/message_plain_text';
import { elementsToText } from '../src/account/export/element_text';
import type { RenderElement } from '../src/account/msg_view';

describe('bot / Adelie streaming markdown normalization', () => {
  const adelieStreamElements = [
    { type: 'actionBar', data: { rows: [[{ label: '点赞' }, { label: '点踩' }]] } },
    { type: 'markdown', data: { markdownContent: '（歪着头', markdownTextSummary: '' } },
    { type: 'text', data: { textContent: '\n' } },
    { type: 'text', data: { textContent: '（歪着头' } },
    {
      type: 'markdown',
      data: {
        markdownContent: '，眨眨眼）哎呀，不管怎样，我都可以是你的好朋友呀w（',
        markdownTextSummary: '',
      },
    },
    { type: 'markdown', data: { markdownContent: '露出', markdownTextSummary: '' } },
    { type: 'markdown', data: { markdownContent: '一个', markdownTextSummary: '' } },
    { type: 'markdown', data: { markdownContent: '灿烂的笑容）', markdownTextSummary: '' } },
    { type: 'text', data: { textContent: '' } },
    { type: 'text', data: { textContent: '' } },
  ];

  it('剔除 Adelie 流式回复中的旧端回退文本并无分隔拼合全部 markdown 分片', () => {
    const normalized = normalizeBotMarkdownElements(adelieStreamElements);
    expect(normalized).toHaveLength(2);
    expect(normalized[0]?.type).toBe('actionBar');
    expect(normalized[1]?.type).toBe('markdown');
    expect((normalized[1]?.data as { markdownContent?: string } | undefined)?.markdownContent).toBe(
      '（歪着头，眨眨眼）哎呀，不管怎样，我都可以是你的好朋友呀w（露出一个灿烂的笑容）',
    );
  });

  it('plainContentText 与 elementsToText 均输出连续无重复的单段正文', () => {
    const expected =
      '（歪着头，眨眨眼）哎呀，不管怎样，我都可以是你的好朋友呀w（露出一个灿烂的笑容）';
    expect(elementsToText(adelieStreamElements as unknown as RenderElement[])).toBe(expected);
    const plain = plainContentText(adelieStreamElements);
    expect(plain).toContain(expected);
    expect(plain.match(/\[Markdown 卡片\]/g)).toHaveLength(1);
    expect(plain).not.toContain('（歪着头 （歪着头');
  });

  it('不吞掉真实混合文本、回复引用和 QQ 闪传卡片', () => {
    const mixed = [
      { type: 'reply', data: { origText: '原话' } },
      { type: 'markdown', data: { markdownContent: '**标题**' } },
      { type: 'text', data: { textContent: '补充说明' } },
    ];
    expect(normalizeBotMarkdownElements(mixed)).toHaveLength(3);

    const flash = [
      {
        type: 'markdown',
        data: { markdownContent: '[闪传]', flashTransferInfo: { fileSetId: 'fs_1' } },
      },
      { type: 'text', data: { textContent: '[闪传]' } },
    ];
    expect(normalizeBotMarkdownElements(flash)).toHaveLength(2);
  });

  it('带空链接版本头 [](...) 的普通机器人 Markdown 仍能识别并剔除旧端回退文本', () => {
    const botMsg = [
      {
        type: 'markdown',
        data: {
          markdownContent:
            '[](%7B%22version%22%3A2%7D)\n## WeQ 2.8.13 发布\n\n**说明**：[Release 页面](https://example.com/r)',
        },
      },
      {
        type: 'text',
        data: {
          textContent: 'WeQ 2.8.13 发布\n说明：Release 页面',
        },
      },
    ];
    const normalized = normalizeBotMarkdownElements(botMsg);
    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.type).toBe('markdown');
  });
});
