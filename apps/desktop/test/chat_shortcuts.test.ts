import { describe, expect, it } from 'vitest';
import {
  adjacentSelectableConversation,
  isMultiLineComposer,
  matchChatPaneShortcut,
  matchMainViewShortcut,
  shouldBlockAltArrow,
  shouldBlockConversationEscape,
  type KeyEventLike,
} from '../src/renderer/src/lib/chatShortcuts';
import type { Conversation } from '../src/renderer/src/im-template/template/types';

function keyEvent(overrides: Partial<KeyEventLike> = {}): KeyEventLike {
  return {
    key: '',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    isComposing: false,
    repeat: false,
    ...overrides,
  };
}

function makeDirect(id: string, updatedAt: string, pinned = false): Conversation {
  return {
    id,
    type: 'direct',
    otherUser: {
      id,
      username: id,
      displayName: id,
      identityValue: id,
      avatarUrl: null,
    },
    updatedAt,
    preference: { pinned, muted: false },
  } as unknown as Conversation;
}

function makeMerged(id: string, updatedAt: string): Conversation {
  return {
    id,
    type: 'merged',
    mergedKind: 'groupAssistant',
    title: '群助手',
    count: 2,
    updatedAt,
  } as unknown as Conversation;
}

describe('chatShortcuts', () => {
  it('matches chat pane search and escape shortcuts per platform', () => {
    expect(matchChatPaneShortcut(keyEvent({ key: 'f', metaKey: true }), true)).toBe('search');
    expect(matchChatPaneShortcut(keyEvent({ key: 'f', ctrlKey: true }), true)).toBeNull();
    expect(matchChatPaneShortcut(keyEvent({ key: 'f', ctrlKey: true }), false)).toBe('search');
    expect(matchChatPaneShortcut(keyEvent({ key: 'F', ctrlKey: true }), false)).toBe('search');
    expect(
      matchChatPaneShortcut(keyEvent({ key: 'f', metaKey: true, shiftKey: true }), true),
    ).toBeNull();
    expect(matchChatPaneShortcut(keyEvent({ key: 'Escape' }), true)).toBe('cancel-quote');
    expect(matchChatPaneShortcut(keyEvent({ key: 'Escape', isComposing: true }), true)).toBeNull();
    expect(
      matchChatPaneShortcut(keyEvent({ key: 'Escape', defaultPrevented: true }), true),
    ).toBeNull();
  });

  it('matches main view navigation and workspace shortcuts', () => {
    expect(matchMainViewShortcut(keyEvent({ key: '\\', metaKey: true }), true)).toBe(
      'toggle-sidebar',
    );
    expect(
      matchMainViewShortcut(keyEvent({ key: '?', code: 'Backslash', ctrlKey: true }), false),
    ).toBe('toggle-sidebar');
    expect(matchMainViewShortcut(keyEvent({ key: ',', metaKey: true }), true)).toBe(
      'open-settings',
    );
    expect(matchMainViewShortcut(keyEvent({ key: '，', code: 'Comma', metaKey: true }), true)).toBe(
      'open-settings',
    );
    expect(matchMainViewShortcut(keyEvent({ key: ',', ctrlKey: true }), false)).toBe(
      'open-settings',
    );
    expect(matchMainViewShortcut(keyEvent({ key: 'ArrowUp', altKey: true }), true)).toBe(
      'prev-conversation',
    );
    expect(matchMainViewShortcut(keyEvent({ key: 'ArrowDown', altKey: true }), true)).toBe(
      'next-conversation',
    );
    expect(
      matchMainViewShortcut(keyEvent({ key: 'ArrowDown', altKey: true, shiftKey: true }), true),
    ).toBe('next-unread');
    expect(
      matchMainViewShortcut(keyEvent({ key: 'ArrowDown', altKey: true, metaKey: true }), true),
    ).toBeNull();
  });

  it('detects multiline contenteditable composers and guards Alt arrow shortcuts', () => {
    const fakeElement = (opts: {
      text?: string;
      hasLineBreak?: boolean;
      brCount?: number;
      closestMatch?: Record<string, Element | null>;
    }): Element => {
      const el = {
        textContent: opts.text ?? '',
        querySelector: (selector: string) =>
          selector.includes('data-weq-line-break') && opts.hasLineBreak ? ({} as Element) : null,
        querySelectorAll: (selector: string) =>
          selector === 'br' ? new Array(opts.brCount ?? 0) : [],
        closest: (selector: string) => opts.closestMatch?.[selector] ?? null,
      } as unknown as Element;
      return el;
    };

    const singleLine = fakeElement({ text: 'hello' });
    const emptyWithPlaceholderBr = fakeElement({ text: '', brCount: 1 });
    const multiLineExplicitBr = fakeElement({ text: 'ab', hasLineBreak: true });
    const multiLineTextAndBr = fakeElement({ text: 'ab', brCount: 1 });
    const multiLineNewline = fakeElement({ text: 'a\nb' });

    expect(isMultiLineComposer(singleLine)).toBe(false);
    expect(isMultiLineComposer(emptyWithPlaceholderBr)).toBe(false);
    expect(isMultiLineComposer(multiLineExplicitBr)).toBe(true);
    expect(isMultiLineComposer(multiLineTextAndBr)).toBe(true);
    expect(isMultiLineComposer(multiLineNewline)).toBe(true);

    const OriginalElement = globalThis.Element;
    class FakeElement {}
    globalThis.Element = FakeElement as unknown as typeof Element;
    try {
      const multiTarget = Object.assign(new FakeElement(), {
        closest: (sel: string) => (sel === '.composer-editor' ? multiLineExplicitBr : null),
      });
      const singleTarget = Object.assign(new FakeElement(), {
        closest: (sel: string) => (sel === '.composer-editor' ? singleLine : null),
      });
      expect(shouldBlockAltArrow(multiTarget as unknown as EventTarget)).toBe(true);
      expect(shouldBlockAltArrow(singleTarget as unknown as EventTarget)).toBe(false);
      expect(
        matchMainViewShortcut(
          keyEvent({
            key: 'ArrowDown',
            altKey: true,
            shiftKey: true,
            target: multiTarget as unknown as EventTarget,
          }),
          true,
        ),
      ).toBeNull();
      expect(
        matchMainViewShortcut(
          keyEvent({
            key: 'ArrowDown',
            altKey: true,
            shiftKey: true,
            target: singleTarget as unknown as EventTarget,
          }),
          true,
        ),
      ).toBe('next-unread');
    } finally {
      globalThis.Element = OriginalElement;
    }
  });

  it('switches selectable conversations in visible sorted order and clamps at edges', () => {
    const pinned = makeDirect('pinned', '2026-12-01T00:00:00.000Z', true);
    const merged = makeMerged('merged:ga', '2026-12-05T00:00:00.000Z');
    const newer = makeDirect('newer', '2026-12-04T00:00:00.000Z');
    const older = makeDirect('older', '2026-12-02T00:00:00.000Z');
    const list = [older, merged, newer, pinned];

    expect(adjacentSelectableConversation(list, {}, null, 1)?.id).toBe('pinned');
    expect(adjacentSelectableConversation(list, {}, null, -1)?.id).toBe('older');
    expect(adjacentSelectableConversation(list, {}, 'pinned', -1)).toBeUndefined();
    expect(adjacentSelectableConversation(list, {}, 'pinned', 1)?.id).toBe('newer');
    expect(adjacentSelectableConversation(list, {}, 'newer', 1)?.id).toBe('older');
    expect(adjacentSelectableConversation(list, {}, 'older', 1)).toBeUndefined();
  });

  it('allows Esc to close conversation from composer or non-editable targets, but blocks other inputs', () => {
    const pane = document.createElement('section');
    const composer = document.createElement('div');
    composer.className = 'composer-editor';
    composer.setAttribute('contenteditable', 'true');
    const composerChild = document.createElement('span');
    composer.append(composerChild);
    const groupSearch = document.createElement('input');
    const sidebarButton = document.createElement('button');
    const sidebarSearch = document.createElement('input');
    pane.append(composer, groupSearch);
    document.body.append(pane, sidebarButton, sidebarSearch);
    try {
      expect(shouldBlockConversationEscape(composerChild, composer, pane)).toBe(false);
      expect(shouldBlockConversationEscape(document.body, document.body, pane)).toBe(false);
      expect(shouldBlockConversationEscape(sidebarButton, sidebarButton, pane)).toBe(false);
      expect(shouldBlockConversationEscape(groupSearch, groupSearch, pane)).toBe(true);
      expect(shouldBlockConversationEscape(sidebarSearch, sidebarSearch, pane)).toBe(true);
    } finally {
      pane.remove();
      sidebarButton.remove();
      sidebarSearch.remove();
    }
  });
});
