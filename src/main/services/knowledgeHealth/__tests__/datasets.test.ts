import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { v7 as uuidv7 } from 'uuid'
import type { DatasetCaseDraft } from '@shared/knowledgeHealth'
import { assertKnowledgeConnection, openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'

const fixture = vi.hoisted(() => ({ dir: '', connection: null as Database.Database | null, selected: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false },
  dialog: {
    showOpenDialog: vi.fn(async () =>
      fixture.selected ? { canceled: false, filePaths: [fixture.selected] } : { canceled: true, filePaths: [] }
    )
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', () => ({
  getSqlite: () => fixture.connection,
  getDb: () => drizzle(fixture.connection!),
  onDatabaseClosing: () => () => {}
}))

const vaultId = 'dataset-owner-engineering-fixture',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' }
const bytes = Buffer.from('Limit is 12 mm under condition T < 40 C.\n'),
  originalHash = payloadHash(bytes)
let db: Database.Database, assetPath: string
const opened = () => ({ connection: db, vaultId })
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-dataset-owner-'))
  fixture.selected = ''
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.connection = db
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: vaultId, name: 'Fixture', path: fixture.dir }] })
  )
  assetPath = storedAssetPath(join(fixture.dir, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(assetPath), { recursive: true })
  writeFileSync(assetPath, bytes)
  db.prepare('INSERT INTO assets(id,ext,size,created_at) VALUES(?,?,?,1)').run(originalHash, 'txt', bytes.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('original','Engineering original','file',?,'library',0,1,1,1)"
  ).run(originalHash)
})
afterEach(() => {
  vi.restoreAllMocks()
  db.close()
  fixture.connection = null
  rmSync(fixture.dir, { recursive: true, force: true })
})

function caseDraft(): DatasetCaseDraft {
  const span = {
    rootRef: root,
    originalHash,
    location: { kind: 'text' as const, start: 0, end: bytes.length, precision: 'exact' as const }
  }
  return {
    id: uuidv7(),
    question: 'What is the limit under the specified condition?',
    scenario: 'engineering',
    format: 'text',
    scope: [root],
    expectedEvidence: [
      {
        id: uuidv7(),
        datasetSourceKey: 'physical-original',
        rootRef: root,
        originalHash,
        nativeSpans: [span],
        fact: '12 mm with T < 40 C',
        fieldAssertions: [{ field: 'limit', expected: 12, unit: 'mm' }],
        requiredContext: [{ spans: [span], condition: 'T < 40 C', headers: ['Condition'], units: ['C'] }],
        equivalencePolicy: { version: '1', acceptedExpressions: [] },
        humanOrigin: null
      }
    ],
    expectedAnswer: '12 mm, provided T < 40 C.',
    mustPass: true,
    authorRef: null,
    annotationStatus: 'machine_suggested',
    requiresEvidence: true,
    pendingEvidence: [],
    rubric: {
      version: 'engineering-contract-v1',
      criteria: [{ id: uuidv7(), description: 'Preserve value, unit and condition.', required: true, weight: 1 }]
    }
  }
}
async function api() {
  const value = await import('../datasets')
  expect(value.saveDatasetDraft, 'generic datasets must use the existing dataset storage owner').toBeTypeOf('function')
  return value
}
async function saved(cases = [caseDraft()]) {
  return (await api()).saveDatasetDraft(opened(), 'engineering-actor', {
    vaultId,
    name: 'Engineering annotation workflow',
    cases,
    expectedVersion: 0
  })
}
async function confirmed() {
  const a = await api(),
    draft = await saved()
  return a.confirmDatasetDraft(opened(), 'real-confirming-actor', {
    vaultId,
    draftVersionId: draft.versionId,
    contentHash: draft.contentHash,
    confirmed: true,
    basis: 'Synthetic user-action contract; not actual human acceptance.'
  })
}

