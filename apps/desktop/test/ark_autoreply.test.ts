import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { QqArk } from '../src/renderer/src/components/ark/QqArk';

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {},
  trpc: { account: { listAllGroups: { useQuery: () => ({ data: [] }) } } },
}));

function ark(payload: Record<string, unknown>, prompt = '合成自助问答') {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    h(QqArk, {
      arkData: {
        app: 'com.tencent.autoreply',
        view: 'autoreply',
        prompt,
        meta: { metadata: payload },
      },
    }),
  );
  return host;
}

describe('群管家自助问答 Ark 卡片', () => {
  it('按槽位显示按钮名称，只读不触发 notify 或暴露 token', () => {
    const host = ark({
      title: '合成题目',
      token: 'synthetic-token',
      buttons: [
        { slot: 4, name: '第四项', action: 'notify', action_data: '合成通知' },
        { slot: 1, name: '第一项', action: 'notify' },
        { slot: 3, name: '第三项', action: 'notify' },
      ],
    });
    expect(host.querySelector('.weq-ark-title')?.textContent).toBe('合成题目');
    expect([...host.querySelectorAll('[role="listitem"]')].map((item) => item.textContent)).toEqual(
      ['第一项', '第三项', '第四项'],
    );
    expect(host.querySelector('[role="list"]')?.getAttribute('aria-label')).toBe('自助问答选项');
    expect(host.querySelector('[role="link"], [role="button"], button, a')).toBeNull();
    expect(host.textContent).not.toContain('synthetic-token');
    expect(host.textContent).not.toContain('合成通知');
  });

  it('缺槽位保留原序，过滤空名称，缺题目回退 prompt', () => {
    const host = ark({
      buttons: [
        { name: '先出现' },
        { slot: '2', name: '第二项' },
        null,
        { name: ' ' },
        { name: '后出现' },
      ],
    });
    expect(host.querySelector('.weq-ark-title')?.textContent).toBe('合成自助问答');
    expect([...host.querySelectorAll('[role="listitem"]')].map((item) => item.textContent)).toEqual(
      ['第二项', '先出现', '后出现'],
    );
    expect(ark({ buttons: [] }).querySelector('[role="list"]')).toBeNull();
    expect(ark({ buttons: '错误形状' }).querySelector('[role="list"]')).toBeNull();
  });
});
