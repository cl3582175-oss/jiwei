import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import type { LocalEmbeddingSession } from '../localEmbedding'

const fixture = vi.hoisted(() => ({
  directory: '',
  db: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null,
  closing: new Set<(connection: Database.Database) => void>(),
  inputs: [] as string[],
  counts: [] as string[],
  failures: [] as unknown[],
  tokenCount: 20,
  beforeSession: null as (() => void) | null,
  runtimeHash: 'b'.repeat(64),
  asrCaptures: 0,
  beforeEmbed: null as ((inputs: string[]) => Promise<void> | void) | null
}))
vi.mock('../../../db', () => ({
  getSqlite: () => fixture.db,
  getDb: () => fixture.orm,
  dataDir: () => join(fixture.directory, 'vault'),
  assetsDir: () => join(fixture.directory, 'vault/assets'),
  onDatabaseClosing: (listener: (connection: Database.Database) => void) => {
    fixture.closing.add(listener)
    return () => fixture.closing.delete(listener)
  }
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false, on() {}, once() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  nativeTheme: {},
  dialog: {}
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../asr', () => ({
  captureInstalledAsr: async () => {
    fixture.asrCaptures++
    throw new Error('ASR_MODEL_NOT_INSTALLED')
  }
}))
vi.mock('../../jobs', async (original) => {
  const actual = await original<typeof import('../../jobs')>()
  return {
    ...actual,
    redactedJobFailure: (error: unknown, code: string) => {
      fixture.failures.push(error)
      return actual.redactedJobFailure(error, code)
    }
  }
})
// The sole model boundary is controlled. The actual queue, SQLite, immutable
// parser artifacts/projections, permissions and guards remain production code.
vi.mock('../localEmbedding', () => ({
  withInstalledEmbeddingSession: async (
    operation: (session: LocalEmbeddingSession) => Promise<unknown>,
    owner: { signal?: AbortSignal; assertCurrent(): void }
  ) => {
    const check = () => {
      owner.signal?.throwIfAborted()
      owner.assertCurrent()
    }
    check()
    fixture.beforeSession?.()
    const result = await operation({
      artifactHash: 'a'.repeat(64),
      runtimeHash: fixture.runtimeHash,
      configurationIdentity: 'controlled-installed-rebuild-session',
      maxInputTokens: { state: 'known', value: 8192 },
      assertCurrent: check,
      count: async (input) => {
        check()
        fixture.counts.push(input)
        return { state: 'known', value: fixture.tokenCount, unit: 'tokens' }
      },
      embed: async (inputs) => {
        check()
        fixture.inputs.push(...inputs)
        await fixture.beforeEmbed?.(inputs)
        check()
        return inputs.map(() => [0, 1, ...Array(766).fill(0)])
      }
    })
    check()
    return result
  }
}))

import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash } from '../../../db/derivedPayloads'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { createPhysicalIndex } from '../../../db/vectorIndexes'
import {
  localEmbeddingProfile,
  freezeEmbeddingSpace,
  invalidateEmbeddingSpace,
  createEmbeddingCache,
  type EmbeddingSpace
} from '../embeddingProfile'
import { RepresentationStore, type RevisionBundle } from '../representationStore'
import { buildRetrievalProjections } from '../projections'
import { documentTextArtifact } from '../../parsers/documentText'
import { buildDocumentResults } from '../../parsers/documentPipeline'
import { createMediaArtifact, buildMediaUnits } from '../../parsers/mediaUnits'
import { captureOriginal } from '../../knowledgeHealth/sourceInput'
import { captureNativeObservations } from '../../knowledgeHealth/nativeObservationInput'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { authorizedPayloadScope, createKnowledgeAccess } from '../../knowledgeHealth/access'
import { registerRecipe, selectRecipe } from '../../knowledgeHealth/processingRecipe'
import { emit } from '../../../events'
import { cancelJob, enqueue, startJobs, stopJobsAndWait, registerJobKind, pauseJob, resumeJob, type JobExecutionLease } from '../../jobs'
import {
  JobInputGuard,
  captureJobIntent,
  assertWritableJobInput,
  assertParserJobInput,
  type JobInput
} from '../../knowledgeHealth/jobInput'
import { ActiveManifestCandidateReceiptSchema, IndexCandidateReceiptSchema } from '@shared/ragCore'
import { registerIngestJob, enqueueIndexCandidatePublication } from '../ingestIndex'
import { findReusableIndexCandidate } from '../../knowledgeHealth/candidate'
import { RebuildStaging, freezeActiveManifestRebuild } from '../activeManifestRebuild'
import { enqueueEmbeddingIndexSwitch } from '../embeddingIndexSwitch'
import { createDurableRequestReader } from '../requestReader'

const vaultId = 'active-rebuild-vault'
let db: Database.Database, store: RepresentationStore, space: EmbeddingSpace, target: EmbeddingSpace, parserId: string, recipeId: string
let bundles: RevisionBundle[], originalInputs: string[], previous: ReturnType<typeof preserved>

beforeEach(async () => setupVault())

async function setupVault(admitTarget = true, format: 'text' | 'media' = 'text', selectDefault = true, corruptRecipe = false) {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-active-rebuild-'))
  mkdirSync(join(fixture.directory, 'vault'))
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(fixture.directory, 'vault'), vaults: [{ id: vaultId, path: join(fixture.directory, 'vault') }] })
  )
  db = openKnowledgeConnection(join(fixture.directory, 'vault/jiwei.db'))
  fixture.db = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(fixture.orm, { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ embedding: { mode: 'local', providerId: null, model: null }, localCompute: 'cpu' })
  )
  space = freezeEmbeddingSpace(
    db,
    localEmbeddingProfile({
      artifactHash: 'a'.repeat(64),
      runtimeHash: 'b'.repeat(64),
      configurationIdentity: 'controlled-installed-rebuild-session',
      maxInputTokens: { state: 'known', value: 8192 }
    } as LocalEmbeddingSession)
  )
  parserId = uuidv7()
  db.prepare(
    "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,?,'1','{}',?,1)"
  ).run(parserId, format === 'media' ? 'jiwei-native-pipeline' : 'jiwei-original-text', payloadHash('controlled-parser'))
  const config = {
    algorithm: 'document-structure',
    version: 3,
    parserProfileId: parserId,
    embeddingProfileId: space.profile.id
  }
  if (corruptRecipe) {
    // Legacy/corrupt stored metadata, never an authorization or successful
    // producer. SQLite protects updates; this negative fixture is born invalid.
    recipeId = uuidv7()
    db.prepare('INSERT INTO processing_recipes(id,config,config_hash,created_at) VALUES(?,?,?,1)').run(
      recipeId,
      JSON.stringify(config),
      'f'.repeat(64)
    )
  } else recipeId = registerRecipe(db, config).id
  if (selectDefault) selectRecipe(db, format === 'media' ? 'media-projection-v1' : 'text-projection-v1', recipeId)
  store = new RepresentationStore({ connection: db, vaultId })
  bundles = []
  originalInputs = []
  fixture.inputs = []
  fixture.counts = []
  fixture.failures = []
  fixture.tokenCount = 20
  fixture.beforeEmbed = null
  fixture.beforeSession = null
  fixture.runtimeHash = 'b'.repeat(64)
  fixture.asrCaptures = 0
  for (const name of ['alpha', 'beta']) {
    const text = `${name.toUpperCase()} first immutable paragraph.\n\n${name.toUpperCase()} second complete paragraph.`,
      bytes = format === 'media' ? pcmWave(name === 'alpha' ? 440 : 660) : Buffer.from(text),
      assetId = payloadHash(bytes),
      path = join(fixture.directory, 'vault/assets', assetId.slice(0, 2), assetId.slice(2, 4))
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, `${assetId}.${format === 'media' ? 'wav' : 'txt'}`), bytes)
    db.prepare('INSERT INTO assets(id,ext,size,created_at) VALUES(?,?,?,1)').run(assetId, format === 'media' ? 'wav' : 'txt', bytes.length)
    db.prepare("INSERT INTO sources(id,title,kind,asset_id,space,accessed_at,created_at,updated_at) VALUES(?,?,?,?,'library',1,1,1)").run(
      name,
      name,
      format === 'media' ? 'audio' : 'txt',
      assetId
    )
    bundles.push(format === 'media' ? await makeMediaBundle(name, bytes) : await makeBundle(name, bytes, name === 'beta'))
  }
  originalInputs = bundles.flatMap((bundle) => bundle.projections.map((item) => Buffer.from(item.actualInput).toString()))
  seedBaseline()
  target = space
  if (admitTarget) {
    invalidateEmbeddingSpace(db, space)
    // Independently admitted target metadata is a precondition of builder
    // tests; entry-point tests below also run the actual admission factory.
    const epochId = uuidv7()
    db.prepare(
      "INSERT INTO embedding_compatibility_epochs(id,profile_id,policy_version,epoch,served_identity,state,reason_code,created_at) SELECT ?,profile_id,policy_version,epoch+1,served_identity,'verified','PINNED_IDENTITY',2 FROM embedding_compatibility_epochs WHERE id=?"
    ).run(epochId, space.epochId)
    target = { profile: space.profile, epochId }
  }
  previous = preserved()
  registerIngestJob()
}