it('creates, durably reads and edits drafts by appending versions while preserving source/gold/rubric fields', async () => {
  const a = await api(),
    originalCase = caseDraft(),
    first = await saved([originalCase])
  expect(first).toMatchObject({ version: 1, editSequence: 1, state: 'draft', annotationProvenance: 'user_draft' })
  const read = await a.readDatasetDetail(opened(), { vaultId, datasetId: first.datasetId, versionId: first.versionId, pageSize: 100 })
  const value = read.cases.items[0].value!
  expect(value).toMatchObject({ question: originalCase.question, expectedAnswer: originalCase.expectedAnswer, rubric: originalCase.rubric })
  expect(value.expectedEvidence[0]).toMatchObject({
    originalHash,
    humanOrigin: null,
    fieldAssertions: originalCase.expectedEvidence[0].fieldAssertions,
    requiredContext: originalCase.expectedEvidence[0].requiredContext
  })
  const second = await a.saveDatasetDraft(opened(), 'engineering-actor', {
    vaultId,
    datasetId: first.datasetId,
    baseVersionId: first.versionId,
    expectedVersion: first.version,
    name: first.name,
    cases: [{ ...value, question: 'An explicitly revised question' }]
  })
  expect(second.version).toBe(2)
  expect(second.versionId).not.toBe(first.versionId)
  expect(
    (await a.readDatasetDetail(opened(), { vaultId, datasetId: first.datasetId, versionId: first.versionId, pageSize: 100 })).cases.items[0]
      .value?.question
  ).toBe(originalCase.question)
  expect(readFileSync(assetPath)).toEqual(bytes)
})

it('rejects a concurrent stale edit atomically and retains the old version', async () => {
  const a = await api(),
    first = await saved()
  const value = (await a.readDatasetDetail(opened(), { vaultId, datasetId: first.datasetId, versionId: first.versionId, pageSize: 100 }))
    .cases.items[0].value!
  const input = {
    vaultId,
    datasetId: first.datasetId,
    baseVersionId: first.versionId,
    expectedVersion: 1,
    name: first.name,
    cases: [value]
  }
  const outcomes = await Promise.allSettled([
    a.saveDatasetDraft(opened(), 'writer-one', input),
    a.saveDatasetDraft(opened(), 'writer-two', input)
  ])
  expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  const failure = outcomes.find((r) => r.status === 'rejected') as PromiseRejectedResult
  expect(failure.reason.message).toBe('DRAFT_CONFLICT')
  expect(db.prepare('SELECT count(*) n FROM eval_dataset_versions WHERE dataset_id=?').get(first.datasetId)).toEqual({ n: 2 })
})

it('requires an explicit current-content human confirmation and stamps Main actor/time/basis', async () => {
  const a = await api(),
    draft = await saved()
  await expect(
    a.freezeDatasetVersion(opened(), { vaultId, draftVersionId: draft.versionId, contentHash: draft.contentHash })
  ).rejects.toThrow('INVALID_INPUT')
  await expect(
    a.confirmDatasetDraft(opened(), 'actor', {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: 'a'.repeat(64),
      confirmed: true,
      basis: 'Checked'
    })
  ).rejects.toThrow('STALE_INPUT')
  const reviewed = await a.confirmDatasetDraft(opened(), 'actual-main-actor', {
    vaultId,
    draftVersionId: draft.versionId,
    contentHash: draft.contentHash,
    confirmed: true,
    basis: 'Checked immutable original value, condition and unit.'
  })
  const detail = await a.readDatasetDetail(opened(), {
    vaultId,
    datasetId: reviewed.datasetId,
    versionId: reviewed.versionId,
    pageSize: 100
  })
  expect(detail.confirmation).toMatchObject({ actor: 'actual-main-actor', basis: 'Checked immutable original value, condition and unit.' })
  expect(detail.cases.items[0].value).toMatchObject({
    annotationStatus: 'human_confirmed',
    authorRef: 'actual-main-actor',
    expectedEvidence: [
      {
        humanOrigin: {
          authorRef: 'actual-main-actor',
          confirmedAt: expect.any(Number),
          basis: 'Checked immutable original value, condition and unit.'
        }
      }
    ]
  })
})

