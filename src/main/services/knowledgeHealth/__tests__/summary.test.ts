import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const fixture = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {} },
  dialog: {}
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { closeDatabase, getSqlite, openDatabase } from '../../../db'
import { summary, listSources, sourceDetail, selectedCheckRefs } from '../summary'
import { listIssues, reviewIssue } from '../issues'
import { startCheck as enqueueCheck, registerHealthCheckJob, HEALTH_CHECK_KIND } from '../checks'
import { startJobs, stopJobs, stopJobsAndWait, cancelJob, registerJobKind, assertJobExecution, enqueue } from '../../jobs'
import { onMainEvent } from '../../../events'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import { healthContext } from '../healthContext'
import { readHealthMetadataSnapshot, selectedHealthRowsIn } from '../readModels'
import type { HealthReadContext } from '../readContext'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-health-preferences-'))
const vault = join(fixture.dir, 'vault')
beforeEach(async () => {
  await stopJobsAndWait()
  closeDatabase()
  rmSync(vault, { recursive: true, force: true })
  mkdirSync(vault)
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: vault, vaults: [{ id: 'registered', name: 'Fixture', path: vault }] })
  )
  await openDatabase()
  registerHealthCheckJob()
  startJobs()
  getSqlite().exec(
    "INSERT OR REPLACE INTO meta(key,value) VALUES('vault_id','device-identity'); INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('s','private-title','document','library',1,1,1)"
  )
})
afterEach(async () => {
  await stopJobsAndWait()
})
afterAll(() => {
  closeDatabase()
  rmSync(fixture.dir, { recursive: true, force: true })
})

async function startCheck(input: HealthInput<'startCheck'>) {
  const queued = await enqueueCheck(input)
  if (!queued.ok) return queued
  expect(queued.data.status).toBe('queued')
  await vi.waitFor(
    () => {
      const row = getSqlite().prepare('SELECT status,error FROM jobs WHERE id=?').get(queued.data.jobId) as {
        status: string
        error: string | null
      }
      if (row.status === 'failed') throw new Error(row.error ?? 'Job failed')
      expect(row.status).toBe('done')
    },
    { timeout: 5000, interval: 10 }
  )
  const row = getSqlite().prepare('SELECT result FROM jobs WHERE id=?').get(queued.data.jobId) as { result: string }
  return { ok: true as const, data: JSON.parse(row.result) as typeof queued.data }
}

