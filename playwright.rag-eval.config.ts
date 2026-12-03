import { defineConfig } from '@playwright/test'
import base from './playwright.base'

// 检索质量基准（eval/rag）：单进程顺序执行，不清理其他会话的临时目录。
export default defineConfig({
  ...base,
  testDir: './eval/rag',
  testMatch: '*.spec.ts',
  testIgnore: [],
  globalSetup: undefined,
  workers: 1,
  retries: 0,
  timeout: 4 * 60 * 60 * 1000,
  outputDir: 'test-results/rag-eval'
})