it('freezes only the confirmed collection and clones a new draft without altering old gold or generating an experiment plan', async () => {
  const a = await api(),
    review = await confirmed()
  const frozen = await a.freezeDatasetVersion(opened(), { vaultId, draftVersionId: review.versionId, contentHash: review.contentHash })
  expect(frozen).toMatchObject({ state: 'frozen', annotationProvenance: 'human_confirmed', versionId: review.versionId })
  const snapshot = await a.readFrozenDataset(opened(), { versionId: frozen.versionId })
  expect(snapshot.caseIds).toHaveLength(1)
  expect(snapshot.cases[0].data).not.toBeNull()
  expect(snapshot.versionHash).toBe(frozen.contentHash)
  expect(db.prepare('SELECT count(*) n FROM eval_plans').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM eval_expected_matrix').get()).toEqual({ n: 0 })
  expect(() => db.prepare('UPDATE eval_dataset_versions SET collection_hash=? WHERE id=?').run('changed', frozen.versionId)).toThrow()
  const cloned = await a.cloneDatasetVersion(opened(), 'cloning-actor', {
    vaultId,
    versionId: frozen.versionId,
    expectedVersion: frozen.version
  })
  expect(cloned).toMatchObject({
    datasetId: frozen.datasetId,
    version: frozen.version + 1,
    state: 'draft',
    annotationProvenance: 'user_draft'
  })
  expect((await a.readFrozenDataset(opened(), { versionId: frozen.versionId })).versionHash).toBe(frozen.contentHash)
})

it('reports a conflict if the reviewed dataset cannot be frozen', async () => {
  const a = await api(),
    review = await confirmed(),
    input = { vaultId, draftVersionId: review.versionId, contentHash: review.contentHash }
  db.exec(`CREATE TEMP TRIGGER skip_dataset_freeze
    BEFORE UPDATE OF frozen_at ON eval_dataset_versions
    BEGIN SELECT RAISE(IGNORE); END`)

  await expect.soft(a.freezeDatasetVersion(opened(), input)).rejects.toThrow('DRAFT_CONFLICT')
  expect(db.prepare('SELECT state,frozen_at FROM eval_dataset_versions WHERE id=?').get(review.versionId)).toEqual({
    state: 'draft',
    frozen_at: null
  })

  db.exec('DROP TRIGGER skip_dataset_freeze')
  const frozen = await a.freezeDatasetVersion(opened(), input)
  expect(frozen).toMatchObject({ state: 'frozen', frozenAt: expect.any(Number), versionId: review.versionId })
  expect(await a.freezeDatasetVersion(opened(), input)).toEqual(frozen)
})

it('rejects out-of-vault, hash-mismatched and conflicting physical source bindings before writing', async () => {
  const a = await api(),
    value = caseDraft()
  const wrong = structuredClone(value)
  wrong.scope = [{ ...root, vaultId: 'other' }]
  await expect(saved([wrong])).rejects.toThrow()
  wrong.scope = [root]
  wrong.expectedEvidence[0].originalHash = 'b'.repeat(64)
  wrong.expectedEvidence[0].nativeSpans[0].originalHash = 'b'.repeat(64)
  wrong.expectedEvidence[0].requiredContext[0].spans[0].originalHash = 'b'.repeat(64)
  await expect(saved([wrong])).rejects.toThrow()
  expect(db.prepare('SELECT count(*) n FROM eval_dataset_versions').get()).toEqual({ n: 0 })
  expect(a.readFrozenDataset).toBeTypeOf('function')
})

it('keeps frozen case identities and denominator after revocation while withholding case/gold bodies', async () => {
  const a = await api(),
    review = await confirmed()
  const frozen = await a.freezeDatasetVersion(opened(), { vaultId, draftVersionId: review.versionId, contentHash: review.contentHash })
  const before = await a.readFrozenDataset(opened(), { versionId: frozen.versionId })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  const after = await a.readFrozenDataset(opened(), { versionId: frozen.versionId })
  expect(after.caseIds).toEqual(before.caseIds)
  expect(after.versionHash).toBe(before.versionHash)
  expect(after.cases).toMatchObject([{ availability: 'restricted', data: null, caseHash: null }])
  expect(JSON.stringify(after)).not.toContain('12 mm')
  expect(db.prepare('SELECT count(*) n FROM eval_cases WHERE version_id=?').get(frozen.versionId)).toEqual({ n: 1 })
})

it('erases only derived dataset scopes on withdrawal and never revives bodies or shrinks a frozen collection', async () => {
  const a = await api(),
    review = await confirmed()
  const frozen = await a.freezeDatasetVersion(opened(), { vaultId, draftVersionId: review.versionId, contentHash: review.contentHash })
  const before = await a.readFrozenDataset(opened(), { versionId: frozen.versionId })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  a.enforceDatasetLifetime(db, vaultId)
  const rows = db
    .prepare('SELECT question_payload_id,expected_answer_payload_id,availability FROM eval_cases WHERE version_id=?')
    .all(frozen.versionId)
  expect(rows).toEqual([{ question_payload_id: null, expected_answer_payload_id: null, availability: 'restricted' }])
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='original'").run()
  const after = await a.readFrozenDataset(opened(), { versionId: frozen.versionId })
  expect(after.caseIds).toEqual(before.caseIds)
  expect(after.cases[0]).toMatchObject({ availability: 'restricted', data: null, caseHash: null })
  expect(after.rubricHash).toBeNull()
  expect(after.versionHash).toBe(before.versionHash)
  expect(readFileSync(assetPath)).toEqual(bytes)
})

it('binds a frozen snapshot currentness check to the original file after it has been read', async () => {
  const a = await api(),
    review = await confirmed()
  const frozen = await a.freezeDatasetVersion(opened(), { vaultId, draftVersionId: review.versionId, contentHash: review.contentHash })
  const snapshot = await a.readFrozenDataset(opened(), { versionId: frozen.versionId })
  writeFileSync(assetPath, 'Changed original bytes')
  expect(() => snapshot.assertCurrent()).toThrow()
})

it('revokes a collection-wide confirmation basis when any reviewed case scope loses access', async () => {
  const a = await api(),
    gold = await import('../goldEvidence'),
    contextRoot = { ...root, entityId: 'context-only' }
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('context-only','Context','file','library',0,1,1,1)"
  ).run()
  const first = caseDraft(),
    second = caseDraft()
  second.scope = [root, contextRoot]
  const draft = await saved([first, second]),
    reviewed = await a.confirmDatasetDraft(opened(), 'actor', {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'COLLECTION_CONFIRMATION_BASIS_WITH_CONTEXT_ONLY_CONTENT'
    }),
    frozen = await a.freezeDatasetVersion(opened(), { vaultId, draftVersionId: reviewed.versionId, contentHash: reviewed.contentHash }),
    before = await a.readFrozenDataset(opened(), { versionId: frozen.versionId })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='context-only'").run()
  const after = await a.readFrozenDataset(opened(), { versionId: frozen.versionId }),
    detail = await a.readDatasetDetail(opened(), { vaultId, datasetId: frozen.datasetId, versionId: frozen.versionId, pageSize: 100 })
  expect(after.caseIds).toEqual(before.caseIds)
  expect(after.versionHash).toBe(before.versionHash)
  expect(after.cases.every((item) => item.availability === 'restricted' && item.data === null)).toBe(true)
  expect(detail.confirmation).toBeNull()
  expect(JSON.stringify(detail)).not.toContain('COLLECTION_CONFIRMATION_BASIS')
  await expect(gold.readGoldEvidence(opened(), frozen.versionId)).rejects.toThrow('GOLD_SOURCE_RESTRICTED')
  a.enforceDatasetLifetime(db, vaultId)
  expect(
    db
      .prepare('SELECT count(*) n FROM eval_evidence_atoms WHERE dataset_version_id=? AND human_basis_payload_id IS NOT NULL')
      .get(frozen.versionId)
  ).toEqual({ n: 0 })
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='context-only'").run()
  const restored = await a.readFrozenDataset(opened(), { versionId: frozen.versionId })
  expect(restored.caseIds).toEqual(before.caseIds)
  expect(restored.cases.every((item) => item.data === null)).toBe(true)
})

