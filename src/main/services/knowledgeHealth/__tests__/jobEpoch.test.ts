import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import * as Y from 'yjs'
import { v7 as uuidv7 } from 'uuid'
const fixture = vi.hoisted(() => ({
  dir: '',
  conn: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null,
  listeners: new Map<string, (message: unknown) => void>(),
  pending: null as { id: string; task: string } | null
}))
vi.mock('../../../db', () => ({
  onDatabaseClosing: () => () => {},
  getDb: () => fixture.orm,
  getSqlite: () => fixture.conn,
  assetsDir: () => join(fixture.dir, 'vault', 'assets'),
  dataDir: () => join(fixture.dir, 'vault')
}))
vi.mock('../../../events', async (original) => ({ ...(await original<object>()) }))
vi.mock('../../ai/indexer', () => ({ requestIndex: vi.fn() }))
vi.mock('../../externalFetch', () => ({
  externalFetch: async () => ({
    status: 200,
    headers: new Headers({ 'content-type': 'text/html' }),
    text: '<html><body>downloaded output</body></html>'
  })
}))
vi.mock('../../plan/ics', () => ({ registerIcsJobs: vi.fn() }))
vi.mock('../../recognize', () => ({
  IMAGE_EXTS: new Set(),
  wakeWaitingDigests: vi.fn(),
  recordPages: vi.fn(),
  applyRecognized: vi.fn(),
  maybeAutoRecognize: vi.fn()
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getLocale: () => 'en-US', getAppPath: () => process.cwd(), isPackaged: false, once() {}, on() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  utilityProcess: {
    fork: () => ({
      on: (event: string, listener: (message: unknown) => void) => fixture.listeners.set(event, listener),
      postMessage: (message: { id: string; task: string }) => {
        if (message.task) fixture.pending = message
      },
      kill() {
        fixture.listeners.get('exit')?.(0)
      }
    })
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { RepresentationStore, type RevisionBundle } from '../../ai/representationStore'
import { createDurableRequestReader } from '../../ai/requestReader'
import { localEmbeddingProfile, freezeEmbeddingSpace, invalidateEmbeddingSpace } from '../../ai/embeddingProfile'
import type { LocalEmbeddingSession } from '../../ai/localEmbedding'
import { JobInputGuard, assertOwnedJobInput } from '../jobInput'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { purgeDerivedScope, selectedPhysicalIndex } from '../../../db/vectorIndexes'
import {
  enqueue,
  registerJobKind,
  startJobs,
  stopJobsAndWait,
  cancelJob,
  retryJob,
  patchQueuedPayload,
  pruneJobs,
  runJobNow,
  JobDeferred,
  TemporaryJobError,
  type JobContext
} from '../../jobs'
import { initializeVaultRegistry } from '../../vaults'
import * as bootConfig from '../../../lib/config'
import { registerJobKinds } from '../../jobKinds'
import { observeAttachmentChanges } from '../../attachments'
import { captureOriginal } from '../sourceInput'
import { registerRecipe, selectRecipe, readRecipeSelection } from '../processingRecipe'
import { publishIngestRevision, validateIndexMembership } from '../ingestCandidate'
import { buildIndexCandidate, publishIndexCandidate, findReusableIndexCandidate } from '../candidate'
import { emit, onMainEvent } from '../../../events'
import { enqueueIndexCandidate, enqueueIndexCandidatePublication, enqueueIngestBuilds, registerIngestJob } from '../../ai/ingestIndex'
import { createNativeNoteArtifact, buildNativeUnits } from '../../parsers/nativeUnits'
import * as textProjection from '../../parsers/textProjection'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { DOC_FIELD } from '@shared/types'
import { redactedJobFailure } from '../../jobs'
import { cleanupRetrieval } from '../../retrieval/maintenance'
let db: Database.Database
const root = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' }
let assetId: string
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-job-epoch-'))
  mkdirSync(join(fixture.dir, 'vault'))
  db = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  fixture.conn = db
  fixture.orm = drizzle(db)
  fixture.pending = null
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(fixture.dir, 'vault'), vaults: [{ id: 'vault', name: 'Fixture', path: join(fixture.dir, 'vault') }] })
  )
  assetId = createHash('sha256').update('original').digest('hex')
  const path = join(fixture.dir, 'vault', 'assets', assetId.slice(0, 2), assetId.slice(2, 4))
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, `${assetId}.txt`), 'original')
  db.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES(?,'txt',8,1)").run(assetId)
  db.prepare("INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES('source','title','file',?,1,1,1)").run(
    assetId
  )
})
afterEach(async () => {
  await stopJobsAndWait()
  db.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})
describe('actual original input mutation and processing authorities', () => {
  it('resolves only the actual source asset for an existing original proof and rejects metadata drift', async () => {
    const owner = await vi.importActual<
      typeof import('../sourceInput') & {
        readOriginalAssetPath(
          opened: { connection: Database.Database; vaultId: string },
          proof: Awaited<ReturnType<typeof captureOriginal>>['proof']
        ): { path: string; ext: string }
      }
    >('../sourceInput')
    const opened = { connection: db, vaultId: 'vault' },
      original = await captureOriginal(opened, root)
    expect(typeof owner.readOriginalAssetPath).toBe('function')
    const selected = owner.readOriginalAssetPath(opened, original.proof)
    expect(readFileSync(selected.path, 'utf8')).toBe('original')
    expect(selected.ext).toBe('txt')
    db.prepare("UPDATE sources SET title='changed' WHERE id='source'").run()
    expect(() => owner.readOriginalAssetPath(opened, original.proof)).toThrow('STALE_INPUT')
  })
  it('detects A to B to A and ignores no-op updates; receipt cannot be copied', async () => {
    const receipt = await captureOriginal({ connection: db, vaultId: 'vault' }, root)
    db.prepare("UPDATE sources SET title=title WHERE id='source'").run()
    receipt.assertCurrent()
    db.prepare("UPDATE sources SET title='other' WHERE id='source'").run()
    db.prepare("UPDATE sources SET title='title' WHERE id='source'").run()
    expect(() => receipt.assertCurrent()).toThrow('STALE_INPUT')
    const next = await captureOriginal({ connection: db, vaultId: 'vault' }, root)
    expect(next.proof.sourceEpoch).toBeGreaterThan(receipt.proof.sourceEpoch)
    expect(next.proof.snapshotHash).toBe(receipt.proof.snapshotHash)
  })
  it('rejects changed asset bytes under a declared immutable SHA256 ID', async () => {
    const receipt = await captureOriginal({ connection: db, vaultId: 'vault' }, root)
    writeFileSync(join(fixture.dir, 'vault', 'assets', assetId.slice(0, 2), assetId.slice(2, 4), `${assetId}.txt`), 'tampered')
    expect(() => receipt.assertCurrent()).toThrow('STALE_INPUT')
    await expect(captureOriginal({ connection: db, vaultId: 'vault' }, root)).rejects.toThrow('SOURCE_INTEGRITY')
  })
  it('cancels a new original capture even when the asset bytes are already verified', async () => {
    const opened = { connection: db, vaultId: 'vault' }
    const receipt = await captureOriginal(opened, root)
    receipt.assertCurrent()
    const signal = AbortSignal.abort(new Error('capture canceled'))
    await expect(captureOriginal(opened, root, signal)).rejects.toThrow('capture canceled')
  })

  it('reads native Yjs base and updates, tracking mutations independently of derived blocks', async () => {
    db.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('note','note',1,1,1,1)").run()
    const doc = new Y.Doc()
    doc.getText('body').insert(0, 'original')
    db.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run('note', Buffer.from(Y.encodeStateAsUpdate(doc)))
    const ref = { ...root, entityType: 'note' as const, entityId: 'note' }
    const receipt = await captureOriginal({ connection: db, vaultId: 'vault' }, ref)
    const before = Y.encodeStateVector(doc)
    doc.getText('body').insert(8, ' changed')
    db.prepare('INSERT INTO note_updates(note_id,"update",created_at) VALUES(?,?,1)').run(
      'note',
      Buffer.from(Y.encodeStateAsUpdate(doc, before))
    )
    expect(() => receipt.assertCurrent()).toThrow('STALE_INPUT')
    expect((await captureOriginal({ connection: db, vaultId: 'vault' }, ref)).proof.snapshotHash).not.toBe(receipt.proof.snapshotHash)
    doc.destroy()
  })
  it('keeps recipes immutable and selected revisions monotonic, including selection ABA', () => {
    expect(() => readRecipeSelection(db, 'default')).toThrow('RECIPE_UNCONFIGURED')
    const first = registerRecipe(db, { algorithm: 'semantic-v1', version: 1, parserProfileId: null, embeddingProfileId: null })
    const second = registerRecipe(db, { algorithm: 'semantic-v2', version: 1, parserProfileId: null, embeddingProfileId: null })
    selectRecipe(db, 'default', first.id)
    const original = readRecipeSelection(db, 'default')
    selectRecipe(db, 'default', second.id)
    selectRecipe(db, 'default', first.id)
    expect(readRecipeSelection(db, 'default').revision).toBeGreaterThan(original.revision)
    expect(() => db.prepare("UPDATE processing_recipes SET config='{}' WHERE id=?").run(first.id)).toThrow()
  })
})

const state = (id: string) =>
  db.prepare('SELECT status,error,result FROM jobs WHERE id=?').get(id) as { status: string; error: string | null; result: string | null }
const waitStatus = async (id: string, status: string) => vi.waitFor(() => expect(state(id).status).toBe(status))

