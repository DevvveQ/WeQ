import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  codecElementsToSegs,
  createEmptyDraft,
  draftCardPreview,
  draftToSendNodes,
  renderElementsToSegs,
  segToSendElement,
  type MfDraft,
} from '../src/renderer/src/components/mergeForward/model';
import { anonymizeForwardDraft } from '../src/renderer/src/components/mergeForward/anonymize';
import {
  MergeForwardUnconfirmed,
  runMergeForwardTask,
} from '../src/renderer/src/components/mergeForward/mergeForwardTask';
import { markdownToForwardPlainText } from '../src/renderer/src/components/qqBotMarkdown';
import { useToast } from '../src/renderer/src/components/Toast.shared';

vi.mock('../src/renderer/src/lib/trpc', () => ({
  trpc: {
    taskArchive: { change: { mutate: vi.fn(async () => undefined) } },
    bootstrap: { notifyConfiguredEvent: { mutate: vi.fn(async () => undefined) } },
  },
}));

afterEach(() => {
  useToast.setState({ toasts: [], leaving: [] });
});

describe('merge forward bot markdown degradation & failure toast detail', () => {
  it('markdownToForwardPlainText 剥离 QQ 机器人方言、保护代码内容并处理图片与空文案边界', () => {
    const raw = [
      '[](%7B%22version%22%3A2%7D)',
      '## WeQ 2.8.13 发布',
      '',
      '![img#18px #18px](https://example.com/avatar.png)[@张三](mqqapi://markdown/mention?uin=1)',
      '![封面#900px #383px](https://example.com/cover.png)',
      '![](https://example.com/empty-alt.png)',
      '![小图](mqqapi://markdown/img?id=1)',
      '',
      '> > 嵌套引用',
      '- **好友在线状态**：新增总览，路径 `\\\\server\\share` 与 ```const inline = 1```',
      '---',
      '完整产物见 [Release 页面](https://github.com/DevvveQ/WeQ/releases/tag/v2.8.13)',
      '```py',
      '# 保留代码注释',
      'def __init__(self):',
      '    return arr[0](x)',
      '```',
    ].join('\n');

    expect(markdownToForwardPlainText(raw)).toBe(
      [
        'WeQ 2.8.13 发布',
        '',
        '@张三',
        '[图片: 封面]',
        '',
        '[图片: 小图]',
        '',
        '嵌套引用',
        '- 好友在线状态：新增总览，路径 \\\\server\\share 与 const inline = 1',
        '',
        '完整产物见 Release 页面 (https://github.com/DevvveQ/WeQ/releases/tag/v2.8.13)',
        '# 保留代码注释',
        'def __init__(self):',
        '    return arr[0](x)',
      ].join('\n'),
    );
    expect(markdownToForwardPlainText('![](https://example.com/a.png)', '图片摘要')).toBe(
      '图片摘要',
    );
    expect(markdownToForwardPlainText('[](%7B%22version%22%3A2%7D)', '摘要文本')).toBe('摘要文本');
    expect(markdownToForwardPlainText('[](%7B%22version%22%3A2%7D)')).toBe('[Markdown]');
  });

  it('导入 [inlineKeyboard, markdown, fallbackText] 与仅含 summary 的机器人卡片时不重复且不丢失内容', () => {
    const rawElements = [
      { kind: 'inlineKeyboard', rows: [] },
      {
        kind: 'markdown',
        markdownContent:
          '[](%7B%22version%22%3A2%7D)\n## WeQ 2.8.13 发布\n\n- **新功能**：合并转发修复',
      },
      {
        kind: 'text',
        textContent: 'WeQ 2.8.13 发布\n新功能：合并转发修复',
      },
    ];
    const renderElements = [
      { type: 'inlineKeyboard', data: { rows: [] } },
      {
        type: 'markdown',
        data: {
          markdownContent:
            '[](%7B%22version%22%3A2%7D)\n## WeQ 2.8.13 发布\n\n- **新功能**：合并转发修复',
        },
      },
      {
        type: 'text',
        data: { textContent: 'WeQ 2.8.13 发布\n新功能：合并转发修复' },
      },
    ];

    const segs = codecElementsToSegs(rawElements, renderElements);
    expect(segs.map((seg) => seg.t)).toEqual(['opaque', 'markdown']);

    const renderSegs = renderElementsToSegs(renderElements);
    expect(renderSegs.map((seg) => seg.t)).toEqual(['opaque', 'markdown']);

    // 仅含 markdownTextSummary 的消息在剔除等价回退文本后仍保留可见正文
    const summaryOnlySegs = codecElementsToSegs([
      { kind: 'markdown', markdownContent: '', markdownTextSummary: '系统通知' },
      { kind: 'text', textContent: '系统通知' },
    ]);
    expect(summaryOnlySegs).toHaveLength(1);
    expect(summaryOnlySegs[0]).toMatchObject({ t: 'markdown', content: '系统通知' });

    const draft: MfDraft = {
      id: 'd-bot-md',
      title: '群聊的聊天记录',
      createdAt: 1,
      updatedAt: 1,
      nodes: [
        {
          id: 'n1',
          sender: { uid: 'u_bot', uin: '10001', name: '测试机器人' },
          time: 1798562481,
          segs,
        },
      ],
    };

    const anonymized = anonymizeForwardDraft(draft, { mode: 'alias', replaceTextNames: true });
    const sendNodes = draftToSendNodes(anonymized.draft, 'c2c');
    expect(sendNodes).toHaveLength(1);
    expect(sendNodes[0]!.elements).toEqual([
      {
        kind: 'text',
        textContent: 'WeQ 2.8.13 发布\n\n- 新功能：合并转发修复',
      },
    ]);

    // 卡片封面乐观预览与服务端 buildForwardCardMeta 保持一致
    const preview = draftCardPreview(anonymized.draft);
    expect(preview.news).toEqual(['参与者 A: WeQ 2.8.13 发布\n\n- 新功能：合并转发修复']);
  });

  it('嵌套节点与流式分片均降级为纯文本；显式元素模式与闪传卡片不受影响', () => {
    const streamSegs = codecElementsToSegs([
      { kind: 'markdown', markdownContent: '第一段' },
      { kind: 'text', textContent: '第一段' },
      { kind: 'markdown', markdownContent: '**第二段**' },
    ]);
    expect(streamSegs).toHaveLength(1);
    expect(streamSegs[0]).toMatchObject({ t: 'markdown', content: '第一段**第二段**' });

    const draft: MfDraft = {
      id: 'd-nested-md',
      title: '聊天记录',
      createdAt: 1,
      updatedAt: 1,
      nodes: [
        {
          id: 'outer',
          sender: { uid: '', uin: '', name: '参与者 A' },
          time: 100,
          segs: [
            {
              t: 'node',
              id: 'inner',
              userUin: '',
              nickname: '参与者 B',
              time: 90,
              segs: streamSegs,
            },
          ],
        },
      ],
    };
    const [outer] = draftToSendNodes(draft, 'c2c');
    expect(outer?.innerForward?.[0]?.elements).toEqual([
      { kind: 'text', textContent: '第一段第二段' },
    ]);

    // 显式元素模式直接调用 segToSendElement（未开启 degradeMarkdownToText）时仍保持原 markdown 元素
    expect(segToSendElement({ t: 'markdown', id: 'm1', content: '# raw' })).toEqual({
      kind: 'markdown',
      markdownContent: '# raw',
    });

    // 带 flashTransferInfo 的闪传卡片不按普通 Markdown 降级
    const flashSeg = {
      t: 'markdown' as const,
      id: 'm-flash',
      content: '[闪传]',
      flashTransferInfo: { fileSetId: 'fs-1' },
    };
    expect(
      segToSendElement(flashSeg, 'c2c', undefined, { degradeMarkdownToText: true }),
    ).toMatchObject({
      kind: 'markdown',
      flashTransferInfo: { fileSetId: 'fs-1' },
    });
  });

  it('合并转发出现待核对或失败时，Toast 附带具体原因 detail 以便复制诊断', async () => {
    const target = { id: 'c2c:1', kind: 'c2c' as const, conv: '100001', name: '测试好友' };
    await runMergeForwardTask({
      draft: createEmptyDraft(),
      targets: [target],
      binding: { expectedAccountUin: '100002', expectedAccountConfigId: 'cfg-1' },
      send: async () => {
        throw new MergeForwardUnconfirmed('QQ 未返回消息序号，请核对目标会话中的发送结果。');
      },
      isCurrent: () => true,
    });

    const items = useToast.getState().toasts;
    const failure = items.find((item) => item.event === 'taskFailure');
    expect(failure?.title).toBe('结果待核对：测试好友');
    expect(failure?.detail).toBe(
      '测试好友：结果待核对，QQ 未返回消息序号，请核对目标会话中的发送结果。',
    );
  });
});
