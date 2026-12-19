import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { QqArk } from '../src/renderer/src/components/ark/QqArk';

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {},
  trpc: { account: { listAllGroups: { useQuery: () => ({ data: [] }) } } },
}));

function ark(payload: Record<string, unknown>, prompt = '[PK]合成题目') {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    h(QqArk, {
      arkData: {
        app: 'com.tencent.votepk.pk.md',
        view: 'pk',
        prompt,
        meta: { pk: payload },
      },
    }),
  );
  return host;
}

describe('群 PK Ark 卡片', () => {
  it('按卡片顺序只读显示选项，复用现有卡片与底栏，不新增投票或跳转', () => {
    const host = ark({
      title: '合成题目',
      tag: 'PK',
      options: [
        { id: '1', text: '合成选项甲', isChecked: false },
        { id: '2', text: '合成选项乙', isChecked: true },
      ],
      jumpUrl: { jumpUrl: 'mqqapi://kuikly/open?group_code=900001', pcJumpUrl: '' },
    });
    expect(host.querySelector('.weq-ark-title')?.textContent).toBe('合成题目');
    expect([...host.querySelectorAll('[role="listitem"]')].map((item) => item.textContent)).toEqual(
      ['合成选项甲', '合成选项乙'],
    );
    expect(host.querySelector('[role="list"]')?.getAttribute('aria-label')).toBe('PK 选项');
    expect(host.querySelector('.weq-ark-footer')?.textContent).toBe('投票PK');
    expect(host.querySelector('[role="link"], [role="button"], button, a')).toBeNull();
  });

  it('缺题目回退 prompt，过滤非文本选项，空选项不造空列表', () => {
    const host = ark({ options: [null, { text: 1 }, { text: '  ' }, { text: ' 合成选项 ' }] });
    expect(host.querySelector('.weq-ark-title')?.textContent).toBe('[PK]合成题目');
    expect([...host.querySelectorAll('[role="listitem"]')].map((item) => item.textContent)).toEqual(
      ['合成选项'],
    );
    expect(ark({ options: [] }).querySelector('[role="list"]')).toBeNull();
    expect(ark({ options: { text: '错误形状' } }).querySelector('[role="list"]')).toBeNull();
  });
});