function pcmWave(frequency: number): Buffer {
  const samples = 16000,
    bytes = Buffer.alloc(44 + samples * 2)
  bytes.write('RIFF', 0)
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16000, 24)
  bytes.writeUInt32LE(32000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(samples * 2, 40)
  for (let i = 0; i < samples; i++) bytes.writeInt16LE(Math.round(Math.sin((2 * Math.PI * frequency * i) / 16000) * 1000), 44 + i * 2)
  return bytes
}

/** Real WAVE originals and the real typed media artifact/observation owners.
 * Persisted transcript records are controlled engineering inputs, not ASR or
 * alignment quality evidence. The rebuild must not run/attest an ASR model. */
async function makeMediaBundle(name: string, bytes: Buffer): Promise<RevisionBundle> {
  const root = { vaultId, entityType: 'source' as const, entityId: name },
    opened = { connection: db, vaultId },
    revisionId = uuidv7()
  const cues = [0, 1].map((i) => ({
    key: `${name}-cue-${i}`,
    text: `${name.toUpperCase()} retained media statement ${i + 1}.`,
    startMs: i * 500,
    endMs: (i + 1) * 500,
    timePrecision: 'segment' as const
  }))
  for (const [i, cue] of cues.entries())
    db.prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,heading,hash,created_at,updated_at) VALUES(?,?,?,'transcript',?,?,'',?,1,1)"
    ).run(cue.key, name, i, JSON.stringify({ startMs: cue.startMs, endMs: cue.endMs }), cue.text, payloadHash(cue.text))
  const original = await captureOriginal(opened, root),
    observation = captureNativeObservations(opened, original.proof, 'media-projection-v1'),
    artifact = createMediaArtifact(bytes, {
      origin: 'asr',
      engine: { name: 'controlled-retained-record', version: 'fixture-v1' },
      capabilities: { audio: 'available', transcript: 'available', frames: 'unavailable' },
      cues
    }),
    parsed = buildMediaUnits(artifact, { rootRef: root, snapshotHash: original.proof.snapshotHash, parserProfileId: parserId, revisionId })
  const access = createKnowledgeAccess(db, vaultId),
    scope = authorizedPayloadScope(access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } }))!,
    layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revisionId),
    plan = await buildRetrievalProjections(
      {
        sourceIR: parsed.sourceIR,
        semanticUnits: parsed.semanticUnits,
        profile: space.profile,
        revisionId,
        recipeId,
        sourceEpoch: original.proof.sourceEpoch,
        policyEpoch: access.policyStamp().epoch,
        title: name
      },
      { assertCurrent() {}, count: async () => ({ state: 'known', value: 20, unit: 'tokens' }) }
    )
  const bundle: RevisionBundle = {
    revision: { vaultId, id: revisionId },
    parentRevision: null,
    sourceIR: parsed.sourceIR,
    artifactBytes: artifact.bytes,
    scope,
    origin: 'machine',
    sourceEpoch: original.proof.sourceEpoch,
    recipeId,
    author: 'retained-media-fixture',
    reasonCode: 'SOURCE_INGEST',
    units: parsed.semanticUnits.map((unit) => {
      const text = layout.content(layout.bodies.get(unit.unitId)!)
      return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
    }),
    projections: plan.result.data!.map((projection) => {
      const input = plan.inputs.find((item) => item.projectionId === projection.projectionId)!.input
      createEmbeddingCache(db, vaultId).write(space, input, [1, ...Array(767).fill(0)], root, null)
      return { projection, actualInput: Buffer.from(input.text), representationContextHash: input.representationContextHash }
    }),
    nativeMappings: []
  }
  store.writeRevision(bundle, observation.proof)
  return bundle
}

afterEach(async () => {
  await stopJobsAndWait()
  vi.restoreAllMocks()
  if (db.open) db.close()
  fixture.closing.clear()
  rmSync(fixture.directory, { recursive: true, force: true })
})

async function makeBundle(name: string, bytes: Buffer, human: boolean): Promise<RevisionBundle> {
  const parent = human ? await makeBundle(name, bytes, false) : null
  const root = { vaultId, entityType: 'source' as const, entityId: name },
    artifact = documentTextArtifact(bytes, 'txt'),
    revisionId = uuidv7()
  const parsed = buildDocumentResults(artifact, {
    rootRef: root,
    snapshotHash: payloadHash(bytes),
    revisionId,
    parserProfileId: parserId,
    recipeId,
    sourceEpoch: 1,
    policyEpoch: 0,
    embeddingProfileId: null
  })
  let ir = parsed.sourceIR.data!,
    units = parsed.semanticUnits.data!
  if (human) {
    ir = JSON.parse(JSON.stringify(ir).replaceAll('"view":"machine"', '"view":"corrected"'))
    units = JSON.parse(JSON.stringify(units).replaceAll('"view":"machine"', '"view":"corrected"'))
    const body = units.find((unit) => unit.kind === 'paragraph')!
    body.basis = 'human'
    body.manualConstraintRefs = [uuidv7()]
  }
  const plan = await buildRetrievalProjections(
    { sourceIR: ir, semanticUnits: units, profile: space.profile, revisionId, recipeId, sourceEpoch: 1, policyEpoch: 0, title: name },
    { assertCurrent() {}, count: async () => ({ state: 'known', value: 20, unit: 'tokens' }) }
  )
  const access = createKnowledgeAccess(db, vaultId),
    scope = authorizedPayloadScope(access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } }))!,
    layout = createLogicalContentLayout(ir, units, revisionId)
  const bundle: RevisionBundle = {
    revision: { vaultId, id: revisionId },
    parentRevision: parent?.revision ?? null,
    sourceIR: ir,
    artifactBytes: artifact.bytes,
    scope,
    origin: human ? 'human' : 'machine',
    sourceEpoch: 1,
    recipeId,
    author: human ? 'original-human-author' : 'machine',
    reasonCode: human ? 'HUMAN_CORRECTION' : 'SOURCE_INGEST',
    units: units.map((unit) => {
      const text = layout.content(layout.bodies.get(unit.unitId)!)
      return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
    }),
    projections: plan.result.data!.map((projection) => {
      const input = plan.inputs.find((item) => item.projectionId === projection.projectionId)!.input
      createEmbeddingCache(db, vaultId).write(space, input, [1, ...Array(767).fill(0)], root, null)
      return { projection, actualInput: Buffer.from(input.text), representationContextHash: input.representationContextHash }
    }),
    nativeMappings: []
  }
  store.writeRevision(bundle)
  return bundle
}

