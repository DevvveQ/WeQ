import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { UserPlus } from 'lucide-react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ContactSearch } from '../src/renderer/src/components/ark/contactArkFields';
import { sortArkContacts } from '../src/renderer/src/components/ark/contactArkFields.shared';
import type { ArkContactEntry } from '../src/renderer/src/im-template/template/arkCards';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeEntries(count: number): ArkContactEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    id: String(10000 + i),
    name: `联系人 ${i + 1}`,
    sub: `QQ ${10000 + i}`,
  }));
}

it('sortArkContacts puts recent conversations first and sorts remaining by natural name order', () => {
  const entries: ArkContactEntry[] = [
    { id: '20', name: '群10' },
    { id: '10', name: '群2' },
    { id: '30', name: '阿明' },
    { id: '40', name: '老王' },
    { id: '50', name: '博' },
  ];
  const recentOrder = new Map<string, number>([
    ['40', 0],
    ['20', 2],
  ]);

  const sorted = sortArkContacts(entries, recentOrder);

  expect(sorted.map((item) => item.id)).toEqual(['40', '20', '30', '50', '10']);
  // Does not mutate input.
  expect(entries.map((item) => item.id)).toEqual(['20', '10', '30', '40', '50']);
});

it('ContactSearch renders 50 items initially, loads more on scroll, and searches the full list', () => {
  const entries = makeEntries(65);
  const onChange = vi.fn();

  act(() => {
    root.render(
      h(ContactSearch, {
        entries,
        icon: UserPlus,
        placeholder: '搜索好友',
        value: '',
        onChange,
      }),
    );
  });

  const input = host.querySelector<HTMLInputElement>('input')!;
  act(() => input.focus());

  const list = document.querySelector<HTMLUListElement>('.ark-contact-list')!;
  expect(list.querySelectorAll('[role="option"]')).toHaveLength(50);

  Object.defineProperty(list, 'scrollHeight', { value: 1600, configurable: true });
  Object.defineProperty(list, 'clientHeight', { value: 216, configurable: true });
  Object.defineProperty(list, 'scrollTop', { value: 1380, writable: true, configurable: true });

  act(() => {
    list.dispatchEvent(new Event('scroll'));
  });

  expect(list.querySelectorAll('[role="option"]')).toHaveLength(65);

  // Typing finds entry #60 directly and resets scroll position; clearing resets back to 50.
  act(() => setInputValue(input, '联系人 60'));
  expect(list.scrollTop).toBe(0);
  expect([...list.querySelectorAll('[role="option"]')].map((el) => el.textContent)).toEqual([
    '联系人 60QQ 10059',
  ]);

  act(() => setInputValue(input, ''));
  expect(list.querySelectorAll('[role="option"]')).toHaveLength(50);
});