describe('queue-owned document failure observations', () => {
  const fact = (state: 'completed' | 'failed' = 'failed') => ({
    producer: 'document-worker',
    state,
    operation: state === 'completed' ? 'docling' : 'docling-semantic',
    parentPhase: state === 'completed' ? 'VERIFY' : 'SPAWN',
    lastObservedChildPhase: state === 'completed' ? 'WRITE' : null,
    phaseSamples: state === 'completed' ? [{ phase: 'WRITE', cpuSeconds: 18, elapsedMs: 50, maxRSSBytes: 1024 }] : [],
    cpuLimitKind: state === 'completed' ? null : 'watchdog',
    cpuSeconds: state === 'completed' ? 18 : 1081.25,
    elapsedMs: state === 'completed' ? 50 : 460000,
    maxRSSBytes: state === 'completed' ? 1024 : 4294967297,
    exitCode: state === 'completed' ? 0 : null,
    exitSignal: state === 'completed' ? null : 'SIGKILL',
    componentProfileHash: 'a'.repeat(64)
  })
  type ObservedContext = JobContext & { observeAttempt?(observation: unknown): boolean }
  const prepare = (run: (_payload: unknown, ctx: ObservedContext) => Promise<unknown>) => {
    const setup = seedManifest()
    selectRecipe(db, 'document-v1', setup.recipe.id)
    registerJobKind('epoch.document-failure-observation', {
      title: () => 'document failure observation',
      input: () => ({ kind: 'parser', root, recipeSelector: 'document-v1' }),
      run
    })
    const id = enqueue('epoch.document-failure-observation', {})
    startJobs()
    return { id, setup }
  }
  const cpuFailure = () => redactedJobFailure(Object.assign(new Error('DOCUMENT_CPU_LIMIT'), { permanent: true }), 'DOCUMENT_CPU_LIMIT')

  it('retains measured failure facts after redaction and binds them to the actual final attempt', async () => {
    const { id } = prepare(async (_, ctx) => {
      ctx.observeAttempt?.(fact('completed'))
      ctx.observeAttempt?.(fact())
      throw cpuFailure()
    })
    const active = db.prepare('SELECT * FROM active_index').all()
    await waitStatus(id, 'failed')
    expect(state(id).error).toBe('DOCUMENT_CPU_LIMIT')
    const result = JSON.parse(state(id).result ?? 'null')
    expect(result).toMatchObject({
      schema: 'job-attempt-failure-v1',
      binding: { jobId: id, attempt: 1, root, sourceHash: assetId },
      completedStages: [{ operation: 'docling', cpuSeconds: 18, elapsedMs: 50 }],
      failure: { operation: 'docling-semantic', cpuSeconds: 1081.25, maxRSSBytes: 4294967297, cpuLimitKind: 'watchdog' }
    })
    const proof = db.prepare('SELECT generation,payload_hash,proof FROM job_input_proofs WHERE job_id=?').get(id) as {
      generation: string
      payload_hash: string
      proof: string
    }
    const request = db.prepare('SELECT sequence FROM job_input_requests WHERE job_id=?').get(id) as { sequence: number }
    expect(result.binding).toMatchObject({
      proofGeneration: proof.generation,
      payloadHash: proof.payload_hash,
      parserHash: JSON.parse(proof.proof).parserHash,
      requestSequence: request.sequence,
      persistenceScope: { rootType: 'source', rootId: 'source', lifecycle: '["source","source",null]' }
    })
    expect(db.prepare('SELECT * FROM active_index').all()).toEqual(active)
    expect(db.prepare('SELECT * FROM job_steps WHERE job_id=?').all(id)).toEqual([])
  })

  it('cannot sign through a cloned context, borrowed method, or arbitrary error diagnostics', async () => {
    const accepted: boolean[] = []
    const { id } = prepare(async (_, ctx) => {
      accepted.push(({ ...ctx } as ObservedContext).observeAttempt?.(fact()) ?? false)
      accepted.push(ctx.observeAttempt?.call({} as ObservedContext, fact()) ?? false)
      const error = Object.assign(new Error('DOCUMENT_CPU_LIMIT'), { permanent: true, documentDiagnostics: fact() })
      throw redactedJobFailure(error, 'DOCUMENT_CPU_LIMIT')
    })
    await waitStatus(id, 'failed')
    expect(accepted).toEqual([false, false])
    expect(state(id).result).toBeNull()
  })

  it.each(['sourceHash', 'path', 'stderr', 'cause', 'body'])(
    'rejects an injected %s without retaining any supplied fields',
    async (key) => {
      let accepted: boolean | undefined
      const { id } = prepare(async (_, ctx) => {
        accepted = ctx.observeAttempt?.({ ...fact(), [key]: 'private input' })
        throw cpuFailure()
      })
      await waitStatus(id, 'failed')
      expect(accepted).toBe(false)
      expect(state(id).result).toBeNull()
    }
  )

  it('keeps unobserved resource values null and never promotes a zero initialization to a measurement', async () => {
    const { id } = prepare(async (_, ctx) => {
      ctx.observeAttempt?.({
        ...fact(),
        parentPhase: 'ADMISSION',
        cpuLimitKind: 'remaining_budget',
        cpuSeconds: null,
        elapsedMs: null,
        maxRSSBytes: null,
        exitCode: null,
        exitSignal: null,
        componentProfileHash: null
      })
      throw cpuFailure()
    })
    await waitStatus(id, 'failed')
    expect(JSON.parse(state(id).result ?? 'null')?.failure).toMatchObject({
      cpuSeconds: null,
      maxRSSBytes: null,
      elapsedMs: null,
      exitCode: null,
      exitSignal: null
    })
  })

  it('preserves the original failure when storing the diagnostic result is rejected by SQLite', async () => {
    db.exec(
      "CREATE TEMP TRIGGER reject_diagnostic_result BEFORE UPDATE OF result ON jobs WHEN NEW.result IS NOT NULL BEGIN SELECT RAISE(ABORT,'diagnostic persistence rejected'); END"
    )
    const { id } = prepare(async (_, ctx) => {
      ctx.observeAttempt?.(fact())
      throw cpuFailure()
    })
    await waitStatus(id, 'failed')
    expect(state(id)).toEqual({ status: 'failed', error: 'DOCUMENT_CPU_LIMIT', result: null })
  })

  it('preserves actual partial cumulative phase samples including over-limit measurements and unknown values', async () => {
    const { id } = prepare(async (_, ctx) => {
      ctx.observeAttempt?.({
        ...fact(),
        lastObservedChildPhase: 'CONVERT',
        phaseSamples: [
          { phase: 'IMPORT', cpuSeconds: null, elapsedMs: 3, maxRSSBytes: null },
          { phase: 'CONVERT', cpuSeconds: 1081.25, elapsedMs: 460000, maxRSSBytes: 4294967297 }
        ]
      })
      throw cpuFailure()
    })
    await waitStatus(id, 'failed')
    expect(JSON.parse(state(id).result ?? 'null')?.failure.phaseSamples).toEqual([
      { phase: 'IMPORT', cpuSeconds: null, elapsedMs: 3, maxRSSBytes: null },
      { phase: 'CONVERT', cpuSeconds: 1081.25, elapsedMs: 460000, maxRSSBytes: 4294967297 }
    ])
  })

  it.each(['duplicate', 'phase-order', 'cpu-order', 'elapsed-order', 'rss-order', 'extra-body', 'last-phase'])(
    'rejects %s in phase evidence',
    async (fault) => {
      let accepted: boolean | undefined
      const first = { phase: 'IMPORT', cpuSeconds: 10, elapsedMs: 20, maxRSSBytes: 30 }
      const last = { phase: 'CONVERT', cpuSeconds: 11, elapsedMs: 21, maxRSSBytes: 31 }
      if (fault === 'duplicate') last.phase = 'IMPORT'
      if (fault === 'phase-order') {
        first.phase = 'CONVERT'
        last.phase = 'IMPORT'
      }
      if (fault === 'cpu-order') last.cpuSeconds = 9
      if (fault === 'elapsed-order') last.elapsedMs = 19
      if (fault === 'rss-order') last.maxRSSBytes = 29
      const { id } = prepare(async (_, ctx) => {
        accepted = ctx.observeAttempt?.({
          ...fact(),
          lastObservedChildPhase: fault === 'last-phase' ? 'WRITE' : last.phase,
          phaseSamples: [fault === 'extra-body' ? { ...first, body: 'private original' } : first, last]
        })
        throw cpuFailure()
      })
      await waitStatus(id, 'failed')
      expect(accepted).toBe(false)
      expect(state(id).result).toBeNull()
    }
  )

  it.each([NaN, Infinity, -1, Number.MAX_VALUE])(
    'rejects invalid resource measurement %s without changing the job error',
    async (cpuSeconds) => {
      let accepted: boolean | undefined
      const { id } = prepare(async (_, ctx) => {
        accepted = ctx.observeAttempt?.({ ...fact(), cpuSeconds })
        throw cpuFailure()
      })
      await waitStatus(id, 'failed')
      expect(accepted).toBe(false)
      expect(state(id)).toEqual({ status: 'failed', error: 'DOCUMENT_CPU_LIMIT', result: null })
    }
  )
  it('keeps existing job housekeeping independent of a failed diagnostic expiry write', async () => {
    const { id } = prepare(async (_, ctx) => {
      ctx.observeAttempt?.(fact())
      throw cpuFailure()
    })
    await waitStatus(id, 'failed')
    const aged = JSON.parse(state(id).result!)
    aged.createdAt = Date.now() - 31 * 86_400_000
    db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(aged), id)
    db.prepare(
      "INSERT INTO jobs(id,kind,payload,status,progress,attempts,run_after,created_at,updated_at) VALUES('old-completed-job','unrelated.completed','{}','done',1,1,0,0,0)"
    ).run()
    db.exec(
      "CREATE TEMP TRIGGER reject_diagnostic_expiry BEFORE UPDATE OF result ON jobs WHEN json_extract(CASE WHEN json_valid(OLD.result) THEN OLD.result ELSE 'null' END,'$.schema')='job-attempt-failure-v1' AND NEW.result IS NULL BEGIN SELECT RAISE(ABORT,'diagnostic expiry rejected'); END"
    )
    expect(() => pruneJobs()).not.toThrow()
    expect(db.prepare("SELECT id FROM jobs WHERE id='old-completed-job'").get()).toBeUndefined()
    expect(state(id)).toMatchObject({ status: 'failed', error: 'DOCUMENT_CPU_LIMIT', result: JSON.stringify(aged) })
    db.exec('DROP TRIGGER reject_diagnostic_expiry')
    pruneJobs()
    expect(state(id)).toEqual({ status: 'failed', error: 'DOCUMENT_CPU_LIMIT', result: null })
  })
})
it.each([
  ['jpg', 'recognition-structure', 'recognition-projection-v1'],
  ['png', 'recognition-structure', 'recognition-projection-v1'],
  ['wav', 'media-structure', 'media-projection-v1'],
  ['mp4', 'media-structure', 'media-projection-v1'],
  ['srt', 'subtitle-structure', 'subtitles-projection-v1'],
  ['vtt', 'subtitle-structure', 'subtitles-projection-v1']
])('captures the ordinary %s candidate intent with its native recipe and observation epoch', (extension, algorithm, selector) => {
  // Only enqueue metadata is exercised here; real parsing/model checks belong
  // to the format Electron matrix, not to this controlled scheduling fixture.
  db.prepare('UPDATE assets SET ext=? WHERE id=?').run(extension, assetId)
  const recipe = registerRecipe(db, { algorithm, version: 2, parserProfileId: null, embeddingProfileId: null })
  selectRecipe(db, selector, recipe.id)
  registerIngestJob()
  startJobs()
  const id = enqueueIndexCandidate({ type: 'source', id: 'source' }),
    row = db.prepare('SELECT intent FROM job_input_requests WHERE job_id=?').get(id) as { intent: string },
    intent = JSON.parse(row.intent)
  expect(intent.recipe.id).toBe(recipe.id)
  expect(intent.observation).toMatchObject({ rootEpoch: 0, assets: [] })
  expect(state(id).status).toBe('queued')
  cancelJob(id)
  expect(state(id).status).toBe('canceled')
  const before = db.prepare('SELECT count(*) n FROM jobs').get()
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  expect(() => enqueueIndexCandidate({ type: 'source', id: 'source' })).toThrow('SOURCE_UNAUTHORIZED')
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual(before)
})
const preview = (_payload: unknown, vaultId: string) => ({
  kind: 'local-preview' as const,
  root: { ...root, vaultId },
  recipe: { parseVersion: 1, worker: 'controlled-fixture' }
})
function releaseWorker() {
  const pending = fixture.pending!
  fixture.pending = null
  fixture.listeners.get('message')!({ id: pending.id, ok: true, result: [{ kind: 'paragraph', text: 'parsed original', locator: {} }] })
}
describe('real durable queue and registered source path', () => {
  it('backs off a temporary ordinary ingestion failure and publishes the same authorized original after recovery', async () => {
    const opened = { connection: db, vaultId: 'vault' }
    await textProjection.configureInstalledTextProjection(opened)
    registerIngestJob()
    const parser = vi.spyOn(textProjection, 'projectTextJob')
    parser.mockRejectedValueOnce(new TemporaryJobError('temporary resource condition'))
    parser.mockRejectedValueOnce(new TemporaryJobError('temporary resource condition'))
    try {
      enqueueIngestBuilds([{ type: 'source', id: root.entityId }])
      const row = db.prepare("SELECT id FROM jobs WHERE kind='ingest.project'").get() as { id: string }
      const read = () =>
        db.prepare('SELECT status,attempts,error,run_after-updated_at delay FROM jobs WHERE id=?').get(row.id) as { delay: number }
      startJobs()
      for (const [attempt, delay] of [
        [1, 10000],
        [2, 20000]
      ]) {
        await vi.waitFor(() => expect(read()).toMatchObject({ status: 'queued', attempts: attempt, error: 'INGEST_BUILD_FAILED' }))
        expect(read().delay).toBeGreaterThanOrEqual(delay - 100)
        expect(new RepresentationStore(opened).active()).toBeNull()
        runJobNow(row.id)
      }
      await waitStatus(row.id, 'done')
      expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='ingest.project'").get()).toEqual({ n: 1 })
      expect(db.prepare("SELECT rowid FROM rag_lexical_fts WHERE rag_lexical_fts MATCH 'original'").all()).toHaveLength(1)
    } finally {
      parser.mockRestore()
    }
  })

  it('renews an unchanged source request when the policy changes while its original bytes are still being captured', async () => {
    registerJobKinds()
    const capture = JobInputGuard.capture.bind(JobInputGuard),
      gate = vi.spyOn(JobInputGuard, 'capture').mockImplementationOnce((...args) => {
        const pending = capture(...args)
        db.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('vocabulary','生词本',1,1,1,1)").run()
        emit('notes:changed', { ids: ['vocabulary'] })
        return pending
      })
    try {
      const old = enqueue('source.segment', { sourceId: 'source' }, { dedupeKey: 'segment:source' })
      startJobs()
      await waitStatus(old, 'failed')
      expect(state(old).error).toBe('STALE_INPUT')
      expect(db.prepare('SELECT * FROM job_input_proofs WHERE job_id=?').get(old)).toBeUndefined()
      await vi.waitFor(() => expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='source.segment'").get()).toEqual({ n: 2 }))
      const fresh = db.prepare("SELECT id FROM jobs WHERE kind='source.segment' AND id<>?").get(old) as { id: string }
      await vi.waitFor(() => expect(fixture.pending?.task).toBe('segmentTextFile'))
      expect(db.prepare('SELECT * FROM source_segments').all()).toEqual([])
      releaseWorker()
      await waitStatus(fresh.id, 'done')
      expect(db.prepare('SELECT text FROM source_segments').all()).toEqual([{ text: 'parsed original' }])
    } finally {
      gate.mockRestore()
    }
  })

  it.each([false, true])(
    'starts a fresh local source parse after a vocabulary note insertion invalidates the unrelated policy epoch (local-only=%s)',
    async (localOnly) => {
      registerJobKinds()
      if (localOnly) db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
      const id = enqueue('source.segment', { sourceId: 'source' }, { dedupeKey: 'segment:source' }),
        before = db.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }
      startJobs()
      await vi.waitFor(() => expect(fixture.pending?.task).toBe('segmentTextFile'))
      db.prepare(
        "INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('vocabulary','生词本 · 英语',1,1,1,1)"
      ).run()
      emit('notes:changed', { ids: ['vocabulary'] })
      expect((db.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }).epoch).toBe(
        before.epoch + 1
      )
      releaseWorker()
      await waitStatus(id, 'failed')
      expect(state(id).error).toBe('STALE_INPUT')
      expect(db.prepare('SELECT * FROM source_segments').all()).toEqual([])
      await vi.waitFor(() => expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='source.segment'").get()).toEqual({ n: 2 }))
      const fresh = db.prepare("SELECT id FROM jobs WHERE kind='source.segment' AND id<>?").get(id) as { id: string }
      await vi.waitFor(() => expect(fixture.pending?.task).toBe('segmentTextFile'))
      releaseWorker()
      await waitStatus(fresh.id, 'done')
      expect(db.prepare('SELECT text FROM source_segments WHERE source_id=?').all('source')).toEqual([{ text: 'parsed original' }])
      expect(db.prepare('SELECT generation FROM job_input_proofs WHERE job_id=?').get(fresh.id)).not.toEqual(
        db.prepare('SELECT generation FROM job_input_proofs WHERE job_id=?').get(id)
      )
      const proof = JSON.parse((db.prepare('SELECT proof FROM job_input_proofs WHERE job_id=?').get(fresh.id) as { proof: string }).proof)
      expect(proof.persistenceScope).toBeNull()
    }
  )

  it.each(['original', 'configuration', 'deleted', 'cancel', 'newer-request'] as const)(
    'does not turn local parse recovery into renewed authority after %s changes',
    async (mutation) => {
      registerJobKinds()
      const id = enqueue('source.segment', { sourceId: 'source' }, { dedupeKey: 'segment:source' })
      startJobs()
      await vi.waitFor(() => expect(fixture.pending?.task).toBe('segmentTextFile'))
      let next: string | null = null
      if (mutation === 'original') db.prepare("UPDATE sources SET title='A changed original' WHERE id='source'").run()
      if (mutation === 'configuration') db.prepare("INSERT INTO settings(key,value) VALUES('ai','{}')").run()
      if (mutation === 'deleted') db.prepare("UPDATE sources SET deleted_at=2 WHERE id='source'").run()
      if (mutation === 'cancel') cancelJob(id)
      if (mutation === 'newer-request') next = enqueue('source.segment', { sourceId: 'source' }, { dedupeKey: 'segment:source' })
      db.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('vocabulary','生词本',1,1,1,1)").run()
      emit('notes:changed', { ids: ['vocabulary'] })
      releaseWorker()
      await waitStatus(id, mutation === 'cancel' ? 'canceled' : 'failed')
      if (next) {
        await vi.waitFor(() => expect(fixture.pending?.task).toBe('segmentTextFile'))
        releaseWorker()
        await waitStatus(next, 'done')
      }
      await stopJobsAndWait()
      expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='source.segment'").get()).toEqual({ n: next ? 2 : 1 })
      expect(db.prepare('SELECT text FROM source_segments').all()).toEqual(next ? [{ text: 'parsed original' }] : [])
    }
  )

  it('refreshes retry authority before synchronous attachment observers inspect the queued job', async () => {
    registerJobKinds()
    const id = enqueue('source.segment', { sourceId: 'source' })
    cancelJob(id)
    db.prepare("UPDATE sources SET title='updated before explicit retry' WHERE id='source'").run()
    const stop = observeAttachmentChanges()
    try {
      retryJob(id)
      expect(state(id)).toMatchObject({ status: 'queued', error: null })
      startJobs()
      await vi.waitFor(() => expect(fixture.pending?.task).toBe('segmentTextFile'))
      releaseWorker()
      await waitStatus(id, 'done')
      expect(db.prepare("SELECT text FROM source_segments WHERE source_id='source'").all()).toEqual([{ text: 'parsed original' }])
    } finally {
      stop()
    }
  })
  it('commits locally visible AI-excluded source parsing through the real registered definition', async () => {
    registerJobKinds()
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    const id = enqueue('source.segment', { sourceId: 'source' }, { dedupeKey: 'segment:source' })
    startJobs()
    await vi.waitFor(() => expect(fixture.pending?.task).toBe('segmentTextFile'))
    releaseWorker()
    await waitStatus(id, 'done')
    expect(db.prepare("SELECT text FROM source_segments WHERE source_id='source'").all()).toEqual([{ text: 'parsed original' }])
  })
  it('rejects changed source inputs after worker completion without touching segments or active index', async () => {
    registerJobKinds()
    seedManifest(false)
    const active = db.prepare('SELECT * FROM active_index').all()
    expect(active).toHaveLength(1)
    const id = enqueue('source.segment', { sourceId: 'source' })
    startJobs()
    await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
    db.prepare("UPDATE sources SET title='new input' WHERE id='source'").run()
    releaseWorker()
    await waitStatus(id, 'failed')
    expect(state(id).error).toContain('STALE_INPUT')
    expect(db.prepare('SELECT * FROM source_segments').all()).toEqual([])
    expect(db.prepare('SELECT * FROM active_index').all()).toEqual(active)
  })
  it('isolates canceled late worker and immediate retry attempts', async () => {
    registerJobKinds()
    const id = enqueue('source.segment', { sourceId: 'source' })
    startJobs()
    await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
    cancelJob(id)
    retryJob(id)
    releaseWorker()
    await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
    expect(db.prepare('SELECT * FROM source_segments').all()).toEqual([])
    releaseWorker()
    await waitStatus(id, 'done')
    expect(db.prepare('SELECT * FROM source_segments').all()).toHaveLength(1)
  })
  it('reopens the actual SQLite connection and reuses an unchanged metadata checkpoint', async () => {
    let builds = 0,
      runs = 0
    registerJobKind('epoch.resume', {
      title: () => 'resume',
      input: preview,
      run: async (_payload, ctx) => {
        runs++
        await ctx.checkpoint!('batch', async () => ({ completed: ++builds }))
        if (runs === 1) await new Promise<void>((resolve) => ctx.signal!.addEventListener('abort', () => resolve(), { once: true }))
        else return ctx.commit!(() => ({ completed: builds }))
      }
    })
    const id = enqueue('epoch.resume', {})
    startJobs()
    await vi.waitFor(() => expect(builds).toBe(1))
    await stopJobsAndWait()
    db.close()
    db = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
    fixture.conn = db
    fixture.orm = drizzle(db)
    startJobs()
    await waitStatus(id, 'done')
    expect(builds).toBe(1)
    expect(runs).toBe(2)
  })
  it('rejects persisted checkpoint after configuration changes and refuses arbitrary body JSON', async () => {
    let ctx!: JobContext, release!: () => void
    registerJobKind('epoch.stale', {
      title: () => '',
      input: preview,
      run: async (_payload, current) => {
        ctx = current
        await current.checkpoint!('batch', async () => ({ completed: 1 }))
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return current.commit!(() => ({ accepted: true }))
      }
    })
    const id = enqueue('epoch.stale', {})
    startJobs()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    await expect(ctx.checkpoint!('bad', async () => ({ completed: 1, text: 'private body' }))).rejects.toThrow(
      'CHECKPOINT_METADATA_REQUIRED'
    )
    db.prepare("INSERT INTO settings(key,value) VALUES('retrieval','{}')").run()
    release()
    await waitStatus(id, 'failed')
    expect(state(id).error).toContain('STALE_INPUT')
  })
})