it('keeps draft-case dependencies selective before there is a collection-wide human confirmation', async () => {
  const a = await api(),
    second = caseDraft()
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('draft-context','Context','file','library',0,1,1,1)"
  ).run()
  second.scope = [root, { ...root, entityId: 'draft-context' }]
  const draft = await saved([caseDraft(), second])
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='draft-context'").run()
  a.enforceDatasetLifetime(db, vaultId)
  const detail = await a.readDatasetDetail(opened(), { vaultId, datasetId: draft.datasetId, versionId: draft.versionId, pageSize: 100 })
  expect(detail.caseCount).toBe(2)
  expect(detail.cases.items.filter((item) => item.value !== null)).toHaveLength(1)
  expect(detail.cases.items.filter((item) => item.availability === 'restricted')).toHaveLength(1)
  expect(detail.confirmation).toBeNull()
})

it('does not confirm empty evidence or unresolved machine reference candidates', async () => {
  const a = await api(),
    value = caseDraft()
  value.expectedEvidence = []
  value.pendingEvidence = [
    { sourceKey: 'legacy-Q0-source', fact: 'Machine-suggested fact', reference: 'Unmapped raw reference, humanVerified=false' }
  ]
  const draft = await saved([value])
  await expect(
    a.confirmDatasetDraft(opened(), 'actor', {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Reviewed'
    })
  ).rejects.toThrow('INVALID_INPUT')
})

