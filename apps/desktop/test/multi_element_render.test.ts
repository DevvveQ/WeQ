import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { QqMessageContent } from '../src/renderer/src/components/QqMessageContent';
import type { RenderElement } from '../src/renderer/src/components/QqMessageContent.shared';
import { GalleryContext } from '../src/renderer/src/components/ChatMediaGallery.shared';
import { TextMarkdownContext } from '../src/renderer/src/state/textMarkdown';
import { LinkPreviewContext } from '../src/renderer/src/state/messageAppearance';
import { acceptPreferences } from '../src/renderer/src/lib/clientPreferences';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => proxy(), {
      get: (_target, key) =>
        key === 'useQuery'
          ? () => ({ data: undefined })
          : key === 'useMutation'
            ? () => ({ mutate: vi.fn(), isLoading: false })
            : proxy(),
    });
  return { trpc: proxy(), client: proxy() };
});

vi.mock('../src/renderer/src/components/QqMedia', () => ({
  QqImage: ({ data }: { data: Record<string, unknown> }) =>
    h('span', { className: 'stub-pic' }, String(data.fileName ?? 'pic')),
  QqVideo: () => h('span', { className: 'stub-video' }, 'video'),
  QqFileImage: () => h('span', { className: 'stub-file' }, 'file'),
  QqVoice: () => h('span', { className: 'stub-ptt' }, 'ptt'),
  QqMarketFace: ({ data }: { data: Record<string, unknown> }) =>
    h('span', { className: 'stub-mface' }, String(data.faceName ?? 'mface')),
  QqOnlineFile: () => h('span', { className: 'stub-online-file' }, 'online'),
}));

function renderElements(elements: RenderElement[]): string {
  return renderToStaticMarkup(
    h(QqMessageContent, { elements, sendTimeMs: 1798220849000, msgId: '100' }),
  );
}

const CONTACT_ARK: RenderElement = {
  type: 'ark',
  data: {
    arkData: JSON.stringify({
      app: 'com.tencent.contact.lua',
      prompt: '群名片: 示例群',
      meta: {
        contact: {
          nickname: '示例群',
          contact: '在这里，发现更多~',
          tag: '群名片',
        },
      },
    }),
  },
};

const NEWS_ARK: RenderElement = {
  type: 'ark',
  data: {
    arkData: JSON.stringify({
      app: 'com.tencent.structmsg',
      meta: {
        news: {
          title: '第二张卡片',
          desc: '说明文字',
          jumpUrl: 'https://example.com',
        },
      },
    }),
  },
};

const MULTI_MSG_ARK: RenderElement = {
  type: 'ark',
  data: {
    arkData: JSON.stringify({
      app: 'com.tencent.multimsg',
      meta: {
        detail: {
          source: '聊天记录',
          news: [{ text: '甲: 你好' }],
          summary: '查看 1 条转发消息',
          resid: 'fixture-resid',
        },
      },
    }),
  },
};

const REPLY: RenderElement = {
  type: 'reply',
  data: {
    origMsgSeq: '42',
    origSenderDisplayName: '原发送者',
    origElements: [{ type: 'text', data: { textContent: '原话内容' } }],
  },
};

const SECOND_REPLY: RenderElement = {
  type: 'reply',
  data: {
    origMsgSeq: '43',
    origSenderDisplayName: '另一发送者',
    origElements: [{ type: 'text', data: { textContent: '另一条原话' } }],
  },
};