const ref = { vaultId: 'registered', entityType: 'source' as const, entityId: 's' }
const listing = { scope: { type: 'current' as const }, filters: {}, pageSize: 50 }
it('retires snapshot metadata authority on return and freshly hides a source moved into private storage', () => {
  const context = healthContext(),
    before = getSqlite().prepare('SELECT total_changes() n').get()
  let escaped: HealthReadContext | undefined
  const rows = readHealthMetadataSnapshot(context, (snapshot) => {
    escaped = snapshot
    expect(snapshot.connection.inTransaction).toBe(true)
    return selectedHealthRowsIn(snapshot, {})
  })
  expect(rows.map((row) => row.ref)).toEqual([ref])
  expect(getSqlite().inTransaction).toBe(false)
  expect(getSqlite().prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(() => getSqlite().transaction(() => readHealthMetadataSnapshot(context, () => []))()).toThrow('STALE_INPUT')
  expect(() => escaped!.access.visibleMetadata(ref)).toThrow('STALE_INPUT')
  expect(() => escaped!.access.listMetadata()).toThrow('STALE_INPUT')
  getSqlite().prepare("UPDATE sources SET space='attachment' WHERE id=?").run(ref.entityId)
  expect(readHealthMetadataSnapshot(context, (snapshot) => selectedHealthRowsIn(snapshot, {}))).toEqual([])
  expect(() =>
    readHealthMetadataSnapshot(context, () => {
      throw new Error('READ_FAILED')
    })
  ).toThrow('READ_FAILED')
  expect(getSqlite().inTransaction).toBe(false)
})

it('preserves per-root metadata policy results for public, excluded, deleted, private and note rows', () => {
  const db = getSqlite()
  db.exec(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('excluded','EXCLUDED','document','library',1,1,1,1),('private','PRIVATE','document','attachment',0,1,1,1),('deleted','DELETED','document','library',0,1,1,1); UPDATE sources SET deleted_at=2 WHERE id='deleted'; INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('native-note','NATIVE',1,1,1,1)"
  )
  const access = createKnowledgeAccess(db, 'registered'),
    expected = [
      ref,
      ...['excluded', 'private', 'deleted'].map((entityId) => ({ ...ref, entityId })),
      { ...ref, entityType: 'note' as const, entityId: 'native-note' }
    ]
      .map((root) => access.visibleMetadata(root))
      .filter((row) => row !== null),
    before = db.prepare('SELECT total_changes() n').get(),
    listed = access.listMetadata()
  expect(listed.count).toBe(expected.length)
  expect(listed.items.sort((a, b) => a.rootRef.entityId.localeCompare(b.rootRef.entityId))).toEqual(
    expected.sort((a, b) => a.rootRef.entityId.localeCompare(b.rootRef.entityId))
  )
  expect(JSON.stringify(listed)).not.toContain('PRIVATE')
  expect(JSON.stringify(listed)).not.toContain('DELETED')
  expect(listed.items.find((row) => row.title === 'EXCLUDED')?.aiExcluded).toBe(true)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('reads lexical coverage in one query for a multi-source health snapshot', () => {
  const db = getSqlite()
  db.exec(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('another','Another source','document','library',1,1,1),('hidden','Hidden source','document','attachment',1,1,1)"
  )
  const context = healthContext()
  const statements = Object.getPrototypeOf(db.prepare('SELECT 1')) as { all(...args: unknown[]): unknown[] }
  const query = vi.spyOn(statements, 'all')
  try {
    const rows = readHealthMetadataSnapshot(context, (snapshot) => selectedHealthRowsIn(snapshot, {}))
    expect(rows.map((row) => [row.ref.entityId, row.status])).toEqual([
      ['another', 'unknown'],
      ['s', 'unknown']
    ])
    const coverage = query.mock.contexts.filter((statement) => {
      const sql = (statement as { source?: string })?.source
      return sql?.includes('AS indexed_count')
    })
    expect(coverage).toHaveLength(1)
  } finally {
    query.mockRestore()
  }
})

it('skips per-source issue reads when the selected sources have no active issues', async () => {
  const db = getSqlite()
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('another','Another source','document','library',1,1,1)"
  ).run()
  const statements = Object.getPrototypeOf(db.prepare('SELECT 1')) as { all(...args: unknown[]): unknown[] }
  const query = vi.spyOn(statements, 'all')
  try {
    expect(await listIssues(listing)).toMatchObject({
      ok: true,
      data: { items: [], total: { state: 'unknown', value: null } }
    })
    expect(
      query.mock.contexts.filter((statement) => (statement as { source?: string })?.source?.includes('SELECT i.*,c.detector_version'))
    ).toHaveLength(0)
  } finally {
    query.mockRestore()
  }
})

it('rejects a snapshot when a real external proposal makes a note private without changing policy or source epochs', () => {
  const db = getSqlite()
  db.exec(
    "INSERT INTO notes(id,title,ai_excluded,learned_at,edited_at,created_at,updated_at) VALUES('formerly-public','NO STALE NOTE',1,1,1,1,1); INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('private-origin','private origin','document','attachment',1,1,1)"
  )
  const epochs = () => ({
      policy: db.prepare('SELECT epoch FROM access_policy_revision').all(),
      source: db.prepare('SELECT * FROM source_input_epochs ORDER BY root_id').all()
    }),
    before = epochs(),
    context = healthContext(),
    external = openKnowledgeConnection(db.name)
  try {
    expect(() =>
      readHealthMetadataSnapshot(context, (snapshot) => {
        const rows = selectedHealthRowsIn(snapshot, {})
        expect(rows.some((row) => row.ref.entityId === 'formerly-public')).toBe(true)
        external
          .prepare(
            "INSERT INTO proposals(id,note_id,title,ops,op_status,created_at) VALUES('privacy-proposal','formerly-public','fixture',?,'{}',1)"
          )
          .run(JSON.stringify({ attachmentSourceIds: ['private-origin'] }))
        return rows
      })
    ).toThrow('STALE_INPUT')
    expect(epochs()).toEqual(before)
    expect(context.access.listMetadata().items.some((row) => row.rootRef.entityId === 'formerly-public')).toBe(false)
  } finally {
    external.close()
  }
})

it('rejects metadata if the external registry loses ownership after the actual batched SELECT', () => {
  const db = getSqlite(),
    access = createKnowledgeAccess(db, 'registered'),
    filename = join(fixture.dir, 'jiwei-config.json'),
    originalConfig = readFileSync(filename),
    prepare = db.prepare.bind(db),
    observer = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql)
      if (!sql.startsWith("SELECT 'note' AS entityType")) return statement
      return new Proxy(statement, {
        get(target, property) {
          const value = Reflect.get(target, property, target)
          if (property !== 'all') return typeof value === 'function' ? value.bind(target) : value
          return (...args: unknown[]) => {
            const rows = Reflect.apply(value, target, args)
            writeFileSync(filename, JSON.stringify({ dataDir: vault, vaults: [] }))
            return rows
          }
        }
      })
    })
  try {
    expect(() => access.listMetadata()).toThrow('UNTRUSTED_VAULT')
  } finally {
    observer.mockRestore()
    writeFileSync(filename, originalConfig)
  }
})

it('keeps never-checked counts unknown and prior parse success distinct from current readiness', async () => {
  getSqlite()
    .prepare(
      "INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,count,reason_code,created_at) VALUES('fact','source','s','job',1,'parse','ready',1,2,1,'LEGACY_PARSE',2)"
    )
    .run()
  const result = await listSources(listing)
  expect(result).toMatchObject({
    ok: true,
    data: { total: { state: 'known', value: 1 }, items: [{ status: 'unknown', issueCount: { state: 'unknown' } }] }
  })
  const unmeasured = { status: 'unknown', reasonCode: 'CAPABILITY_NOT_MEASURED' }
  const capabilities = { parse: unmeasured, preview: unmeasured, locate: unmeasured, edit: unmeasured }
  expect(result).toMatchObject({ ok: true, data: { items: [{ capabilities }] } })
  expect(await sourceDetail({ ref })).toMatchObject({ ok: true, data: { status: 'unknown', capabilities } })
})
it('runs actual local checks, preserves issue basis and independent versioned review across rerun and reopen', async () => {
  getSqlite()
    .prepare(
      "INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,count,reason_code,created_at) VALUES('failed','source','s','job',1,'parse','failed',1,2,NULL,'PROCESSING_FAILED',2)"
    )
    .run()
  expect(
    await startCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref, ref] }, detectorSet: ['processing', 'coverage'] })
  ).toMatchObject({
    ok: true,
    data: { actualTargets: [ref] }
  })
  const issues = await listIssues(listing)
  if (!issues.ok) throw new Error('Expected issues')
  const issue = issues.data.items.find((item) => item.reasonCode === 'PROCESSING_FAILED')!
  expect(issue).toBeDefined()
  const review = await reviewIssue({
    scope: { type: 'current' },
    ref: issue.ref,
    issueId: issue.id,
    decision: 'deferred',
    expectedVersion: issue.version
  })
  expect(review).toMatchObject({ ok: true, data: { version: issue.version + 1 } })
  expect(
    await reviewIssue({
      scope: { type: 'current' },
      ref: issue.ref,
      issueId: issue.id,
      decision: 'dismissed',
      expectedVersion: issue.version
    })
  ).toMatchObject({
    ok: false,
    error: { code: 'DRAFT_CONFLICT' }
  })
  await startCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing'] })
  closeDatabase()
  await openDatabase()
  expect(await listIssues(listing)).toMatchObject({
    ok: true,
    data: {
      items: expect.arrayContaining([
        expect.objectContaining({
          id: issue.id,
          reviewStatus: 'deferred',
          resolution: 'open',
          version: issue.version + 1,
          checkedAt: issue.checkedAt
        })
      ])
    }
  })
  expect(await summary({ scope: listing.scope, filters: listing.filters })).toMatchObject({
    ok: true,
    data: {
      vaults: [{ sourceCounts: expect.arrayContaining([{ status: 'failed', count: { state: 'known', value: 1, unit: 'source' } }]) }]
    }
  })
})
it('authorizes before totals and never treats AI exclusion as native metadata exclusion', async () => {
  getSqlite().exec(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('hidden','SECRET','document','attachment',1,1,1); UPDATE sources SET ai_excluded=1 WHERE id='s'"
  )
  const result = await listSources(listing)
  expect(result).toMatchObject({ ok: true, data: { total: { value: 1 }, items: [{ privacy: 'ai_excluded' }] } })
  expect(JSON.stringify(result)).not.toContain('SECRET')
  expect(
    await startCheck({
      scope: { type: 'current' },
      selection: { type: 'ids', refs: [{ ...ref, entityId: 'hidden' }] },
      detectorSet: ['processing']
    })
  ).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
})