function seedManifest(withRoot = true) {
  const lexicalId = uuidv7(),
    manifestId = uuidv7(),
    revisionId = uuidv7(),
    chunkId = uuidv7(),
    entryId = uuidv7(),
    parserId = uuidv7()
  const hash = payloadHash('fixture')
  db.prepare(
    "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'fixture','1','[]',?,1)"
  ).run(parserId, hash)
  const recipe = registerRecipe(db, { algorithm: 'semantic-v1', version: 1, parserProfileId: parserId, embeddingProfileId: null })
  selectRecipe(db, 'default', recipe.id)
  db.prepare(
    "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,'v1','building',1)"
  ).run(lexicalId, hash)
  if (withRoot) {
    const epoch = (
      db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='source'").get() as { epoch: number }
    ).epoch
    db.prepare(
      "INSERT INTO representation_revisions(id,root_type,root_id,original_content_hash,origin,parser_profile_id,recipe_id,source_epoch,content_hash,author,reason,created_at,updated_at,availability,payload_scope_key) VALUES(?,'source','source',?,'machine',?,?,?,?,'machine','FIXTURE',1,1,'available',?)"
    ).run(
      revisionId,
      assetId,
      parserId,
      recipe.id,
      epoch,
      hash,
      JSON.stringify(['source', 'source', JSON.stringify(['source', 'source', null])])
    )
    db.prepare(
      "INSERT INTO retrieval_chunk_revisions(id,revision_id,logical_unit_id,stable_owner_type,stable_owner_id,kind,ordinal,ordered_span_refs,relations,manual_constraint_refs,enabled,content_hash,availability,created_at) VALUES(?,?,?,'semantic_unit',?,'paragraph',0,'[]','[]','[]',1,?,'available',1)"
    ).run(chunkId, revisionId, uuidv7(), uuidv7(), hash)
    db.prepare(
      "INSERT INTO lexical_index_entries(id,lexical_index_id,chunk_revision_id,serialization_version,actual_input_hash,state,created_at) VALUES(?,?,?,'v1',?,'ready',1)"
    ).run(entryId, lexicalId, chunkId, hash)
  }
  const store = new RepresentationStore({ vaultId: 'vault', connection: db })
  store.createManifest({
    id: { vaultId: 'vault', id: manifestId },
    baseManifest: null,
    roots: withRoot ? [{ root, revision: { vaultId: 'vault', id: revisionId } }] : [],
    projectionEntries: [],
    lexicalEntries: withRoot ? [{ vaultId: 'vault', id: entryId }] : [],
    lexicalBinding: {
      lexicalIndexId: lexicalId,
      generation: 1,
      schemaHash: hash,
      serializationVersion: 'v1',
      memberHash: payloadHash(JSON.stringify(withRoot ? [entryId] : []))
    },
    vectorBinding: { state: 'vector_unavailable', reasonCode: 'NO_MODEL' },
    embeddingProfileId: null,
    compatibilityEpoch: null,
    strategyHash: hash,
    purpose: 'ingest'
  })
  db.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(manifestId)
  db.prepare("INSERT INTO active_index(key,manifest_id,sequence) VALUES('retrieval',?,1)").run(manifestId)
  return { store, manifestId, parserId, recipe }
}

describe('automatic ingest recovery after an unrelated policy change', () => {
  function preparePolicyRecovery(enabled = true) {
    const setup = seedManifest()
    selectRecipe(db, 'document-v1', setup.recipe.id)
    db.prepare("INSERT INTO conversations(id,title,created_at,updated_at) VALUES('policy-chat','chat',1,1)").run()
    db.prepare(
      "INSERT INTO messages(id,conversation_id,role,content,context,created_at,updated_at) VALUES('policy-message','policy-chat','assistant','','{}',1,1)"
    ).run()
    const contexts: JobContext[] = []
    let checkpoints = 0,
      commits = 0
    registerJobKind('epoch.policy-recovery', {
      title: () => 'controlled automatic ingest',
      restartOnPolicyChange: () => enabled,
      input: () => ({ kind: 'parser', root, recipeSelector: 'document-v1' }),
      run: async (_, ctx) => {
        contexts.push(ctx)
        await ctx.checkpoint!('parsed', async () => ({ completed: ++checkpoints }))
        await ctx.worker('controlledPolicyParse', {})
        return ctx.commit!(() => ({ committed: ++commits, policy: ctx.inputGuard!.proof.policyEpoch }))
      }
    })
    const start = (options?: { coalesceUnchangedInput?: boolean; runAfter?: number }) =>
        enqueue('epoch.policy-recovery', {}, { dedupeKey: 'policy-recovery:source', ...options }),
      updateMessage = () => {
        db.prepare('UPDATE messages SET context=? WHERE id=?').run(
          JSON.stringify({ evidenceDependencies: { provenance: 'known' }, attachmentSourceIds: ['source'] }),
          'policy-message'
        )
        emit('chat:done', {} as never)
      }
    return { contexts, start, updateMessage, counts: () => ({ checkpoints, commits }) }
  }

  it('retires the canceled worker and issues a fresh proof and checkpoint after the actual message-context policy trigger', async () => {
    const f = preparePolicyRecovery(),
      old = f.start()
    startJobs()
    await vi.waitFor(() => expect(fixture.pending?.task).toBe('controlledPolicyParse'))
    const previous = f.contexts[0],
      before = previous.inputGuard!.proof.policyEpoch
    f.updateMessage()
    expect(previous.signal?.aborted).toBe(true)
    expect(() => previous.inputGuard!.assertCurrent()).toThrow('STALE_INPUT')
    releaseWorker()
    await waitStatus(old, 'failed')
    expect(state(old).error).toBe('STALE_INPUT')
    await vi.waitFor(() => expect(f.contexts).toHaveLength(2))
    await vi.waitFor(() => expect(fixture.pending?.task).toBe('controlledPolicyParse'))
    const fresh = f.contexts[1]
    expect(fresh.jobId).not.toBe(old)
    expect(fresh.inputGuard!.proof.policyEpoch).toBe(before + 1)
    expect(f.counts()).toEqual({ checkpoints: 2, commits: 0 })
    expect(state(old).result).toBeNull()
    expect(() => previous.commit!(() => ({ committed: 'late' }))).toThrow('STALE_INPUT')
    releaseWorker()
    await waitStatus(fresh.jobId!, 'done')
    expect(f.counts()).toEqual({ checkpoints: 2, commits: 1 })
    expect(JSON.parse(state(fresh.jobId!).result!)).toEqual({ committed: 1, policy: before + 1 })
    expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='epoch.policy-recovery'").get()).toEqual({ n: 2 })
  })

  it.each(['revoked', 'original', 'configuration', 'recipe', 'cancel', 'disabled'] as const)(
    'does not renew automatic work after %s changes',
    async (mutation) => {
      const f = preparePolicyRecovery(mutation !== 'disabled'),
        old = f.start()
      startJobs()
      await vi.waitFor(() => expect(fixture.pending?.task).toBe('controlledPolicyParse'))
      if (mutation === 'revoked') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
      if (mutation === 'original') db.prepare("UPDATE sources SET title='new original' WHERE id='source'").run()
      if (mutation === 'configuration') db.prepare("INSERT INTO settings(key,value) VALUES('ai','{}')").run()
      if (mutation === 'recipe') {
        const next = registerRecipe(db, {
          ...readRecipeSelection(db, 'document-v1').config,
          version: 2
        })
        selectRecipe(db, 'document-v1', next.id)
      }
      if (mutation === 'cancel') cancelJob(old)
      f.updateMessage()
      releaseWorker()
      await waitStatus(old, mutation === 'cancel' ? 'canceled' : 'failed')
      expect(f.contexts).toHaveLength(1)
      expect(f.counts()).toEqual({ checkpoints: 1, commits: 0 })
      expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='epoch.policy-recovery'").get()).toEqual({ n: 1 })
    }
  )

  it('does not supersede a newer queued request when the old worker returns', async () => {
    const f = preparePolicyRecovery(),
      old = f.start()
    startJobs()
    await vi.waitFor(() => expect(fixture.pending?.task).toBe('controlledPolicyParse'))
    const current = f.start()
    expect(current).not.toBe(old)
    f.updateMessage()
    releaseWorker()
    await waitStatus(old, 'failed')
    await vi.waitFor(() => expect(f.contexts).toHaveLength(2))
    await vi.waitFor(() => expect(fixture.pending?.task).toBe('controlledPolicyParse'))
    expect(f.contexts[1].jobId).toBe(current)
    releaseWorker()
    await waitStatus(current, 'done')
    expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='epoch.policy-recovery'").get()).toEqual({ n: 2 })
  })

  it('coalesces an unchanged running input and still supersedes it after an original changes', async () => {
    const f = preparePolicyRecovery(),
      options = { coalesceUnchangedInput: true },
      old = f.start(options)
    startJobs()
    await vi.waitFor(() => expect(fixture.pending?.task).toBe('controlledPolicyParse'))
    expect(f.start(options)).toBe(old)

    db.prepare("UPDATE sources SET title='new original' WHERE id='source'").run()
    const current = f.start({ ...options, runAfter: Date.now() + 60_000 })
    expect(current).not.toBe(old)
    releaseWorker()
    await waitStatus(old, 'failed')
    expect(f.counts().commits).toBe(0)

    runJobNow(current)
    await vi.waitFor(() => expect(fixture.pending?.task).toBe('controlledPolicyParse'))
    releaseWorker()
    await waitStatus(current, 'done')
    expect(f.counts().commits).toBe(1)
  })
})
describe('strict derived proof and commit authority', () => {
  it('rechecks actual selected recipe and refuses copied or stale guards at the store boundary', async () => {
    const fixture = seedManifest()
    const input = {
      kind: 'derived' as const,
      root,
      recipeSelector: 'default',
      access: { purpose: 'semantic_judgment' as const, sink: { type: 'local' as const }, conversationId: null },
      scope: {
        manifestId: fixture.manifestId,
        requestedHardScope: [root],
        conversationId: null,
        purpose: 'semantic_judgment' as const,
        sink: { type: 'local' as const },
        queryEmbeddingSink: null,
        constraints: []
      }
    }
    const guard = await JobInputGuard.capture({ vaultId: 'vault', connection: db }, input)
    guard.assertCurrent()
    expect(Object.isFrozen(guard.proof.original.root)).toBe(true)
    expect(Object.isFrozen(guard)).toBe(true)
    expect(() => assertOwnedJobInput(guard, db, 'other-vault', { jobId: 'unissued' })).toThrow('STALE_INPUT')
    expect(Reflect.set(guard, 'check', () => {})).toBe(false)
    expect(() => Reflect.construct(JobInputGuard, [Symbol('fake'), db, guard.proof, () => {}])).toThrow('STALE_INPUT')
    const next = registerRecipe(db, { algorithm: 'semantic-v2', version: 1, parserProfileId: fixture.parserId, embeddingProfileId: null })
    selectRecipe(db, 'default', next.id)
    expect(() => guard.assertCurrent()).toThrow('STALE_INPUT')
    const active = fixture.store.active()
    const request = {
      publication: { vaultId: 'vault', id: uuidv7() },
      manifest: { vaultId: 'vault', id: fixture.manifestId },
      expectedActive: active,
      proof: {
        memberHash: payloadHash('fixture'),
        strategyHash: payloadHash('fixture'),
        policyEpoch: guard.proof.policyEpoch,
        permissionHash: payloadHash('fixture'),
        sourceEpochs: []
      },
      actor: 'fixture',
      reasonCode: 'FIXTURE',
      gateRun: null,
      preview: null,
      rollbackOf: null
    }
    const validator = {
      validate: () => {
        throw new Error('MUST_NOT_REACH_PUBLICATION')
      }
    }
    expect(() => fixture.store.activateGuarded(request, [guard], validator, { jobId: 'unissued' })).toThrow('STALE_INPUT')
    expect(() => fixture.store.activateGuarded(request, [{ ...guard } as JobInputGuard], validator, { jobId: 'unissued' })).toThrow(
      'STALE_INPUT'
    )
    expect(fixture.store.active()).toEqual(active)
  })
  it('keeps recipe registration separate from AI permission and policy changes revoke the proof', async () => {
    const fixture = seedManifest()
    const input = {
      kind: 'derived' as const,
      root,
      recipeSelector: 'default',
      access: { purpose: 'semantic_judgment' as const, sink: { type: 'local' as const }, conversationId: null },
      scope: {
        manifestId: fixture.manifestId,
        requestedHardScope: [root],
        conversationId: null,
        purpose: 'semantic_judgment' as const,
        sink: { type: 'local' as const },
        queryEmbeddingSink: null,
        constraints: []
      }
    }
    const guard = await JobInputGuard.capture({ vaultId: 'vault', connection: db }, input)
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    expect(() => guard.assertCurrent()).toThrow('STALE_INPUT')
    await expect(JobInputGuard.capture({ vaultId: 'vault', connection: db }, input)).rejects.toThrow('SOURCE_UNAUTHORIZED')
  })
})

describe('additional commit and restart races', () => {
  it.each([false, true])('notifies observers about committed file segments only (fault=%s)', async (fault) => {
    registerJobKinds()
    const id = enqueue('source.segment', { sourceId: root.entityId }),
      visible: boolean[] = [],
      stop = onMainEvent('segments:changed', () => {
        if (db.prepare('SELECT 1 FROM source_segments WHERE source_id=?').get(root.entityId)) visible.push(db.inTransaction)
      })
    if (fault) {
      db.exec(`CREATE TABLE failed_parse_commit(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TEMP TRIGGER fail_parse_commit AFTER UPDATE OF parse_version ON sources
        BEGIN INSERT INTO failed_parse_commit VALUES('absent-parse-parent'); END;`)
    }
    try {
      startJobs()
      await vi.waitFor(() => expect(fixture.pending?.task).toBe('segmentTextFile'))
      releaseWorker()
      if (fault) {
        await vi.waitFor(() => expect(state(id).error).toContain('FOREIGN KEY constraint failed'))
        expect(db.prepare('SELECT COUNT(*) n FROM source_segments').get()).toEqual({ n: 0 })
        expect(visible).toEqual([])
      } else {
        await waitStatus(id, 'done')
        expect(visible).toEqual([false])
      }
    } finally {
      stop()
    }
  })

  it.each([false, true])(
    'filed webpage fetch with live attachment observers defers notifications until its commit (fault=%s)',
    async (fault) => {
      registerJobKinds()
      const inbox = await import('../../inbox'),
        { canReadSource } = await import('../../attachmentsAccess'),
        item = inbox.create({ kind: 'clip', text: 'Filed webpage', origin: { url: 'https://fixture.invalid/page' } }),
        filed = await inbox.accept(item.id, { action: 'save_source' }),
        sourceId = filed.filedTo!.sourceIds![0],
        id = (db.prepare("SELECT id FROM jobs WHERE kind='source.fetch' AND dedupe_key=?").get('fetch:' + sourceId) as { id: string }).id,
        previous = db.prepare('SELECT * FROM sources WHERE id=?').get(sourceId),
        sourceNotifications: boolean[] = [],
        doneNotifications: boolean[] = [],
        stopSegments = onMainEvent('segments:changed', () => {
          if (db.prepare('SELECT 1 FROM source_segments WHERE source_id=?').get(sourceId)) sourceNotifications.push(db.inTransaction)
        }),
        stopJobs = onMainEvent('jobs:changed', () => {
          if (state(id).status === 'done') doneNotifications.push(db.inTransaction)
        }),
        stopAttachments = observeAttachmentChanges()
      if (fault) {
        db.exec('CREATE TABLE failed_fetch_commit(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED)')
        db.exec(
          "CREATE TEMP TRIGGER fail_fetch_commit AFTER UPDATE OF asset_id ON sources WHEN NEW.id='" +
            sourceId +
            "' AND NEW.asset_id IS NOT NULL BEGIN INSERT INTO failed_fetch_commit VALUES('absent-fetch-parent'); END"
        )
      }
      try {
        expect(canReadSource(sourceId, null)).toBe(true)
        startJobs()
        await vi.waitFor(() => expect(fixture.pending?.task).toBe('parseHtml'))
        fixture.listeners.get('message')!({
          id: fixture.pending!.id,
          ok: true,
          result: { title: 'Downloaded webpage', segments: [{ kind: 'paragraph', text: 'Actual fetched text', locator: {} }] }
        })
        fixture.pending = null
        if (fault) {
          await vi.waitFor(() => expect(state(id).error).toContain('FOREIGN KEY constraint failed'))
          expect(db.prepare('SELECT * FROM sources WHERE id=?').get(sourceId)).toEqual(previous)
          expect(db.prepare('SELECT * FROM source_segments WHERE source_id=?').all(sourceId)).toEqual([])
          expect(sourceNotifications).toEqual([])
          expect(doneNotifications).toEqual([])
        } else {
          await waitStatus(id, 'done')
          expect(db.prepare('SELECT asset_id FROM sources WHERE id=?').get(sourceId)).not.toEqual({ asset_id: null })
          expect(db.prepare('SELECT text FROM source_segments WHERE source_id=?').all(sourceId)).toEqual([{ text: 'Actual fetched text' }])
          expect(sourceNotifications).toEqual([false])
          expect(doneNotifications).toEqual([false])
        }
        expect(canReadSource(sourceId, null)).toBe(true)
      } finally {
        stopSegments()
        stopJobs()
        stopAttachments()
      }
    }
  )
  it('fetch validates old inputs while atomically committing its newly verified output', async () => {
    registerJobKinds()
    db.prepare("UPDATE sources SET url='https://fixture.invalid/source' WHERE id='source'").run()
    const old = assetId
    const id = enqueue('source.fetch', { sourceId: 'source' })
    startJobs()
    await vi.waitFor(() => expect(fixture.pending?.task).toBe('parseHtml'))
    expect((db.prepare("SELECT asset_id FROM sources WHERE id='source'").get() as { asset_id: string }).asset_id).toBe(old)
    fixture.listeners.get('message')!({
      id: fixture.pending!.id,
      ok: true,
      result: { title: 'downloaded title', segments: [{ kind: 'paragraph', text: 'downloaded output', locator: {} }] }
    })
    fixture.pending = null
    await waitStatus(id, 'done')
    expect((db.prepare("SELECT asset_id FROM sources WHERE id='source'").get() as { asset_id: string }).asset_id).not.toBe(old)
    await stopJobsAndWait()
    startJobs()
    expect(state(id).status).toBe('done')
    expect(fixture.pending).toBeNull()
  })
  it('external edits before fetch commit preserve old pointer, original segments and active index', async () => {
    registerJobKinds()
    seedManifest(false)
    db.prepare("UPDATE sources SET url='https://fixture.invalid/source' WHERE id='source'").run()
    const active = db.prepare('SELECT * FROM active_index').all()
    const id = enqueue('source.fetch', { sourceId: 'source' })
    startJobs()
    await vi.waitFor(() => expect(fixture.pending?.task).toBe('parseHtml'))
    db.prepare("UPDATE sources SET url='https://fixture.invalid/new' WHERE id='source'").run()
    fixture.listeners.get('message')!({ id: fixture.pending!.id, ok: true, result: { title: 'old output', segments: [] } })
    fixture.pending = null
    await waitStatus(id, 'failed')
    expect(state(id).error).toContain('STALE_INPUT')
    expect((db.prepare("SELECT asset_id FROM sources WHERE id='source'").get() as { asset_id: string }).asset_id).toBe(assetId)
    expect(db.prepare('SELECT * FROM active_index').all()).toEqual(active)
  })
  it('rejects an interrupted checkpoint when original input changes before restart', async () => {
    let builds = 0
    registerJobKind('epoch.restart-stale', {
      title: () => '',
      input: preview,
      run: async (_payload, ctx) => {
        await ctx.checkpoint!('batch', async () => ({ completed: ++builds }))
        await new Promise<void>((resolve) => ctx.signal!.addEventListener('abort', () => resolve(), { once: true }))
      }
    })
    const id = enqueue('epoch.restart-stale', {})
    startJobs()
    await vi.waitFor(() => expect(builds).toBe(1))
    await stopJobsAndWait()
    db.prepare("UPDATE sources SET title='changed while stopped' WHERE id='source'").run()
    startJobs()
    await waitStatus(id, 'failed')
    expect(builds).toBe(1)
    expect(state(id).error).toContain('STALE_INPUT')
  })
  it('invalidates a selected embedding space on observed drift with unchanged dimensions and model strings', async () => {
    const setup = seedManifest()
    // Synthetic profile metadata only; no model session or inference is asserted.
    const profile = localEmbeddingProfile({
      artifactHash: 'a'.repeat(64),
      runtimeHash: 'b'.repeat(64),
      configurationIdentity: 'fixture-runtime',
      maxInputTokens: { state: 'known', value: 8192 }
    } as LocalEmbeddingSession)
    const space = freezeEmbeddingSpace(db, profile)
    const recipe = registerRecipe(db, {
      algorithm: 'semantic-v1',
      version: 1,
      parserProfileId: setup.parserId,
      embeddingProfileId: space.profile.id
    })
    selectRecipe(db, 'default', recipe.id)
    const input = {
      kind: 'derived' as const,
      root,
      recipeSelector: 'default',
      access: { purpose: 'semantic_judgment' as const, sink: { type: 'local' as const }, conversationId: null },
      scope: {
        manifestId: setup.manifestId,
        requestedHardScope: [root],
        conversationId: null,
        purpose: 'semantic_judgment' as const,
        sink: { type: 'local' as const },
        queryEmbeddingSink: null,
        constraints: []
      }
    }
    const guard = await JobInputGuard.capture({ vaultId: 'vault', connection: db }, input)
    invalidateEmbeddingSpace(db, space)
    expect(() => guard.assertCurrent()).toThrow('STALE_INPUT')
    await expect(JobInputGuard.capture({ vaultId: 'vault', connection: db }, input)).rejects.toThrow('EMBEDDING_SPACE_UNVERIFIED')
  })
})