function seedBaseline() {
  const physical = createPhysicalIndex(db, space.profile.id, space.epochId, 1),
    lexicalId = uuidv7(),
    lexicalEntries: { vaultId: string; id: string }[] = [],
    projectionEntries: { vaultId: string; id: string }[] = []
  db.prepare(
    "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,'chunk-fields-v3','building',1)"
  ).run(lexicalId, payloadHash('controlled-lexical'))
  let rowid = 0
  for (const bundle of bundles) {
    for (const unit of bundle.units.filter((item) => item.unit.enabled))
      lexicalEntries.push(
        store.writeLexicalEntry({
          id: { vaultId, id: uuidv7() },
          lexicalIndex: { vaultId, id: lexicalId },
          chunkRevision: { vaultId, id: unit.chunkId },
          scope: bundle.scope
        })
      )
    for (const { projection } of bundle.projections) {
      const entryId = uuidv7(),
        chunk = bundle.units.find((item) => item.unit.unitId === projection.semanticUnitId)!
      db.prepare(`INSERT INTO ${physical.table_name}(rowid,embedding) VALUES(?,?)`).run(
        BigInt(++rowid),
        Buffer.from(new Float32Array([1, ...Array(767).fill(0)]).buffer)
      )
      db.prepare(
        "INSERT INTO index_revision_entries(id,projection_id,chunk_revision_id,embedding_profile_id,compatibility_epoch,physical_index_id,actual_input_hash,vec_rowid,state,created_at) VALUES(?,?,?,?,?,?,?,?,'ready',1)"
      ).run(
        entryId,
        projection.projectionId,
        chunk.chunkId,
        space.profile.id,
        space.epochId,
        physical.id,
        projection.actualInputHash,
        rowid
      )
      projectionEntries.push({ vaultId, id: entryId })
    }
  }
  db.prepare("UPDATE vector_index_catalog SET state='ready' WHERE id=?").run(physical.id)
  db.prepare("UPDATE lexical_index_catalog SET state='ready' WHERE id=?").run(lexicalId)
  const manifest = store.createManifest({
    id: { vaultId, id: uuidv7() },
    baseManifest: null,
    roots: bundles.map((bundle) => ({ root: bundle.sourceIR.rootRef, revision: bundle.revision })),
    projectionEntries,
    lexicalEntries,
    lexicalBinding: {
      lexicalIndexId: lexicalId,
      generation: 1,
      schemaHash: payloadHash('controlled-lexical'),
      serializationVersion: 'chunk-fields-v3',
      memberHash: payloadHash(JSON.stringify(lexicalEntries.map((entry) => entry.id).sort()))
    },
    vectorBinding: {
      state: 'available',
      physicalIndexId: physical.id,
      generation: 1,
      schemaHash: physical.schema_hash,
      profileId: space.profile.id,
      compatibilityEpoch: space.epochId,
      memberHash: payloadHash(JSON.stringify(projectionEntries.map((entry) => entry.id).sort()))
    },
    embeddingProfileId: space.profile.id,
    compatibilityEpoch: space.epochId,
    strategyHash: payloadHash('controlled-baseline'),
    purpose: 'health_correction'
  })
  // Same historical-precondition fixture as ordinaryRebase.test.ts. No passing
  // gate is fabricated. Restore the exact trigger before any tested operation.
  const ddl = (
    db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='manifest_correction_gate'").get() as { sql: string }
  ).sql
  db.exec('DROP TRIGGER manifest_correction_gate')
  try {
    db.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(manifest.ref.id)
    db.prepare("INSERT INTO active_index(key,manifest_id,sequence) VALUES('retrieval',?,1)").run(manifest.ref.id)
  } finally {
    db.exec(ddl)
  }
  expect(db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='manifest_correction_gate'").get()).toEqual({ sql: ddl })
}

function preserved() {
  const table = db.prepare('SELECT table_name FROM vector_index_catalog WHERE compatibility_epoch=?').get(space.epochId) as {
    table_name: string
  }
  return {
    active: store.active(),
    epochs: db.prepare('SELECT * FROM embedding_compatibility_epochs ORDER BY epoch').all(),
    cache: db.prepare('SELECT * FROM embedding_cache_entries ORDER BY id').all(),
    revisions: db.prepare('SELECT * FROM representation_revisions ORDER BY id').all(),
    projections: db.prepare('SELECT * FROM retrieval_projections ORDER BY id').all(),
    oldVectors: db.prepare(`SELECT rowid,embedding FROM ${table.table_name} ORDER BY rowid`).all()
  }
}
function temporaryTables() {
  return db.prepare("SELECT name FROM sqlite_temp_master WHERE type='table' AND name GLOB 'rag_rebuild_*'").all() as { name: string }[]
}
function job(id: string) {
  return db.prepare('SELECT status,error,result FROM jobs WHERE id=?').get(id) as {
    status: string
    error: string | null
    result: string | null
  }
}
async function terminal(id: string) {
  await vi.waitFor(() => expect(['done', 'failed', 'canceled']).toContain(job(id).status), { timeout: 10000 })
  return job(id)
}
function enqueueRebuild() {
  return enqueue(
    'index.rebuildActiveCandidate',
    freezeActiveManifestRebuild(
      { connection: db, vaultId },
      { profileId: target.profile.id, epochId: target.epochId, profileHash: payloadHash(JSON.stringify(target.profile)) }
    )
  )
}

it('switches profiles while retaining the same published human revision and its pinned historical projections', async () => {
  await freshHealthyVault()
  const opened = { connection: db, vaultId },
    human = bundles.find((bundle) => bundle.origin === 'human')!,
    root = human.sourceIR.rootRef,
    read = () =>
      createDurableRequestReader(opened, {
        requestedHardScope: [root],
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        conversationId: null,
        constraints: [],
        queryEmbeddingSink: null
      }),
    baseline = read()
  try {
    const before = baseline.readRoot(root).revision
    fixture.runtimeHash = 'c'.repeat(64)
    const next = freezeEmbeddingSpace(
      db,
      localEmbeddingProfile({
        artifactHash: 'a'.repeat(64),
        runtimeHash: fixture.runtimeHash,
        configurationIdentity: 'controlled-installed-rebuild-session',
        maxInputTokens: { state: 'known', value: 8192 }
      } as LocalEmbeddingSession)
    )
    expect(next.profile.id).not.toBe(space.profile.id)
    expect(enqueueEmbeddingIndexSwitch(opened, next)).toBe(true)
    const switchJob = db.prepare("SELECT id FROM jobs WHERE kind='index.switchEmbedding'").pluck().get() as string
    startJobs()
    expect(await terminal(switchJob)).toMatchObject({ status: 'done', error: null })
    const active = store.active()!
    expect(active.sequence).toBe(previous.active!.sequence + 1)
    expect(store.getManifest(active.manifest)).toMatchObject({ embeddingProfileId: next.profile.id })
    expect(baseline.readRoot(root).revision).toEqual(before)
    const current = read()
    try {
      const after = current.readRoot(root).revision
      expect(after.revision).toEqual(before.revision)
      expect(after.sourceIR).toEqual(before.sourceIR)
      expect(after.units).toEqual(before.units)
      expect(after.units.flatMap(({ unit }) => unit.manualConstraintRefs)).not.toHaveLength(0)
      expect(after.projections).toHaveLength(before.projections.length)
      expect(after.projections.every((projection) => projection.profileId === next.profile.id)).toBe(true)
    } finally {
      current.release()
    }
    expect(preserved().revisions).toEqual(previous.revisions)
    expect(preserved().oldVectors).toEqual(previous.oldVectors)
    expect(db.prepare('SELECT reason FROM index_publications WHERE to_manifest_id=?').pluck().get(active.manifest.id)).toBe(
      'EMBEDDING_SPACE_SWITCH'
    )
    expect(temporaryTables()).toEqual([])

    invalidateEmbeddingSpace(db, next)
    const { requestActiveManifestRebuild } = await import('../activeManifestRebuildRequest')
    const repair = await requestActiveManifestRebuild(opened)
    if (repair.state !== 'queued') throw new Error('Expected the existing same-profile health job')
    const repaired = await terminal(repair.jobId)
    expect(repaired).toMatchObject({ status: 'done', error: null })
    const candidate = store.getManifest(JSON.parse(repaired.result!).manifest)
    expect(candidate).toMatchObject({
      purpose: 'health_correction',
      state: 'candidate_ready',
      roots: store.getManifest(active.manifest).roots
    })
    expect(store.active()).toEqual(active)
  } finally {
    baseline.release()
  }
})

it('refuses a changed non-anchor human member before any model request instead of shrinking the frozen active membership', async () => {
  const id = enqueueRebuild()
  db.prepare("UPDATE sources SET title='changed beta' WHERE id='beta'").run()
  startJobs()
  const result = await terminal(id)
  expect(result.status).toBe('failed')
  expect(result.error).toContain('STALE_INPUT')
  expect(fixture.inputs).toEqual([])
  expect(fixture.counts).toEqual([])
  expect(temporaryTables()).toEqual([])
  expect(preserved()).toEqual(previous)
})

it('builds the complete same-profile new-epoch candidate while retaining the selected human revision, cache and old active', async () => {
  const id = enqueueRebuild()
  startJobs()
  const result = await terminal(id)
  expect(result.error, fixture.failures.map((error) => (error instanceof Error ? error.stack : String(error))).join('\n')).toBeNull()
  expect(result.status).toBe('done')
  await stopJobsAndWait()
  expect(fixture.failures).toEqual([])
  const receipt = JSON.parse(result.result!),
    candidate = store.getManifest(receipt.manifest)
  expect(candidate.state).toBe('candidate_ready')
  expect(() => db.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(candidate.ref.id)).toThrow('MANIFEST_GATE_REQUIRED')
  expect(candidate.compatibilityEpoch).toBe(target.epochId)
  expect(candidate.roots.map((root) => root.revisionId).sort()).toEqual(bundles.map((bundle) => bundle.revision.id).sort())
  expect(fixture.inputs.slice().sort()).toEqual(originalInputs.slice().sort())
  expect(fixture.counts.slice().sort()).toEqual(originalInputs.slice().sort())
  expect(originalInputs).toHaveLength(4)
  expect(temporaryTables()).toEqual([])
  expect(preserved()).toEqual(previous)
  expect(db.prepare('SELECT count(*) n FROM index_publications').get()).toEqual({ n: 0 })
  const vectorBinding = candidate.vectorBinding
  expect(vectorBinding.state).toBe('available')
  if (vectorBinding.state !== 'available') throw new Error('EXPECTED_NEW_PHYSICAL_INDEX')
  const physical = db.prepare('SELECT table_name FROM vector_index_catalog WHERE id=?').get(vectorBinding.physicalIndexId) as {
    table_name: string
  }
  const fresh = db.prepare(`SELECT embedding FROM ${physical.table_name} ORDER BY rowid`).all() as { embedding: Buffer }[]
  expect(fresh).toHaveLength(4)
  expect(fresh.every((row) => row.embedding.equals(Buffer.from(new Float32Array([0, 1, ...Array(766).fill(0)]).buffer)))).toBe(true)
})

it('finishes the committed candidate without a swallowed stale failure under the real attachment notification observer', async () => {
  const { observeAttachmentChanges } = await import('../../attachments'),
    stop = observeAttachmentChanges()
  try {
    const id = enqueueRebuild()
    startJobs()
    expect(await terminal(id)).toMatchObject({ status: 'done', error: null })
    await stopJobsAndWait()
    expect(fixture.failures).toEqual([])
    expect(fixture.inputs).toHaveLength(4)
    expect(temporaryTables()).toEqual([])
    expect(preserved()).toEqual(previous)
  } finally {
    stop()
  }
})

it('stops at the physical boundary when a non-current original changes on disk without a business notification', async () => {
  fixture.beforeEmbed = () => {
    if (fixture.inputs.length !== 1) return
    const beta = db.prepare("SELECT asset_id FROM sources WHERE id='beta'").get() as { asset_id: string }
    writeFileSync(
      join(fixture.directory, 'vault/assets', beta.asset_id.slice(0, 2), beta.asset_id.slice(2, 4), `${beta.asset_id}.txt`),
      'External replacement of the other frozen original'
    )
  }
  const id = enqueueRebuild()
  startJobs()
  expect(await terminal(id)).toMatchObject({ status: 'failed', error: 'STALE_INPUT' })
  expect(fixture.inputs).toHaveLength(1)
  expect(fixture.counts).toHaveLength(1)
  expect(temporaryTables()).toEqual([])
  expect(preserved()).toEqual(previous)
  expect(db.prepare('SELECT count(*) n FROM index_manifests').get()).toEqual({ n: 1 })
  expect(db.prepare('SELECT count(*) n FROM vector_index_catalog').get()).toEqual({ n: 1 })
})

it.each(['source_ir_payload_id', 'body_payload_id'] as const)(
  'rejects a late detached %s on an already encoded member before committing a candidate',
  async (field) => {
    fixture.beforeEmbed = () => {
      if (fixture.inputs.length !== 4) return
      db.prepare(`UPDATE parser_artifacts SET ${field}=NULL WHERE revision_id=?`).run(bundles[0].revision.id)
    }
    const id = enqueueRebuild()
    startJobs()
    expect(await terminal(id)).toMatchObject({ status: 'failed', error: 'STALE_INPUT' })
    expect(fixture.inputs).toHaveLength(4)
    expect(temporaryTables()).toEqual([])
    expect(preserved()).toEqual(previous)
    expect(db.prepare('SELECT count(*) n FROM index_manifests').get()).toEqual({ n: 1 })
    expect(db.prepare('SELECT count(*) n FROM vector_index_catalog').get()).toEqual({ n: 1 })
    expect(db.prepare('SELECT count(*) n FROM index_revision_entries').get()).toEqual({ n: 4 })
  }
)

it.each(['cancel', 'exclude', 'delete'] as const)(
  'immediately clears staged vectors on %s during a long model await and cannot insert or send again',
  async (fault) => {
    let release!: () => void,
      waiting = false
    fixture.beforeEmbed = async () => {
      if (fixture.inputs.length === 2) {
        waiting = true
        await new Promise<void>((resolve) => {
          release = resolve
        })
      }
    }
    const id = enqueueRebuild()
    startJobs()
    try {
      await vi.waitFor(
        () => {
          expect(job(id).error).toBeNull()
          expect(waiting).toBe(true)
        },
        { timeout: 10000 }
      )
      const stage = temporaryTables()
      expect(stage).toHaveLength(1)
      expect(db.prepare(`SELECT count(*) n FROM temp.${stage[0].name}`).get()).toEqual({ n: 1 })
      if (fault === 'cancel') cancelJob(id)
      else {
        db.prepare(
          fault === 'exclude' ? "UPDATE sources SET ai_excluded=1 WHERE id='beta'" : "UPDATE sources SET deleted_at=2 WHERE id='beta'"
        ).run()
        emit('sources:changed', { id: 'beta' })
      }
      expect(temporaryTables()).toEqual([])
      expect(fixture.inputs).toHaveLength(2)
    } finally {
      release?.()
    }
    const result = await terminal(id)
    expect(result.status).toBe(fault === 'cancel' ? 'canceled' : 'failed')
    expect(fixture.inputs).toHaveLength(2)
    expect(temporaryTables()).toEqual([])
    expect(preserved()).toEqual(previous)
    expect(db.prepare('SELECT count(*) n FROM index_manifests').get()).toEqual({ n: 1 })
    expect(db.prepare('SELECT count(*) n FROM vector_index_catalog').get()).toEqual({ n: 1 })
  }
)

it('preflights missing projection metadata in the non-anchor human member before spending any model requests', async () => {
  db.prepare('UPDATE retrieval_projections SET metadata_payload_id=NULL WHERE id=?').run(bundles[1].projections[0].projection.projectionId)
  const atFailure = preserved(),
    id = enqueueRebuild()
  startJobs()
  const result = await terminal(id)
  expect(result.status).toBe('failed')
  expect(result.error).toBe('REBUILD_PROJECTION_COVERAGE_MISMATCH')
  expect(fixture.inputs).toEqual([])
  expect(fixture.counts).toEqual([])
  expect(preserved()).toEqual(atFailure)
  expect(temporaryTables()).toEqual([])
})

it('does not silently omit a selected navigation chunk whose metadata disappeared before the rebuild', async () => {
  const navigation = bundles[1].units.find((item) => item.text === '')!
  db.prepare('UPDATE retrieval_chunk_revisions SET aux_payload_id=NULL WHERE id=?').run(navigation.chunkId)
  const atFailure = preserved(),
    id = enqueueRebuild()
  startJobs()
  expect(await terminal(id)).toMatchObject({ status: 'failed', error: 'REBUILD_MEMBER_UNAVAILABLE' })
  expect(fixture.inputs).toEqual([])
  expect(fixture.counts).toEqual([])
  expect(preserved()).toEqual(atFailure)
  expect(temporaryTables()).toEqual([])
})

it.each(['active', 'storage'] as const)('rolls back every new physical row and candidate after a final %s failure', async (fault) => {
  let atFailure = previous
  fixture.beforeEmbed = () => {
    if (fixture.inputs.length !== 4) return
    if (fault === 'active') db.prepare("UPDATE active_index SET sequence=sequence+1 WHERE key='retrieval'").run()
    else
      db.exec(
        "CREATE TRIGGER fail_rebuild_storage BEFORE INSERT ON index_revision_entries BEGIN SELECT RAISE(ABORT,'CONTROLLED_REBUILD_DISK_FULL'); END"
      )
    atFailure = preserved()
  }
  const id = enqueueRebuild()
  startJobs()
  const result = await terminal(id)
  expect(result.status).toBe('failed')
  expect(result.error).toBe(fault === 'active' ? 'STALE_INPUT' : 'CONTROLLED_REBUILD_DISK_FULL')
  expect(fixture.inputs).toHaveLength(4)
  expect(preserved()).toEqual(atFailure)
  expect(temporaryTables()).toEqual([])
  expect(db.prepare('SELECT count(*) n FROM index_manifests').get()).toEqual({ n: 1 })
  expect(db.prepare('SELECT count(*) n FROM vector_index_catalog').get()).toEqual({ n: 1 })
  expect(db.prepare('SELECT count(*) n FROM index_revision_entries').get()).toEqual({ n: 4 })
})

it('grants the lossless decoder only to the exact live retained guard, revision and actual queue lease', async () => {
  registerJobKind('fixture.rebuild-reader', {
    title: () => '',
    maxAttempts: 1,
    input: () => ({ kind: 'parser', root: bundles[0].sourceIR.rootRef, recipeSelector: 'text-projection-v1' }),
    run: async (_, ctx) => {
      const opened = { connection: db, vaultId },
        guard = await JobInputGuard.captureRetained(opened, bundles[0].revision.id, ctx.signal, ctx.executionLease!)
      try {
        expect(store.readRetainedJobRevision(bundles[0].revision, guard, ctx.executionLease!).units.map((unit) => unit.text)).toEqual([
          '',
          'ALPHA first immutable paragraph.',
          'ALPHA second complete paragraph.'
        ])
        expect(() => store.readRetainedJobRevision(bundles[0].revision, { ...guard } as JobInputGuard, ctx.executionLease!)).toThrow(
          'STALE_INPUT'
        )
        expect(() => store.readRetainedJobRevision(bundles[1].revision, guard, ctx.executionLease!)).toThrow('STALE_INPUT')
        expect(() => store.readRetainedJobRevision(bundles[0].revision, guard, { ...ctx.executionLease! })).toThrow('STALE_INPUT')
        expect(() => store.readRetainedJobRevision(bundles[0].revision, ctx.inputGuard!, ctx.executionLease!)).toThrow('STALE_INPUT')
      } finally {
        guard.dispose()
      }
      return { completed: 1 }
    }
  })
  const id = enqueue('fixture.rebuild-reader', {})
  startJobs()
  expect(await terminal(id)).toMatchObject({ status: 'done', error: null })
})

it('clears staged bytes at the actual database-closing notification before an outstanding model await returns', async () => {
  let release!: () => void,
    waiting = false
  fixture.beforeEmbed = async () => {
    if (fixture.inputs.length === 2) {
      waiting = true
      await new Promise<void>((resolve) => {
        release = resolve
      })
    }
  }
  const id = enqueueRebuild()
  startJobs()
  try {
    await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 10000 })
    expect(temporaryTables()).toHaveLength(1)
    for (const close of [...fixture.closing]) close(db)
    expect(temporaryTables()).toEqual([])
  } finally {
    release?.()
  }
  expect((await terminal(id)).status).toBe('failed')
  expect(fixture.inputs).toHaveLength(2)
  expect(preserved()).toEqual(previous)
})