it('binds pagination and filter selection to current permissions, source/check state and database lifetime', async () => {
  getSqlite().exec("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('two','other','document',1,1,1)")
  const first = await listSources({ ...listing, pageSize: 1 })
  if (!first.ok) throw new Error('Expected first page')
  expect(first.data.total.value).toBe(2)
  expect(first.data.nextCursor).not.toBeNull()
  expect(await listSources({ ...listing, pageSize: 1, cursor: first.data.nextCursor! })).toMatchObject({
    ok: true,
    data: { items: [{ ref: { entityId: 'two' } }] }
  })
  expect(await listSources({ ...listing, filters: { search: 'other' }, cursor: first.data.nextCursor! })).toMatchObject({
    ok: false,
    error: { code: 'STALE_INPUT' }
  })
  getSqlite().exec("UPDATE sources SET ai_excluded=1 WHERE id='two'")
  expect(
    await startCheck({
      scope: { type: 'current' },
      selection: { type: 'filter', filterSnapshotId: first.data.filterSnapshotId! },
      detectorSet: ['processing']
    })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  const next = await listSources(listing)
  if (!next.ok) throw new Error('Expected listing')
  closeDatabase()
  await openDatabase()
  expect(
    await startCheck({
      scope: { type: 'current' },
      selection: { type: 'filter', filterSnapshotId: next.data.filterSnapshotId! },
      detectorSet: ['processing']
    })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
})
it('retains historical occurrences, does not inherit review on changed source evidence, and writes only safe audits', async () => {
  getSqlite().exec(
    "INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,count,reason_code,created_at) VALUES('failed','source','s','job',1,'parse','failed',1,2,NULL,'PROCESSING_FAILED',2)"
  )
  await startCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing'] })
  const first = await listIssues(listing)
  if (!first.ok) throw new Error('Expected issue')
  const issue = first.data.items[0]
  await reviewIssue({
    scope: { type: 'current' },
    ref: issue.ref,
    issueId: issue.id,
    decision: 'confirmed',
    expectedVersion: issue.version
  })
  await startCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing'] })
  expect(getSqlite().prepare('SELECT count(*) AS n FROM health_issue_occurrences WHERE issue_id=?').get(issue.id)).toEqual({ n: 2 })
  getSqlite().exec("UPDATE sources SET title='changed input' WHERE id='s'")
  await startCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing'] })
  const changed = await listIssues(listing)
  if (!changed.ok) throw new Error('Expected issues')
  expect(changed.data.items).toHaveLength(2)
  expect(changed.data.items.map((i) => i.reviewStatus).sort()).toEqual(['confirmed', 'unreviewed'])
  expect(JSON.stringify(getSqlite().prepare('SELECT * FROM safe_audit_payloads').all())).not.toContain('changed input')
  expect(() => getSqlite().exec("UPDATE health_issues SET reason_code='REWRITTEN'")).toThrow('HEALTH_BASIS_IMMUTABLE')
  expect(() => getSqlite().exec('UPDATE health_issues SET version=99')).toThrow('HEALTH_REVIEW_VERSION')
  const overview = await summary({ scope: listing.scope, filters: {} })
  expect(overview).toMatchObject({
    ok: true,
    data: {
      vaults: [
        {
          issueCount: { value: 2 },
          sourceCounts: expect.arrayContaining([{ status: 'failed', count: { state: 'known', value: 1, unit: 'source' } }])
        }
      ]
    }
  })
})
it('rejects unregistered foreign scope without fabricated empty counts, and safely rejects malformed input', async () => {
  expect(await listSources({ ...listing, scope: { type: 'vault', vaultId: 'foreign' } })).toMatchObject({
    ok: false,
    error: { code: 'VAULT_UNAVAILABLE' }
  })
  expect(await sourceDetail({ ref: { ...ref, entityId: 'absent' } })).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(await listSources({ ...listing, pageSize: 201 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
})

import { coverageMeasurement } from '../coverage'
import type { CoverageInventory, SourceSpanRef, SourceLocation } from '@shared/ragCore'
import { v7 as uuidv7 } from 'uuid'
const revisionId = uuidv7()
function span(location: Partial<SourceLocation>): SourceSpanRef {
  return {
    rootRef: ref,
    revisionId,
    sourceSnapshotHash: 'a'.repeat(64),
    unitId: uuidv7(),
    view: 'machine',
    location: { kind: 'source', precision: 'exact', validationStatus: 'verified', revisionId, ...location } as SourceLocation
  }
}
function inventory(unit: CoverageInventory['unit'], expected: SourceSpanRef[]): CoverageInventory {
  return {
    unit,
    basis: 'ENGINEERING_FIXTURE',
    expected: { state: 'known', value: expected, unit },
    represented: { spans: [] },
    lexicalIndexed: { spans: [] },
    vectorIndexed: { spans: [] },
    explicitlyExcluded: { spans: [] },
    unavailable: { spans: [] },
    unknown: { spans: [] }
  }
}
it('unions pages, structural units, cell rectangles, media intervals and character ranges with independent denominators', () => {
  const page = span({ kind: 'page', page: 1, pageEnd: 3 })
  expect(
    coverageMeasurement(inventory('page', [page]), [
      span({ kind: 'page', page: 1 }),
      span({ kind: 'page', page: 1 }),
      span({ kind: 'page', page: 3 })
    ])
  ).toMatchObject({ value: { value: 2, unit: 'page' }, denominator: { value: 3, unit: 'page' } })
  expect(coverageMeasurement(inventory('unit', [page, page]), [page, page])).toMatchObject({
    value: { value: 1 },
    denominator: { value: 1 }
  })
  const cells = span({
    kind: 'sheet',
    sheetId: 'sheet',
    sheetName: 'Sheet',
    region: 'A1:C2',
    rowStart: 1,
    rowEnd: 2,
    columnStart: 1,
    columnEnd: 3
  })
  const first = span({
    kind: 'sheet',
    sheetId: 'sheet',
    sheetName: 'Sheet',
    region: 'A1:B2',
    rowStart: 1,
    rowEnd: 2,
    columnStart: 1,
    columnEnd: 2
  })
  const second = span({
    kind: 'sheet',
    sheetId: 'sheet',
    sheetName: 'Sheet',
    region: 'B1:C1',
    rowStart: 1,
    rowEnd: 1,
    columnStart: 2,
    columnEnd: 3
  })
  expect(coverageMeasurement(inventory('cell', [cells]), [first, second])).toMatchObject({ value: { value: 5 }, denominator: { value: 6 } })
  expect(
    coverageMeasurement(inventory('ms', [span({ kind: 'media', startMs: 0, endMs: 1000 })]), [
      span({ kind: 'media', startMs: 0, endMs: 500 }),
      span({ kind: 'media', startMs: 250, endMs: 800 })
    ])
  ).toMatchObject({ value: { value: 800 }, denominator: { value: 1000 } })
  expect(
    coverageMeasurement(inventory('char', [span({ kind: 'text', start: 0, end: 10 })]), [
      span({ kind: 'text', start: 0, end: 6 }),
      span({ kind: 'text', start: 3, end: 8 }),
      span({ kind: 'text', start: 20, end: 30 })
    ])
  ).toMatchObject({ value: { value: 8 }, denominator: { value: 10 } })
  expect(coverageMeasurement(inventory('token', [page]), [page])).toMatchObject({
    value: { state: 'unknown', reasonCode: 'TOKEN_COORDINATES_UNAVAILABLE' },
    denominator: { state: 'unknown' }
  })
  const unknown = inventory('ms', [])
  unknown.expected = { state: 'unknown', value: null, reasonCode: 'DURATION_UNAVAILABLE' }
  expect(coverageMeasurement(unknown, [])).toMatchObject({
    value: { state: 'unknown', value: null },
    denominator: { state: 'unknown', value: null }
  })
})

import { representationBundle } from '../../ai/__tests__/representationFixture'
import { RepresentationStore } from '../../ai/representationStore'
import { createKnowledgeAccess, authorizedPayloadScope } from '../access'
import { payloadHash } from '../../../db/derivedPayloads'
import { captureOriginal } from '../sourceInput'
async function installEngineeringRepresentation(catalogReady = false) {
  const db = getSqlite(),
    opened = { connection: db, vaultId: 'registered' },
    store = new RepresentationStore(opened),
    access = createKnowledgeAccess(db, 'registered')
  const bundle = representationBundle(db, 'registered')
  const original = await captureOriginal(opened, bundle.sourceIR.rootRef)
  bundle.sourceEpoch = original.proof.sourceEpoch
  const oldHash = bundle.sourceIR.snapshotHash
  // This is storage/reader engineering evidence, not a parser or semantic-quality claim.
  const serialized = JSON.stringify(bundle).replaceAll(oldHash, original.proof.snapshotHash)
  const sourceIR = JSON.parse(serialized).sourceIR
  bundle.sourceIR = sourceIR
  for (const unit of bundle.units)
    for (const s of [...unit.unit.nativeRefs, ...unit.unit.orderedSpans]) s.sourceSnapshotHash = original.proof.snapshotHash
  bundle.scope = authorizedPayloadScope(
    access.authorize({ rootRef: bundle.sourceIR.rootRef, purpose: 'persistence', sink: { type: 'local' }, conversationId: null })
  )!
  bundle.sourceIR.contentInventory.unit = 'char'
  bundle.sourceIR.contentInventory.expected = { state: 'known', value: bundle.sourceIR.nodes[0].nativeRefs, unit: 'char' }
  store.writeRevision(bundle)
  const lexicalId = uuidv7(),
    entry = uuidv7(),
    hash = payloadHash('health-reader-fixture')
  db.prepare(
    "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,'chunk-body-v1','building',1)"
  ).run(lexicalId, hash)
  store.writeLexicalEntry({
    id: { vaultId: 'registered', id: entry },
    lexicalIndex: { vaultId: 'registered', id: lexicalId },
    chunkRevision: { vaultId: 'registered', id: bundle.units[0].chunkId },
    scope: bundle.scope
  })
  if (catalogReady) db.prepare("UPDATE lexical_index_catalog SET state='ready' WHERE id=?").run(lexicalId)
  const manifest = store.createManifest({
    id: { vaultId: 'registered', id: uuidv7() },
    baseManifest: null,
    roots: [{ root: bundle.sourceIR.rootRef, revision: bundle.revision }],
    projectionEntries: [],
    lexicalEntries: [{ vaultId: 'registered', id: entry }],
    lexicalBinding: {
      lexicalIndexId: lexicalId,
      generation: 1,
      schemaHash: hash,
      serializationVersion: 'chunk-body-v1',
      memberHash: payloadHash(JSON.stringify([entry]))
    },
    vectorBinding: { state: 'vector_unavailable', reasonCode: 'NO_MODEL' },
    embeddingProfileId: null,
    compatibilityEpoch: null,
    strategyHash: hash,
    purpose: 'ingest'
  })
  store.activate(
    {
      publication: { vaultId: 'registered', id: uuidv7() },
      manifest: manifest.ref,
      expectedActive: null,
      proof: {
        memberHash: manifest.memberHash,
        strategyHash: hash,
        policyEpoch: access.policyStamp().epoch,
        permissionHash: hash,
        sourceEpochs: [{ revisionId: bundle.revision.id, epoch: bundle.sourceEpoch }]
      },
      actor: 'engineering-fixture',
      reasonCode: 'FIXTURE',
      gateRun: null,
      preview: null,
      rollbackOf: null
    },
    { validate: () => true }
  )
  return bundle
}

it.each(['source changed', 'physical index missing'] as const)('drops Overview readiness when the %s', async (change) => {
  const bundle = await installEngineeringRepresentation(true),
    root = bundle.sourceIR.rootRef,
    ready: HealthInput<'listSources'> = { ...listing, filters: { status: ['ready'] } }
  const initial = await listSources(ready)
  expect(initial).toMatchObject({ ok: true, data: { items: [{ ref: root, status: 'ready' }], total: { value: 1 } } })
  if (!initial.ok) throw new Error('Missing ready snapshot')
  expect(await summary({ scope: ready.scope, filters: {} })).toMatchObject({
    ok: true,
    data: { vaults: [{ sourceCounts: expect.arrayContaining([{ status: 'ready', count: { state: 'known', value: 1, unit: 'source' } }]) }] }
  })
  const db = getSqlite()
  if (change === 'source changed') db.prepare("UPDATE notes SET title='原文已更改' WHERE id=?").run(root.entityId)
  else db.prepare('DELETE FROM rag_lexical_fts WHERE rowid IN (SELECT fts_rowid FROM lexical_index_entries)').run()
  expect(await listSources(ready)).toMatchObject({ ok: true, data: { items: [], total: { value: 0 } } })
  expect(() => selectedCheckRefs({ type: 'filter', filterSnapshotId: initial.data.filterSnapshotId! })).toThrow('STALE_INPUT')
})

it('reads validated durable IR via an owned reader, persists measured coverage, and never promotes index metadata to current readiness', async () => {
  const bundle = await installEngineeringRepresentation(),
    root = bundle.sourceIR.rootRef
  expect(
    await startCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [root] }, detectorSet: ['coverage', 'location'] })
  ).toMatchObject({
    ok: true,
    data: { status: 'partial' }
  })
  expect(getSqlite().prepare("SELECT value,denominator,unit FROM health_observations WHERE metric='parsed'").get()).toEqual({
    value: 4,
    denominator: 4,
    unit: 'char'
  })
  expect(getSqlite().prepare("SELECT value,reason_code FROM health_observations WHERE metric='vector_index'").get()).toEqual({
    value: null,
    reason_code: 'CURRENT_INDEX_NOT_ATTESTED'
  })
  const detail = await sourceDetail({ ref: root })
  expect(detail).toMatchObject({
    ok: true,
    data: {
      status: 'unknown',
      activeRevisionId: bundle.revision.id,
      capabilities: bundle.sourceIR.capabilities,
      inventory: [{ expected: { state: 'known' }, vectorIndexed: { spans: [], reasonCode: 'CURRENT_INDEX_NOT_ATTESTED' } }]
    }
  })
  expect(getSqlite().prepare("SELECT count(*) AS n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  getSqlite().exec("UPDATE notes SET ai_excluded=1 WHERE id='native-note'")
  expect(await sourceDetail({ ref: root })).toMatchObject({
    ok: true,
    data: { privacy: 'ai_excluded', inventory: [{ expected: { state: 'unknown', reasonCode: 'RESTRICTED' } }] }
  })
})

it('honors explicit live attachment metadata owner without promoting private roots into global scope or durable checks', async () => {
  const db = getSqlite()
  db.exec(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('private','OWNER ONLY','document','attachment',1,1,1); INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('owner',0,1,1),('wrong',0,1,1); INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('owner','private',1)"
  )
  const privateRef = { ...ref, entityId: 'private' }
  expect(await sourceDetail({ ref: privateRef, conversationId: 'owner' })).toMatchObject({
    ok: true,
    data: { title: 'OWNER ONLY', privacy: 'private_attachment', inventory: [{ expected: { state: 'unknown' } }] }
  })
  expect(await sourceDetail({ ref: privateRef, conversationId: 'wrong' })).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(await sourceDetail({ ref: privateRef })).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(JSON.stringify(await listSources(listing))).not.toContain('OWNER ONLY')
  expect(
    await startCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [privateRef] }, detectorSet: ['processing'] })
  ).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
  db.exec("UPDATE conversation_attachments SET removed_at=2 WHERE source_id='private'")
  expect(await sourceDetail({ ref: privateRef, conversationId: 'owner' })).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(db.prepare("SELECT count(*) AS n FROM health_checks WHERE root_id='private'").get()).toEqual({ n: 0 })
})

it('keeps transient detail metadata read-only and refuses its ended owner', async () => {
  const db = getSqlite()
  db.exec(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('temporary','TEMP ONLY','document','attachment',1,1,1); INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('temporary-owner',1,1,1); INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('temporary-owner','temporary',1)"
  )
  const temporaryRef = { ...ref, entityId: 'temporary' }
  const before = db.prepare('SELECT count(*) AS n FROM derived_payloads').get()
  expect(await sourceDetail({ ref: temporaryRef, conversationId: 'temporary-owner' })).toMatchObject({
    ok: true,
    data: {
      privacy: 'ephemeral',
      title: 'TEMP ONLY',
      coverageMeasurements: expect.arrayContaining([
        expect.objectContaining({
          metric: 'parsed',
          value: { state: 'unknown', value: null, reasonCode: 'TRANSIENT_REPRESENTATION_UNAVAILABLE' }
        })
      ])
    }
  })
  expect(db.prepare('SELECT count(*) AS n FROM derived_payloads').get()).toEqual(before)
  expect(JSON.stringify(await listSources(listing))).not.toContain('TEMP ONLY')
  db.exec("UPDATE conversations SET deleted_at=3 WHERE id='temporary-owner'")
  expect(await sourceDetail({ ref: temporaryRef, conversationId: 'temporary-owner' })).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
})

it('resumes a genuinely interrupted multi-root queue job from its atomic per-root receipt without duplicate checks', async () => {
  getSqlite().exec("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('two','second','document',1,1,1)")
  const queued = await enqueueCheck({
    scope: { type: 'current' },
    selection: { type: 'ids', refs: [ref, { ...ref, entityId: 'two' }] },
    detectorSet: ['processing']
  })
  if (!queued.ok) throw new Error('Expected queued job')
  const stop = onMainEvent('jobs:changed', () => {
    const job = getSqlite().prepare('SELECT status,progress FROM jobs WHERE id=?').get(queued.data.jobId) as {
      status: string
      progress: number
    }
    if (job.status === 'running' && job.progress >= 0.5) stopJobs()
  })
  await vi.waitFor(() => expect(getSqlite().prepare('SELECT count(*) AS n FROM health_checks').get()).toEqual({ n: 1 }), {
    timeout: 5000,
    interval: 10
  })
  stop()
  await stopJobsAndWait()
  expect(getSqlite().prepare('SELECT status FROM jobs WHERE id=?').get(queued.data.jobId)).toEqual({ status: 'running' })
  closeDatabase()
  await openDatabase()
  registerHealthCheckJob()
  startJobs()
  await vi.waitFor(
    () => expect(getSqlite().prepare('SELECT status FROM jobs WHERE id=?').get(queued.data.jobId)).toEqual({ status: 'done' }),
    { timeout: 5000, interval: 10 }
  )
  expect(getSqlite().prepare('SELECT count(*) AS n FROM health_checks').get()).toEqual({ n: 2 })
  expect(getSqlite().prepare("SELECT count(*) AS n FROM health_observations WHERE metric='check_completed'").get()).toEqual({ n: 2 })
})
it('cancels a genuinely running check before its first write and rejects queued permission drift', async () => {
  const queued = await enqueueCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing'] })
  if (!queued.ok) throw new Error('Expected queued job')
  const stop = onMainEvent('jobs:changed', () => {
    const job = getSqlite().prepare('SELECT status FROM jobs WHERE id=?').get(queued.data.jobId) as { status: string }
    if (job.status === 'running') cancelJob(queued.data.jobId)
  })
  await vi.waitFor(
    () => expect(getSqlite().prepare('SELECT status FROM jobs WHERE id=?').get(queued.data.jobId)).toEqual({ status: 'canceled' }),
    { timeout: 5000, interval: 10 }
  )
  stop()
  await stopJobsAndWait()
  expect(getSqlite().prepare('SELECT count(*) AS n FROM health_checks').get()).toEqual({ n: 0 })
  const stale = await enqueueCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing'] })
  if (!stale.ok) throw new Error('Expected queued job')
  getSqlite().exec("UPDATE sources SET ai_excluded=1 WHERE id='s'")
  startJobs()
  await vi.waitFor(
    () => expect(getSqlite().prepare('SELECT status FROM jobs WHERE id=?').get(stale.data.jobId)).toEqual({ status: 'failed' }),
    { timeout: 5000, interval: 10 }
  )
  expect(getSqlite().prepare('SELECT count(*) AS n FROM health_checks').get()).toEqual({ n: 0 })
  const row = getSqlite().prepare('SELECT kind,payload,error FROM jobs WHERE id=?').get(stale.data.jobId) as {
    kind: string
    payload: string
    error: string
  }
  expect(row.kind).toBe(HEALTH_CHECK_KIND)
  expect(row.payload).not.toContain('private-title')
  expect(row.error).toBe('HEALTH_CHECK_FAILED')
})
it('metadata execution lease cannot certify a single-input proof or use guarded commit', async () => {
  registerJobKind('health-test.metadata-owner', {
    executionOwner: true,
    title: () => 'Lease test',
    run: async (_payload, ctx) => {
      expect(ctx.executionLease).toBeDefined()
      expect(() => assertJobExecution(ctx.executionLease!, getSqlite(), 'registered', 'metadata')).not.toThrow()
      expect(() => assertJobExecution(ctx.executionLease!, getSqlite(), 'registered')).toThrow('STALE_INPUT')
      expect(() => ctx.commit!(() => ({ completed: 1 }))).toThrow('STALE_INPUT')
      return { checked: true }
    }
  })
  const id = enqueue('health-test.metadata-owner', {})
  await vi.waitFor(() => expect(getSqlite().prepare('SELECT status FROM jobs WHERE id=?').get(id)).toEqual({ status: 'done' }), {
    timeout: 5000,
    interval: 10
  })
})

it('rolls back review CAS if its safe audit cannot commit', async () => {
  getSqlite().exec(
    "INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,count,reason_code,created_at) VALUES('failed','source','s','job',1,'parse','failed',1,2,NULL,'PROCESSING_FAILED',2)"
  )
  await startCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing'] })
  const listed = await listIssues(listing)
  if (!listed.ok) throw new Error('Expected issue')
  const issue = listed.data.items[0]
  getSqlite().exec(
    "CREATE TRIGGER health_test_audit_failure BEFORE INSERT ON safe_audit_payloads WHEN NEW.action='review_issue' BEGIN SELECT RAISE(ABORT,'engineering audit fault'); END"
  )
  expect(
    await reviewIssue({
      scope: { type: 'current' },
      ref: issue.ref,
      issueId: issue.id,
      expectedVersion: issue.version,
      decision: 'dismissed'
    })
  ).toMatchObject({
    ok: false,
    error: { code: 'INTERNAL', message: 'INTERNAL' }
  })
  expect(getSqlite().prepare('SELECT version,review_status,resolution FROM health_issues WHERE id=?').get(issue.id)).toEqual({
    version: issue.version,
    review_status: 'unreviewed',
    resolution: 'open'
  })
})
it('reports never-checked issue totals as unknown and returns actual queued tasks through summary', async () => {
  expect(await listIssues(listing)).toMatchObject({
    ok: true,
    data: { items: [], total: { state: 'unknown', value: null, reasonCode: 'NOT_ALL_CHECKED' } }
  })
  getSqlite().exec(
    "CREATE TRIGGER health_test_hold AFTER INSERT ON jobs WHEN NEW.kind='knowledge.health_check' BEGIN UPDATE jobs SET run_after=9999999999999 WHERE id=NEW.id; END"
  )
  const queued = await enqueueCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing'] })
  if (!queued.ok) throw new Error('Expected queued check')
  expect(await summary({ scope: listing.scope, filters: {} })).toMatchObject({
    ok: true,
    data: { vaults: [{ tasks: [{ jobId: queued.data.jobId, status: 'queued', actualTargets: [ref] }] }] }
  })
  const { taskAction } = await import('../checks')
  expect(await taskAction({ vaultId: ref.vaultId, jobId: queued.data.jobId, action: 'pause' })).toMatchObject({
    ok: false,
    error: { code: 'TASK_NOT_PAUSABLE' }
  })
  expect(await taskAction({ vaultId: ref.vaultId, jobId: queued.data.jobId, action: 'cancel' })).toMatchObject({
    ok: true,
    data: { status: 'canceled' }
  })
})

it('I1 keeps unavailable queued checks unknown on every count surface and preserves observed issues', async () => {
  const result = await startCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing'] })
  expect(result).toMatchObject({ ok: true, data: { status: 'partial' } })
  expect(getSqlite().prepare("SELECT value,reason_code FROM health_observations WHERE metric='processing'").get()).toEqual({
    value: null,
    reason_code: 'NOT_CHECKED'
  })
  expect(await listSources(listing)).toMatchObject({ ok: true, data: { items: [{ issueCount: { state: 'unknown', value: null } }] } })
  expect(await summary({ scope: listing.scope, filters: {} })).toMatchObject({
    ok: true,
    data: { vaults: [{ issueCount: { state: 'unknown', value: null } }] }
  })
  expect(await listIssues(listing)).toMatchObject({ ok: true, data: { items: [], total: { state: 'unknown', value: null } } })
  getSqlite().exec(
    "INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,count,reason_code,created_at) VALUES('failed','source','s','job',1,'parse','failed',1,2,NULL,'PROCESSING_FAILED',2)"
  )
  await startCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing', 'quality'] })
  expect(await listIssues(listing)).toMatchObject({
    ok: true,
    data: { items: [expect.objectContaining({ reasonCode: 'PROCESSING_FAILED' })], total: { state: 'unknown', value: null } }
  })
})
it('I1 preserves known zero only when the queued detector actually measured zero failures', async () => {
  getSqlite().exec(
    "INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,count,reason_code,created_at) VALUES('parsed','source','s','job',1,'parse','ready',1,2,1,'LEGACY_PARSE',2)"
  )
  expect(
    await startCheck({ scope: { type: 'current' }, selection: { type: 'ids', refs: [ref] }, detectorSet: ['processing'] })
  ).toMatchObject({
    ok: true,
    data: { status: 'complete' }
  })
  expect(getSqlite().prepare("SELECT value,denominator FROM health_observations WHERE metric='processing_failures'").get()).toEqual({
    value: 0,
    denominator: 1
  })
  expect(await listSources(listing)).toMatchObject({ ok: true, data: { items: [{ issueCount: { state: 'known', value: 0 } }] } })
  expect(await summary({ scope: listing.scope, filters: {} })).toMatchObject({
    ok: true,
    data: { vaults: [{ issueCount: { state: 'known', value: 0 } }] }
  })
  expect(await listIssues(listing)).toMatchObject({ ok: true, data: { total: { state: 'known', value: 0 } } })
})
it('I2 rejects status-filter membership after an appended causal processing fact', async () => {
  const selected = await listSources({ ...listing, filters: { status: ['unknown'] } })
  if (!selected.ok) throw new Error('Expected snapshot')
  const epoch = getSqlite().prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='s'").get()
  getSqlite().exec(
    "INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,count,reason_code,created_at) VALUES('running','source','s','job',1,'parse','running',1,NULL,NULL,NULL,1)"
  )
  expect(getSqlite().prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='s'").get()).toEqual(epoch)
  expect(await listSources({ ...listing, filters: { status: ['unknown'] } })).toMatchObject({ ok: true, data: { items: [] } })
  expect(
    await enqueueCheck({
      scope: { type: 'current' },
      selection: { type: 'filter', filterSnapshotId: selected.data.filterSnapshotId! },
      detectorSet: ['processing']
    })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(getSqlite().prepare('SELECT count(*) AS n FROM health_checks').get()).toEqual({ n: 0 })
})
it('I2 permits unchanged status-filter membership through the real queue', async () => {
  const selected = await listSources({ ...listing, filters: { status: ['unknown'] } })
  if (!selected.ok) throw new Error('Expected snapshot')
  expect(
    await startCheck({
      scope: { type: 'current' },
      selection: { type: 'filter', filterSnapshotId: selected.data.filterSnapshotId! },
      detectorSet: ['processing']
    })
  ).toMatchObject({ ok: true, data: { actualTargets: [ref] } })
})
it.each(['invalid', 'unknown'] as const)('I3 retains a known denominator when actual coverage is %s', (state) => {
  const expected = span({ kind: 'text', start: 0, end: 10 })
  const actual = span({
    kind: 'text',
    start: 0,
    end: 5,
    ...(state === 'invalid' ? { validationStatus: 'invalid' } : { precision: 'unknown' })
  })
  expect(coverageMeasurement(inventory('char', [expected]), [actual])).toEqual({
    value: { state: 'unknown', value: null, reasonCode: 'UNVERIFIED_COVERAGE_COORDINATES' },
    denominator: { state: 'known', value: 10, unit: 'char' }
  })
})
it('I3 keeps both measures unknown if the original denominator itself is invalid', () => {
  const expected = span({ kind: 'text', start: 0, end: 10, validationStatus: 'invalid' })
  expect(coverageMeasurement(inventory('char', [expected]), [span({ kind: 'text', start: 0, end: 5 })])).toEqual({
    value: { state: 'unknown', value: null, reasonCode: 'UNVERIFIED_COVERAGE_COORDINATES' },
    denominator: { state: 'unknown', value: null, reasonCode: 'UNVERIFIED_COVERAGE_COORDINATES' }
  })
})

it('aggregates full authorized format membership before fifty-row pagination', async () => {
  const db = getSqlite()
  for (let i = 0; i < 61; i++)
    db.prepare(
      "INSERT INTO sources(id,title,kind,space,original_name,accessed_at,created_at,updated_at) VALUES(?,?,'document','library',?,1,1,1)"
    ).run(`format-${i}`, `Format ${i}`, i < 53 ? 'example.pdf' : 'example.docx')
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,original_name,ai_excluded,accessed_at,created_at,updated_at) VALUES('hidden-format','hidden','document','attachment','secret.xlsx',1,1,1,1)"
  ).run()
  const page = await listSources(listing)
  expect(page).toMatchObject({ ok: true, data: { items: expect.any(Array), nextCursor: expect.any(String) } })
  if (page.ok) expect(page.data.items).toHaveLength(50)
  expect(await summary({ scope: listing.scope, filters: {} })).toMatchObject({
    ok: true,
    data: {
      vaults: [
        {
          formatCounts: [
            { format: 'document', count: { state: 'known', value: 1, unit: 'source' } },
            { format: 'docx', count: { state: 'known', value: 8, unit: 'source' } },
            { format: 'pdf', count: { state: 'known', value: 53, unit: 'source' } }
          ]
        }
      ]
    }
  })
  expect(await summary({ scope: listing.scope, filters: { format: ['pdf'] } })).toMatchObject({
    ok: true,
    data: { vaults: [{ formatCounts: [{ format: 'pdf', count: { state: 'known', value: 53, unit: 'source' } }] }] }
  })
})

const triageId = (i: number) => `019b0000-0000-7000-8000-${String(i).padStart(12, '0')}`
it('orders urgent unreviewed issues before pagination and emits review invalidation only after committed CAS', async () => {
  const db = getSqlite()
  db.prepare(
    "INSERT INTO health_checks(id,root_type,root_id,detector_version,checked_at,result_state,created_at) VALUES('triage-check','source','s','test',1,'partial',1)"
  ).run()
  for (let i = 0; i < 61; i++)
    db.prepare(
      "INSERT INTO health_issues(id,check_id,root_type,root_id,category,severity,detector_origin,review_status,resolution,availability,created_at,updated_at,reason_code,version) VALUES(?,'triage-check','source','s','processing',?,'detector','unreviewed','open','available',1,1,'PROCESSING_FAILED',0)"
    ).run(triageId(i), i === 60 ? 'error' : 'info')
  const first = await listIssues(listing)
  expect(first).toMatchObject({ ok: true, data: { items: [{ id: triageId(60) }, ...Array(49).fill(expect.anything())] } })
  const events: unknown[] = []
  const off = onMainEvent('knowledgeHealth:changed', () => events.push({}))
  try {
    expect(
      await reviewIssue({ scope: listing.scope, ref, issueId: triageId(60), decision: 'confirmed', expectedVersion: 0 })
    ).toMatchObject({ ok: true })
    expect(events).toEqual([{}])
    expect(await reviewIssue({ scope: listing.scope, ref, issueId: triageId(60), decision: 'deferred', expectedVersion: 0 })).toMatchObject(
      { ok: false }
    )
    expect(events).toHaveLength(1)
    const after = await listIssues(listing)
    if (!after.ok) throw new Error('list failed')
    expect(after.data.items[0].id).toBe(triageId(0))
    expect(db.prepare('SELECT resolution FROM health_issues WHERE id=?').get(triageId(60))).toEqual({ resolution: 'open' })
  } finally {
    off()
  }
})
