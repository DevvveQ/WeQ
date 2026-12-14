import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { remainingInputBadges, useInputBadges } from '../src/renderer/src/hooks/useInputBadges';

it('已读会话和同秒收到新消息的输入提示消失，旧消息与本人发言不清除其他提示', () => {
  const pending = new Map(['a', 'b', 'c', 'd'].map((uid) => [uid, { at: 10, seq: '1' }]));
  const contacts = new Map([
    ['b', { senderUid: 'b', sendTime: '10', msgSeq: '2' }],
    ['c', { senderUid: 'c', sendTime: '9', msgSeq: '1' }],
    ['d', { senderUid: 'self', sendTime: '12', msgSeq: '3' }],
  ]);
  const next = remainingInputBadges(pending, contacts, 'a');
  expect([...next.keys()]).toEqual(['c', 'd']);
  expect(remainingInputBadges(next, contacts, '')).toBe(next);
  expect(pending.size).toBe(4);
});

it('前台忽略本会话输入，后台记录后聚焦清除，切号和关闭开关不带出旧红点', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const root = createRoot(document.createElement('div'));
  let badges: ReturnType<typeof useInputBadges>;
  const contacts = new Map();
  const original = new Set(['group:42']);
  function View({ scope }: { scope: string }) {
    badges = useInputBadges(scope, original, contacts, 'u_current');
    return null;
  }
  const render = (scope: string) => act(async () => root.render(createElement(View, { scope })));
  try {
    await render('one');
    act(() => badges.record('u_current'));
    expect(badges!.conversations).toBe(original);
    focus.mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    act(() => badges.record('u_current'));
    expect([...badges!.conversations]).toEqual(['group:42', 'c2c:u_current']);
    focus.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(badges!.conversations).toBe(original);
    act(() => badges.record('u_peer'));
    expect(badges!.conversations.has('c2c:u_peer')).toBe(true);
    await render('two');
    expect(badges!.conversations).toBe(original);
    await render('');
    act(() => badges.record('u_peer'));
    await render('one');
    expect(badges!.conversations).toBe(original);
  } finally {
    act(() => root.unmount());
    focus.mockRestore();
    vi.unstubAllGlobals();
  }
});