describe('terminal attempts and source counter integrity', () => {
  it('retains tombstones, blocks epoch reset/replace and detects note/source key separation', () => {
    const before = db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='source'").get()
    expect(() => db.prepare("UPDATE source_input_epochs SET epoch=0 WHERE root_type='source' AND root_id='source'").run()).toThrow()
    expect(() => db.prepare("INSERT OR REPLACE INTO source_input_epochs VALUES('source','source',0)").run()).toThrow()
    expect(() => db.prepare("DELETE FROM source_input_epochs WHERE root_id='source'").run()).toThrow()
    db.prepare(
      "INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('source','same ID different root',1,1,1,1)"
    ).run()
    expect(db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='source'").get()).toEqual(before)
    expect(db.prepare("SELECT * FROM source_input_epochs WHERE root_id='source'").all()).toHaveLength(2)
  })
  it('cancellation at the commit boundary prevents writes and late old contexts remain invalid', async () => {
    let context!: JobContext,
      release!: () => void,
      wrote = false
    registerJobKind('epoch.commit-cancel', {
      title: () => '',
      input: preview,
      run: async (_payload, ctx) => {
        context = ctx
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return ctx.commit!(() => {
          wrote = true
          return { completed: 1 }
        })
      }
    })
    const id = enqueue('epoch.commit-cancel', {})
    startJobs()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    cancelJob(id)
    release()
    await stopJobsAndWait()
    expect(wrote).toBe(false)
    expect(state(id).status).toBe('canceled')
    expect(() => context.commit!(() => ({ completed: 2 }))).toThrow()
  })
  it('never lets a running old request overwrite a newer queued request', async () => {
    registerJobKinds()
    const first = enqueue('source.segment', { sourceId: 'source' }, { dedupeKey: 'segment:source' })
    startJobs()
    await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
    const next = enqueue('source.segment', { sourceId: 'source' }, { dedupeKey: 'segment:source' })
    expect(next).not.toBe(first)
    releaseWorker()
    await waitStatus(first, 'failed')
    expect(db.prepare('SELECT * FROM source_segments').all()).toEqual([])
    await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
    releaseWorker()
    await waitStatus(next, 'done')
  })
  it('retries terminal sealed candidates with a new linked identity and leaves old membership sealed', async () => {
    const setup = seedManifest(),
      input = candidateInput(setup)
    const failed = setup.store.createManifest(input)
    db.prepare("UPDATE index_manifests SET state='failed' WHERE id=?").run(failed.ref.id)
    await withQueueContext(setup, async (ctx) => {
      const next = setup.store.createRetryManifest(
        failed.ref,
        { ...input, id: { vaultId: 'vault', id: uuidv7() } },
        [ctx.inputGuard!],
        ctx.executionLease!
      )
      expect(next.ref.id).not.toBe(failed.ref.id)
      expect(setup.store.getManifest(failed.ref).state).toBe('failed')
      expect(db.prepare('SELECT previous_manifest_id FROM manifest_retry_links WHERE manifest_id=?').get(next.ref.id)).toEqual({
        previous_manifest_id: failed.ref.id
      })
      expect(() =>
        setup.store.createRetryManifest(
          next.ref,
          { ...input, id: { vaultId: 'vault', id: uuidv7() } },
          [ctx.inputGuard!],
          ctx.executionLease!
        )
      ).toThrow('TERMINAL_RETRY_REQUIRED')
      expect(() => db.prepare("UPDATE index_manifests SET state='building' WHERE id=?").run(failed.ref.id)).toThrow()
    })
  })
})

it('treats explicit retry of an older job ID as a new intent after a later job completed', async () => {
  let commits = 0
  registerJobKind('epoch.retry-order', {
    title: () => '',
    input: preview,
    run: async (_payload, ctx) => ctx.commit!(() => ({ completed: ++commits }))
  })
  const first = enqueue('epoch.retry-order', {}, { dedupeKey: 'retry-order' })
  startJobs()
  await waitStatus(first, 'done')
  const next = enqueue('epoch.retry-order', {}, { dedupeKey: 'retry-order' })
  await waitStatus(next, 'done')
  retryJob(first)
  await waitStatus(first, 'done')
  expect(commits).toBe(3)
})

it('retains the newest intent after pruning its terminal job, preventing older work from publishing', async () => {
  let release!: () => void
  registerJobKind<{ wait: boolean }>('epoch.pruned-order', {
    title: () => '',
    input: preview,
    run: async (payload, ctx) => {
      if (payload.wait)
        await new Promise<void>((resolve) => {
          release = resolve
          ctx.signal!.addEventListener('abort', () => resolve(), { once: true })
        })
      return ctx.commit!(() => ({ completed: 1 }))
    }
  })
  const first = enqueue('epoch.pruned-order', { wait: true }, { dedupeKey: 'pruned-order' })
  startJobs()
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  const next = enqueue('epoch.pruned-order', { wait: false }, { dedupeKey: 'pruned-order' })
  await waitStatus(next, 'done')
  db.prepare('UPDATE jobs SET updated_at=0 WHERE id=?').run(next)
  pruneJobs()
  expect(db.prepare('SELECT 1 FROM jobs WHERE id=?').get(next)).toBeUndefined()
  expect(db.prepare('SELECT 1 FROM job_input_requests WHERE job_id=?').get(next)).toBeDefined()
  release()
  await waitStatus(first, 'failed')
})
it('advances request order only for new intent and rolls back enqueue on ordinal overflow', () => {
  registerJobKind('epoch.queued-order', { title: () => '', input: preview, run: async () => ({}) })
  const id = enqueue('epoch.queued-order', { value: 1 }, { dedupeKey: 'queued-order', runAfter: Date.now() + 60_000 })
  const order = () => (db.prepare('SELECT sequence FROM job_input_requests WHERE job_id=?').get(id) as { sequence: number }).sequence
  const initial = order()
  expect(enqueue('epoch.queued-order', { value: 1 }, { dedupeKey: 'queued-order' })).toBe(id)
  expect(patchQueuedPayload(id, { value: 1 })).toBe(false)
  expect(order()).toBe(initial)
  expect(patchQueuedPayload(id, { value: 2 })).toBe(true)
  expect(order()).toBeGreaterThan(initial)
  const count = db.prepare('SELECT count(*) AS n FROM jobs').get()
  db.prepare("UPDATE sqlite_sequence SET seq=9007199254740991 WHERE name='job_input_requests'").run()
  expect(() => enqueue('epoch.queued-order', {})).toThrow()
  expect(db.prepare('SELECT count(*) AS n FROM jobs').get()).toEqual(count)
})

it('local preview follows actual attachment lifetime without treating AI exclusion as its permission', async () => {
  db.prepare("UPDATE sources SET space='attachment',ai_excluded=1 WHERE id='source'").run()
  await expect(JobInputGuard.capture({ vaultId: 'vault', connection: db }, preview({}, 'vault'))).rejects.toThrow('SOURCE_UNAUTHORIZED')
  db.prepare(
    "INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('incognito-draft:fixture','source',1)"
  ).run()
  const guard = await JobInputGuard.capture({ vaultId: 'vault', connection: db }, preview({}, 'vault'))
  guard.assertCurrent()
  db.prepare("UPDATE conversation_attachments SET removed_at=2 WHERE source_id='source'").run()
  expect(() => guard.assertCurrent()).toThrow('STALE_INPUT')
})
it('refuses persistent derived work in a real incognito ownership context', async () => {
  const setup = seedManifest()
  db.prepare("UPDATE sources SET space='attachment' WHERE id='source'").run()
  db.prepare("INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('private-chat',1,1,1)").run()
  db.prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('private-chat','source',1)").run()
  const input = {
    kind: 'derived' as const,
    root,
    recipeSelector: 'default',
    access: { purpose: 'semantic_judgment' as const, sink: { type: 'local' as const }, conversationId: 'private-chat' },
    scope: {
      manifestId: setup.manifestId,
      requestedHardScope: [root],
      conversationId: 'private-chat',
      purpose: 'semantic_judgment' as const,
      sink: { type: 'local' as const },
      queryEmbeddingSink: null,
      constraints: []
    }
  }
  await expect(JobInputGuard.capture({ vaultId: 'vault', connection: db }, input)).rejects.toThrow('SOURCE_UNAUTHORIZED')
  expect(db.prepare('SELECT * FROM job_input_proofs').all()).toEqual([])
})

it('a changed queued intent discards the prior deferred proof and checkpoint before fresh execution', async () => {
  let builds = 0
  registerJobKind<{ value: number }>('epoch.patch-resume', {
    title: () => '',
    input: preview,
    run: async (payload, ctx) => {
      await ctx.checkpoint!('batch', async () => ({ completed: ++builds }))
      if (payload.value === 1) throw new JobDeferred(60_000, 'yield')
      return ctx.commit!(() => ({ completed: builds }))
    }
  })
  const id = enqueue('epoch.patch-resume', { value: 1 })
  startJobs()
  await vi.waitFor(() => expect(builds).toBe(1))
  await waitStatus(id, 'queued')
  expect(patchQueuedPayload(id, { value: 2 })).toBe(true)
  runJobNow(id)
  await waitStatus(id, 'done')
  expect(builds).toBe(2)
})

function derivedInput(manifestId: string, conversationId: string | null = null) {
  return {
    kind: 'derived' as const,
    root,
    recipeSelector: 'default',
    access: { purpose: 'semantic_judgment' as const, sink: { type: 'local' as const }, conversationId },
    scope: {
      manifestId,
      requestedHardScope: [root],
      conversationId,
      purpose: 'semantic_judgment' as const,
      sink: { type: 'local' as const },
      queryEmbeddingSink: null,
      constraints: []
    }
  }
}
function candidateInput(setup: ReturnType<typeof seedManifest>) {
  const manifest = setup.store.getManifest({ vaultId: 'vault', id: setup.manifestId })
  return {
    id: { vaultId: 'vault', id: uuidv7() },
    baseManifest: null,
    roots: manifest.roots.map((r) => ({
      root: { vaultId: 'vault', entityType: r.rootType as 'source', entityId: r.rootId },
      revision: { vaultId: 'vault', id: r.revisionId }
    })),
    projectionEntries: [],
    lexicalEntries: manifest.lexicalEntries.map((id) => ({ vaultId: 'vault', id })),
    lexicalBinding: manifest.lexicalBinding,
    vectorBinding: manifest.vectorBinding,
    embeddingProfileId: null,
    compatibilityEpoch: null,
    strategyHash: payloadHash('fixture'),
    purpose: 'ingest' as const
  }
}
it.each(['superseded', 'committed'] as const)('rejects a %s live callback at the guarded store boundary', async (phase) => {
  const setup = seedManifest()
  let context!: JobContext
  registerJobKind('epoch.store-lease', {
    title: () => '',
    input: () => derivedInput(setup.manifestId),
    run: async (_payload, ctx) => {
      context = ctx
      if (phase === 'committed') ctx.commit!(() => ({ completed: 1 }))
      await new Promise<void>((resolve) => ctx.signal!.addEventListener('abort', () => resolve(), { once: true }))
    }
  })
  const id = enqueue('epoch.store-lease', {}, { dedupeKey: 'store-lease' })
  startJobs()
  await vi.waitFor(() => expect(context?.inputGuard).toBeDefined())
  if (phase === 'superseded') enqueue('epoch.store-lease', {}, { dedupeKey: 'store-lease', runAfter: Date.now() + 60_000 })
  else expect(state(id).status).toBe('done')
  const count = db.prepare('SELECT count(*) AS n FROM index_manifests').get(),
    active = setup.store.active()
  expect(() => setup.store.createGuardedManifest(candidateInput(setup), [context.inputGuard!], context.executionLease!)).toThrow(
    'STALE_INPUT'
  )
  const revisions = db.prepare('SELECT count(*) AS n FROM representation_revisions').get()
  expect(() => setup.store.writeGuardedRevision(guardedBundle(context.inputGuard!), context.inputGuard!, context.executionLease!)).toThrow(
    'STALE_INPUT'
  )
  const empty = candidateInput(setup)
  empty.roots = []
  empty.lexicalEntries = []
  empty.lexicalBinding = { ...empty.lexicalBinding, memberHash: payloadHash('[]') }
  expect(() => setup.store.createGuardedManifest(empty, [], context.executionLease!)).toThrow('STALE_INPUT')
  const validator = {
    validate: vi.fn(() => {
      throw new Error('MUST_NOT_REACH_ACTIVATION')
    })
  }
  const request = {
    publication: { vaultId: 'vault', id: uuidv7() },
    manifest: { vaultId: 'vault', id: setup.manifestId },
    expectedActive: active,
    proof: {
      memberHash: payloadHash('fixture'),
      strategyHash: payloadHash('fixture'),
      policyEpoch: context.inputGuard!.proof.policyEpoch,
      permissionHash: payloadHash('fixture'),
      sourceEpochs: []
    },
    actor: 'fixture',
    reasonCode: 'FIXTURE',
    gateRun: null,
    preview: null,
    rollbackOf: null
  }
  expect(() => setup.store.activateGuarded(request, [context.inputGuard!], validator, context.executionLease!)).toThrow('STALE_INPUT')
  expect(() => setup.store.createRetryManifest({ vaultId: 'vault', id: setup.manifestId }, empty, [], context.executionLease!)).toThrow(
    'STALE_INPUT'
  )
  expect(validator.validate).not.toHaveBeenCalled()
  expect(db.prepare('SELECT count(*) AS n FROM representation_revisions').get()).toEqual(revisions)
  expect(db.prepare('SELECT * FROM derived_payloads').all()).toEqual([])

  expect(db.prepare('SELECT count(*) AS n FROM index_manifests').get()).toEqual(count)
  expect(setup.store.active()).toEqual(active)
})

async function withQueueContext(
  setup: ReturnType<typeof seedManifest>,
  work: (ctx: JobContext) => Promise<void>,
  conversationId: string | null = null
) {
  let current!: JobContext, release!: () => void
  const kind = `fixture.${uuidv7()}`
  registerJobKind(kind, {
    title: () => '',
    input: () => derivedInput(setup.manifestId, conversationId),
    run: async (_payload, ctx) => {
      current = ctx
      await new Promise<void>((resolve) => {
        release = resolve
        ctx.signal!.addEventListener('abort', () => resolve(), { once: true })
      })
      return { completed: 1 }
    }
  })
  const id = enqueue(kind, {})
  startJobs()
  await vi.waitFor(() => expect(current?.executionLease).toBeDefined())
  try {
    await work(current)
  } finally {
    release()
    await waitStatus(id, 'done')
  }
}
it('requires an actual confirmed correction lease before any queue can persist a human revision', async () => {
  const setup = seedManifest()
  await withQueueContext(setup, async (ctx) => {
    const bundle = guardedBundle(ctx.inputGuard!)
    bundle.origin = 'human'
    for (const node of bundle.sourceIR.nodes) for (const span of node.nativeRefs) span.view = 'corrected'
    for (const span of bundle.sourceIR.contentInventory.represented.spans) span.view = 'corrected'
    const before = db.prepare('SELECT count(*) n FROM representation_revisions').get()
    expect(() => setup.store.writeGuardedRevision(bundle, ctx.inputGuard!, ctx.executionLease!)).toThrow(
      'CORRECTION_JOB_AUTHORITY_REQUIRED'
    )
    expect(() =>
      setup.store.writeGuardedRevision(bundle, ctx.inputGuard!, ctx.executionLease!, {
        previewId: uuidv7(),
        revisionId: bundle.revision.id
      })
    ).toThrow('CORRECTION_JOB_AUTHORITY_REQUIRED')
    expect(db.prepare('SELECT count(*) n FROM representation_revisions').get()).toEqual(before)
  })
})
function guardedBundle(guard: JobInputGuard): RevisionBundle {
  const proof = guard.proof,
    root = proof.original.root,
    recipe = proof.recipe as { id: string; config: { parserProfileId: string } }
  const artifactBytes = Buffer.from('original'),
    empty = { spans: [] }
  const revisionId = uuidv7(),
    nodeId = uuidv7()
  const span = {
    rootRef: root,
    sourceSnapshotHash: proof.original.snapshotHash,
    revisionId,
    unitId: nodeId,
    view: 'machine' as const,
    location: { kind: 'source' as const, precision: 'source' as const, revisionId, validationStatus: 'verified' as const }
  }
  return {
    revision: { vaultId: 'vault', id: revisionId },
    parentRevision: null,
    scope: proof.persistenceScope!,
    origin: 'machine',
    sourceEpoch: proof.original.sourceEpoch,
    recipeId: recipe.id,
    author: 'machine',
    reasonCode: 'FIXTURE',
    artifactBytes,
    sourceIR: {
      rootRef: root,
      snapshotHash: proof.original.snapshotHash,
      parserProfileId: recipe.config.parserProfileId,
      artifactHash: payloadHash(artifactBytes),
      formatFamily: 'text',
      capabilities: {
        parse: { status: 'supported' },
        preview: { status: 'supported' },
        locate: { status: 'supported' },
        edit: { status: 'supported' }
      },
      nodes: [{ id: nodeId, parentId: null, order: 0, kind: 'paragraph', nativeRefs: [span], text: 'original' }],
      sourceMaps: [],
      contentInventory: {
        unit: 'unit',
        expected: { state: 'unknown', value: null, reasonCode: 'NO_DENOMINATOR' },
        basis: 'NATIVE_STRUCTURE',
        represented: { spans: [span] },
        lexicalIndexed: empty,
        vectorIndexed: empty,
        explicitlyExcluded: empty,
        unavailable: empty,
        unknown: empty
      },
      issues: []
    },
    units: [],
    projections: [],
    nativeMappings: []
  }
}

describe('ordinary ingest publication with real queue ownership (engineering vectors, not quality scores)', () => {
  async function withNativeNote(
    text: string,
    work: (ctx: JobContext, bundle: RevisionBundle) => Promise<unknown>,
    kind: 'plain' | 'cornell' | 'image' = 'plain'
  ) {
    const setup = seedManifest(false),
      noteId = 'actual-native-note',
      noteRoot = { vaultId: 'vault', entityType: 'note' as const, entityId: noteId },
      doc = new Y.Doc(),
      paragraph = new Y.XmlElement('paragraph')
    paragraph.setAttribute('id', uuidv7())
    if (text) {
      const value = new Y.XmlText()
      value.insert(0, text)
      paragraph.insert(0, [value])
    }
    if (kind === 'cornell') {
      const row = new Y.XmlElement('cornellRow'),
        cue = new Y.XmlElement('cornellCue'),
        body = new Y.XmlElement('cornellBody'),
        cueParagraph = new Y.XmlElement('paragraph'),
        summary = new Y.XmlElement('cornellSummary'),
        summaryParagraph = new Y.XmlElement('paragraph')
      for (const node of [row, cueParagraph, summary, summaryParagraph]) node.setAttribute('id', uuidv7())
      cue.insert(0, [cueParagraph])
      body.insert(0, [paragraph])
      row.insert(0, [cue, body])
      summary.insert(0, [summaryParagraph])
      doc.getXmlFragment(DOC_FIELD).insert(0, [row, summary])
    } else doc.getXmlFragment(DOC_FIELD).insert(0, [paragraph])
    if (kind === 'image') {
      const node = new Y.XmlElement('image')
      node.setAttribute('id', uuidv7())
      node.setAttribute('src', 'jiwei://asset/' + assetId)
      doc.getXmlFragment(DOC_FIELD).insert(1, [node])
    }
    const noteState = Y.encodeStateAsUpdate(doc)
    doc.destroy()
    db.prepare('INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,?,1,1,1,1)').run(
      noteId,
      'Actual native note'
    )
    db.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(noteId, Buffer.from(noteState))
    const space = freezeEmbeddingSpace(
        db,
        localEmbeddingProfile({
          artifactHash: 'a'.repeat(64),
          runtimeHash: 'b'.repeat(64),
          configurationIdentity: 'fixture',
          maxInputTokens: { state: 'known', value: 8192 }
        } as LocalEmbeddingSession)
      ),
      recipe = registerRecipe(db, {
        algorithm: 'native-structure',
        version: 2,
        parserProfileId: setup.parserId,
        embeddingProfileId: space.profile.id
      })
    selectRecipe(db, 'native-projection-v1', recipe.id)
    registerJobKind('fixture.native-note-publication', {
      title: () => 'actual empty native state publication',
      maxAttempts: 1,
      input: () => ({ kind: 'parser', root: noteRoot, recipeSelector: 'native-projection-v1' }),
      run: async (_, ctx) => {
        const proof = ctx.inputGuard!.proof,
          revision = { vaultId: 'vault', id: uuidv7() },
          artifact = createNativeNoteArtifact(noteId, noteState),
          parsed = buildNativeUnits(artifact, {
            rootRef: noteRoot,
            snapshotHash: proof.original.snapshotHash,
            parserProfileId: setup.parserId,
            revisionId: revision.id
          }),
          layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revision.id)
        return work(ctx, {
          revision,
          parentRevision: null,
          sourceIR: parsed.sourceIR,
          artifactBytes: artifact.bytes,
          scope: proof.persistenceScope!,
          origin: 'machine',
          sourceEpoch: proof.original.sourceEpoch,
          recipeId: recipe.id,
          author: 'ordinary-ingest',
          reasonCode: 'SOURCE_INGEST',
          units: parsed.semanticUnits.map((unit) => {
            const body = layout.content(layout.bodies.get(unit.unitId)!)
            return {
              unit,
              chunkId: uuidv7(),
              text: body,
              contentHash: payloadHash(body),
              stableOwner: { type: 'semantic_unit', id: unit.unitId }
            }
          }),
          projections: [],
          nativeMappings: []
        })
      }
    })
    const id = enqueue('fixture.native-note-publication', {})
    startJobs()
    await vi.waitFor(() => expect(state(id)).toMatchObject({ status: 'done', error: null }))
    return noteRoot
  }

  it.each(['plain', 'cornell'] as const)(
    'publishes a genuinely empty native %s note with empty vector membership instead of reporting an ingest failure',
    async (kind) => {
      const note = await withNativeNote(
        '',
        async (ctx, bundle) => {
          expect(bundle.units.length).toBeGreaterThan(0)
          expect(bundle.units.every((unit) => !unit.text.trim())).toBe(true)
          return publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, bundle, [])
        },
        kind
      )
      const active = new RepresentationStore({ connection: db, vaultId: 'vault' }).active()!
      expect(db.prepare('SELECT root_id FROM index_manifest_entries WHERE manifest_id=?').all(active.manifest.id)).toEqual([
        { root_id: note.entityId }
      ])
      expect(db.prepare('SELECT * FROM manifest_projection_members WHERE manifest_id=?').all(active.manifest.id)).toEqual([])
    }
  )

  it('still refuses zero vector membership when the actual native note contains text', async () => {
    await withNativeNote('Actual nonempty native content must not be treated as empty.', async (ctx, bundle) => {
      const active = db.prepare('SELECT * FROM active_index').all()
      await expect(publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, bundle, [])).rejects.toThrow(
        'INGEST_VECTOR_COVERAGE_MISMATCH'
      )
      expect(db.prepare('SELECT * FROM active_index').all()).toEqual(active)
      return ctx.commit!(() => ({ rejected: true }))
    })
  })

  it('does not classify an actual image-only note as an empty original', async () => {
    await withNativeNote(
      '',
      async (ctx, bundle) => {
        const active = db.prepare('SELECT * FROM active_index').all()
        expect(bundle.sourceIR.contentInventory.unavailable.spans.length).toBeGreaterThan(0)
        await expect(publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, bundle, [])).rejects.toThrow(
          'INGEST_VECTOR_COVERAGE_MISMATCH'
        )
        expect(db.prepare('SELECT * FROM active_index').all()).toEqual(active)
        return ctx.commit!(() => ({ rejected: true }))
      },
      'image'
    )
  })

  it('does not accept a parser claiming an empty note when the captured Yjs original contains text', async () => {
    await withNativeNote('Original text cannot be erased by an empty parser result.', async (ctx, bundle) => {
      const active = db.prepare('SELECT * FROM active_index').all(),
        artifact = createNativeNoteArtifact('actual-native-note', Y.encodeStateAsUpdate(new Y.Doc())),
        parsed = buildNativeUnits(artifact, {
          rootRef: bundle.sourceIR.rootRef,
          snapshotHash: artifact.sourceHash,
          parserProfileId: bundle.sourceIR.parserProfileId,
          revisionId: bundle.revision.id
        })
      bundle.sourceIR = { ...parsed.sourceIR, snapshotHash: ctx.inputGuard!.proof.original.snapshotHash }
      bundle.artifactBytes = artifact.bytes
      bundle.units = []
      await expect(publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, bundle, [])).rejects.toThrow(
        'INGEST_VECTOR_COVERAGE_MISMATCH'
      )
      expect(db.prepare('SELECT * FROM active_index').all()).toEqual(active)
      return ctx.commit!(() => ({ rejected: true }))
    })
  })

  async function owned(
    work: (
      ctx: JobContext,
      input: RevisionBundle,
      vectors: { projectionId: string; actualInputHash: string; vector: number[] }[]
    ) => Promise<void>,
    initialize = true,
    terminal: 'done' | 'canceled' | 'failed' = 'done',
    productionKind = false,
    nativeObservation = false,
    inputRoot = root
  ) {
    const selector = nativeObservation ? 'recognition-projection-v1' : 'document-projection-v1',
      setup = initialize ? seedManifest(false) : { parserId: readRecipeSelection(db, selector).config.parserProfileId! }
    if (nativeObservation && initialize) {
      setup.parserId = uuidv7()
      db.prepare(
        "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-pipeline','1',?, ?,1)"
      ).run(setup.parserId, '{"family":"recognition"}', payloadHash('engineering-native-observation-profile'))
    }
    const proposed = localEmbeddingProfile({
        artifactHash: 'a'.repeat(64),
        runtimeHash: 'b'.repeat(64),
        configurationIdentity: 'fixture',
        maxInputTokens: { state: 'known', value: 8192 }
      } as LocalEmbeddingSession),
      space = freezeEmbeddingSpace(db, proposed),
      profile = space.profile,
      recipe = !initialize
        ? readRecipeSelection(db, selector)
        : registerRecipe(db, {
            algorithm: 'document-structure',
            version: 3,
            parserProfileId: setup.parserId,
            embeddingProfileId: profile.id
          })
    selectRecipe(db, selector, recipe.id)
    let ctx!: JobContext, release!: () => void
    const kind = productionKind ? 'ingest.project' : `fixture.ingest.${uuidv7()}`
    registerJobKind(kind, {
      title: () => '',
      input: () => ({ kind: 'parser', root: inputRoot, recipeSelector: selector }),
      run: async (_, context) => {
        ctx = context
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return { completed: 1 }
      }
    })
    const id = enqueue(kind, {}, productionKind ? { dedupeKey: 'ingest:source:source' } : undefined)
    startJobs()
    await vi.waitFor(() => expect(ctx?.inputGuard).toBeDefined())
    const input = guardedBundle(ctx.inputGuard!),
      unitId = uuidv7(),
      spans = input.sourceIR.nodes[0].nativeRefs,
      actualInput = Buffer.from('complete engineering model input')
    input.units = [
      {
        unit: {
          unitId,
          revisionId: input.revision.id,
          kind: 'paragraph',
          nativeRefs: spans,
          orderedSpans: spans,
          parent: null,
          children: [],
          relations: [],
          basis: 'structure',
          manualConstraintRefs: [],
          enabled: true
        },
        chunkId: uuidv7(),
        text: 'original',
        contentHash: payloadHash('original'),
        stableOwner: { type: 'semantic_unit', id: unitId }
      }
    ]
    const modeledProjection: RevisionBundle['projections'][number] = {
      projection: {
        projectionId: uuidv7(),
        semanticUnitId: unitId,
        revisionId: input.revision.id,
        orderedSourceSpans: spans,
        contextRefs: [],
        profileId: profile.id,
        serializationVersion: 'fixture-v1',
        actualInputHash: payloadHash(actualInput),
        tokenMeasurement: { state: 'exact', tokens: 5, tokenizerId: profile.tokenizer.id, version: profile.tokenizer.version },
        coverageState: 'complete',
        indexState: 'pending'
      },
      actualInput,
      representationContextHash: payloadHash('context')
    }
    if (ctx.inputGuard!.proof.embedding) input.projections = [modeledProjection]
    const vectors = input.projections.map(({ projection }) => ({
      projectionId: projection.projectionId,
      actualInputHash: projection.actualInputHash,
      vector: [1, ...Array(767).fill(0)]
    }))
    try {
      const current = readRecipeSelection(db, selector)
      expect(ctx.inputGuard!.proof.embedding?.epoch).toBe(current.config.embeddingProfileId ? space.epochId : undefined)
      await work(ctx, input, vectors)
    } finally {
      release()
      await waitStatus(id, terminal)
    }
  }

  it('activates matching physical vectors and lexical entries only through fresh source guards', async () => {
    await owned(async (ctx, input, vectors) => {
      const result = await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
      const store = new RepresentationStore({ connection: db, vaultId: 'vault' }),
        manifest = store.getManifest(result.manifest)
      expect(store.active()!.manifest).toEqual(result.manifest)
      expect(manifest.roots.map((r) => r.revisionId)).toEqual([input.revision.id])
      expect(manifest.vectorBinding.state).toBe('available')
      // FTS is deliberately contentless; verify the actual match and its
      // versioned input binding rather than expecting it to retain text.
      expect(manifest.lexicalBinding.serializationVersion).toBe('chunk-fields-v3')
      expect(
        db
          .prepare(
            `SELECT e.chunk_revision_id,e.actual_input_hash FROM rag_lexical_fts f
        JOIN lexical_index_entries e ON e.fts_rowid=f.rowid WHERE rag_lexical_fts MATCH ?`
          )
          .all('original')
      ).toEqual([{ chunk_revision_id: input.units[0].chunkId, actual_input_hash: expect.stringMatching(/^[a-f0-9]{64}$/) }])
      expect(
        (
          db.prepare('SELECT actual_input_hash FROM lexical_index_entries WHERE chunk_revision_id=?').get(input.units[0].chunkId) as {
            actual_input_hash: string
          }
        ).actual_input_hash
      ).not.toBe(payloadHash('original'))
      const catalog = db
        .prepare('SELECT table_name FROM vector_index_catalog WHERE id=?')
        .get(manifest.vectorBinding.state === 'available' ? manifest.vectorBinding.physicalIndexId : '') as { table_name: string }
      expect(
        db
          .prepare(`SELECT rowid FROM ${catalog.table_name} WHERE embedding MATCH ? AND k=1`)
          .all(Buffer.from(new Float32Array(vectors[0].vector).buffer))
      ).toHaveLength(1)
    })
  })

  it('appends to the verified generation while retaining sibling entries and each reader’s selected rows', async () => {
    const opened = { connection: db, vaultId: 'vault' },
      store = new RepresentationStore(opened),
      sibling = { ...root, entityId: 'sibling' }
    db.prepare("INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES(?,'sibling','file',?,1,1,1)").run(
      sibling.entityId,
      assetId
    )
    let vector!: Buffer
    await owned(async (ctx, input, vectors) => {
      vector = Buffer.from(new Float32Array(vectors[0].vector).buffer)
      await publishIngestRevision(opened, ctx, input, vectors)
    })
    const first = store.getManifest(store.active()!.manifest),
      readerInput = {
        requestedHardScope: [root, sibling],
        conversationId: null,
        purpose: 'semantic_judgment' as const,
        sink: { type: 'local' as const },
        queryEmbeddingSink: { type: 'local' as const },
        constraints: []
      },
      pinned = createDurableRequestReader(opened, readerInput)
    const hits = db.transaction((reader: typeof pinned) => {
      const binding = reader.context.vectorBinding
      if (binding.state !== 'available') throw new Error('Fixture requires an indexed vector space')
      const physical = selectedPhysicalIndex(db, binding),
        eligibility = reader.eligibility('vector')
      const rows = db
        .prepare(`SELECT rowid FROM ${physical.table_name} WHERE embedding MATCH ? AND rowid IN (${eligibility.sql}) AND k=10`)
        .all(vector, ...eligibility.parameters) as { rowid: number }[]
      return rows.map((hit) => hit.rowid).sort((a, b) => a - b)
    })
    try {
      expect(hits(pinned)).toEqual([1])
      await owned(
        async (ctx, input, vectors) => {
          const registryReads = vi.spyOn(bootConfig, 'readBootConfig'),
            commit = ctx.commit!
          let commitRegistryReads: number | undefined
          const capturedCommit = vi.spyOn(ctx, 'commit').mockImplementation(<T>(write: () => T) =>
            commit(() => {
              const before = registryReads.mock.calls.length,
                value = write()
              commitRegistryReads = registryReads.mock.calls.length - before
              return value
            })
          )
          try {
            await publishIngestRevision(opened, ctx, input, vectors)
            expect(commitRegistryReads).toBe(2)
          } finally {
            capturedCommit.mockRestore()
            registryReads.mockRestore()
          }
        },
        false,
        'done',
        false,
        false,
        sibling
      )
      const second = store.getManifest(store.active()!.manifest)
      expect(db.prepare('SELECT COUNT(*) n FROM vector_index_catalog').get()).toEqual({ n: 1 })
      expect(second.projectionEntries).toContain(first.projectionEntries[0])
      expect(second.projectionEntries).toHaveLength(2)
      expect(validateIndexMembership(opened, first)).toBe(true)
      const membershipQueries = vi.spyOn(db, 'prepare')
      try {
        expect(validateIndexMembership(opened, second)).toBe(true)
        const enabledChunkReads = membershipQueries.mock.calls.filter(
          ([sql]) => sql.includes('retrieval_chunk_revisions') && sql.includes('enabled=1') && !sql.includes('retrieval_projections')
        )
        expect(enabledChunkReads).toHaveLength(1)
      } finally {
        membershipQueries.mockRestore()
      }
      expect(validateIndexMembership(opened, { ...second, roots: second.roots.slice(1) })).toBe(false)
      expect(hits(pinned)).toEqual([1])
      const current = createDurableRequestReader(opened, readerInput)
      try {
        expect(hits(current)).toEqual([1, 2])
      } finally {
        current.release()
      }
    } finally {
      pinned.release()
    }
  })

  it('publishes new keyword-only originals while retaining the previous lexical coverage and rollback vectors', async () => {
    const opened = { connection: db, vaultId: 'vault' },
      store = new RepresentationStore(opened),
      sibling = { ...root, entityId: 'keyword-source' }
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision(opened, ctx, input, vectors)
    })
    const previous = store.getManifest(store.active()!.manifest)
    const selected = readRecipeSelection(db, 'document-projection-v1')
    const lexical = registerRecipe(db, { ...selected.config, embeddingProfileId: null })
    db.prepare("INSERT INTO settings(key,value) VALUES('ai',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
      JSON.stringify({ embedding: { mode: 'off', providerId: null, model: null } })
    )
    selectRecipe(db, 'document-projection-v1', lexical.id)
    db.prepare("INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES(?,'keyword','file',?,1,1,1)").run(
      sibling.entityId,
      assetId
    )
    await owned(
      async (ctx, input, vectors) => {
        expect(vectors).toEqual([])
        await publishIngestRevision(opened, ctx, input, vectors)
      },
      false,
      'done',
      false,
      false,
      sibling
    )
    const active = store.getManifest(store.active()!.manifest)
    expect(active.roots).toEqual(expect.arrayContaining([...previous.roots]))
    expect(active.roots).toHaveLength(2)
    expect(active.vectorBinding.state).toBe('vector_unavailable')
    expect(active.projectionEntries).toEqual([])
    expect(validateIndexMembership(opened, active)).toBe(true)
    expect(validateIndexMembership(opened, previous)).toBe(true)

    const stillLexical = { ...root, entityId: 'second-keyword-source' }
    db.prepare(
      "INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES(?,'other keyword','file',?,1,1,1)"
    ).run(stillLexical.entityId, assetId)
    await owned(
      async (ctx, input, vectors) => {
        await publishIngestRevision(opened, ctx, input, vectors)
      },
      false,
      'done',
      false,
      false,
      stillLexical
    )
    db.prepare("UPDATE settings SET value=? WHERE key='ai'").run(
      JSON.stringify({ embedding: { mode: 'local', providerId: null, model: null } })
    )
    selectRecipe(db, 'document-projection-v1', selected.id)
    await owned(
      async (ctx, input, vectors) => {
        await publishIngestRevision(opened, ctx, input, vectors)
      },
      false,
      'done',
      false,
      false,
      sibling
    )
    const resumed = store.getManifest(store.active()!.manifest)
    expect(resumed.roots).toEqual(expect.arrayContaining([...previous.roots]))
    expect(resumed.roots).toHaveLength(3)
    expect(resumed.roots.some((member) => member.rootId === stillLexical.entityId)).toBe(true)
    expect(resumed.vectorBinding).toMatchObject({
      state: 'available',
      physicalIndexId: previous.vectorBinding.state === 'available' && previous.vectorBinding.physicalIndexId
    })
    expect(resumed.projectionEntries).toContain(previous.projectionEntries[0])
    expect(resumed.projectionEntries).toHaveLength(2)
    expect(validateIndexMembership(opened, resumed)).toBe(true)
  })

  it('never reassigns a collected vector’s row identity when the same source is indexed again', async () => {
    const opened = { connection: db, vaultId: 'vault' },
      store = new RepresentationStore(opened)
    let scope!: RevisionBundle['scope']
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision(opened, ctx, input, vectors)
      scope = input.scope
    })
    const first = store.getManifest(store.active()!.manifest)
    if (first.vectorBinding.state !== 'available') throw new Error('Fixture requires an indexed vector space')
    const physical = selectedPhysicalIndex(db, first.vectorBinding)
    purgeDerivedScope(db, scope)
    expect(db.prepare(`SELECT rowid FROM ${physical.table_name}`).all()).toEqual([])
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision(opened, ctx, input, vectors)
    }, false)
    expect(db.prepare(`SELECT rowid FROM ${physical.table_name}`).all()).toEqual([{ rowid: 2 }])
    expect(db.prepare('SELECT state FROM index_revision_entries WHERE id=?').get(first.projectionEntries[0])).toEqual({
      state: 'unavailable'
    })
    expect(validateIndexMembership(opened, store.getManifest(store.active()!.manifest))).toBe(true)
  })

  it('rejects a missing selected physical row even when the vector table still has the same row count', async () => {
    const opened = { connection: db, vaultId: 'vault' },
      store = new RepresentationStore(opened)
    await owned(async (ctx, input, vectors) => {
      const result = await publishIngestRevision(opened, ctx, input, vectors),
        manifest = store.getManifest(result.manifest)
      if (manifest.vectorBinding.state !== 'available') throw new Error('Fixture requires an indexed vector space')
      const physical = selectedPhysicalIndex(db, manifest.vectorBinding)
      const bytes = Buffer.from(new Float32Array(vectors[0].vector).buffer)
      expect(validateIndexMembership(opened, manifest)).toBe(true)
      db.prepare(`DELETE FROM ${physical.table_name} WHERE rowid=1`).run()
      db.prepare(`INSERT INTO ${physical.table_name}(rowid,embedding) VALUES(2,?)`).run(bytes)
      expect(validateIndexMembership(opened, manifest)).toBe(false)
    })
  })

  it('reclaims vectors of a rejected candidate only after pins release and preserves rollback rows', async () => {
    const opened = { connection: db, vaultId: 'vault' },
      store = new RepresentationStore(opened)
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision(opened, ctx, input, vectors)
    })
    const first = store.getManifest(store.active()!.manifest)
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision(opened, ctx, input, vectors)
    }, false)
    const current = store.getManifest(store.active()!.manifest)
    let candidate!: Awaited<ReturnType<typeof buildIndexCandidate>>
    await owned(async (ctx, input, vectors) => {
      candidate = await buildIndexCandidate(opened, ctx, input, vectors)
    }, false)
    const rejected = store.getManifest(candidate.manifest)
    if (rejected.vectorBinding.state !== 'available') throw new Error('Fixture requires an indexed vector space')
    const physical = selectedPhysicalIndex(db, rejected.vectorBinding),
      candidateRows = db.prepare(`SELECT rowid FROM ${physical.table_name}`)
    db.prepare("UPDATE index_manifests SET state='rejecting' WHERE id=?").run(rejected.ref.id)
    db.prepare("UPDATE index_manifests SET state='rejected' WHERE id=?").run(rejected.ref.id)
    store.releaseCandidatePin(rejected.ref)
    store.pin(rejected.ref, 'evaluation', 'evaluation-fixture')
    cleanupRetrieval()
    expect(candidateRows.all()).toEqual([{ rowid: 1 }])

    store.releasePin(rejected.ref, 'evaluation', 'evaluation-fixture')
    cleanupRetrieval()
    expect(candidateRows.all()).toEqual([])
    expect(db.prepare('SELECT state,reason_code FROM index_revision_entries WHERE id=?').get(rejected.projectionEntries[0])).toEqual({
      state: 'unavailable',
      reason_code: 'INDEX_COLLECTED'
    })
    expect(store.rollbackProvenance(first.ref).targetPublication.id).toBeTruthy()
    expect(validateIndexMembership(opened, first)).toBe(true)
    expect(validateIndexMembership(opened, current)).toBe(true)
  })

  it('rebuilds a native serving revision when only its captured observation epoch changes', async () => {
    registerIngestJob()
    db.prepare("UPDATE assets SET ext='jpg' WHERE id=?").run(assetId)
    writeFileSync(join(fixture.dir, 'vault', 'assets', assetId.slice(0, 2), assetId.slice(2, 4), `${assetId}.jpg`), 'original')
    await owned(
      async (ctx, input, vectors) => {
        expect(ctx.inputGuard!.proof.observation).toMatchObject({ rootEpoch: 0, assets: [] })
        await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
        const active = new RepresentationStore({ connection: db, vaultId: 'vault' }).active(),
          originalEpoch = db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='source'").get()
        enqueueIngestBuilds()
        expect(db.prepare("SELECT id FROM jobs WHERE kind='ingest.project' AND status='queued'").all()).toEqual([])
        db.prepare(
          "INSERT INTO source_pages(source_id,page,need,status,text,engine,updated_at) VALUES('source',1,'scan','done','Changed engineering observation','local:fixture',1)"
        ).run()
        expect(db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='source'").get()).toEqual(
          originalEpoch
        )
        enqueueIngestBuilds()
        const queued = db.prepare("SELECT id FROM jobs WHERE kind='ingest.project' AND status='queued'").all() as { id: string }[]
        expect(queued).toHaveLength(1)
        expect(new RepresentationStore({ connection: db, vaultId: 'vault' }).active()).toEqual(active)
        cancelJob(queued[0].id)
      },
      true,
      'done',
      false,
      true
    )
  })

  it('cannot retain a native revision across an observation change that leaves the original bytes untouched', async () => {
    db.prepare("UPDATE assets SET ext='jpg' WHERE id=?").run(assetId)
    writeFileSync(join(fixture.dir, 'vault', 'assets', assetId.slice(0, 2), assetId.slice(2, 4), `${assetId}.jpg`), 'original')
    let revisionId = ''
    await owned(
      async (ctx, input, vectors) => {
        await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
        revisionId = input.revision.id
      },
      true,
      'done',
      false,
      true
    )
    await owned(
      async (ctx) => {
        const opened = { connection: db, vaultId: 'vault' },
          retained = await JobInputGuard.captureRetained(opened, revisionId, ctx.signal, ctx.executionLease!)
        try {
          retained.assertCurrent()
          db.prepare(
            "INSERT INTO source_pages(source_id,page,need,status,text,engine,updated_at) VALUES('source',1,'scan','done','Changed engineering observation','local:fixture',1)"
          ).run()
          expect(() => retained.assertCurrent()).toThrow('STALE_INPUT')
          await expect(JobInputGuard.captureRetained(opened, revisionId, ctx.signal, ctx.executionLease!)).rejects.toThrow('STALE_INPUT')
        } finally {
          retained.dispose()
        }
      },
      false,
      'failed',
      false,
      true
    )
  })

  it('does not reuse a completed native candidate after an observation-only change', async () => {
    db.prepare("UPDATE assets SET ext='jpg' WHERE id=?").run(assetId)
    writeFileSync(join(fixture.dir, 'vault', 'assets', assetId.slice(0, 2), assetId.slice(2, 4), `${assetId}.jpg`), 'original')
    let candidate!: Awaited<ReturnType<typeof buildIndexCandidate>>
    await owned(
      async (ctx, input, vectors) => {
        candidate = await buildIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
      },
      true,
      'done',
      true,
      true
    )
    const opened = { connection: db, vaultId: 'vault' },
      selector = 'recognition-projection-v1'
    expect(findReusableIndexCandidate(opened, root, candidate.recipeId, selector)).toEqual(candidate)
    db.prepare(
      "INSERT INTO source_pages(source_id,page,need,status,text,engine,updated_at) VALUES('source',1,'scan','done','Changed engineering observation','local:fixture',1)"
    ).run()
    expect(findReusableIndexCandidate(opened, root, candidate.recipeId, selector)).toBeNull()
    registerIngestJob()
  })

  it('commits a separately queryable candidate without replacing or editing the serving index', async () => {
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    })
    const store = new RepresentationStore({ connection: db, vaultId: 'vault' }),
      before = store.active()!,
      serving = store.getManifest(before.manifest)
    let notifications = 0
    const stop = onMainEvent('knowledgeHealth:changed', () => {
      notifications++
      expect(store.active()).toEqual(before)
    })
    try {
      await owned(async (ctx, input, vectors) => {
        const candidate = await buildIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
        expect(candidate.state).toBe('candidate_ready')
        expect(candidate.expectedActive).toEqual(before)
        expect(candidate.manifest.id).not.toBe(before.manifest.id)
        expect(store.active()).toEqual(before)
        expect(store.getManifest(before.manifest)).toEqual(serving)
        const staged = store.getManifest(candidate.manifest)
        expect(staged.state).toBe('candidate_ready')
        expect(staged.purpose).toBe('health_correction')
        expect(staged.roots[0].revisionId).toBe(input.revision.id)
        expect(db.prepare('SELECT COUNT(*) n FROM index_publications').get()).toEqual({ n: 1 })
      }, false)
      expect(notifications).toBe(1)
    } finally {
      stop()
    }
  })

  it('binds ordinary reparsing and staged candidates to the actual serving parent without trusting an absent builder parent', async () => {
    let prior!: string
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
      prior = input.revision.id
    })
    await owned(async (ctx, input, vectors) => {
      expect(input.parentRevision).toBeNull()
      await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
      expect(db.prepare('SELECT parent_revision_id FROM representation_revisions WHERE id=?').get(input.revision.id)).toEqual({
        parent_revision_id: prior
      })
      prior = input.revision.id
    }, false)
    await owned(async (ctx, input, vectors) => {
      const before = new RepresentationStore({ connection: db, vaultId: 'vault' }).active()
      await buildIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
      expect(db.prepare('SELECT parent_revision_id FROM representation_revisions WHERE id=?').get(input.revision.id)).toEqual({
        parent_revision_id: prior
      })
      expect(new RepresentationStore({ connection: db, vaultId: 'vault' }).active()).toEqual(before)
    }, false)
  })

  it('rejects a claimed sibling parent before writing a reparse revision, vector catalog or candidate', async () => {
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    })
    await owned(async (ctx, input, vectors) => {
      input.parentRevision = { vaultId: 'vault', id: uuidv7() }
      const before = {
        active: db.prepare('SELECT * FROM active_index').all(),
        catalogs: db.prepare('SELECT id FROM vector_index_catalog ORDER BY id').all(),
        revisions: db.prepare('SELECT id FROM representation_revisions ORDER BY id').all()
      }
      await expect(buildIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, input, vectors)).rejects.toThrow(
        'INGEST_PARENT_REVISION_MISMATCH'
      )
      expect(db.prepare('SELECT * FROM active_index').all()).toEqual(before.active)
      expect(db.prepare('SELECT id FROM vector_index_catalog ORDER BY id').all()).toEqual(before.catalogs)
      expect(db.prepare('SELECT id FROM representation_revisions ORDER BY id').all()).toEqual(before.revisions)
    }, false)
  })

  it('reuses a completed current automatic candidate but not one with stale settings or source epochs', async () => {
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    })
    let candidate!: Awaited<ReturnType<typeof buildIndexCandidate>>
    await owned(
      async (ctx, input, vectors) => {
        candidate = await buildIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
      },
      false,
      'done',
      true
    )
    const opened = { connection: db, vaultId: 'vault' }
    expect(findReusableIndexCandidate(opened, root, candidate.recipeId, 'document-projection-v1')).toEqual(candidate)
    db.prepare("UPDATE jobs SET updated_at=? WHERE kind='ingest.project'").run(Date.now() - 31 * 86_400_000)
    pruneJobs()
    expect(findReusableIndexCandidate(opened, root, candidate.recipeId, 'document-projection-v1')).toEqual(candidate)
    const originalSettings = db.prepare("SELECT value FROM settings WHERE key='retrieval'").get() as { value: string } | undefined
    db.prepare(
      'INSERT INTO settings(key,value) VALUES(\'retrieval\',\'{"mode":"off"}\') ON CONFLICT(key) DO UPDATE SET value=excluded.value'
    ).run()
    expect(findReusableIndexCandidate(opened, root, candidate.recipeId, 'document-projection-v1')).toBeNull()
    if (originalSettings) db.prepare("UPDATE settings SET value=? WHERE key='retrieval'").run(originalSettings.value)
    else db.prepare("DELETE FROM settings WHERE key='retrieval'").run()
    db.prepare("UPDATE source_input_epochs SET epoch=epoch+1 WHERE root_type='source' AND root_id='source'").run()
    expect(findReusableIndexCandidate(opened, root, candidate.recipeId, 'document-projection-v1')).toBeNull()
  })

  it('deduplicates the same publication approval without discarding a newer gate or preview', async () => {
    let candidate!: Awaited<ReturnType<typeof buildIndexCandidate>>
    await owned(async (ctx, input, vectors) => {
      candidate = await buildIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    })
    // The real publication kind selects by this fixture's .txt asset. Supply
    // that selection explicitly rather than relying on an unregistered kind.
    selectRecipe(db, 'text-projection-v1', readRecipeSelection(db, 'document-projection-v1').id)
    await stopJobsAndWait()
    const ref = () => ({ vaultId: 'vault', id: uuidv7() }),
      first = { candidate, gateRun: ref(), preview: ref() },
      a = enqueueIndexCandidatePublication(first)
    expect(enqueueIndexCandidatePublication(first)).toBe(a)
    const b = enqueueIndexCandidatePublication({ ...first, preview: ref() }),
      c = enqueueIndexCandidatePublication({ ...first, gateRun: ref() })
    expect(new Set([a, b, c]).size).toBe(3)
  })

  it('does not publish a completed candidate without the real gate and publication preview', async () => {
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    })
    let candidate!: Awaited<ReturnType<typeof buildIndexCandidate>>
    await owned(async (ctx, input, vectors) => {
      candidate = await buildIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    }, false)
    const before = db.prepare('SELECT * FROM active_index').all()
    await owned(async (ctx) => {
      await expect(
        publishIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, candidate, { gateRun: null, preview: null })
      ).rejects.toThrow('HEALTH_GATE_REQUIRED')
      expect(db.prepare('SELECT * FROM active_index').all()).toEqual(before)
      expect(new RepresentationStore({ connection: db, vaultId: 'vault' }).getManifest(candidate.manifest).state).toBe('candidate_ready')
    }, false)
  })

  it('cannot relabel an unchanged source under a different parser recipe as ordinary ingestion', async () => {
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    })
    const before = db.prepare('SELECT * FROM active_index').all(),
      selected = readRecipeSelection(db, 'document-projection-v1'),
      next = registerRecipe(db, { ...selected.config, version: selected.config.version + 1 })
    selectRecipe(db, 'document-projection-v1', next.id)
    await owned(async (ctx, input, vectors) => {
      await expect(publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)).rejects.toThrow(
        'CANDIDATE_GATE_REQUIRED'
      )
      expect(db.prepare('SELECT * FROM active_index').all()).toEqual(before)
      expect(db.prepare('SELECT 1 FROM representation_revisions WHERE id=?').get(input.revision.id)).toBeUndefined()
      await buildIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
      expect(db.prepare('SELECT * FROM active_index').all()).toEqual(before)
    }, false)
  })

  // Like representationStore's storage-protocol fixture, these rows exercise
  // persisted admission/matrix/gate bindings only. No evaluation was executed
  // or scored; these fixtures are never exported as provider/quality evidence.
  function gateApproval(
    candidate: Awaited<ReturnType<typeof buildIndexCandidate>>,
    baseline = candidate.expectedActive!.manifest.id,
    binding: 'valid' | 'wrong_role' | 'wrong_manifest' | 'wrong_strategy' | 'legacy' | 'wrong_confirmation' = 'valid'
  ) {
    const row = (table: string, fields: Record<string, unknown>) => {
      const values = { id: uuidv7(), created_at: Date.now(), ...fields }
      db.prepare(
        `INSERT INTO ${table}(${Object.keys(values)
          .map((key) => `"${key}"`)
          .join(',')}) VALUES(${Object.keys(values)
          .map(() => '?')
          .join(',')})`
      ).run(...Object.values(values))
      return values.id
    }
    const fixtureVersion = 'queue-publication-storage-protocol-v1',
      fixtureHash = payloadHash(fixtureVersion),
      dataset = row('eval_datasets', { name: 'queue-protocol-fixture', updated_at: 1 }),
      version = row('eval_dataset_versions', {
        dataset_id: dataset,
        version: 1,
        collection_hash: fixtureHash,
        state: 'draft',
        annotation_provenance: '{}'
      }),
      caseId = row('eval_cases', {
        version_id: version,
        scenario: 'protocol',
        format: 'text',
        scope: '{}',
        expected_atom_refs: '[]',
        must_pass: 1,
        author: 'engineering-fixture',
        status: 'confirmed',
        availability: 'unavailable'
      })
    db.prepare("UPDATE eval_dataset_versions SET frozen_at=1,state='frozen' WHERE id=?").run(version)
    const policy = row('quality_gate_policies', {
        policy_version: fixtureVersion,
        mandatory_checks: '[]',
        must_pass_case_rules: '{}',
        scenario_thresholds: '{}',
        sample_rules: '{}'
      }),
      admittedAt = Date.now(),
      admission = row('change_previews', {
        action: 'evaluate',
        content_hash: fixtureHash,
        permission_hash: candidate.permissionHash,
        config_hash: candidate.strategyHash,
        created_at: admittedAt,
        expires_at: admittedAt + 600000,
        consumed_at: admittedAt,
        availability: 'available'
      }),
      configurationId = uuidv7(),
      plan = row('eval_plans', {
        dataset_version_id: version,
        configurations: JSON.stringify([
          {
            id: configurationId,
            role: binding === 'wrong_role' ? 'baseline' : 'candidate',
            manifestId: binding === 'wrong_manifest' ? candidate.expectedActive!.manifest.id : candidate.manifest.id,
            strategyHash: binding === 'wrong_strategy' ? payloadHash('different-candidate-strategy') : candidate.strategyHash,
            modelProfileId: null,
            controlHash: fixtureHash
          }
        ]),
        baseline_manifest_id: baseline,
        candidate_manifest_id: candidate.manifest.id,
        model_hash: null,
        strategy_hash: payloadHash(JSON.stringify([candidate.strategyHash])),
        control_hash: fixtureHash,
        repetitions: 1,
        budget: '{}',
        matrix_hash: payloadHash('fixture'),
        result_selection_policy: '{"selection":"first_valid_completion"}',
        model_profile_id: null,
        metric_version: fixtureVersion,
        gate_policy_id: policy,
        judge_prompt_hash: fixtureHash,
        judge_parser_hash: fixtureHash,
        plan_hash: fixtureHash,
        created_at: admittedAt,
        ...(binding === 'legacy'
          ? {}
          : {
              evaluation_mode: 'retrieval',
              result_kind: 'retrieval_only',
              dataset_hash: fixtureHash,
              rubric_hash: fixtureHash,
              confirmation_actor: 'queue-protocol-fixture',
              confirmation_key: uuidv7(),
              confirmation_preview_id: admission,
              confirmation_request_hash: binding === 'wrong_confirmation' ? payloadHash('different-evaluation-request') : fixtureHash
            })
      })
    row('eval_expected_matrix', {
      plan_id: plan,
      dataset_version_id: version,
      case_id: caseId,
      configuration_id: configurationId,
      repetition: 1,
      source_bindings: '[]'
    })
    db.prepare('UPDATE eval_plans SET matrix_hash=?,frozen_at=? WHERE id=?').run(
      payloadHash(JSON.stringify([{ planId: plan, caseId, configurationId, repetition: 1 }])),
      admittedAt,
      plan
    )
    const run = row('eval_runs', {
        eval_plan_id: plan,
        parser_version: fixtureVersion,
        metric_version: fixtureVersion,
        status: 'complete',
        budget: '{}',
        updated_at: admittedAt,
        ...(binding === 'legacy' ? {} : { result_kind: 'retrieval_only', control_hash: fixtureHash, rubric_hash: fixtureHash })
      }),
      gate = row('quality_gate_runs', {
        policy_id: policy,
        eval_run_id: run,
        values: '{}',
        denominators: '{}',
        decision: 'pass',
        reasons: '[]'
      })
    db.prepare("UPDATE index_manifests SET state='evaluating' WHERE id=?").run(candidate.manifest.id)
    db.prepare("UPDATE index_manifests SET state='gate_passed' WHERE id=?").run(candidate.manifest.id)
    const now = Date.now(),
      preview = row('change_previews', {
        action: 'publish',
        base_manifest_id: candidate.expectedActive!.manifest.id,
        content_hash: candidate.memberHash,
        permission_hash: candidate.permissionHash,
        config_hash: candidate.strategyHash,
        created_at: now,
        expires_at: now + 600000,
        availability: 'available'
      })
    return { gateRun: { vaultId: 'vault', id: gate }, preview: { vaultId: 'vault', id: preview }, run }
  }

  it('reacquires source authority in a later execution and publishes only with a live persisted gate and preview', async () => {
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    })
    let candidate!: Awaited<ReturnType<typeof buildIndexCandidate>>
    await owned(async (ctx, input, vectors) => {
      candidate = await buildIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    }, false)
    const approval = gateApproval(candidate),
      before = db.prepare('SELECT * FROM active_index').all()
    db.prepare("UPDATE eval_runs SET status='invalidated' WHERE id=?").run(approval.run)
    await owned(async (ctx) => {
      await expect(publishIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, candidate, approval)).rejects.toThrow(
        'HEALTH_GATE_REQUIRED'
      )
      expect(db.prepare('SELECT * FROM active_index').all()).toEqual(before)
      expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(approval.preview.id)).toEqual({ consumed_at: null })
      db.prepare("UPDATE eval_runs SET status='complete' WHERE id=?").run(approval.run)
      const result = await publishIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, candidate, approval)
      expect(result.manifest).toEqual(candidate.manifest)
      expect(result.sequence).toBe(candidate.expectedActive!.sequence + 1)
      const store = new RepresentationStore({ connection: db, vaultId: 'vault' })
      expect(store.active()).toEqual(result)
      expect(store.getManifest(candidate.expectedActive!.manifest).state).toBe('superseded')
      expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(approval.preview.id)).toEqual({
        consumed_at: expect.any(Number)
      })
    }, false)
  })

  it.each(['wrong_role', 'wrong_manifest', 'wrong_strategy', 'legacy', 'wrong_confirmation'] as const)(
    'rejects a %s persisted publication binding without replacing the active manifest',
    async (binding) => {
      await owned(async (ctx, input, vectors) => {
        await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
      })
      let candidate!: Awaited<ReturnType<typeof buildIndexCandidate>>
      await owned(async (ctx, input, vectors) => {
        candidate = await buildIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
      }, false)
      const before = db.prepare('SELECT * FROM active_index').all()
      if (binding === 'wrong_confirmation') {
        const previews = db.prepare('SELECT count(*) n FROM change_previews').get(),
          plans = db.prepare('SELECT count(*) n FROM eval_plans').get(),
          gates = db.prepare('SELECT count(*) n FROM quality_gate_runs').get()
        expect(() => db.transaction(() => gateApproval(candidate, candidate.expectedActive!.manifest.id, binding))()).toThrow(
          'EVAL_PLAN_PROVENANCE_INVALID'
        )
        expect(db.prepare('SELECT count(*) n FROM change_previews').get()).toEqual(previews)
        expect(db.prepare('SELECT count(*) n FROM eval_plans').get()).toEqual(plans)
        expect(db.prepare('SELECT count(*) n FROM quality_gate_runs').get()).toEqual(gates)
      } else {
        const approval = gateApproval(candidate, candidate.expectedActive!.manifest.id, binding)
        await owned(async (ctx) => {
          await expect(publishIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, candidate, approval)).rejects.toThrow(
            'HEALTH_GATE_REQUIRED'
          )
          expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(approval.preview.id)).toEqual({
            consumed_at: null
          })
          expect(new RepresentationStore({ connection: db, vaultId: 'vault' }).getManifest(candidate.manifest).state).toBe('gate_passed')
        }, false)
      }
      expect(db.prepare('SELECT * FROM active_index').all()).toEqual(before)
      expect(db.pragma('foreign_key_check')).toEqual([])
    }
  )

  it('does not let a copied receipt replace its immutable build configuration after settings change', async () => {
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    })
    let candidate!: Awaited<ReturnType<typeof buildIndexCandidate>>
    await owned(async (ctx, input, vectors) => {
      candidate = await buildIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    }, false)
    const before = db.prepare('SELECT * FROM active_index').all(),
      approval = gateApproval(candidate)
    db.prepare(
      'INSERT INTO settings(key,value) VALUES(\'retrieval\',\'{"mode":"off"}\') ON CONFLICT(key) DO UPDATE SET value=excluded.value'
    ).run()
    await owned(async (ctx) => {
      const copied = { ...candidate, configurationHash: ctx.inputGuard!.proof.configurationHash }
      await expect(publishIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, copied, approval)).rejects.toThrow('STALE_CANDIDATE')
      expect(db.prepare('SELECT * FROM active_index').all()).toEqual(before)
    }, false)
  })

  it('rejects a persisted passing gate evaluated against a different serving baseline', async () => {
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    })
    let candidate!: Awaited<ReturnType<typeof buildIndexCandidate>>
    await owned(async (ctx, input, vectors) => {
      candidate = await buildIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    }, false)
    const approval = gateApproval(candidate, candidate.manifest.id),
      before = db.prepare('SELECT * FROM active_index').all()
    await owned(async (ctx) => {
      await expect(publishIndexCandidate({ connection: db, vaultId: 'vault' }, ctx, candidate, approval)).rejects.toThrow(
        'HEALTH_GATE_REQUIRED'
      )
      expect(db.prepare('SELECT * FROM active_index').all()).toEqual(before)
    }, false)
  })

  it.each(['dimension', 'hash', 'missing'] as const)(
    'rejects %s failures atomically while the old active remains selected',
    async (fault) => {
      await owned(async (ctx, input, vectors) => {
        const before = db.prepare('SELECT * FROM active_index').all()
        if (fault === 'dimension') vectors[0].vector.pop()
        if (fault === 'hash') vectors[0].actualInputHash = 'f'.repeat(64)
        if (fault === 'missing') vectors.length = 0
        await expect(publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)).rejects.toThrow()
        expect(db.prepare('SELECT * FROM active_index').all()).toEqual(before)
        expect(db.prepare('SELECT 1 FROM representation_revisions WHERE id=?').get(input.revision.id)).toBeUndefined()
        expect(db.prepare('SELECT * FROM vector_index_catalog').all()).toEqual([])
      })
    }
  )

  it.each(['storage', 'cancel'] as const)('keeps a genuinely queryable old index after a later %s failure', async (fault) => {
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
    })
    const before = db.prepare('SELECT * FROM active_index').all(),
      catalogs = db.prepare('SELECT id,table_name FROM vector_index_catalog').all() as { id: string; table_name: string }[],
      chunksBefore = db.prepare('SELECT chunk_revision_id FROM lexical_index_entries').all()
    await owned(
      async (ctx, input, vectors) => {
        if (fault === 'storage')
          db.exec(`CREATE TRIGGER fail_ingest_storage BEFORE INSERT ON index_revision_entries
          BEGIN SELECT RAISE(ABORT,'SIMULATED_DISK_FULL'); END;`)
        else cancelJob(ctx.jobId!)
        await expect(publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)).rejects.toThrow()
        expect(db.prepare('SELECT * FROM active_index').all()).toEqual(before)
        expect(db.prepare('SELECT id,table_name FROM vector_index_catalog').all()).toEqual(catalogs)
        expect(db.prepare('SELECT chunk_revision_id FROM lexical_index_entries').all()).toEqual(chunksBefore)
        expect(db.prepare('SELECT 1 FROM representation_revisions WHERE id=?').get(input.revision.id)).toBeUndefined()
        expect(db.prepare(`SELECT rowid FROM ${catalogs[0].table_name}`).all()).toEqual([{ rowid: 1 }])
        expect(
          db
            .prepare(`SELECT rowid,distance FROM ${catalogs[0].table_name} WHERE embedding MATCH ? AND k=1`)
            .all(Buffer.from(new Float32Array(vectors[0].vector).buffer))
        ).toEqual([{ rowid: 1, distance: 0 }])
        expect(db.prepare('SELECT rowid FROM rag_lexical_fts WHERE rag_lexical_fts MATCH ?').all('original')).toHaveLength(1)
      },
      false,
      fault === 'cancel' ? 'canceled' : 'done'
    )
  })

  it('retains an unchanged completed revision after parser selection changes without granting another revision write', async () => {
    let revisionId = '',
      oldRecipeId = ''
    await owned(async (ctx, input, vectors) => {
      await publishIngestRevision({ connection: db, vaultId: 'vault' }, ctx, input, vectors)
      revisionId = input.revision.id
      oldRecipeId = input.recipeId
    })
    const prior = readRecipeSelection(db, 'document-projection-v1'),
      next = registerRecipe(db, { ...prior.config, version: prior.config.version + 1 })
    selectRecipe(db, 'document-projection-v1', next.id)
    await owned(async (ctx, input) => {
      const retained = await JobInputGuard.captureRetained(
        { connection: db, vaultId: 'vault' },
        revisionId,
        ctx.signal,
        ctx.executionLease!
      )
      try {
        expect((retained.proof.recipe as { id: string }).id).toBe(oldRecipeId)
        expect(() => retained.assertCurrent()).not.toThrow()
        const store = new RepresentationStore({ connection: db, vaultId: 'vault' })
        expect(() => store.writeGuardedRevision(input, retained, ctx.executionLease!)).toThrow('RETAINED_REVISION_READ_ONLY')
        const lexicalId = uuidv7(),
          chunk = db.prepare('SELECT id FROM retrieval_chunk_revisions WHERE revision_id=?').get(revisionId) as { id: string }
        db.prepare(
          `INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at)
          VALUES(?,2,?,'chunk-body-v1','building',1)`
        ).run(lexicalId, payloadHash('fixture'))
        expect(() =>
          store.writeGuardedLexicalEntry(
            {
              id: { vaultId: 'vault', id: uuidv7() },
              lexicalIndex: { vaultId: 'vault', id: lexicalId },
              chunkRevision: { vaultId: 'vault', id: chunk.id },
              scope: retained.proof.persistenceScope!
            },
            retained,
            ctx.executionLease!
          )
        ).not.toThrow()
        // A retained capability is bound to exactly one completed revision,
        // even if another raw engineering revision has the same source,
        // original epoch, recipe and retention owner.
        const other = { ...input, recipeId: oldRecipeId }
        store.writeRevision(other)
        expect(() =>
          store.writeGuardedLexicalEntry(
            {
              id: { vaultId: 'vault', id: uuidv7() },
              lexicalIndex: { vaultId: 'vault', id: lexicalId },
              chunkRevision: { vaultId: 'vault', id: other.units[0].chunkId },
              scope: retained.proof.persistenceScope!
            },
            retained,
            ctx.executionLease!
          )
        ).toThrow('STALE_INPUT')
      } finally {
        retained.dispose()
      }
    }, false)
  })
})
it.each(['source', 'conversation', 'project'] as const)(
  'binds persisted IR to the real %s retention grant and rejects other lifecycles atomically',
  async (owner) => {
    const setup = seedManifest()
    if (owner !== 'source') {
      db.prepare("UPDATE sources SET space='attachment' WHERE id='source'").run()
      if (owner === 'project') db.prepare("INSERT INTO chat_projects(id,name,created_at,updated_at) VALUES('project','Fixture',1,1)").run()
      db.prepare("INSERT INTO conversations(id,project_id,created_at,updated_at) VALUES('chat',?,1,1)").run(
        owner === 'project' ? 'project' : null
      )
      if (owner === 'project')
        db.prepare(
          "INSERT INTO project_sources(project_id,item_type,item_id,origin,created_at) VALUES('project','source','source','upload',1)"
        ).run()
      else db.prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('chat','source',1)").run()
    }
    await withQueueContext(
      setup,
      async (ctx) => {
        const expected = {
          rootType: 'source',
          rootId: 'source',
          lifecycle: JSON.stringify([owner, owner === 'conversation' ? 'chat' : owner === 'project' ? 'project' : 'source', null])
        }
        expect(ctx.inputGuard!.proof.persistenceScope).toEqual(expected)
        const input = guardedBundle(ctx.inputGuard!),
          count = db.prepare('SELECT count(*) AS n FROM representation_revisions').get()
        expect(() =>
          setup.store.writeGuardedRevision(
            { ...input, scope: { ...input.scope, lifecycle: '["conversation","other-owner",null]' } },
            ctx.inputGuard!,
            ctx.executionLease!
          )
        ).toThrow('STALE_INPUT')
        expect(db.prepare('SELECT * FROM derived_payloads').all()).toEqual([])
        expect(db.prepare('SELECT count(*) AS n FROM representation_revisions').get()).toEqual(count)
        setup.store.writeGuardedRevision(input, ctx.inputGuard!, ctx.executionLease!)
        const scopes = db.prepare('SELECT DISTINCT scope_key FROM derived_payloads').all()
        expect(scopes).toEqual([{ scope_key: JSON.stringify(['source', 'source', expected.lifecycle]) }])
        expect(db.prepare('SELECT 1 FROM representation_revisions WHERE id=?').get(input.revision.id)).toBeDefined()
      },
      owner === 'source' ? null : 'chat'
    )
  }
)