it('loses the TEMP staging on a real connection close even when cleanup code did not run', () => {
  const staging = new RebuildStaging({ connection: db, vaultId })
  staging.insert(
    1,
    uuidv7(),
    uuidv7(),
    payloadHash('controlled input'),
    Buffer.from(new Float32Array([0, 1, ...Array(766).fill(0)]).buffer)
  )
  expect(temporaryTables()).toHaveLength(1)
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'rag_rebuild_*'").all()).toEqual([])
  db.close()
  db = openKnowledgeConnection(join(fixture.directory, 'vault/jiwei.db'))
  fixture.db = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  expect(temporaryTables()).toEqual([])
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'rag_rebuild_*'").all()).toEqual([])
  staging.dispose()
  expect(db.prepare('SELECT count(*) n FROM vector_index_catalog').get()).toEqual({ n: 1 })
})

it('lets repeated explicit reindex requests continue the same admitted target without appending another epoch', async () => {
  const { requestActiveManifestRebuild } = await import('../activeManifestRebuildRequest')
  const first = await requestActiveManifestRebuild({ connection: db, vaultId })
  const second = await requestActiveManifestRebuild({ connection: db, vaultId })
  expect(first).toMatchObject({ state: 'queued', targetEpochId: target.epochId })
  expect(second).toEqual(first)
  expect(db.prepare('SELECT count(*) n FROM embedding_compatibility_epochs').get()).toEqual({ n: 2 })
  expect(fixture.inputs).toEqual([])
  expect(preserved()).toEqual(previous)
  startJobs()
  if (first.state !== 'queued') throw new Error('EXPECTED_REBUILD_JOB')
  expect(await terminal(first.jobId)).toMatchObject({ status: 'done', error: null })
})

