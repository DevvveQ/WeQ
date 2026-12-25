import { act, createElement as h, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { UserPlus } from 'lucide-react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ContactSearch } from '../src/renderer/src/components/ark/contactArkFields';
import { sortArkContacts } from '../src/renderer/src/components/ark/contactArkFields.shared';
import { MessageSegmentsEditor } from '../src/renderer/src/components/mergeForward/MergeForwardComposer';
import {
  buildReplyContactEntries,
  parseReplyUin,
} from '../src/renderer/src/components/mergeForward/MergeForwardComposer.shared';
import type { MfReplySeg, MfSeg } from '../src/renderer/src/components/mergeForward/model';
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

it('buildReplyContactEntries puts self and members first, merges friend names, and skips invalid uins', () => {
  expect(parseReplyUin('12345')).toBe(12345);
  expect(parseReplyUin('0')).toBeUndefined();
  expect(parseReplyUin('4294967296')).toBeUndefined();
  expect(parseReplyUin('u_abc')).toBeUndefined();

  const result = buildReplyContactEntries({
    self: { uid: 'u_self', uin: '10001', name: '我自己' },
    members: [
      { uid: 'u_self', uin: '010001', name: '重复的自己' },
      { uid: 'u_m1', uin: '20002', name: '群名片' },
      { uid: 'u_nouin', uin: '', name: '无号成员' },
    ],
    friends: [
      { id: '20002', name: '好友备注', originalName: '原昵称', sub: 'QQ 20002' },
      { id: '30003', name: '老友', originalName: 'OldFriend', sub: 'QQ 30003' },
      { id: 'u_fallback', name: '退化UID项', sub: 'QQ u_fallback' },
      { id: '4294967296', name: '越界号', sub: 'QQ 4294967296' },
    ],
  });

  expect(result.map((entry) => entry.id)).toEqual(['10001', '20002', '30003']);
  expect(result[1]).toMatchObject({
    id: '20002',
    name: '群名片',
    originalName: '好友备注',
    sub: 'QQ 20002',
  });
});

it('ContactSearch keeps non-digit search text when controlled parent clears value and syncs external updates', () => {
  const entries: ArkContactEntry[] = [
    { id: '12345', name: '小明', sub: 'QQ 12345' },
    { id: '67890', name: '小红', sub: 'QQ 67890' },
  ];
  const onPick = vi.fn();
  const onChange = vi.fn();

  function Controlled({ external }: { external: string }) {
    const [val, setVal] = useState(external);
    return h(ContactSearch, {
      entries,
      icon: UserPlus,
      placeholder: '搜好友或填 QQ 号',
      value: val,
      showPicked: false,
      pickedQuery: 'id',
      onChange: (next: string) => {
        onChange(next);
        setVal(next);
      },
      onPick: (entry: ArkContactEntry) => {
        onPick(entry);
        setVal(entry.id);
      },
    });
  }

  act(() => root.render(h(Controlled, { external: '12345' })));
  const input = host.querySelector<HTMLInputElement>('input')!;
  expect(input.value).toBe('12345');

  act(() => {
    input.focus();
    setInputValue(input, '红');
  });
  expect(onChange).toHaveBeenCalledWith('');
  expect(input.value).toBe('红');

  const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((el) =>
    el.textContent?.includes('小红'),
  )!;
  act(() => option.click());
  expect(onPick).toHaveBeenCalledWith(entries[1]);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(input.value).toBe('67890');
  expect(host.querySelector('.ark-contact-picked')).toBeNull();
});

it('ReplyEditor searches candidates and fills only the empty companion field', () => {
  let latest: MfReplySeg = { t: 'reply', id: 'r1', origMsgSeq: 12 };

  function Harness() {
    const [segs, setSegs] = useState<MfSeg[]>([latest]);
    return h(MessageSegmentsEditor, {
      segs,
      kinds: ['text', 'reply'],
      onChange: (next: MfSeg[]) => {
        latest = next[0] as MfReplySeg;
        setSegs(next);
      },
      onSave: vi.fn(),
      self: { uid: 'u_self', uin: '10001', name: '我' },
      members: [{ uid: 'u_m', uin: '20002', name: '群友乙' }],
      senderMode: 'conversation',
      arkContext: {
        contacts: {
          friends: [{ id: '30003', name: '好友丙', originalName: '丙原名', sub: 'QQ 30003' }],
          groups: [],
        },
      },
      tools: null,
    });
  }

  act(() => root.render(h(Harness)));
  const uinInput = host.querySelector<HTMLInputElement>('input[placeholder="搜联系人或填 QQ 号"]')!;
  const nameInput = host.querySelector<HTMLInputElement>('input[placeholder="仅预览，可留空"]')!;

  // Pick from QQ field when name is empty -> fills both.
  act(() => {
    uinInput.focus();
    setInputValue(uinInput, '丙原名');
  });
  act(() => {
    document.querySelector<HTMLButtonElement>('[role="option"]')!.click();
  });
  expect(latest.origSenderUin).toBe(30003);
  expect(latest.senderName).toBe('好友丙');
  expect(uinInput.value).toBe('30003');
  expect(nameInput.value).toBe('好友丙');

  // Pick from QQ field when name is already set -> keeps custom name.
  act(() => setInputValue(nameInput, '自定义显示名'));
  act(() => {
    uinInput.focus();
    setInputValue(uinInput, '群友乙');
  });
  act(() => {
    document.querySelector<HTMLButtonElement>('[role="option"]')!.click();
  });
  expect(latest.origSenderUin).toBe(20002);
  expect(latest.senderName).toBe('自定义显示名');

  // Free text in name field preserves existing QQ.
  act(() => setInputValue(nameInput, '随手改名'));
  expect(latest.origSenderUin).toBe(20002);
  expect(latest.senderName).toBe('随手改名');

  // Clear QQ then pick from name field -> fills both.
  act(() => {
    const clearBtns = host.querySelectorAll<HTMLButtonElement>('.ark-contact-clear');
    clearBtns[0]!.click();
  });
  expect(latest.origSenderUin).toBeUndefined();
  expect(latest.senderName).toBe('随手改名');

  act(() => {
    nameInput.focus();
    setInputValue(nameInput, '好友丙');
  });
  act(() => {
    document.querySelector<HTMLButtonElement>('[role="option"]')!.click();
  });
  expect(latest.origSenderUin).toBe(30003);
  expect(latest.senderName).toBe('好友丙');
  expect(uinInput.value).toBe('30003');

  // Pick from name field when QQ is already set -> keeps existing QQ.
  act(() => {
    nameInput.focus();
    setInputValue(nameInput, '群友乙');
  });
  act(() => {
    document.querySelector<HTMLButtonElement>('[role="option"]')!.click();
  });
  expect(latest.origSenderUin).toBe(30003);
  expect(latest.senderName).toBe('群友乙');
});