it('permits the current queue owner and rejects forged, copied or unbound store capabilities', async () => {
  const setup = seedManifest()
  await withQueueContext(setup, async (ctx) => {
    const unbound = await JobInputGuard.capture({ vaultId: 'vault', connection: db }, derivedInput(setup.manifestId))
    unbound.assertCurrent()
    expect(() => setup.store.writeGuardedRevision(guardedBundle(unbound), unbound, ctx.executionLease!)).toThrow('STALE_INPUT')
    expect(() => setup.store.createGuardedManifest(candidateInput(setup), [ctx.inputGuard!], { ...ctx.executionLease! })).toThrow(
      'STALE_INPUT'
    )
    expect(() => assertOwnedJobInput(ctx.inputGuard!, db, 'wrong-vault', ctx.executionLease!)).toThrow('STALE_INPUT')
    setup.store.writeGuardedRevision(guardedBundle(ctx.inputGuard!), ctx.inputGuard!, ctx.executionLease!)
    const created = setup.store.createGuardedManifest(candidateInput(setup), [ctx.inputGuard!], ctx.executionLease!)
    expect(created.state).toBe('candidate_ready')
    const empty = candidateInput(setup)
    empty.roots = []
    empty.lexicalEntries = []
    empty.lexicalBinding = { ...empty.lexicalBinding, memberHash: payloadHash('[]') }
    const mislabeled = new RepresentationStore({ vaultId: 'other-vault', connection: db })
    expect(() =>
      mislabeled.createGuardedManifest({ ...empty, id: { vaultId: 'other-vault', id: uuidv7() } }, [], ctx.executionLease!)
    ).toThrow('STALE_INPUT')
    expect(setup.store.createGuardedManifest(empty, [], ctx.executionLease!).state).toBe('candidate_ready')
  })
})

