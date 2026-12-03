import { defineConfig } from '@playwright/test'
import base from './playwright.base'
import { ragJourneyProjects } from './playwright.rag-journeys.config'

export default defineConfig({
  ...base,
  projects: [
    { name: 'application', testIgnore: ['**/fixtures/*.test.ts', '**/rag-*.spec.ts', '**/knowledge-health-*.spec.ts'] },
    ...ragJourneyProjects
  ]
})