it('rejects a changed exact tokenizer result before embedding rather than certifying the retained token metadata', async () => {
  fixture.tokenCount = 21
  const id = enqueueRebuild()
  startJobs()
  expect(await terminal(id)).toMatchObject({ status: 'failed', error: 'REBUILD_PROJECTION_TOKEN_MISMATCH' })
  expect(fixture.inputs).toEqual([])
  expect(fixture.counts).toHaveLength(1)
  expect(temporaryTables()).toEqual([])
  expect(preserved()).toEqual(previous)
})

it('retries owned TEMP cleanup after an enclosing transaction rolled back the first drop', () => {
  const staging = new RebuildStaging({ connection: db, vaultId })
  expect(() =>
    db.transaction(() => {
      staging.dispose()
      throw new Error('CONTROLLED_OUTER_ROLLBACK')
    })()
  ).toThrow('CONTROLLED_OUTER_ROLLBACK')
  expect(temporaryTables()).toHaveLength(1)
  expect(() => staging.insert(1, uuidv7(), uuidv7(), payloadHash('discarded'), Buffer.alloc(0))).toThrow('STALE_INPUT')
  staging.dispose()
  expect(temporaryTables()).toEqual([])
})

async function freshHealthyVault() {
  await stopJobsAndWait()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
  await setupVault(false)
}

