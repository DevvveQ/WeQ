import { describe, expect, it } from 'vitest';
import { buildSendElems, encode, ELEM } from '@weqbot/protocol';
import {
  codecElementToSeg,
  renderElementsToSegs,
  segsToRenderElements,
  segsToSendElements,
} from '../src/renderer/src/components/mergeForward/model';
import { forwardUnsupportedReason, repeatSendPlan } from '../src/renderer/src/lib/messageRepeat';
import { buildComposerSendPlan } from '../src/renderer/src/im-template/template/composerSend';
import { elementToToken } from '../src/renderer/src/im-template/template/draftElements';

const flash = {
  type: 'markdown',
  data: {
    markdownContent: '[闪传](mqqapi://fixture)',
    markdownTextSummary: '[QQ闪传]',
    flashTransferInfo: { fileSetId: 'fixture-fileset' },
  },
};

describe('闪传卡片转发', () => {
  it.each([false, true])('忽略空文本占位，生成专用分享计划而非 Markdown（群聊：%s）', (group) => {
    const elements = [
      { type: 'text', data: { textContent: '' } },
      flash,
      { type: 'text', data: {} },
    ];
    expect(forwardUnsupportedReason(elements)).toBeNull();
    const plan = repeatSendPlan(elements, new Map(), group);
    expect(plan).toEqual({
      kind: 'flashTransfer',
      fileSetId: flash.data.flashTransferInfo.fileSetId,
    });
  });

  it.each([false, true])('复制／草稿入口同样生成专用计划（复制：%s）', (copied) => {
    expect(
      buildComposerSendPlan({
        body: elementToToken({
          kind: 'markdown',
          ...flash.data,
          ...(copied ? { weqCopiedElement: true } : {}),
        }),
        locals: [],
        superStickers: new Map(),
      }),
    ).toEqual({ kind: 'flashTransfer', fileSetId: flash.data.flashTransferInfo.fileSetId });
  });

  it('普通 Markdown 仍走元素发送，闪传不与其它内容混发或静默丢字', () => {
    const plain = { type: 'markdown', data: { markdownContent: '**hello**' } };
    expect(repeatSendPlan([plain], new Map(), false)).toEqual({
      kind: 'elements',
      elements: [{ kind: 'markdown', markdownContent: '**hello**' }],
    });
    expect(forwardUnsupportedReason([flash, plain])).toMatch(/闪传.*混合/);
    const token = elementToToken({ kind: 'markdown', ...flash.data });
    for (const body of [`正文${token}`, `${token}正文`]) {
      expect(() => buildComposerSendPlan({ body, locals: [], superStickers: new Map() })).toThrow(
        /闪传.*混合/,
      );
    }
  });

  it('闪传缺少文件集 ID 时不回退普通 Markdown', () => {
    const invalid = { ...flash, data: { ...flash.data, flashTransferInfo: { fileSetId: ' ' } } };
    expect(() => repeatSendPlan([invalid], new Map(), false)).toThrow(/文件集身份/);
  });

  it('原始元素、旧草稿、预览及合并转发转换均保留文件集 ID', () => {
    const seg = codecElementToSeg({ kind: flash.type, ...flash.data });
    if (!seg) throw new Error('缺少闪传分段');
    for (const segs of [[seg], renderElementsToSegs([flash])]) {
      expect(segsToSendElements(segs)).toEqual([{ kind: 'markdown', ...flash.data }]);
      expect(segsToRenderElements(segs)).toMatchObject([flash]);
    }
  });

  it('协议编码保留已声明的 markdown 闪传字段，不只是本地预览保留 ID', () => {
    const element = { kind: 'markdown' as const, ...flash.data };
    const [wire] = buildSendElems([element]);
    const common = wire?.commonElem as { pbElem: Uint8Array };
    // 独立检查 protobuf tag 7 -> tag 1 的黄金字节，不用待测 schema 自证。
    const suffix = Buffer.concat([
      Buffer.from([0x3a, 0x11, 0x0a, 0x0f]),
      Buffer.from('fixture-fileset'),
    ]);
    expect(Buffer.from(common.pbElem).subarray(-suffix.length)).toEqual(suffix);
    expect(() => encode(ELEM, wire!)).not.toThrow();
  });
});

it('嵌套的封面在 RichUI 缺图时使用公开缩略图，禁止从原文件字段构造图片', async () => {
  const { flashCoverSources, parseFlashTransfer } = await import(
    '../src/renderer/src/components/QqFlashTransfer.shared'
  );
  const payload = {
    attributes: [{ attributes: [{ viewId: 'cover', src: 'https://example.org/cover.jpg' }] }],
  };
  const view = parseFlashTransfer(
    `[闪传](mqqapi://markdown/node?json=${encodeURIComponent(JSON.stringify(payload))})`,
  );
  const info = {
    fileSetId: 'fs',
    url: 'https://example.org/raw',
    thumbAlt: { urlInfo: { url: 'https://example.org/thumb.jpg' } },
  };
  expect(flashCoverSources(view, info)).toEqual({
    cover: 'https://example.org/cover.jpg',
    fallback: 'https://example.org/thumb.jpg',
  });
  expect(flashCoverSources(null, info).cover).toBe('https://example.org/thumb.jpg');
  expect(
    flashCoverSources(null, { ...info, thumbAlt: { urlInfo: { url: 'file:///raw.jpg' } } }).cover,
  ).toBe('');
});

it('合并转发只保留闪传缩略图和公开元数据，预览与发送一致', () => {
  const expected = {
    fileSetId: 'fs',
    thumbnailName: 'cover.jpg',
    fileBytes: 728,
    createTime: 1770000000,
    thumbAlt: { fileId: 'public', urlInfo: { type: 1, url: 'https://example.org/cover.jpg' } },
  };
  const raw = {
    ...flash.data,
    flashTransferInfo: {
      ...expected,
      originalUrl: 'file:///private',
      thumbAlt: { ...expected.thumbAlt, localPath: '/private' },
    },
  };
  const segs = renderElementsToSegs([{ type: 'markdown', data: raw }]);
  expect(segsToSendElements(segs)).toEqual([
    { kind: 'markdown', ...flash.data, flashTransferInfo: expected },
  ]);
  expect(segsToRenderElements(segs)[0]?.data.flashTransferInfo).toEqual(expected);
});
