import { expect, it, vi } from 'vitest'

// Any value import of a Main owner must make this isolated import fail. Actual
// foreign data reads are exercised separately by claimReadEngine.test.ts.
vi.mock('../../../db', () => {
  throw new Error('MAIN_DATABASE_IMPORTED')
})
vi.mock('../../ai/chatStorage', () => {
  throw new Error('MAIN_CHAT_OWNER_IMPORTED')
})
vi.mock('../../ai/evidenceDependencies', () => {
  throw new Error('MAIN_DEPENDENCY_OWNER_IMPORTED')
})
vi.mock('../access', () => {
  throw new Error('MAIN_ACCESS_OWNER_IMPORTED')
})
vi.mock('../vault', () => {
  throw new Error('MAIN_VAULT_OWNER_IMPORTED')
})
vi.mock('../traces', () => {
  throw new Error('MAIN_TRACE_OWNER_IMPORTED')
})
vi.mock('../evidenceStore', () => {
  throw new Error('MAIN_EVIDENCE_OWNER_IMPORTED')
})
vi.mock('../citationLedgerReadModel', () => {
  throw new Error('MAIN_CITATION_OWNER_IMPORTED')
})
vi.mock('../workService', () => {
  throw new Error('MAIN_WORK_OWNER_IMPORTED')
})
vi.mock('../claims', () => {
  throw new Error('MAIN_MUTATION_OWNER_IMPORTED')
})
vi.mock('../../attachmentsAccess', () => {
  throw new Error('MAIN_ATTACHMENT_OWNER_IMPORTED')
})
vi.mock('../../notePrivacy', () => {
  throw new Error('MAIN_NOTE_PRIVACY_IMPORTED')
})
vi.mock('../../settings', () => {
  throw new Error('MAIN_SETTINGS_IMPORTED')
})
vi.mock('../webEvidenceAccess', () => {
  throw new Error('MAIN_WEB_EVIDENCE_OWNER_IMPORTED')
})

it('loads the shared claim read algorithm without importing Main database, memory, producer or mutation owners', async () => {
  await expect(import('../claimReadEngine')).resolves.toMatchObject({ ClaimReadEngine: expect.any(Function) })
})

it('loads message and history dependency reads without importing Main chat, source, note or permission owners', async () => {
  await expect(import('../../ai/messageEvidenceDependencyRead')).resolves.toMatchObject({
    createMessageEvidenceDependencyReader: expect.any(Function)
  })
})

it('loads retained citation ledger reads without importing Main chat, access or web-evidence owners', async () => {
  await expect(import('../citationLedgerRead')).resolves.toMatchObject({ createRetainedCitationLedgerReader: expect.any(Function) })
})
