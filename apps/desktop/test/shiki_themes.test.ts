// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  clearShikiHighlightCache,
  createStreamingShikiHighlighter,
  shikiCodeHighlighter,
} from '../src/renderer/src/views/agentlab/shikiHighlighter';

describe('Shiki 主题按需构建', () => {
  it('冷启动并发代码块首帧保留原文，每个回调最终得到完整高亮', async () => {
    vi.resetModules();
    const { shikiCodeHighlighter: plugin } = await import(
      '../src/renderer/src/views/agentlab/shikiHighlighter'
    );
    const code = 'const ready = true;\n\n  ready;';
    const text = (result: NonNullable<ReturnType<typeof plugin.highlight>>) =>
      result.tokens.map((line) => line.map((token) => token.content).join('')).join('\n');
    const jobs = Array.from(
      { length: 3 },
      () =>
        new Promise<void>((resolve) => {
          const initial = plugin.highlight(
            { code, language: 'typescript', themes: plugin.getThemes() },
            (result) => {
              expect(text(result)).toBe(code);
              if (result.tokens[0]?.[0]?.htmlStyle) resolve();
            },
          );
          expect(text(initial!)).toBe(code);
        }),
    );
    await Promise.all(jobs);
  });
  it('不再引用包含全部主题或全量语言加载器的注册表', () => {
    const source = readFileSync(
      join(__dirname, '../src/renderer/src/views/agentlab/shikiHighlighter.ts'),
      'utf8',
    );
    expect(source).not.toContain("import('shiki/themes')");
    expect(source).not.toContain("from 'shiki/langs'");
    expect(source).not.toContain("import('shiki/langs')");
  });

  it('保留双主题高亮与常用语言集合，冷门语言回退纯文本', async () => {
    expect(shikiCodeHighlighter.getThemes()).toHaveLength(2);
    const langs = shikiCodeHighlighter.getSupportedLanguages();
    expect(langs).toContain('typescript');
    expect(langs).toContain('python');
    expect(langs).not.toContain('abap');
    expect(langs).not.toContain('emacs-lisp');
    const fallback = shikiCodeHighlighter.highlight({
      code: 'WRITE / "HELLO".',
      language: 'abap',
      themes: shikiCodeHighlighter.getThemes(),
    });
    expect(
      fallback?.tokens
        .flat()
        .map((token) => token.content)
        .join(''),
    ).toBe('WRITE / "HELLO".');
    const code = 'const answer = 42;';
    await vi.waitFor(() => {
      const result = shikiCodeHighlighter.highlight({
        code,
        language: 'typescript',
        themes: shikiCodeHighlighter.getThemes(),
      });
      expect(
        result?.tokens
          .flat()
          .map((token) => token.content)
          .join(''),
      ).toBe(code);
      expect(result?.tokens[0][0].htmlStyle).toHaveProperty('--shiki-light');
      expect(result?.tokens[0][0].htmlStyle).toHaveProperty('--shiki-dark');
    });
  });

  it('命中 LRU 缓存直接复用结果，流式节流复用已完成行并在窗口结束后回调补色', async () => {
    clearShikiHighlightCache();
    // 确保 typescript 语法已加载
    const warmup = 'const x = 1;';
    await vi.waitFor(() => {
      const r = shikiCodeHighlighter.highlight({
        code: warmup,
        language: 'typescript',
        themes: shikiCodeHighlighter.getThemes(),
      });
      expect(r?.tokens[0]?.[0]?.htmlStyle).toHaveProperty('--shiki-light');
    });

    // 1. 相同内容重复调用直接命中 LRU 缓存返回同一对象引用
    const sample = 'const greeting = `hello\nworld`;\nconst count = 42;';
    const first = shikiCodeHighlighter.highlight({
      code: sample,
      language: 'typescript',
      themes: shikiCodeHighlighter.getThemes(),
    });
    const second = shikiCodeHighlighter.highlight({
      code: sample,
      language: 'typescript',
      themes: shikiCodeHighlighter.getThemes(),
    });
    expect(second).toBe(first);

    // 2. 流式节流：首帧高亮已完成行，紧接追加的 token 立即返回已完成行着色 + 尾行原文，节流结束后回调完整高亮
    clearShikiHighlightCache();
    const streaming = createStreamingShikiHighlighter(40);
    try {
      const step1 = streaming.highlight(
        {
          code: 'const a = 1;\nconst b = ',
          language: 'typescript',
          themes: streaming.getThemes(),
        },
        () => {},
      )!;
      expect(step1.tokens[0]?.[0]?.htmlStyle).toHaveProperty('--shiki-light');

      const callbackResult = await new Promise<NonNullable<ReturnType<typeof streaming.highlight>>>(
        (resolve) => {
          const throttled = streaming.highlight(
            {
              code: 'const a = 1;\nconst b = 123',
              language: 'typescript',
              themes: streaming.getThemes(),
            },
            (finalResult) => resolve(finalResult),
          )!;
          // 已完成的第一行仍保持着色，未完成的第二行在节流窗口内以纯文本占位
          expect(throttled.tokens[0]?.[0]?.htmlStyle).toHaveProperty('--shiki-light');
          expect(throttled.tokens[1]?.map((t) => t.content).join('')).toBe('const b = 123');
        },
      );

      expect(callbackResult.tokens[1]?.[0]?.htmlStyle).toHaveProperty('--shiki-light');
      expect(callbackResult.tokens.map((l) => l.map((t) => t.content).join('')).join('\n')).toBe(
        'const a = 1;\nconst b = 123',
      );
    } finally {
      streaming.dispose();
    }

    // 3. 多代码块同消息流式节流：Block A 立即高亮，Block B 与 Block C 在节流窗口内先后进入，
    // 两者都必须收到尾随回调，不能相互覆盖取消。
    clearShikiHighlightCache();
    const multiStreaming = createStreamingShikiHighlighter(40);
    try {
      const a = multiStreaming.highlight(
        { code: 'const a = 1;', language: 'typescript', themes: multiStreaming.getThemes() },
        () => {},
      )!;
      expect(a.tokens[0]?.[0]?.htmlStyle).toHaveProperty('--shiki-light');

      const [resB, resC] = await Promise.all([
        new Promise<NonNullable<ReturnType<typeof multiStreaming.highlight>>>((resolve) => {
          multiStreaming.highlight(
            { code: 'const b = 2;', language: 'typescript', themes: multiStreaming.getThemes() },
            (res) => resolve(res),
          );
        }),
        new Promise<NonNullable<ReturnType<typeof multiStreaming.highlight>>>((resolve) => {
          multiStreaming.highlight(
            { code: 'const c = 3;', language: 'typescript', themes: multiStreaming.getThemes() },
            (res) => resolve(res),
          );
        }),
      ]);
      expect(resB.tokens[0]?.[0]?.htmlStyle).toHaveProperty('--shiki-light');
      expect(resC.tokens[0]?.[0]?.htmlStyle).toHaveProperty('--shiki-light');
    } finally {
      multiStreaming.dispose();
    }
  });
});
