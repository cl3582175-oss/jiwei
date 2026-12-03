import { defineConfig } from '@playwright/test'
import base from './playwright.base'

export default defineConfig({
  ...base,
  testMatch: [
    '**/knowledge-health-*.spec.ts',
    '**/rag-semantic-core.spec.ts',
    '**/rag-semantic-judge.spec.ts',
    '**/rag-evidence-lifecycle.spec.ts'
  ],
  workers: 1,
  retries: 0,
  timeout: 60_000,
  outputDir: 'test-results/knowledge-health',
  // Real private material must never be embedded in traces, screenshots or videos.
  use: { trace: 'off', screenshot: 'off', video: 'off' }
})
