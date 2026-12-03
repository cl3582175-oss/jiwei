import { defineConfig } from '@playwright/test'
import base from './playwright.rag.config'

process.env.JIWEI_ISSUE_RESOLUTION_NATIVE = ''
process.env.JIWEI_EVALUATION_KEYWORD_CORRECTION = '1'

export const ragJourneyProjects = [
  { name: 'import-and-search', testMatch: '**/rag-usable-lexical.spec.ts' },
  {
    name: 'answer-and-citations',
    testMatch: ['**/rag-docx-citation.spec.ts', '**/rag-table-citation.spec.ts', '**/rag-query-rewrite.spec.ts']
  },
  {
    name: 'check-repair-and-restore',
    testMatch: ['**/knowledge-health-overview.spec.ts', '**/knowledge-health-parsing.spec.ts', '**/knowledge-health-publication.spec.ts'],
    metadata: { cleanPublicationWorkspace: true }
  }
]

export default defineConfig({
  ...base,
  outputDir: 'test-results/rag-journeys',
  projects: ragJourneyProjects
})