it('imports only a native-selected file into a pending preview, including JSONL, without creating a frozen dataset', async () => {
  const operations = await import('../evaluationService').catch(() => null)
  expect(operations?.importDataset).toBeTypeOf('function')
  const file = join(fixture.dir, 'selected.jsonl')
  writeFileSync(file, JSON.stringify(caseDraft()) + '\n' + JSON.stringify(caseDraft()) + '\n')
  fixture.selected = file
  const result = await operations!.importDataset({ vaultId, format: 'jsonl' }, null)
  expect(result).toMatchObject({
    ok: true,
    data: { state: 'preview', cases: [{ annotationStatus: 'machine_suggested' }, { annotationStatus: 'machine_suggested' }] }
  })
  expect(db.prepare('SELECT count(*) n FROM eval_dataset_versions').get()).toEqual({ n: 0 })
  fixture.selected = ''
  expect(await operations!.importDataset({ vaultId, format: 'json' }, null)).toMatchObject({ ok: true, data: { state: 'canceled' } })
})

it('returns the genuine committed dataset versions even when post-commit refresh delivery fails', async () => {
  const operations = await import('../evaluationService'),
    notifications = await import('../notifications'),
    failedRefresh = vi.spyOn(notifications, 'notifyHealthCommit').mockImplementation(() => {
      throw new Error('WINDOW_CLOSED_AFTER_COMMIT')
    }),
    draft = await operations.saveDataset({ vaultId, name: 'Committed despite refresh failure', cases: [caseDraft()], expectedVersion: 0 })
  expect(db.prepare('SELECT count(*) n FROM eval_dataset_versions').get()).toEqual({ n: 1 })
  expect(draft.ok).toBe(true)
  if (!draft.ok) throw new Error('Expected the genuinely saved version')
  const confirmed = await operations.confirmDataset({
    vaultId,
    draftVersionId: draft.data.versionId,
    contentHash: draft.data.contentHash,
    confirmed: true,
    basis: 'Engineering confirmation action; no human quality acceptance.'
  })
  expect(confirmed.ok).toBe(true)
  if (!confirmed.ok) throw new Error('Expected the genuinely confirmed version')
  const frozen = await operations.freezeDataset({
    vaultId,
    draftVersionId: confirmed.data.versionId,
    contentHash: confirmed.data.contentHash
  })
  expect(frozen.ok).toBe(true)
  if (!frozen.ok) throw new Error('Expected the genuinely frozen version')
  const cloned = await operations.cloneDataset({ vaultId, versionId: frozen.data.versionId, expectedVersion: frozen.data.version })
  expect(cloned.ok).toBe(true)
  if (!cloned.ok) throw new Error('Expected the genuinely cloned version')
  expect(failedRefresh).toHaveBeenCalledTimes(4)
  expect(db.prepare('SELECT count(*) n FROM eval_datasets').get()).toEqual({ n: 1 })
  expect(db.prepare('SELECT count(*) n FROM eval_dataset_versions').get()).toEqual({ n: 3 })
  expect(
    await operations.datasetDetail({ vaultId, datasetId: draft.data.datasetId, versionId: frozen.data.versionId, purpose: 'edit' })
  ).toMatchObject({ ok: true, data: { state: 'frozen', contentHash: frozen.data.contentHash, caseCount: 1 } })
  expect(readFileSync(assetPath)).toEqual(bytes)
})

it('keeps every case for editing even when the browse page is smaller than the frozen denominator', async () => {
  const a = await api(),
    draft = await saved(Array.from({ length: 101 }, () => caseDraft()))
  const browse = await a.readDatasetDetail(opened(), { vaultId, datasetId: draft.datasetId, versionId: draft.versionId, pageSize: 100 })
  expect(browse.cases.items).toHaveLength(100)
  expect(browse.cases.nextCursor).not.toBeNull()
  const editing = await a.readDatasetDetail(opened(), {
    vaultId,
    datasetId: draft.datasetId,
    versionId: draft.versionId,
    pageSize: 100,
    purpose: 'edit'
  })
  expect(editing.caseCount).toBe(101)
  expect(editing.cases.items).toHaveLength(101)
  expect(editing.cases.nextCursor).toBeNull()
})

