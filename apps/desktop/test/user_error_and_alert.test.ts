// @vitest-environment jsdom
import { createElement } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v3';
import { formatZodIssuesForUser, sanitizeRawErrorMessage } from '../src/shared/user_error';
import { formatUserError, userErrorMessage } from '../src/renderer/src/lib/formatUserError';
import { InlineAlert } from '../src/renderer/src/components/InlineAlert';
import { ErrorState } from '../src/renderer/src/components/ErrorState';

describe('user_error 与 InlineAlert / ErrorState', () => {
  it('把 Zod invalid_union 错误收口为中文摘要并挑出最具指向性的分支', () => {
    const schema = z.union([
      z.object({ taskId: z.string().uuid() }),
      z.object({
        targets: z.array(z.object({ avatar: z.string().max(10).nullable() })),
      }),
    ]);
    const parsed = schema.safeParse({
      targets: [{ avatar: 'data:image/svg+xml,' + 'x'.repeat(30) }],
    });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;

    const formatted = formatZodIssuesForUser(parsed.error.issues, {
      path: 'account.calendarOverview.start',
    });
    expect(formatted.message).toContain('请求参数校验未通过');
    expect(formatted.message).not.toContain('invalid_union');
    expect(formatted.technicalDetails?.kind).toBe('validation');
    expect(formatted.technicalDetails?.summary).toContain('targets.0.avatar');
    expect(formatted.technicalDetails?.summary).not.toContain('taskId');
  });

  it('直接传原始 Zod JSON 字符串时自动清洗，普通中文业务提示原样保留不带技术详情', () => {
    const rawZod = JSON.stringify([
      {
        code: 'too_big',
        maximum: 2048,
        type: 'string',
        path: ['targets', 29, 'avatar'],
        message: 'String must contain at most 2048 character(s)',
      },
    ]);
    const cleaned = sanitizeRawErrorMessage(rawZod);
    expect(cleaned.message).toContain('请求参数校验未通过');
    expect(cleaned.technicalDetails?.kind).toBe('validation');

    const biz = formatUserError(new Error('账号或数据源已切换'));
    expect(biz.message).toBe('账号或数据源已切换');
    expect(biz.technicalDetails).toBeUndefined();
    expect(userErrorMessage(new Error('网络连接超时'))).toBe('网络连接超时');
  });

  it('InlineAlert 默认不展开技术详情，仅对校验/系统异常显示折叠开关，常规业务错不显示', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onRetry = vi.fn();

    try {
      act(() => {
        root.render(createElement(InlineAlert, { error: null }));
      });
      expect(host.querySelector('[role="alert"]')).toBeNull();

      act(() => {
        root.render(createElement(InlineAlert, { error: new Error('账号尚未打开'), onRetry }));
      });
      expect(host.textContent).toContain('账号尚未打开');
      expect(host.textContent).not.toContain('查看技术详情');

      const trpcErr = Object.assign(new Error('请求参数校验未通过，请重试或更新应用后再试。'), {
        data: {
          technicalDetails: {
            kind: 'validation' as const,
            code: 'BAD_REQUEST',
            summary: '字段：targets.29.avatar',
            raw: '[{"code":"too_big"}]',
          },
        },
      });
      act(() => {
        root.render(createElement(ErrorState, { error: trpcErr, onRetry }));
      });
      expect(host.textContent).toContain('请求参数校验未通过');
      expect(host.textContent).toContain('查看技术详情');
      expect(host.querySelector('pre')).toBeNull();

      const toggle = host.querySelector<HTMLButtonElement>('.weq-inline-alert-tech-toggle')!;
      act(() => {
        toggle.click();
      });
      expect(host.querySelector('pre')?.textContent).toContain('targets.29.avatar');

      const retryBtn = host.querySelector<HTMLButtonElement>('.weq-inline-alert-btn')!;
      act(() => {
        retryBtn.click();
      });
      expect(onRetry).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