describe('QqMessageContent 多元素混排渲染', () => {
  it('reply + ark + text 全部按「引用 → 正文」原序渲染，不丢引用或文字', () => {
    const html = renderElements([
      REPLY,
      CONTACT_ARK,
      { type: 'text', data: { textContent: 'test' } },
    ]);
    expect(html).toContain('qq-has-reply');
    expect(html).not.toContain('qq-card-only');
    expect(html).toContain('qq-card-block');
    expect(html).toContain('原话内容');
    expect(html).toContain('示例群');
    expect(html).toContain('test');
    expect(html.indexOf('原话内容')).toBeLessThan(html.indexOf('示例群'));
    expect(html.indexOf('示例群')).toBeLessThan(html.indexOf('>test<'));
  });

  it('多张 ark 卡片、ark + text、ark(multimsg) + reply + text 均全部渲染', () => {
    const multiArkHtml = renderElements([
      CONTACT_ARK,
      NEWS_ARK,
      { type: 'text', data: { textContent: '结尾说明' } },
    ]);
    expect(multiArkHtml).not.toContain('qq-card-only');
    expect(multiArkHtml.match(/qq-card-block/g)).toHaveLength(2);
    expect(multiArkHtml).toContain('示例群');
    expect(multiArkHtml).toContain('第二张卡片');
    expect(multiArkHtml).toContain('结尾说明');
    expect(multiArkHtml.indexOf('示例群')).toBeLessThan(multiArkHtml.indexOf('第二张卡片'));

    const forwardHtml = renderElements([
      REPLY,
      MULTI_MSG_ARK,
      { type: 'text', data: { textContent: '看记录' } },
    ]);
    expect(forwardHtml).toContain('原话内容');
    expect(forwardHtml).toContain('查看 1 条转发消息');
    expect(forwardHtml).toContain('看记录');
  });

  it('wallet / shareLocation / qqDynamic / flashTransfer / multiMsg / structLongMsg 与其他元素混排不吞兄弟元素', () => {
    const html = renderElements([
      REPLY,
      SECOND_REPLY,
      { type: 'wallet', data: { walletRedbagType: 2, walletDetail: { title: '恭喜发财' } } },
      { type: 'shareLocation', data: { shareLocationText: '共享位置文本' } },
      { type: 'qqDynamic', data: { dynamicDesc: { mainDesc: '动态标题' } } },
      {
        type: 'markdown',
        data: {
          markdownContent: '[闪传]',
          flashTransferInfo: { fileSetId: 'fs-1', thumbnailName: '示例.zip' },
        },
      },
      { type: 'multiMsg', data: { forwardTitle: '转发一', forwardPreview: ['预览一'] } },
      { type: 'structLongMsg', data: { forwardTitle: '长文', forwardPreview: ['长文预览'] } },
      { type: 'text', data: { textContent: '尾注' } },
    ]);
    for (const expected of [
      '原话内容',
      '另一条原话',
      '普通红包',
      '共享位置文本',
      '动态标题',
      '闪传文件',
      '聊天记录',
      '长文本消息',
      '尾注',
    ]) {
      expect(html).toContain(expected);
    }
    expect(html).toContain('data-forward-element-index="6"');
    expect(html.match(/qq-reply-quote"/g)).toHaveLength(2);
    expect(html.match(/qq-card-block/g)).toHaveLength(6);
  });

  it('单独卡片继续保留 qq-card-only 外壳，畸形或空 meta ark 给出降级占位', () => {
    const soloArk = renderElements([CONTACT_ARK]);
    expect(soloArk).toContain('qq-card-only');
    expect(soloArk).toContain('qq-has-ark');
    expect(soloArk).not.toContain('qq-card-block');

    const soloFlashText = renderElements([
      {
        type: 'text',
        data: {
          textContent: '对方通过QQ闪传发送文件给你，请打开链接查看：https://qfile.qq.com/q/abc123',
        },
      },
    ]);
    expect(soloFlashText).toContain('qq-card-only');
    expect(soloFlashText).toContain('qq-has-flash');

    const brokenArk = renderElements([
      {
        type: 'ark',
        data: { arkData: JSON.stringify({ app: 'com.example.empty', prompt: '空卡片' }) },
      },
      { type: 'text', data: { textContent: '旁白' } },
    ]);
    expect(brokenArk).toContain('[卡片: 空卡片]');
    expect(brokenArk).toContain('旁白');
  });

  it('mface 仅去重完全匹配的旧标签文案，真实混排文本全部保留', () => {
    const mixed = renderElements([
      REPLY,
      { type: 'text', data: { textContent: '前' } },
      { type: 'mface', data: { faceName: '[赞]' } },
      { type: 'text', data: { textContent: '后' } },
    ]);
    expect(mixed).toContain('原话内容');
    expect(mixed).toContain('>前<');
    expect(mixed).toContain('stub-mface');
    expect(mixed).toContain('>后<');

    const dup = renderElements([
      { type: 'mface', data: { faceName: '[赞]' } },
      { type: 'text', data: { textContent: '[赞]' } },
    ]);
    expect(dup).toContain('sticker-only');
    expect(dup).toContain('stub-mface');
    expect(dup.match(/\[赞\]/g)).toHaveLength(1);

    const dupByFaceText = renderElements([
      { type: 'mface', data: { faceName: '', faceText: '[赞]' } },
      { type: 'text', data: { textContent: '[赞]' } },
    ]);
    expect(dupByFaceText).toContain('sticker-only');
    expect(dupByFaceText).toContain('stub-mface');
    expect(dupByFaceText).not.toContain('[赞]');
  });

  it('flashLink 与 Markdown/链接预览共存时不被整条吞掉，非对象 meta 的 ark 回退为占位', () => {
    const flashWithMarkdown = renderToStaticMarkup(
      h(
        TextMarkdownContext.Provider,
        { value: true },
        h(QqMessageContent, {
          elements: [
            {
              type: 'text',
              data: {
                textContent:
                  '对方通过QQ闪传发送文件给你，请打开链接查看：https://qfile.qq.com/q/abc123',
              },
            },
            { type: 'text', data: { textContent: '\n**补充说明**' } },
          ],
          sendTimeMs: 1798220849000,
          msgId: '101',
        }),
      ),
    );
    expect(flashWithMarkdown).toContain('weq-flash-card');
    expect(flashWithMarkdown).toContain('**补充说明**');

    const flashWithLinkPreview = renderToStaticMarkup(
      h(
        LinkPreviewContext.Provider,
        { value: { enabled: true, setEnabled: vi.fn() } },
        h(QqMessageContent, {
          elements: [
            { type: 'text', data: { textContent: ' ' } },
            {
              type: 'text',
              data: { textContent: 'https://qfile.qq.com/q/abc123?name=闪传' },
            },
          ],
          sendTimeMs: 1798220849000,
          msgId: '102',
        }),
      ),
    );
    expect(flashWithLinkPreview).toContain('weq-flash-card');
    expect(flashWithLinkPreview).not.toContain('qq-has-linkcard');

    const badMetaArk = renderElements([
      {
        type: 'ark',
        data: {
          arkData: JSON.stringify({ app: 'com.example.bad', meta: 'not-object', prompt: '坏卡' }),
        },
      },
      { type: 'text', data: { textContent: '后文' } },
    ]);
    expect(badMetaArk).toContain('[卡片: 坏卡]');
    expect(badMetaArk).toContain('后文');
  });

  it('markdown 与 inlineKeyboard 保留机器人去重，同时不吞掉 reply、非等价文本或卡片', () => {
    const botCard = renderElements([
      REPLY,
      { type: 'markdown', data: { markdownContent: '**加粗正文**' } },
      { type: 'text', data: { textContent: '旧版客户端降级文案' } },
      {
        type: 'inlineKeyboard',
        data: { rows: [[{ buttonId: '1', label: '按钮A', action: '', actionType: 0 }]] },
      },
    ]);
    expect(botCard).toContain('原话内容');
    expect(botCard).toContain('qq-bot-card');
    expect(botCard).toContain('加粗正文');
    expect(botCard).toContain('按钮A');
    expect(botCard).not.toContain('旧版客户端降级文案');

    const exactMarkdownDup = renderElements([
      { type: 'markdown', data: { markdownContent: '**加粗正文**' } },
      { type: 'text', data: { textContent: '加粗正文' } },
    ]);
    expect(exactMarkdownDup.match(/加粗正文/g)).toHaveLength(1);

    const mixedMarkdownText = renderElements([
      { type: 'markdown', data: { markdownContent: '**加粗正文**' } },
      { type: 'text', data: { textContent: '补充说明' } },
    ]);
    expect(mixedMarkdownText).toContain('加粗正文');
    expect(mixedMarkdownText).toContain('补充说明');
    expect(mixedMarkdownText).not.toContain('qq-bot-card');

    const mixedBotWithArk = renderElements([
      { type: 'markdown', data: { markdownContent: '**标题**' } },
      {
        type: 'inlineKeyboard',
        data: { rows: [[{ buttonId: '1', label: '点我', action: '', actionType: 0 }]] },
      },
      CONTACT_ARK,
    ]);
    expect(mixedBotWithArk).toContain('标题');
    expect(mixedBotWithArk).toContain('点我');
    expect(mixedBotWithArk).toContain('示例群');
    expect(mixedBotWithArk.indexOf('示例群')).toBeLessThan(mixedBotWithArk.indexOf('点我'));

    const keyboardBeforeMarkdown = renderElements([
      {
        type: 'inlineKeyboard',
        data: { rows: [[{ buttonId: '1', label: '立即下载', action: '', actionType: 0 }]] },
      },
      { type: 'markdown', data: { markdownContent: '## WeQ 发布\n\n下方按钮直接下载' } },
      { type: 'text', data: { textContent: 'WeQ 发布\n下方按钮直接下载' } },
    ]);
    expect(keyboardBeforeMarkdown).toContain('qq-bot-card');
    expect(keyboardBeforeMarkdown).toContain('下方按钮直接下载');
    expect(keyboardBeforeMarkdown).toContain('立即下载');
    expect(keyboardBeforeMarkdown.indexOf('下方按钮直接下载')).toBeLessThan(
      keyboardBeforeMarkdown.indexOf('立即下载'),
    );

    const keyboardBeforeMarkdownWithReply = renderElements([
      REPLY,
      {
        type: 'inlineKeyboard',
        data: { rows: [[{ buttonId: '1', label: '立即下载', action: '', actionType: 0 }]] },
      },
      { type: 'markdown', data: { markdownContent: '**正文内容**' } },
      { type: 'text', data: { textContent: '正文内容' } },
    ]);
    expect(keyboardBeforeMarkdownWithReply.indexOf('原话内容')).toBeLessThan(
      keyboardBeforeMarkdownWithReply.indexOf('正文内容'),
    );
    expect(keyboardBeforeMarkdownWithReply.indexOf('正文内容')).toBeLessThan(
      keyboardBeforeMarkdownWithReply.indexOf('立即下载'),
    );

    const preservedOrder = renderToStaticMarkup(
      h(QqMessageContent, {
        elements: [
          {
            type: 'inlineKeyboard',
            data: { rows: [[{ buttonId: '1', label: '原始前置按钮', action: '', actionType: 0 }]] },
          },
          { type: 'markdown', data: { markdownContent: '**原始后置正文**' } },
          { type: 'text', data: { textContent: '原始后置正文' } },
        ],
        sendTimeMs: 1798220849000,
        msgId: '104',
        preserveOrder: true,
      }),
    );
    expect(preservedOrder.indexOf('原始前置按钮')).toBeLessThan(
      preservedOrder.indexOf('原始后置正文'),
    );

    const adelieStreaming = renderElements([
      {
        type: 'actionBar',
        data: { rows: [[{ label: '点赞' }, { label: '点踩' }]] },
      },
      { type: 'markdown', data: { markdownContent: '（歪着头', markdownTextSummary: '' } },
      { type: 'text', data: { textContent: '\n' } },
      { type: 'text', data: { textContent: '（歪着头' } },
      {
        type: 'markdown',
        data: { markdownContent: '，眨眨眼）我都可以是你的好朋友呀w（', markdownTextSummary: '' },
      },
      { type: 'markdown', data: { markdownContent: '露出', markdownTextSummary: '' } },
      { type: 'markdown', data: { markdownContent: '一个', markdownTextSummary: '' } },
      { type: 'markdown', data: { markdownContent: '灿烂的笑容）', markdownTextSummary: '' } },
      { type: 'text', data: { textContent: '' } },
    ]);
    expect(adelieStreaming).toContain(
      '（歪着头，眨眨眼）我都可以是你的好朋友呀w（露出一个灿烂的笑容）',
    );
    expect(adelieStreaming.match(/（歪着头/g)).toHaveLength(1);
    expect(adelieStreaming.match(/class="qq-md /g)).toHaveLength(1);

    const replyToAdelie = renderElements([
      {
        type: 'reply',
        data: {
          origSenderName: '棉花糖糖糖',
          origMsgSeq: '30',
          origElements: [
            { type: 'actionBar', data: { rows: [[{ label: '点赞' }]] } },
            { type: 'markdown', data: { markdownContent: '蔗蓝是网', markdownTextSummary: '' } },
            { type: 'text', data: { textContent: '\n' } },
            { type: 'text', data: { textContent: '蔗蓝是网' } },
            {
              type: 'markdown',
              data: { markdownContent: '名啦，我们喜欢用这样的名字呢喵~', markdownTextSummary: '' },
            },
          ],
        },
      },
      { type: 'text', data: { textContent: '原来如此' } },
    ]);
    expect(replyToAdelie).toContain('蔗蓝是网名啦，我们喜欢用这样的名字呢喵~');
    expect(replyToAdelie.match(/蔗蓝是网/g)).toHaveLength(1);
    expect(replyToAdelie).not.toContain('引用消息');
  });

  it('卡片两侧各剥离一个相邻换行，不把图片跨卡片合并', () => {
    const html = renderElements([
      { type: 'text', data: { textContent: '第一行\n' } },
      CONTACT_ARK,
      { type: 'text', data: { textContent: '\n第二行' } },
    ]);
    expect(html).toContain('>第一行<');
    expect(html).toContain('>第二行<');
    expect(html).not.toContain('第一行\n');
    expect(html).not.toContain('\n第二行');

    acceptPreferences({ revision: 1, values: { multiImageLayout: 'grid' }, records: {} }, false);
    let picArkPic = '';
    try {
      picArkPic = renderToStaticMarkup(
        h(
          GalleryContext.Provider,
          { value: vi.fn() },
          h(QqMessageContent, {
            elements: [
              { type: 'pic', data: { fileName: '图1' } },
              { type: 'pic', data: { fileName: '图2' } },
              CONTACT_ARK,
              { type: 'pic', data: { fileName: '图3' } },
              { type: 'pic', data: { fileName: '图4' } },
            ],
            sendTimeMs: 1798220849000,
            msgId: '103',
          }),
        ),
      );
    } finally {
      acceptPreferences({ revision: 2, values: {}, records: {} }, false);
    }
    expect(picArkPic.match(/qq-image-grid"/g)).toHaveLength(2);
    expect(picArkPic.indexOf('图2')).toBeLessThan(picArkPic.indexOf('示例群'));
    expect(picArkPic.indexOf('示例群')).toBeLessThan(picArkPic.indexOf('图3'));

    const mdMixed = renderElements([
      { type: 'text', data: { textContent: '前置\n' } },
      { type: 'markdown', data: { markdownContent: '**中段**' } },
      { type: 'text', data: { textContent: '\n后置' } },
    ]);
    expect(mdMixed).toContain('>前置<');
    expect(mdMixed).toContain('>后置<');
    expect(mdMixed).not.toContain('前置\n');
    expect(mdMixed).not.toContain('\n后置');
  });
});
