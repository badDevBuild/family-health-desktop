import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@contracts': resolve('packages/contracts/src'),
      '@storage': resolve('packages/storage/src'),
      '@engine': resolve('packages/engine/src'),
      '@renderer': resolve('apps/desktop/src/renderer/src')
    }
  },
  test: {
    environment: 'node',
    // CI（含 Windows 与 macOS Intel 节点）及 Windows 本地冷启动 PDF/DOCX、SQLite 与 jsdom 渲染用例会超过 Vitest 默认 5 秒
    testTimeout: process.platform === 'win32' || Boolean(process.env.CI) ? 30_000 : 5_000,
    include: ['packages/**/*.test.ts', 'apps/**/*.test.{ts,tsx}', 'scripts/**/*.test.ts'],
    coverage: {
      reporter: ['text', 'html'],
      reportsDirectory: 'coverage'
    }
  }
});