it('registers the actual opened vault at startup without changing an existing selected identity', async () => {
  const file = join(fixture.dir, 'jiwei-config.json')
  const configured = readFileSync(file, 'utf8')
  initializeVaultRegistry()
  expect(readFileSync(file, 'utf8')).toBe(configured)
  rmSync(file)
  await expect(JobInputGuard.capture({ vaultId: 'vault', connection: db }, preview({}, 'vault'))).rejects.toThrow('UNTRUSTED_VAULT')
  initializeVaultRegistry()
  const cfg = bootConfig.readBootConfig()
  expect(cfg.vaults).toHaveLength(1)
  expect(cfg.vaults![0].path).toBe(join(fixture.dir, 'vault'))
  const id = cfg.vaults![0].id
  const guard = await JobInputGuard.capture({ vaultId: id, connection: db }, preview({}, id))
  guard.assertCurrent()
  initializeVaultRegistry()
  expect(bootConfig.readBootConfig().vaults![0].id).toBe(id)
})

it('writes lexical terms only under the actual current queue lease and persistence owner', async () => {
  const setup = seedManifest()
  let replay!: () => unknown
  await withQueueContext(setup, async (ctx) => {
    const input = guardedBundle(ctx.inputGuard!),
      unitId = uuidv7(),
      chunkId = uuidv7()
    const spans = input.sourceIR.nodes[0].nativeRefs
    input.units = [
      {
        unit: {
          unitId,
          revisionId: input.revision.id,
          kind: 'paragraph',
          nativeRefs: spans,
          orderedSpans: spans,
          parent: null,
          children: [],
          relations: [],
          basis: 'structure',
          manualConstraintRefs: [],
          enabled: true
        },
        chunkId,
        text: 'original',
        contentHash: payloadHash('original'),
        stableOwner: { type: 'semantic_unit', id: unitId }
      }
    ]
    setup.store.writeGuardedRevision(input, ctx.inputGuard!, ctx.executionLease!)
    const lexicalId = uuidv7()
    db.prepare(
      "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,'chunk-body-v1','building',1)"
    ).run(lexicalId, payloadHash('fixture'))
    const entry = {
      id: { vaultId: 'vault', id: uuidv7() },
      lexicalIndex: { vaultId: 'vault', id: lexicalId },
      chunkRevision: { vaultId: 'vault', id: chunkId },
      scope: input.scope
    }
    const unbound = await JobInputGuard.capture({ vaultId: 'vault', connection: db }, derivedInput(setup.manifestId))
    expect(() => setup.store.writeGuardedLexicalEntry(entry, unbound, ctx.executionLease!)).toThrow('STALE_INPUT')
    expect(() => setup.store.writeGuardedLexicalEntry(entry, ctx.inputGuard!, { ...ctx.executionLease! })).toThrow('STALE_INPUT')
    expect(() =>
      setup.store.writeGuardedLexicalEntry(
        { ...entry, scope: { ...entry.scope, lifecycle: 'other' } },
        ctx.inputGuard!,
        ctx.executionLease!
      )
    ).toThrow('STALE_INPUT')
    expect(db.prepare('SELECT * FROM lexical_index_entries WHERE lexical_index_id=?').all(lexicalId)).toEqual([])
    setup.store.writeGuardedLexicalEntry(entry, ctx.inputGuard!, ctx.executionLease!)
    expect(db.prepare("SELECT rowid FROM rag_lexical_fts WHERE rag_lexical_fts MATCH 'original'").all()).toHaveLength(1)
    replay = () => setup.store.writeGuardedLexicalEntry(entry, ctx.inputGuard!, ctx.executionLease!)
  })
  expect(replay).toThrow('STALE_INPUT')
})

