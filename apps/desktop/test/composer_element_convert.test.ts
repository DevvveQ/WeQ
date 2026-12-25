import { describe, expect, it } from 'vitest';
import {
  buildComposerElementSendPlan,
  createEmptyElementStash,
  normalDraftToSegments,
  segmentsToNormalDraft,
  validateComposerSegments,
} from '../src/renderer/src/im-template/template/composerElementConvert';
import {
  attachmentToken,
  type ComposerAttachment,
} from '../src/renderer/src/im-template/template/composerMedia';
import type { ComposerQuote } from '../src/renderer/src/im-template/template/composerQuote.shared';
import { elementToToken } from '../src/renderer/src/im-template/template/draftElements';
import {
  marketFaceItem,
  systemFaceItem,
} from '../src/renderer/src/im-template/template/emojiPacks';
import {
  blankNestedRecordSeg,
  recordSegsToDraft,
  type MfSeg,
} from '../src/renderer/src/components/mergeForward/model';

function fakeAttachment(overrides: Partial<ComposerAttachment> = {}): ComposerAttachment {
  const file = new File([new Uint8Array([1, 2, 3])], overrides.name ?? 'pic.png', {
    type: overrides.mime ?? 'image/png',
  });
  return {
    id: overrides.id ?? 'att-1',
    kind: overrides.kind ?? 'image',
    name: overrides.name ?? 'pic.png',
    size: overrides.size ?? 3,
    mime: overrides.mime ?? 'image/png',
    url: overrides.url === undefined ? 'blob:test-image' : overrides.url,
    width: overrides.width ?? 100,
    height: overrides.height ?? 80,
    file,
    ...overrides,
  };
}

