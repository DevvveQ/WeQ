import { afterEach, expect, it, vi } from 'vitest';
import { createMobileRootTransition } from '../src/renderer/src/lib/mobileRootTransition';

let host: HTMLDivElement;
afterEach(() => host?.remove());
function fixture() {
  host = document.createElement('div');
  document.body.append(host);
  host.innerHTML = `
    <div class="app-shell">
      <aside class="sidebar" data-mobile-root-page="messages">消息列表</aside>
      <aside class="sidebar" inert data-mobile-root-page="contacts"><input id="private-id" value="旧值">联系人列表</aside>
    </div>
    <section inert data-mobile-root-page="more">更多功能</section>`;
  const [messages, contacts, more] = Array.from(
    host.querySelectorAll<HTMLElement>('[data-mobile-root-page]'),
  );
  Object.defineProperty(messages!, 'offsetWidth', { value: 400 });
  return { messages: messages!, contacts: contacts!, more: more! };
}
it('直接移动已挂载的两页，取消后保留列表位置、输入值和交互归属', () => {
  const { messages, contacts } = fixture();
  const input = contacts.querySelector('input')!;
  input.value = '当前值';
  contacts.scrollTop = 240;
  const count = host.querySelectorAll('*').length;
  const transition = createMobileRootTransition(host, 'messages', 'contacts', false)!;
  transition.move(-150);
  expect(messages.style.transform).toBe('translate3d(-150px,0,0)');
  expect(contacts.style.transform).toBe('translate3d(250px,0,0)');
  expect(host.querySelectorAll('*')).toHaveLength(count);
  expect(contacts.hasAttribute('inert')).toBe(true);
  transition.destroy();
  expect(messages.style.transform).toBe('');
  expect(contacts.style.transform).toBe('');
  expect(contacts.scrollTop).toBe(240);
  expect(host.querySelector('#private-id')).toBe(input);
  expect(input.value).toBe('当前值');
});

it('取消后目标页退回边缘，提交后到位等待实际页面切换', async () => {
  const { contacts } = fixture();
  const transition = createMobileRootTransition(host, 'messages', 'contacts', false)!;
  await transition.finish(-150, false);
  expect(contacts.style.transform).toBe('translate3d(400px,0,0)');
  await transition.finish(-150, true);
  expect(contacts.style.transform).toBe('translate3d(0px,0,0)');
  transition.destroy();
});

it('减少动态效果时使用两页交叉淡变，不作横向移动', async () => {
  const { more } = fixture();
  const transition = createMobileRootTransition(host, 'messages', 'more', true)!;
  transition.move(-200);
  expect(more.style.opacity).toBe('0.5');
  expect(more.style.transform).toBe('');
  await transition.finish(-200, true);
  expect(more.style.opacity).toBe('1');
  transition.destroy();
  expect(more.style.opacity).toBe('');
});

it('转场被打断时取消两页的收尾动画并还原样式', async () => {
  const { messages, contacts } = fixture();
  const cancel = vi.fn();
  for (const page of [messages, contacts]) {
    Object.defineProperty(page, 'animate', {
      value: () => ({ cancel, finished: Promise.resolve() }),
    });
  }
  const transition = createMobileRootTransition(host, 'messages', 'contacts', false)!;
  const finishing = transition.finish(-240, true);
  transition.destroy();
  await finishing;
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(messages.style.transform).toBe('');
  expect(contacts.style.transform).toBe('');
  expect(host.querySelector('[data-mobile-transition-page]')).toBeNull();
});