it('reencodes actual retained media IR with no ASR resources instead of re-entering the parser runtime', async () => {
  await stopJobsAndWait()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
  await setupVault(true, 'media')
  const id = enqueueRebuild()
  startJobs()
  const result = await terminal(id)
  expect(result).toMatchObject({ status: 'done', error: null })
  expect(fixture.asrCaptures).toBe(0)
  expect(fixture.inputs.slice().sort()).toEqual(originalInputs.slice().sort())
  expect(preserved()).toEqual(previous)
  const candidate = store.getManifest(JSON.parse(result.result!).manifest)
  expect(candidate.state).toBe('candidate_ready')
  expect(candidate.roots.map((root) => root.revisionId).sort()).toEqual(bundles.map((bundle) => bundle.revision.id).sort())
})

it('does not require a current default parser selection to reencode the frozen retained revisions', async () => {
  await stopJobsAndWait()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
  // Historical retained metadata can exist before a current producer selector
  // is configured. Do not delete a protected selection tombstone to arrange it.
  await setupVault(true, 'text', false)
  const id = enqueueRebuild()
  startJobs()
  expect(await terminal(id)).toMatchObject({ status: 'done', error: null })
  expect(fixture.inputs.slice().sort()).toEqual(originalInputs.slice().sort())
  expect(preserved()).toEqual(previous)
})

it('rejects corrupt retained recipe metadata before issuing a queue capability or sending any model input', async () => {
  await stopJobsAndWait()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
  await setupVault(true, 'text', false, true)
  const captured = vi.spyOn(JobInputGuard, 'captureRetained')
  expect(() => enqueueRebuild()).toThrow('RECIPE_INTEGRITY')
  expect(captured).not.toHaveBeenCalled()
  expect(fixture.inputs).toEqual([])
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(preserved()).toEqual(previous)
})

it('records the actual retained producer recipe hash without claiming a current selection revision', async () => {
  const replacement = registerRecipe(db, {
    algorithm: 'document-structure',
    version: 99,
    parserProfileId: null,
    embeddingProfileId: space.profile.id
  })
  selectRecipe(db, 'text-projection-v1', replacement.id)
  const id = enqueueRebuild()
  startJobs()
  const result = await terminal(id)
  expect(result).toMatchObject({ status: 'done', error: null })
  const receipt = JSON.parse(result.result!),
    recipe = db.prepare('SELECT config_hash FROM processing_recipes WHERE id=?').get(recipeId) as { config_hash: string }
  expect(receipt.producer).toEqual({
    kind: 'retained_revision',
    root: bundles[0].sourceIR.rootRef,
    revisionId: bundles[0].revision.id,
    recipeId,
    recipeHash: recipe.config_hash
  })
  expect(receipt).not.toHaveProperty('recipeRevision')
  expect(receipt).not.toHaveProperty('builtRoot')
  expect(ActiveManifestCandidateReceiptSchema.safeParse(receipt).success).toBe(true)
  expect(IndexCandidateReceiptSchema.safeParse(receipt).success).toBe(false)
  expect(ActiveManifestCandidateReceiptSchema.safeParse({ ...receipt, expectedActive: null }).success).toBe(false)
  expect(
    ActiveManifestCandidateReceiptSchema.safeParse({ ...receipt, manifest: { ...receipt.manifest, vaultId: 'other-vault' } }).success
  ).toBe(false)
  expect(
    ActiveManifestCandidateReceiptSchema.safeParse({ ...receipt, sourceEpochs: [...receipt.sourceEpochs, receipt.sourceEpochs[0]] }).success
  ).toBe(false)
  expect(
    ActiveManifestCandidateReceiptSchema.safeParse({ ...receipt, producer: { ...receipt.producer, revisionId: uuidv7() } }).success
  ).toBe(false)
  expect(preserved()).toEqual(previous)
})