it('aborts the actual running queue owner immediately on source mutation and rejects late commits', async () => {
  const { updateSource } = await import('../../sources')
  let ctx!: JobContext, release!: () => void
  registerJobKind('epoch.lifecycle', {
    title: () => '',
    input: preview,
    run: async (_payload, current) => {
      ctx = current
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return current.commit!(() => ({ accepted: true }))
    }
  })
  const id = enqueue('epoch.lifecycle', {})
  startJobs()
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  updateSource('source', { title: 'changed input' })
  expect(ctx.signal!.aborted).toBe(true)
  expect(() => ctx.commit!(() => ({ accepted: true }))).toThrow('STALE_INPUT')
  release()
  await waitStatus(id, 'failed')
  expect(state(id).result).toBeNull()
})

it('keeps attachment progress notifications separate from main process policy checks', () => {
  const refresh = vi.fn()
  const stopRefresh = onMainEvent('attachments:changed', refresh)
  const stopAttachmentChanges = observeAttachmentChanges()
  try {
    emit('jobs:changed', { ids: ['running-job'] })
    expect(refresh).not.toHaveBeenCalled()
    emit('sources:changed', { id: root.entityId })
    emit('attachments:changed', { sourceIds: [root.entityId], conversationId: 'owner' })
    expect(refresh).toHaveBeenCalledTimes(2)
  } finally {
    stopAttachmentChanges()
    stopRefresh()
  }
})

