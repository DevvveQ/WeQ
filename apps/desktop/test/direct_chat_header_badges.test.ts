import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatPane, type ChatPaneProps } from '../src/renderer/src/im-template/template/chatPane';
import { luckyWordOf, relationOf } from '../src/renderer/src/lib/profileRelations';
import type {
  Conversation,
  ProfileInteractMark,
  User,
} from '../src/renderer/src/im-template/template/types';
import { createTemplateDemoData } from './support/templateDemoData';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (path = ''): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery')
          return () => ({
            data: path.endsWith('.getAccountConfig')
              ? { uin: '10001', configId: 'source-a' }
              : undefined,
          });
        if (key === 'useMutation') return () => ({ mutate: vi.fn(), mutateAsync: vi.fn() });
        return proxy(`${path}.${String(key)}`);
      },
    });
  return { trpc: proxy(), client: proxy() };
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
  vi.unstubAllGlobals();
});

const demo = createTemplateDemoData();
const self: User = {
  ...demo.user,
  id: 'self:10001',
  uid: 'u_self',
  identityValue: '10001',
  displayName: '自己',
};
const peerBase = demo.conversations.find((row) => row.type === 'direct')!;
const directBase = peerBase.type === 'direct' ? peerBase : null;
if (!directBase) throw new Error('missing direct fixture');
const direct: Conversation = {
  ...directBase,
  id: 'u_friend',
  otherUser: {
    ...directBase.otherUser,
    id: 'u_friend',
    uid: 'u_friend',
    identityValue: '89713',
    displayName: '合成好友',
    kind: 'human',
  },
};

const luckyProfile: NonNullable<ChatPaneProps['peerProfile']> = {
  extRelation: { preselectedIds: [], displayId: 1 },
  extInfo: {
    interactMarks: [
      {
        type: 'mysteriousCharacter',
        markId: 102,
        iconUrl: 'https://example.test/mutualmark/mysteriousCharacter/small.png',
        luckyWord: {
          name: 'Mangata',
          iconUrl: 'https://example.test/mutualmark/mysteriousCharacter/mangata.png',
        },
      },
    ],
    privileges: [],
    interests: [],
    album: [],
  },
};

function markProfile(
  marks: ProfileInteractMark[],
  displayId?: number,
): NonNullable<ChatPaneProps['peerProfile']> {
  return {
    extRelation: displayId == null ? undefined : { preselectedIds: [], displayId },
    extInfo: {
      interactMarks: marks,
      privileges: [],
      interests: [],
      album: [],
    },
  };
}

function mountChat(overrides: Partial<ChatPaneProps> = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      h(ChatPane, {
        user: self,
        conversation: direct,
        messages: [],
        loading: false,
        draft: '',
        onDraftChange: vi.fn(),
        onDraftClear: vi.fn(),
        onSend: vi.fn(async () => {}),
        onBack: vi.fn(),
        ...overrides,
      }),
    ),
  );
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { host };
}

describe('私聊顶栏关系与幸运字符徽标', () => {
  it('展示特殊关系和幸运字符徽标，点击幸运字符触发独立窗口回调', () => {
    const onOpenFriendLuckyWord = vi.fn();
    const { host } = mountChat({
      peerProfile: luckyProfile,
      onOpenFriendLuckyWord,
    });
    const relation = host.querySelector<HTMLElement>('.direct-relation-badge');
    expect(relation?.textContent).toContain('情侣');
    expect(relation?.getAttribute('title')).toBe('亲密关系：情侣');
    expect(relation?.querySelector('svg')).not.toBeNull();

    const lucky = host.querySelector<HTMLButtonElement>('[aria-label="查看私聊幸运字符"]');
    expect(lucky?.getAttribute('title')).toBe('幸运字符：Mangata');
    expect(lucky?.classList.contains('direct-lucky-word-badge')).toBe(true);
    expect(lucky?.disabled).toBe(false);
    expect(lucky?.querySelector('img')?.getAttribute('src')).toContain('mangata.png');

    act(() => lucky!.click());
    expect(onOpenFriendLuckyWord).toHaveBeenCalledWith(direct);
  });

  it('没有幸运字符回调时仍显示徽标但不可点击', () => {
    const { host } = mountChat({ peerProfile: luckyProfile });
    const lucky = host.querySelector<HTMLButtonElement>('[aria-label="查看私聊幸运字符"]');
    expect(lucky).not.toBeNull();
    expect(lucky?.disabled).toBe(true);
    expect(lucky?.getAttribute('title')).toBe('幸运字符：Mangata');
  });

  it('displayId 缺失时从互动标识推断已知关系，忽略 pat 与默认游戏搭子', () => {
    const inferred = relationOf(
      markProfile([
        { type: 'pat', markId: 44 },
        { type: 'partner_sport', markId: 82 },
        { type: 'intimate', markId: 1 },
        { type: 'partner_dining', markId: 101 },
      ]),
    );
    expect(inferred?.label).toBe('情侣');
    const partner = relationOf(
      markProfile([
        { type: 'pat', markId: 44 },
        { type: 'partner_dining', markId: 101 },
      ]),
    );
    expect(partner?.label).toBe('饭搭子');
    expect(partner?.intimate).toBe(false);
    expect(relationOf(markProfile([{ type: 'pat', markId: 44 }]))).toBeNull();
    expect(relationOf(markProfile([{ type: 'unknown_mark', markId: 999 }]))).toBeNull();

    const { host } = mountChat({
      peerProfile: markProfile([{ type: 'partner_study', markId: 81 }]),
    });
    expect(host.querySelector('.direct-relation-badge')?.textContent).toContain('学习搭子');
    expect(host.querySelector('.direct-relation-badge')?.getAttribute('title')).toBe(
      '关系：学习搭子',
    );
    expect(luckyWordOf(markProfile([{ type: 'pat', markId: 44 }]))).toBeNull();
  });

  it('mysteriousCharacter 没有 luckyWord.iconUrl 时回退 mark.iconUrl', () => {
    const lucky = luckyWordOf(
      markProfile([
        {
          type: 'mysteriousCharacter',
          markId: 102,
          iconUrl: 'https://example.test/mutualmark/mysteriousCharacter/fallback.png',
          luckyWord: { name: 'Breeze' },
        },
      ]),
    );
    expect(lucky).toEqual({
      name: 'Breeze',
      iconUrl: 'https://example.test/mutualmark/mysteriousCharacter/fallback.png',
    });
  });

  it('生成会话、机器人或群聊不显示私聊徽标', () => {
    const generated = {
      ...direct,
      generated: { kind: 'persona', ownerId: 'persona', sessionId: null },
    } as Conversation;
    const generatedView = mountChat({
      conversation: generated,
      peerProfile: luckyProfile,
    });
    expect(generatedView.host.querySelector('.direct-relation-badge')).toBeNull();
    expect(generatedView.host.querySelector('.direct-lucky-word-badge')).toBeNull();

    const bot = {
      ...direct,
      id: 'u_bot',
      otherUser: { ...direct.otherUser, kind: 'bot' as const },
    } as Conversation;
    const botView = mountChat({ conversation: bot, peerProfile: luckyProfile });
    expect(botView.host.querySelector('.direct-relation-badge')).toBeNull();
    expect(botView.host.querySelector('.direct-lucky-word-badge')).toBeNull();

    const group = demo.conversations.find((row) => row.type === 'group')!;
    const groupView = mountChat({ conversation: group, peerProfile: luckyProfile });
    expect(groupView.host.querySelector('.direct-relation-badge')).toBeNull();
    expect(groupView.host.querySelector('.direct-lucky-word-badge')).toBeNull();
  });
});
