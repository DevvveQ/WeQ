import './support/development-features.stub';
import { act, createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TitleBarSearch } from '../src/renderer/src/components/TitleBarSearch';
import { SearchDropdown } from '../src/renderer/src/components/search/SearchDropdown';
import { contactSearchHit } from './support/search-fixtures';
import {
  DEFAULT_SEARCH_CATEGORIES,
  SEARCH_CATEGORY_ORDER,
  type SearchCategory,
} from '../src/renderer/src/components/search/types';

vi.mock('../src/renderer/src/trpc/client', () => ({ trpc: {}, client: {} }));
vi.mock('../src/renderer/src/components/QQExactLookup', () => ({ QQExactLookup: () => null }));
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => vi.unstubAllGlobals());

function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  function Harness({ keyword }: { keyword: string }) {
    const [categories, setCategories] = useState<SearchCategory[]>([...DEFAULT_SEARCH_CATEGORIES]);
    const [enabled, setEnabled] = useState(true);
    return h(TitleBarSearch, {
      query: keyword,
      onQueryChange: vi.fn(),
      results: h(SearchDropdown, {
        keyword,
        categories,
        onCategoriesChange: setCategories,
        appSearchEnabled: enabled,
        onAppSearchEnabledChange: setEnabled,
        onSelectAppEntry: vi.fn(),
        quick: {
          conversations: [],
          friends: [],
          contacts: [contactSearchHit()],
          groupMembers: [],
        },
        slow: {
          chatRecords: [],
          files: [],
          collections: [],
          cloneMessages: [],
          assistantMessages: [],
          indexStatus: 'building',
        },
        quickLoading: true,
        slowLoading: false,
        quickError: true,
        onSelect: vi.fn(),
        onMore: vi.fn(),
      }),
    });
  }
  const render = (keyword: string) => act(() => root.render(h(Harness, { keyword })));
  render('');
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="全局搜索"]')!.click());
  return {
    render,
    scope: () => document.querySelector<HTMLElement>('[aria-label="搜索范围"]')!,
    close() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe('搜索范围选择工具栏', () => {
  it('未输入或只有空格时可选范围，不显示结果、失败、加载或索引提示', () => {
    const f = mount();
    try {
      for (const keyword of ['', '   ', '\t\n']) {
        f.render(keyword);
        expect(f.scope()).not.toBeNull();
        expect(document.querySelector('[aria-label="搜索结果"]')).toBeNull();
        expect(document.querySelector('.weq-app-search')).toBeNull();
        expect(document.querySelector('.weq-search-section')).toBeNull();
        expect(document.querySelector('.weq-search-index-hint')).toBeNull();
        expect(document.querySelector('.weq-empty-state')).toBeNull();
      }
      f.render('合成');
      expect(document.querySelector('[aria-label="搜索结果"]')).not.toBeNull();
      f.render('');
      expect(document.querySelector('[aria-label="搜索结果"]')).toBeNull();
    } finally {
      f.close();
    }
  });

  it('范围采用图标文字按钮，空输入时切换范围在开始搜索后保留', () => {
    const f = mount();
    try {
      const buttons = [...f.scope().querySelectorAll<HTMLButtonElement>('button')];
      expect(buttons).toHaveLength(SEARCH_CATEGORY_ORDER.length + 6);
      expect(buttons.map((button) => button.textContent)).toEqual([
        '清空',
        'QQ',
        '克隆',
        'WeQ 助手',
        '功能与设置',
        '清空',
        '联系人',
        '群聊',
        '聊天记录',
        '文件',
        'QQ 空间',
        '收藏',
        '邮件',
      ]);
      for (const button of buttons) {
        expect(button.textContent?.trim()).not.toBe('');
        expect(button.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
        expect(button.hasAttribute('aria-pressed')).toBe(true);
      }
      const friend = buttons.find((button) => button.textContent === '联系人')!;
      expect(friend.getAttribute('aria-pressed')).toBe('true');
      act(() => friend.click());
      expect(friend.getAttribute('aria-pressed')).toBe('false');
      f.render('合成');
      expect(friend.getAttribute('aria-pressed')).toBe('false');
      expect(document.querySelector('[data-search-hit-key="contact:u_fixture"]')).toBeNull();
      act(() => friend.click());
      expect(friend.getAttribute('aria-pressed')).toBe('true');
    } finally {
      f.close();
    }
  });

  it('全部按钮区分部分、全部和未选状态，清空后输入才显示未选择提示', () => {
    const f = mount();
    try {
      const all = f.scope().querySelector<HTMLButtonElement>('[aria-label="全部来源"]')!;
      expect(all.getAttribute('aria-pressed')).toBe('true');
      act(() => all.click());
      expect(all.getAttribute('aria-pressed')).toBe('false');
      expect(document.querySelector('.weq-empty-state')).toBeNull();
      f.render('合成');
      expect(document.querySelectorAll('.weq-empty-state')).toHaveLength(1);
      expect(document.querySelector('.weq-empty-state-title')?.textContent).toBe('未选择搜索范围');
      expect(document.body.textContent).not.toContain('没有找到相关内容');
      expect(document.querySelector('.weq-app-search')).toBeNull();
      act(() => all.click());
      expect(all.getAttribute('aria-pressed')).toBe('true');
    } finally {
      f.close();
    }
  });

  it('回车跳过筛选按钮打开第一条结果并同步 aria-activedescendant，hasMoreCategories 控制更多按钮', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onSelect = vi.fn();
    const onFilter = vi.fn();
    try {
      act(() =>
        root.render(
          h(TitleBarSearch, {
            persistent: true,
            query: '聊天',
            onQueryChange: vi.fn(),
            results: h(SearchDropdown, {
              keyword: '聊天',
              categories: ['chatRecord'],
              onCategoriesChange: vi.fn(),
              onFilterQQMessages: onFilter,
              quick: null,
              quickLoading: false,
              slowLoading: false,
              slow: {
                chatRecords: [
                  {
                    category: 'chatRecord',
                    source: 'group',
                    partition: '1',
                    targetUid: '1',
                    targetUin: '0',
                    name: '项目群',
                    count: 2,
                  },
                  {
                    category: 'chatRecord',
                    source: 'group',
                    partition: '2',
                    targetUid: '2',
                    targetUin: '0',
                    name: '设计群',
                    count: 1,
                  },
                  {
                    category: 'chatRecord',
                    source: 'group',
                    partition: '3',
                    targetUid: '3',
                    targetUin: '0',
                    name: '测试群',
                    count: 1,
                  },
                ],
                files: [],
                collections: [],
                cloneMessages: [],
                assistantMessages: [],
                indexStatus: 'ready',
                hasMoreCategories: { chatRecord: false },
              },
              onSelect,
              onMore: vi.fn(),
            }),
          }),
        ),
      );
      const input = host.querySelector('input')!;
      act(() => input.focus());
      expect(input.getAttribute('role')).toBe('combobox');
      expect(input.getAttribute('aria-controls')).toBeTruthy();
      const activeId = input.getAttribute('aria-activedescendant');
      expect(activeId).toBeTruthy();
      expect(document.getElementById(activeId!)?.getAttribute('data-search-hit-key')).toBe(
        'chatRecord:group:1',
      );
      expect(document.querySelector('[data-search-hit-key="more:chatRecord"]')).toBeNull();
      act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
      expect(onFilter).not.toHaveBeenCalled();
      expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ targetUid: '1' }));
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('空词有最近搜索时展示列表并可点击回调，无 QQ 来源时隐藏', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onSelectHistory = vi.fn();
    const history = [
      {
        kind: 'group' as const,
        histId: '99',
        uid: '',
        uin: '0',
        qid: '',
        name: '合成群',
        nick: '',
        groupCard: '',
        categoryName: '',
        groupCode: '12345',
        groupName: '合成群',
        chatType: 2,
        fileName: '',
        fileSize: 0,
        sendTime: '0',
        msgId: '',
        matchedText: '',
      },
    ];
    try {
      act(() =>
        root.render(
          h(SearchDropdown, {
            keyword: '',
            categories: DEFAULT_SEARCH_CATEGORIES,
            sources: ['qq'],
            onCategoriesChange: vi.fn(),
            quick: null,
            slow: null,
            quickLoading: false,
            slowLoading: false,
            onSelect: vi.fn(),
            onMore: vi.fn(),
            history,
            onSelectHistory,
          }),
        ),
      );
      const option = host.querySelector<HTMLButtonElement>('[data-search-hit-key="history:99"]')!;
      expect(option).not.toBeNull();
      expect(host.querySelector('.weq-search-history-head')?.textContent).toBe('最近搜索');
      act(() => option.click());
      expect(onSelectHistory).toHaveBeenCalledWith(history[0]);
      act(() =>
        root.render(
          h(SearchDropdown, {
            keyword: '',
            categories: DEFAULT_SEARCH_CATEGORIES,
            sources: ['app'],
            onCategoriesChange: vi.fn(),
            quick: null,
            slow: null,
            quickLoading: false,
            slowLoading: false,
            onSelect: vi.fn(),
            onMore: vi.fn(),
            history,
            onSelectHistory,
          }),
        ),
      );
      expect(host.querySelector('.weq-search-history')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