it('invalidates a future queued input at the real mutation event, and retry cannot renew a revoked grant', async () => {
  const { trashSource } = await import('../../sources')
  const run = vi.fn(async () => undefined)
  registerJobKind('queued-lifetime-fixture', {
    input: (_payload, vaultId) => ({ kind: 'local-preview', root: { ...root, vaultId }, recipe: { parseVersion: 1, worker: 'fixture' } }),
    title: () => 'fixture',
    run
  })
  const id = enqueue('queued-lifetime-fixture', {}, { runAfter: Date.now() + 100_000 })
  expect(db.prepare('SELECT intent FROM job_input_requests WHERE job_id=?').get(id)).toMatchObject({ intent: expect.any(String) })
  trashSource('source')
  expect(db.prepare('SELECT status,error FROM jobs WHERE id=?').get(id)).toEqual({ status: 'failed', error: 'STALE_INPUT' })
  expect(() => retryJob(id)).toThrow('SOURCE_UNAUTHORIZED')
  expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(id)).toEqual({ status: 'failed' })
  expect(run).not.toHaveBeenCalled()
})

it('does not silently capture new input when an old queued intent is mutated without a notification', async () => {
  const run = vi.fn(async () => undefined)
  registerJobKind('queued-epoch-fixture', {
    input: (_payload, vaultId) => ({ kind: 'local-preview', root: { ...root, vaultId }, recipe: { parseVersion: 1, worker: 'fixture' } }),
    title: () => 'fixture',
    run
  })
  const id = enqueue('queued-epoch-fixture', {}, { runAfter: Date.now() + 100_000 })
  db.prepare("UPDATE sources SET title='changed while queued' WHERE id='source'").run()
  startJobs()
  runJobNow(id)
  await vi.waitFor(() =>
    expect(db.prepare('SELECT status,error FROM jobs WHERE id=?').get(id)).toEqual({ status: 'failed', error: 'STALE_INPUT' })
  )
  expect(run).not.toHaveBeenCalled()
})
