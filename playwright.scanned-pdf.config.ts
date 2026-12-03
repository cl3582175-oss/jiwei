import { defineConfig } from '@playwright/test'
import base from './playwright.base'

export default defineConfig({
  ...base,
  testMatch: [
    '**/scanned-pdf.spec.ts',
    '**/pdf-preview.spec.ts',
    '**/assistant-ux.spec.ts',
    '**/attachments.spec.ts',
    '**/recognize.spec.ts',
    '**/rag-readiness.spec.ts',
    '**/rag-pdf-runtime.spec.ts'
  ],
  outputDir: '.superpowers/sdd/v0.14.10-scanned-pdf/test-results',
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' }
})