describe('composerElementConvert', () => {
  it('普通草稿（引用 + 文本 + @含uin + 小黄脸 + 商城表情 + 剪贴板图）无损往返', () => {
    const quote: ComposerQuote = {
      msgSeq: 120,
      clientSeq: 88,
      senderUin: 10002,
      senderName: '测试好友',
      preview: '原消息摘要',
    };
    const inlineImg = fakeAttachment({ id: 'att-inline', name: 'clip.png', url: 'blob:clip' });
    const trayFile = fakeAttachment({
      id: 'att-file',
      kind: 'file',
      name: 'report.pdf',
      mime: 'application/pdf',
      url: null,
    });
    const atToken = elementToToken({
      kind: 'at',
      atTargetUid: 'u_alice',
      atTargetUin: 123456,
      textContent: '@Alice ',
    });
    const face = systemFaceItem(14, '[微笑]');
    const mface = marketFaceItem('23456', '0123456789abcdef0123456789abcdef', '[贴纸]');
    const body = `你好 ${atToken}${face.token}${mface.token}${attachmentToken(inlineImg)}`;

    const { segs, stash } = normalDraftToSegments({
      body,
      pendingQuote: quote,
      inlineImages: [inlineImg],
      mediaAttachments: [trayFile],
      pendingSuperEmoji: null,
    });

    expect(segs.map((s) => s.t)).toEqual(['reply', 'text', 'at', 'face', 'mface', 'image', 'file']);
    const atSeg = segs.find((s) => s.t === 'at');
    expect(atSeg && atSeg.t === 'at' ? atSeg.uin : '').toBe('123456');

    const back = segmentsToNormalDraft(segs, stash);
    expect(back.ok).toBe(true);
    expect(back.incompatible).toEqual([]);
    expect(back.normal.pendingQuote).toEqual(quote);
    expect(back.normal.inlineImages).toEqual([inlineImg]);
    expect(back.normal.mediaAttachments).toEqual([trayFile]);
    expect(back.normal.body).toContain('你好 ');
    expect(back.normal.body).toContain('[[chat:face:14]]');
    expect(back.normal.body).toContain('[[chat:mface:23456:0123456789abcdef0123456789abcdef]]');
    expect(back.normal.body).toContain(attachmentToken(inlineImg));
  });

  it('不可转回普通输入框的分段（Ark/Markdown/XML/聊天记录/语音/新路径图片）全部被识别并提示', () => {
    const stash = createEmptyElementStash();
    const segs: MfSeg[] = [
      { t: 'text', id: 's1', text: '保留文本' },
      { t: 'ark', id: 's2', arkData: '{"app":"a","view":"v","meta":{"x":{}}}' },
      { t: 'markdown', id: 's3', content: '# hi' },
      { t: 'xml', id: 's4', xmlContent: '<msg/>' },
      { t: 'emojiBounce', id: 's5', faceId: 182, count: 3 },
      { t: 'card', id: 's6', resId: 'res-1' },
      { t: 'record', id: 's7', path: '/tmp/a.silk' },
      { t: 'image', id: 's8', path: '/tmp/new.png' },
    ];
    const back = segmentsToNormalDraft(segs, stash);
    expect(back.ok).toBe(false);
    expect(back.incompatible.map((item) => item.seg.t)).toEqual([
      'ark',
      'markdown',
      'xml',
      'emojiBounce',
      'card',
      'record',
      'image',
    ]);
    expect(back.normal.body).toBe('保留文本');
  });

  it('在元素模式清空暂存剪贴板图片后，不再视作有效附件', () => {
    const inlineImg = fakeAttachment({ id: 'att-clip', name: 'clip.png', url: 'blob:clip' });
    const { segs, stash } = normalDraftToSegments({
      body: attachmentToken(inlineImg),
      pendingQuote: null,
      inlineImages: [inlineImg],
      mediaAttachments: [],
      pendingSuperEmoji: null,
    });
    const cleared: MfSeg[] = segs.map((seg) =>
      seg.t === 'image' ? { ...seg, path: '', fileName: undefined, preview: undefined } : seg,
    );
    expect(validateComposerSegments(cleared, stash)).toContain('至少一段');
    const back = segmentsToNormalDraft(cleared, stash);
    expect(back.ok).toBe(true);
    expect(back.normal.inlineImages).toEqual([]);
  });

  it('校验拦截非法 Ark JSON 与未填序号的引用', () => {
    const stash = createEmptyElementStash();
    expect(validateComposerSegments([{ t: 'ark', id: 'a1', arkData: '{bad json' }], stash)).toMatch(
      /JSON 卡片格式错误/,
    );
    expect(validateComposerSegments([{ t: 'reply', id: 'r1', origMsgSeq: 0 }], stash)).toMatch(
      /消息序号/,
    );
    expect(
      validateComposerSegments(
        [{ t: 'ark', id: 'a2', arkData: '{"app":"com.tencent.test","view":"v","meta":{"m":{}}}' }],
        stash,
      ),
    ).toBeNull();
  });

  it('聊天记录（node）校验与直发编译为 forward 计划', () => {
    const stash = createEmptyElementStash();
    const emptyNode = blankNestedRecordSeg({ uin: '10001', name: '甲' });
    expect(validateComposerSegments([emptyNode], stash)).toMatch(/至少需要一条/);

    const filledNode = {
      ...emptyNode,
      segs: [{ t: 'text' as const, id: 't1', text: '聊天记录里的消息' }],
    };
    expect(validateComposerSegments([filledNode], stash)).toBeNull();

    const plan = buildComposerElementSendPlan([filledNode], stash, 'group');
    expect(plan.kind).toBe('forward');
    if (plan.kind === 'forward') {
      expect(plan.draft.nodes).toHaveLength(1);
      expect(plan.draft.nodes[0]?.sender.uin).toBe('10001');
      expect(plan.draft.title).toBe('群聊的聊天记录');
    }

    const directDraft = recordSegsToDraft([filledNode], '', 'c2c');
    expect(directDraft.title).toBe('甲的聊天记录');
  });

  it('剪贴板图片与 Ark 卡片混排编成 elements 计划并保留 File 附件映射', () => {
    const inlineImg = fakeAttachment({ id: 'att-mix', name: 'snap.png', url: 'blob:snap' });
    const { segs, stash } = normalDraftToSegments({
      body: attachmentToken(inlineImg),
      pendingQuote: null,
      inlineImages: [inlineImg],
      mediaAttachments: [],
      pendingSuperEmoji: null,
    });
    const mixed: MfSeg[] = [
      ...segs,
      { t: 'ark', id: 'a1', arkData: '{"app":"com.tencent.demo","view":"v","meta":{"m":{}}}' },
    ];
    expect(validateComposerSegments(mixed, stash)).toBeNull();
    const plan = buildComposerElementSendPlan(mixed, stash, 'c2c');
    expect(plan.kind).toBe('elements');
    if (plan.kind === 'elements') {
      expect(plan.elements).toHaveLength(2);
      expect(plan.elements[0]?.kind).toBe('image');
      expect(plan.elements[1]?.kind).toBe('ark');
      expect(plan.fileAttachments).toEqual([{ index: 0, attachment: inlineImg }]);
      expect(plan.isSingleFile).toBe(false);
      // 剪贴板图片无 path 时也必须生成乐观渲染元素
      expect(plan.renderElements).toHaveLength(2);
      expect(plan.renderElements[0]?.type).toBe('pic');
      expect(plan.renderElements[1]?.type).toBe('ark');
    }
  });

  it('校验拦截文件混排、超级表情/闪照混排与原草稿 token 混排', () => {
    const stash = createEmptyElementStash();
    expect(
      validateComposerSegments(
        [
          { t: 'text', id: 't1', text: '附文件' },
          { t: 'file', id: 'f1', path: '/tmp/a.pdf', fileName: 'a.pdf' },
        ],
        stash,
      ),
    ).toMatch(/文件需要单独发送/);

    const flashAtt = fakeAttachment({ id: 'att-flash', special: 'flashPhoto', name: 'f.png' });
    const flashState = normalDraftToSegments({
      body: '',
      pendingQuote: null,
      inlineImages: [],
      mediaAttachments: [flashAtt],
      pendingSuperEmoji: null,
    });
    expect(
      validateComposerSegments(
        [...flashState.segs, { t: 'text', id: 't2', text: '附加文案' }],
        flashState.stash,
      ),
    ).toMatch(/只能单独发送/);

    const copiedToken = elementToToken({
      kind: 'pic',
      weqCopiedElement: true,
      fileName: 'c.png',
    });
    const copiedState = normalDraftToSegments({
      body: copiedToken,
      pendingQuote: null,
      inlineImages: [],
      mediaAttachments: [],
      pendingSuperEmoji: null,
    });
    expect(
      validateComposerSegments(
        [
          ...copiedState.segs,
          { t: 'ark', id: 'a1', arkData: '{"app":"com.tencent.demo","view":"v","meta":{"m":{}}}' },
        ],
        copiedState.stash,
      ),
    ).toMatch(/仅支持普通模式发送的原草稿元素/);
  });
});