it('keeps retained intent metadata-only and rejects descriptions or forged leases as read authority', async () => {
  const opened = { connection: db, vaultId },
    input: JobInput = { kind: 'retained-revision', root: bundles[0].sourceIR.rootRef, revisionId: bundles[0].revision.id },
    capture = vi.spyOn(JobInputGuard, 'captureRetained'),
    changes = db.prepare('SELECT total_changes() n').get()
  const intent = captureJobIntent(opened, JSON.parse(JSON.stringify(input)))
  expect(JSON.parse(intent)).toMatchObject({
    retainedRevisionId: input.revisionId,
    sourceEpoch: bundles[0].sourceEpoch,
    originalHash: bundles[0].sourceIR.snapshotHash,
    recipe: { id: recipeId, selectionKind: 'retained_revision' },
    embedding: { id: target.profile.id, epoch: target.epochId }
  })
  expect(intent).not.toContain('ALPHA first immutable paragraph')
  expect(capture).not.toHaveBeenCalled()
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(changes)
  await expect(JobInputGuard.capture(opened, input)).rejects.toThrow('STALE_INPUT')
  await expect(JobInputGuard.capture(opened, input, undefined, { jobId: uuidv7() })).rejects.toThrow('STALE_INPUT')
  expect(() => captureJobIntent(opened, { ...input, root: { ...input.root, vaultId: 'other-vault' } })).toThrow('STALE_INPUT')
  expect(() => captureJobIntent(opened, { ...input, revisionId: bundles[1].revision.id })).toThrow('STALE_INPUT')
  expect(capture).not.toHaveBeenCalled()
  expect(fixture.inputs).toEqual([])
})

it('issues an exact read-only retained primary only to its real queue lease and cannot sign parser diagnostics', async () => {
  let guard!: JobInputGuard, lease!: JobExecutionLease, rejectedDiagnostic: boolean | undefined
  registerJobKind('fixture.retained-primary-boundaries', {
    title: () => '',
    maxAttempts: 1,
    input: () => ({ kind: 'retained-revision', root: bundles[0].sourceIR.rootRef, revisionId: bundles[0].revision.id }),
    run: async (_, ctx) => {
      guard = ctx.inputGuard!
      lease = ctx.executionLease!
      expect(guard.proof.retainedRevisionId).toBe(bundles[0].revision.id)
      expect(store.readRetainedJobRevision(bundles[0].revision, guard, lease).revision).toEqual(bundles[0].revision)
      expect(() => assertWritableJobInput(guard, db, vaultId, lease)).toThrow('RETAINED_REVISION_READ_ONLY')
      expect(() => assertParserJobInput(guard, db, vaultId, lease)).toThrow('RETAINED_REVISION_READ_ONLY')
      expect(() => store.writeGuardedRevision(bundles[0], guard, lease)).toThrow('RETAINED_REVISION_READ_ONLY')
      expect(() =>
        store.readRetainedJobRevision(bundles[0].revision, JSON.parse(JSON.stringify(guard.proof)) as JobInputGuard, lease)
      ).toThrow('STALE_INPUT')
      expect(() => store.readRetainedJobRevision(bundles[0].revision, { ...guard } as JobInputGuard, lease)).toThrow('STALE_INPUT')
      expect(() => store.readRetainedJobRevision(bundles[1].revision, guard, lease)).toThrow('STALE_INPUT')
      expect(() => store.readRetainedJobRevision({ vaultId: 'other-vault', id: bundles[0].revision.id }, guard, lease)).toThrow(
        'CROSS_VAULT_REFERENCE'
      )
      expect(() => store.readRetainedJobRevision(bundles[0].revision, guard, { ...lease })).toThrow('STALE_INPUT')
      await expect(
        JobInputGuard.capture(
          { connection: db, vaultId: 'other-vault' },
          { kind: 'retained-revision', root: bundles[0].sourceIR.rootRef, revisionId: bundles[0].revision.id },
          ctx.signal,
          lease
        )
      ).rejects.toThrow('STALE_INPUT')
      const fact = {
        producer: 'document-worker',
        state: 'failed',
        operation: 'docling-semantic',
        parentPhase: 'SPAWN',
        lastObservedChildPhase: null,
        phaseSamples: [],
        cpuLimitKind: 'watchdog',
        cpuSeconds: 1,
        elapsedMs: 10,
        maxRSSBytes: 1024,
        exitCode: null,
        exitSignal: 'SIGKILL',
        componentProfileHash: 'a'.repeat(64)
      }
      rejectedDiagnostic = ctx.observeAttempt?.(fact)
      throw Object.assign(new Error('CONTROLLED_RETAINED_FAILURE'), { permanent: true })
    }
  })
  const id = enqueue('fixture.retained-primary-boundaries', {})
  startJobs()
  expect(await terminal(id)).toMatchObject({ status: 'failed', error: 'CONTROLLED_RETAINED_FAILURE', result: null })
  expect(rejectedDiagnostic).toBe(false)
  expect(() => guard.assertCurrent()).toThrow('STALE_INPUT')
  expect(() => store.readRetainedJobRevision(bundles[0].revision, guard, lease)).toThrow('STALE_INPUT')
  expect(fixture.inputs).toEqual([])
  expect(preserved()).toEqual(previous)
})

async function pausedRetainedRebuild() {
  const captures = vi.spyOn(JobInputGuard, 'captureRetained')
  let release!: () => void,
    waiting = false
  fixture.beforeEmbed = async () => {
    if (fixture.inputs.length === 1) {
      waiting = true
      await new Promise<void>((resolve) => {
        release = resolve
      })
    }
  }
  const id = enqueueRebuild()
  startJobs()
  await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 10000 })
  expect(captures).toHaveBeenCalledTimes(2)
  pauseJob(id)
  expect(temporaryTables()).toEqual([])
  release()
  await stopJobsAndWait()
  fixture.beforeEmbed = null
  expect(job(id).status).toBe('paused')
  expect(captures.mock.calls.every((call) => call[3] !== undefined)).toBe(true)
  return { id, captures }
}

it('resumes a retained job through metadata-only preflight then reacquires all members under a new real lease', async () => {
  const { id, captures } = await pausedRetainedRebuild(),
    oldLease = captures.mock.calls[0][3]
  startJobs()
  await resumeJob(id)
  expect(captures).toHaveBeenCalledTimes(2)
  expect(fixture.inputs).toHaveLength(1)
  const result = await terminal(id)
  expect(result).toMatchObject({ status: 'done', error: null })
  expect(captures).toHaveBeenCalledTimes(4)
  expect(captures.mock.calls[2][3]).not.toBe(oldLease)
  expect(captures.mock.calls[2][3]).toBe(captures.mock.calls[3][3])
  expect(fixture.inputs).toHaveLength(5)
  expect(JSON.parse(result.result!).target.epochId).toBe(target.epochId)
  expect(temporaryTables()).toEqual([])
  expect(preserved()).toEqual(previous)
})

it('does not issue a resumed retained capability or another epoch when the fixed target becomes unverified', async () => {
  const { id, captures } = await pausedRetainedRebuild()
  invalidateEmbeddingSpace(db, target)
  const atFailure = preserved()
  startJobs()
  await expect(resumeJob(id)).rejects.toThrow('EMBEDDING_SPACE_UNVERIFIED')
  expect(job(id).status).toBe('paused')
  expect(captures).toHaveBeenCalledTimes(2)
  expect(fixture.inputs).toHaveLength(1)
  expect(preserved()).toEqual(atFailure)
  expect(db.prepare('SELECT count(*) n FROM embedding_compatibility_epochs').get()).toEqual({ n: 2 })
})

