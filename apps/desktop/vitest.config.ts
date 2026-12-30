import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import BalancedSequencer from './test/support/ci-sequencer.mjs';

/**
 * 桌面端离线单测（`apps/desktop/test/*.test.ts`）。
 *
 * 渲染进程的投影器（`lib/qzone.ts` 等）直接吃 `DOMParser`，所以默认环境给
 * happy-dom；不依赖 DOM 的测试通过文件头显式使用 node 环境。
 */
export default defineConfig({
  plugins: [react()],
  // Vitest --changed 遍历依赖时会去掉 ?raw，避免把 FAQ 等 Markdown 当成 JS 解析。
  assetsInclude: ['**/*.md'],
  resolve: {
    // 渲染层源码用 `@renderer/*` 别名（见 electron.vite.config.ts），组件单测也得认。
    alias: {
      '@renderer': resolve(import.meta.dirname, 'src/renderer/src'),
      '@resources': resolve(import.meta.dirname, '../../resources'),
      // `trpc/client.ts` 按构建目标解析 transport；单测两边都不能直接用——
      // Electron 那份要 preload 暴露的 `electronTRPC`，web 那份会连 WebSocket。
      '@transport': resolve(import.meta.dirname, 'test/support/transport.stub.ts'),
    },
  },
  test: {
    pool: 'threads',
    maxWorkers: 2,
    environment: 'happy-dom',
    include: ['test/**/*.test.ts'],
    sequence: { sequencer: BalancedSequencer },
  },
});
