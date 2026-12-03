import { defineConfig } from '@playwright/test'
import base from './playwright.base'

export default defineConfig({
  ...base,
  workers: 1,
  retries: 0,
  outputDir: 'test-results/rag'
})