it('compares the freshly captured real retained proof with the saved proof before allowing the execution to run', async () => {
  const id = enqueueRebuild(),
    payload = (db.prepare('SELECT payload FROM jobs WHERE id=?').get(id) as { payload: string }).payload
  db.prepare('INSERT INTO job_input_proofs(job_id,generation,payload_hash,proof) VALUES(?,?,?,?)').run(
    id,
    uuidv7(),
    payloadHash(payload),
    JSON.stringify({ version: 1, copiedMetadataIsNotAProof: true })
  )
  const captured = vi.spyOn(JobInputGuard, 'captureRetained')
  startJobs()
  expect(await terminal(id)).toMatchObject({ status: 'failed', error: 'STALE_INPUT' })
  expect(captured).toHaveBeenCalledTimes(1)
  expect(captured.mock.calls[0][3]).toBeDefined()
  expect(fixture.inputs).toEqual([])
  expect(fixture.counts).toEqual([])
  expect(preserved()).toEqual(previous)
})

it('does not enqueue an ordinary publication or reuse a retained rebuild receipt as a selected-parser candidate', async () => {
  const id = enqueueRebuild()
  startJobs()
  const result = await terminal(id)
  expect(result).toMatchObject({ status: 'done', error: null })
  await stopJobsAndWait()
  const candidate = JSON.parse(result.result!),
    count = db.prepare('SELECT count(*) n FROM jobs').get()
  expect(() =>
    enqueueIndexCandidatePublication({ candidate, gateRun: { vaultId, id: uuidv7() }, preview: { vaultId, id: uuidv7() } })
  ).toThrow()
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual(count)
  expect(findReusableIndexCandidate({ connection: db, vaultId }, bundles[0].sourceIR.rootRef, recipeId, 'text-projection-v1')).toBeNull()
  expect(preserved()).toEqual(previous)
})
function seedLegacySentinel() {
  const inserted = db
    .prepare(
      "INSERT INTO chunks(owner_type,owner_id,parent_type,parent_id,model,hash,created_at) VALUES('segment','controlled-legacy','source','alpha','controlled-legacy',?,1)"
    )
    .run(payloadHash('legacy sentinel'))
  db.prepare('INSERT INTO vec_chunks(rowid,embedding) VALUES(?,?)').run(
    BigInt(inserted.lastInsertRowid),
    Buffer.from(new Float32Array([1, ...Array(511).fill(0)]).buffer)
  )
}
function assertLegacySentinel() {
  expect(db.prepare('SELECT count(*) n FROM chunks').get()).toEqual({ n: 1 })
  expect(db.prepare('SELECT count(*) n FROM vec_chunks').get()).toEqual({ n: 1 })
}

it.each(['created', 'reused', 'admission_profile', 'admission_cas', 'enqueue'] as const)(
  'keeps the original reindex gesture away from clearIndex for %s recovery',
  async (scenario) => {
    if (scenario === 'created' || scenario === 'enqueue') {
      await freshHealthyVault()
      invalidateEmbeddingSpace(db, space)
    }
    const { reindexEmbedding } = await import('../activeManifestRebuildRequest'),
      embedding = await import('../embedding'),
      indexer = await import('../indexer')
    seedLegacySentinel()
    vi.spyOn(embedding, 'refreshStatus').mockImplementation(async () => embedding.getStatus())
    const clear = vi.spyOn(indexer, 'clearIndex')
    if (scenario === 'admission_profile') fixture.runtimeHash = 'c'.repeat(64)
    if (scenario === 'admission_cas')
      fixture.beforeSession = () => {
        fixture.beforeSession = null
        db.prepare("UPDATE active_index SET sequence=sequence+1 WHERE key='retrieval'").run()
      }
    if (scenario === 'enqueue')
      db.exec(
        "CREATE TRIGGER reject_rebuild_enqueue BEFORE INSERT ON jobs WHEN NEW.kind='index.rebuildActiveCandidate' BEGIN SELECT RAISE(ABORT,'CONTROLLED_REBUILD_ENQUEUE'); END"
      )
    if (scenario === 'admission_cas' || scenario === 'admission_profile') await expect(reindexEmbedding()).rejects.toThrow('STALE_INPUT')
    else if (scenario === 'enqueue') await expect(reindexEmbedding()).rejects.toThrow('CONTROLLED_REBUILD_ENQUEUE')
    else await reindexEmbedding()
    expect(clear).not.toHaveBeenCalled()
    assertLegacySentinel()
    expect(db.prepare('SELECT count(*) n FROM embedding_compatibility_epochs').get()).toEqual({ n: scenario === 'enqueue' ? 1 : 2 })
    expect(fixture.inputs).toEqual([])
    expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='index.rebuildActiveCandidate'").get()).toEqual({
      n: scenario === 'admission_cas' || scenario === 'admission_profile' || scenario === 'enqueue' ? 0 : 1
    })
    if (scenario === 'created' || scenario === 'reused') {
      const queued = db.prepare("SELECT id FROM jobs WHERE kind='index.rebuildActiveCandidate'").get() as { id: string }
      startJobs()
      const completed = await terminal(queued.id)
      expect(completed).toMatchObject({ status: 'done', error: null })
      const candidate = store.getManifest(JSON.parse(completed.result!).manifest)
      expect(candidate.state).toBe('candidate_ready')
      expect(candidate.compatibilityEpoch).not.toBe(space.epochId)
      expect(candidate.roots.map((root) => root.revisionId).sort()).toEqual(bundles.map((bundle) => bundle.revision.id).sort())
      expect(preserved().active).toEqual(previous.active)
      expect(preserved().cache).toEqual(previous.cache)
      expect(preserved().oldVectors).toEqual(previous.oldVectors)
      expect(clear).not.toHaveBeenCalled()
      assertLegacySentinel()
    }
  }
)

it('refreshes guarded ingestion from healthy reindex while preserving the archived index', async () => {
  await freshHealthyVault()
  const { reindexEmbedding } = await import('../activeManifestRebuildRequest'),
    embedding = await import('../embedding'),
    indexer = await import('../indexer'),
    ingest = await import('../ingestIndex'),
    order: string[] = []
  seedLegacySentinel()
  const actualClear = indexer.clearIndex
  vi.spyOn(embedding, 'refreshStatus').mockImplementation(async () => {
    order.push('refresh')
    return embedding.getStatus()
  })
  vi.spyOn(indexer, 'clearIndex').mockImplementation(() => {
    order.push('clear')
    actualClear()
  })
  // Existing installed-component configuration and background synchronization
  // are separate owners; this test verifies only the explicit gesture routing.
  vi.spyOn(ingest, 'configureInstalledIngest').mockImplementation(async () => {
    order.push('configure')
    return []
  })
  vi.spyOn(ingest, 'enqueueIngestBuilds').mockImplementation((roots, options) => {
    expect(roots).toBeUndefined()
    expect(options).toEqual({ refresh: true })
    order.push('refresh-index')
  })
  await reindexEmbedding()
  expect(order).toEqual(['refresh', 'configure', 'refresh-index'])
  assertLegacySentinel()
  expect(db.prepare('SELECT count(*) n FROM embedding_compatibility_epochs').get()).toEqual({ n: 1 })
  expect(preserved()).toEqual(previous)
})