it('imports Q0 humanVerified=false as unresolved annotations without reading rawPath or fabricating native gold', async () => {
  const operations = await import('../evaluationService'),
    a = await api()
  // Keys are deliberately already in canonical order, independently of the
  // production importer. The paths are unresolvable and must never be opened.
  const payload = {
    goldAuthority: 'humanVerified=false',
    questions: [
      {
        category: 'followup',
        goldAtoms: [
          {
            id: 'atom-1',
            locators: [
              {
                end: 11,
                field: 'text',
                rawPath: '/not-authorized/raw-original.json',
                rawSha256: originalHash,
                sourceId: 'source-1',
                start: 0
              }
            ],
            quote: 'Limit 12 mm',
            sourceIds: ['source-1']
          }
        ],
        id: 'legacy-question',
        prev: 'Previous question',
        q: 'And under what condition?',
        scopeSourceIds: ['source-1']
      }
    ],
    schemaVersion: 1,
    sources: [{ id: 'source-1', path: '/not-authorized/source.txt', sha256: originalHash }],
    version: 'Q0 pending review'
  }
  const file = join(fixture.dir, 'q0.json'),
    packet = { datasetHash: payloadHash(JSON.stringify(payload)), payload }
  writeFileSync(file, JSON.stringify(packet))
  fixture.selected = file
  const result = await operations.importDataset({ vaultId, format: 'json' }, null)
  expect(result).toMatchObject({
    ok: true,
    data: {
      state: 'preview',
      cases: [
        {
          previousQuestion: 'Previous question',
          annotationStatus: 'machine_suggested',
          expectedEvidence: [],
          pendingEvidence: [{ fact: 'Limit 12 mm' }]
        }
      ]
    }
  })
  if (!result.ok || result.data.state !== 'preview') throw new Error('Expected a pending native import preview')
  const draft = await a.saveDatasetDraft(opened(), 'engineering-actor', {
    vaultId,
    name: result.data.name,
    cases: result.data.cases,
    expectedVersion: 0
  })
  await expect(
    a.confirmDatasetDraft(opened(), 'actor', {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Reviewed'
    })
  ).rejects.toThrow('INVALID_INPUT')
  payload.questions[0].q = 'Tampered question without a new frozen hash'
  writeFileSync(file, JSON.stringify(packet))
  expect(await operations.importDataset({ vaultId, format: 'json' }, null)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
})

it('reads the genuine frozen collection through an attested query-only registered connection without losing revoked cases', async () => {
  const a = await api(),
    review = await confirmed()
  const frozen = await a.freezeDatasetVersion(opened(), { vaultId, draftVersionId: review.versionId, contentHash: review.contentHash })
  const main = await a.readFrozenDataset(opened(), { versionId: frozen.versionId })
  const { readFrozenDatasetIn } = await import('../datasetRead')
  const { createRegisteredReadAccess } = await import('../registeredReadAccess')
  const { readHealthRegistry, registryDigest } = await import('../vaultRegistryRead')
  const readonly = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'), { readonly: true })
  readonly.pragma('query_only=ON')
  readonly.pragma('trusted_schema=OFF')
  const configFile = join(fixture.dir, 'jiwei-config.json')
  const digest = registryDigest(readHealthRegistry(configFile))
  const access = createRegisteredReadAccess(readonly, configFile, vaultId, digest)
  const runtime = {
    connection: readonly,
    vaultId,
    actor: 'engineering-actor',
    assertNamespace: () => {
      access.policyStamp()
      return assertKnowledgeConnection(readonly)
    },
    createAccess: () => access
  }
  const changes = db.prepare('SELECT total_changes() n').get()
  try {
    const read = await readFrozenDatasetIn(runtime, { versionId: frozen.versionId })
    expect({ ...read, assertCurrent: null }).toEqual({ ...main, assertCurrent: null })
    read.assertCurrent()
    expect(db.prepare('SELECT total_changes() n').get()).toEqual(changes)
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
    db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
    expect(() => read.assertCurrent()).toThrow()
    const denied = await readFrozenDatasetIn(runtime, { versionId: frozen.versionId })
    expect(denied.caseIds).toEqual(main.caseIds)
    expect(denied.versionHash).toBe(main.versionHash)
    expect(denied.cases[0]).toMatchObject({ availability: 'restricted', data: null, caseHash: null })
    expect(denied.rubricHash).toBeNull()
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
  } finally {
    readonly.close()
  }
})
