import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import type { LocalEmbeddingSession } from '../localEmbedding'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { createPhysicalIndex } from '../../../db/vectorIndexes'
import {
  freezeEmbeddingSpace,
  invalidateEmbeddingSpace,
  localEmbeddingProfile,
  createEmbeddingCache,
  type EmbeddingSpace
} from '../embeddingProfile'
import { serializeEmbeddingInput } from '../tokenizer'
import { registerRecipe, selectRecipe } from '../../knowledgeHealth/processingRecipe'

const fixture = vi.hoisted(() => ({
  directory: '',
  db: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null,
  session: null as LocalEmbeddingSession | null,
  beforeCode: null as (() => void | Promise<void>) | null,
  doclingInstalled: false,
  enqueue: vi.fn(() => 'controlled-queued-job'),
  worker: vi.fn(() => ({ hash: 'c'.repeat(64), assertCurrent() {} })),
  configureDocling: vi.fn(async () => ({})),
  configureBuiltinDocument: vi.fn(async () => ({}))
}))
// The managed session/installed components and queue dispatch are external
// boundaries. Real settings, policy, recipes, epochs and serving SQL use the
// migrated disposable vault. These metadata fixtures make no native-ready claim.
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getLocale: () => 'en', getAppPath: () => process.cwd(), isPackaged: false, on() {}, once() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  nativeTheme: {},
  dialog: {}
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../events', () => ({ emit() {}, onMainEvent: () => () => {} }))
vi.mock('../../../db', () => ({
  getSqlite: () => fixture.db,
  getDb: () => fixture.orm,
  onDatabaseClosing: () => () => {},
  dataDir: () => join(fixture.directory, 'data'),
  assetsDir: () => join(fixture.directory, 'data/assets')
}))
vi.mock('../requestReader', () => ({ currentRepresentationVault: () => ({ connection: fixture.db, vaultId: 'ingest-epoch-readiness' }) }))
vi.mock('../localEmbedding', () => ({
  isInstalled: async () => true,
  withInstalledEmbeddingSession: async (
    operation: (session: LocalEmbeddingSession) => Promise<unknown>,
    owner: { assertCurrent(): void }
  ) => {
    owner.assertCurrent()
    const result = await operation(fixture.session!)
    owner.assertCurrent()
    return result
  }
}))
vi.mock('../../jobs', () => ({
  enqueue: fixture.enqueue,
  captureJobWorkerBuild: fixture.worker,
  registerJobKind() {},
  redactedJobFailure: (error: unknown) => error
}))
const unavailable = vi.hoisted(() => async (): Promise<never> => {
  throw new Error('CONTROLLED_COMPONENT_UNAVAILABLE')
})
vi.mock('../../parsers/documentJobs', () => ({
  documentComponent: unavailable,
  projectDocumentJob: unavailable,
  configureInstalledDocumentProjection: fixture.configureDocling
}))
vi.mock('../../parsers/documentRuntime', () => ({ DOCUMENT_PIPELINE_HASH: 'd'.repeat(64) }))
vi.mock('../../parsers/codeJobs', () => ({
  CODE_PIPELINE_HASH: 'e'.repeat(64),
  projectCodeJob: unavailable,
  configureInstalledCodeProjection: async () => {
    await fixture.beforeCode?.()
    return unavailable()
  }
}))
vi.mock('../../parsers/builtinDocument', () => ({
  BUILTIN_DOCUMENT_ENGINE: 'jiwei-builtin-document',
  BUILTIN_CODE_ENGINE: 'jiwei-builtin-code',
  doclingComponentInstalled: async () => fixture.doclingInstalled,
  selectedDocumentParserEngine: () => null,
  selectedCodeParserEngine: () => null,
  projectBuiltinDocumentJob: unavailable,
  projectBuiltinCodeJob: unavailable,
  configureInstalledBuiltinDocumentProjection: fixture.configureBuiltinDocument,
  configureInstalledBuiltinCodeProjection: async () => {
    await fixture.beforeCode?.()
    return {}
  }
}))
vi.mock('../../parsers/tableJobs', () => ({ projectTableJob: unavailable, configureInstalledTableProjection: unavailable }))
vi.mock('../../parsers/nativeJobs', () => ({ projectNativeJob: unavailable, configureInstalledNativeProjection: unavailable }))
vi.mock('../../parsers/textProjection', () => ({ projectTextJob: unavailable, configureInstalledTextProjection: unavailable }))
vi.mock('../../asr', () => ({ captureInstalledAsr: unavailable }))
vi.mock('../../knowledgeHealth/draftCorrectionJob', () => ({ registerDraftCorrectionJob() {} }))
vi.mock('../../knowledgeHealth/ingestCandidate', () => ({ publishIngestRevision: unavailable, requiresIndexCandidate: unavailable }))
vi.mock('../../knowledgeHealth/candidate', () => ({
  buildIndexCandidate: unavailable,
  publishIndexCandidate: unavailable,
  findReusableIndexCandidate: () => null
}))

import { configureInstalledIngest, enqueueIngestBuilds, ingestFamilyOf } from '../ingestIndex'

const root = { vaultId: 'ingest-epoch-readiness', entityType: 'source' as const, entityId: 'source' }
let db: Database.Database, space: EmbeddingSpace, parserId: string, recipeId: string, revisionId: string

beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-ingest-epoch-'))
  const data = join(fixture.directory, 'data')
  mkdirSync(data)
  writeFileSync(join(fixture.directory, 'jiwei-config.json'), JSON.stringify({ dataDir: data, vaults: [{ id: root.vaultId, path: data }] }))
  db = openKnowledgeConnection(join(data, 'jiwei.db'))
  fixture.db = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(fixture.orm, { migrationsFolder: 'resources/migrations' })
  fixture.enqueue.mockClear()
  fixture.worker.mockClear()
  fixture.beforeCode = null
  fixture.doclingInstalled = false
  fixture.configureDocling.mockClear()
  fixture.configureBuiltinDocument.mockClear()
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } })
  )
  db.prepare("INSERT INTO settings(key,value) VALUES('retrieval',?)").run(JSON.stringify({ autoUpgrade: true }))
  fixture.session = {
    artifactHash: 'a'.repeat(64),
    runtimeHash: 'b'.repeat(64),
    configurationIdentity: 'controlled-installed-session',
    maxInputTokens: { state: 'known', value: 8192 },
    assertCurrent() {},
    count: unavailable,
    embed: unavailable
  }
  space = freezeEmbeddingSpace(db, localEmbeddingProfile(fixture.session))
  parserId = uuidv7()
  const capabilities = JSON.stringify({ protocol: 'jiwei-table-pipeline-v1', formats: ['xlsx', 'csv'], workerBuildHash: 'c'.repeat(64) })
  db.prepare('INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,?,?,?,?,1)').run(
    parserId,
    'jiwei-table-pipeline',
    '1',
    capabilities,
    payloadHash(capabilities)
  )
  recipeId = registerRecipe(db, {
    algorithm: 'table-structure',
    version: 1,
    parserProfileId: parserId,
    embeddingProfileId: space.profile.id
  }).id
  selectRecipe(db, 'table-projection-v1', recipeId)
  db.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES(?,'xlsx',1,1)").run('f'.repeat(64))
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,accessed_at,created_at,updated_at) VALUES(?,'Queue metadata fixture','xlsx',?,'library',1,1,1)"
  ).run(root.entityId, 'f'.repeat(64))
  revisionId = uuidv7()
  const epoch = (
    db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id=?").get(root.entityId) as { epoch: number }
  ).epoch
  db.prepare(
    "INSERT INTO representation_revisions(id,root_type,root_id,origin,parser_profile_id,recipe_id,source_epoch,content_hash,author,reason,created_at,updated_at,availability) VALUES(?,'source',?,'machine',?,?,?,?, 'queue-fixture','SOURCE_INGEST',1,1,'available')"
  ).run(revisionId, root.entityId, parserId, recipeId, epoch, payloadHash('queue metadata'))
  const input = serializeEmbeddingInput(space.profile, 'doc', 'Owned synthetic cache input')
  createEmbeddingCache(db, root.vaultId).write(
    space,
    input,
    Array.from({ length: 768 }, (_, index) => Number(index === 0)),
    root,
    null
  )
})
afterEach(() => {
  if (db?.open) db.close()
  fixture.db = null
  fixture.orm = null
  rmSync(fixture.directory, { recursive: true, force: true })
})

function stored() {
  return {
    epochs: db.prepare('SELECT * FROM embedding_compatibility_epochs ORDER BY id').all(),
    profiles: db.prepare('SELECT * FROM embedding_profiles ORDER BY id').all(),
    active: db.prepare('SELECT * FROM active_index').all(),
    cache: db.prepare('SELECT * FROM embedding_cache_entries ORDER BY id').all()
  }
}
function serving() {
  const physical = createPhysicalIndex(db, space.profile.id, space.epochId, 1),
    id = uuidv7(),
    lexicalBinding = { state: 'unavailable' },
    vectorBinding = {
      state: 'available',
      profileId: physical.embedding_profile_id,
      compatibilityEpoch: physical.compatibility_epoch,
      physicalIndexId: physical.id,
      generation: physical.generation,
      schemaHash: physical.schema_hash,
      memberHash: payloadHash('[]')
    }
  const memberHash = payloadHash(
    JSON.stringify({
      lexicalBinding,
      vectorBinding,
      roots: [{ rootType: 'source', rootId: root.entityId, revisionId }],
      projections: [],
      lexical: []
    })
  )
  db.prepare(
    "INSERT INTO index_manifests(id,member_hash,embedding_profile_id,compatibility_epoch,lexical_binding,vector_binding,strategy_hash,purpose,state,created_at) VALUES(?,?,?,?,?,?,?,'ingest','building',1)"
  ).run(
    id,
    memberHash,
    space.profile.id,
    space.epochId,
    JSON.stringify(lexicalBinding),
    JSON.stringify(vectorBinding),
    payloadHash('queue strategy')
  )
  db.prepare("INSERT INTO index_manifest_entries(id,manifest_id,root_type,root_id,revision_id,created_at) VALUES(?,?,'source',?,?,1)").run(
    uuidv7(),
    id,
    root.entityId,
    revisionId
  )
  for (const state of ['candidate_ready', 'active']) db.prepare('UPDATE index_manifests SET state=? WHERE id=?').run(state, id)
  db.prepare("INSERT INTO active_index(key,manifest_id,sequence) VALUES('retrieval',?,1)").run(id)
}

it('keeps an actually verified same-profile table ready while other unavailable components remain per-family results', async () => {
  const before = stored(),
    result = await configureInstalledIngest({ connection: db, vaultId: root.vaultId })
  expect(result.find((item) => item.family === 'table')).toEqual({ family: 'table', state: 'ready' })
  // Documents and code no longer depend on the optional Docling component: the
  // built-in parsers configure them. Media still reports its missing ASR per family.
  expect(result.find((item) => item.family === 'document')).toEqual({ family: 'document', state: 'ready' })
  expect(result.find((item) => item.family === 'code')).toEqual({ family: 'code', state: 'ready' })
  expect(stored()).toEqual(before)
})

it('selects the installed Docling component for PDF while configuring document and code defaults as built-in', async () => {
  const opened = { connection: db, vaultId: root.vaultId }
  fixture.doclingInstalled = true
  const result = await configureInstalledIngest(opened)
  expect(fixture.configureDocling).toHaveBeenCalledExactlyOnceWith(opened, undefined, 'pdf-projection-v1')
  expect(fixture.configureBuiltinDocument).toHaveBeenCalledExactlyOnceWith(opened)
  expect(result).toEqual(expect.arrayContaining([
    { family: 'document', state: 'ready' },
    { family: 'pdf', state: 'ready' },
    { family: 'code', state: 'ready' }
  ]))
  db.prepare("UPDATE assets SET ext='pdf' WHERE id=?").run('f'.repeat(64))
  expect(ingestFamilyOf(opened, { type: 'source', id: root.entityId })).toBe('pdf')
  db.prepare("UPDATE assets SET ext='docx' WHERE id=?").run('f'.repeat(64))
  expect(ingestFamilyOf(opened, { type: 'source', id: root.entityId })).toBe('document')
})

it('recognizes compatible installed worker protocols across a compiled build upgrade', async () => {
  fixture.worker.mockReturnValueOnce({ hash: 'f'.repeat(64), assertCurrent() {} })
  const result = await configureInstalledIngest({ connection: db, vaultId: root.vaultId })
  expect(result).toContainEqual({ family: 'table', state: 'ready' })
})

it.each(['drifted', 'expired'] as const)(
  'rejects the entire installed-session setup for a %s same-profile epoch without changing it',
  async (change) => {
    if (change === 'drifted') invalidateEmbeddingSpace(db, space)
    else db.prepare('UPDATE embedding_compatibility_epochs SET lease_expires_at=? WHERE id=?').run(Date.now() - 1, space.epochId)
    const before = stored()
    await expect(configureInstalledIngest({ connection: db, vaultId: root.vaultId })).rejects.toThrow('EMBEDDING_SPACE_UNVERIFIED')
    expect(fixture.worker).not.toHaveBeenCalled()
    expect(fixture.enqueue).not.toHaveBeenCalled()
    expect(stored()).toEqual(before)
  }
)

it.each(['drifted', 'expired'] as const)(
  'does not return ready when the shared epoch becomes %s across the final component await',
  async (change) => {
    let afterFault: ReturnType<typeof stored> | undefined
    fixture.beforeCode = async () => {
      await Promise.resolve()
      if (change === 'drifted') invalidateEmbeddingSpace(db, space)
      else db.prepare('UPDATE embedding_compatibility_epochs SET lease_expires_at=? WHERE id=?').run(Date.now() - 1, space.epochId)
      afterFault = stored()
    }
    await expect(configureInstalledIngest({ connection: db, vaultId: root.vaultId })).rejects.toThrow('EMBEDDING_SPACE_UNVERIFIED')
    expect(afterFault).toBeDefined()
    expect(stored()).toEqual(afterFault)
    expect(fixture.enqueue).not.toHaveBeenCalled()
  }
)

it('skips scheduling only the currently verified unexpired serving epoch', () => {
  serving()
  const before = stored()
  enqueueIngestBuilds()
  expect(fixture.enqueue).not.toHaveBeenCalled()
  expect(stored()).toEqual(before)
})

it('looks up a serving manifest member by its root during ingest reconciliation', () => {
  serving()
  const statements = vi.spyOn(db, 'prepare')
  let lookup: string | undefined
  try {
    enqueueIngestBuilds()
    lookup = statements.mock.calls.find(([sql]) => sql.includes(' AS retargeted'))?.[0]
  } finally {
    statements.mockRestore()
  }

  expect(fixture.enqueue).not.toHaveBeenCalled()
  expect(lookup).toBeDefined()
  const plan = db
    .prepare('EXPLAIN QUERY PLAN ' + lookup)
    .all(root.entityType, root.entityId, 0, recipeId, recipeId, Date.now()) as { detail: string }[]
  expect(plan.map(({ detail }) => detail)).toContainEqual(
    expect.stringMatching(/index_manifest_entries_u0 \(manifest_id=\? AND root_type=\? AND root_id=\?\)/)
  )
})

it('retains current lexical members when a vector-enabled source switches to keyword-only ingestion', () => {
  serving()
  const replacement = registerRecipe(db, {
    algorithm: 'table-structure', version: 2, parserProfileId: parserId, embeddingProfileId: null
  })
  selectRecipe(db, 'table-projection-v1', replacement.id)
  const before = stored()
  enqueueIngestBuilds()
  expect(fixture.enqueue).not.toHaveBeenCalled()
  expect(stored()).toEqual(before)
})

it('keeps current originals searchable across parser recipe updates until an explicit refresh', () => {
  serving()
  const replacement = registerRecipe(db, {
    algorithm: 'table-structure', version: 2, parserProfileId: parserId, embeddingProfileId: space.profile.id
  })
  selectRecipe(db, 'table-projection-v1', replacement.id)
  enqueueIngestBuilds()
  expect(fixture.enqueue).not.toHaveBeenCalled()
  enqueueIngestBuilds(undefined, { refresh: true })
  expect(fixture.enqueue).toHaveBeenCalledOnce()
})

it('schedules the affected original after a source-specific refresh', () => {
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,accessed_at,created_at,updated_at) VALUES('other','Other source','xlsx',?,'library',1,1,1)"
  ).run('f'.repeat(64))
  const affected = { type: 'source' as const, id: root.entityId }
  enqueueIngestBuilds([affected])
  expect(fixture.enqueue).toHaveBeenCalledExactlyOnceWith('ingest.project', affected, {
    dedupeKey: `ingest:source:${root.entityId}`,
    coalesceUnchangedInput: true
  })
})

it.each(['newer', 'drifted', 'expired'] as const)('does not use the %s serving epoch to suppress a real ingest dispatch', (change) => {
  serving()
  if (change === 'newer') {
    // Independently admitted later-epoch metadata is test input, not an epoch
    // recovery implementation. Production must not create or reactivate it here.
    db.prepare(
      "INSERT INTO embedding_compatibility_epochs(id,profile_id,policy_version,epoch,served_identity,state,reason_code,created_at) SELECT ?,profile_id,policy_version,epoch+1,served_identity,'verified','PINNED_IDENTITY',2 FROM embedding_compatibility_epochs WHERE id=?"
    ).run(uuidv7(), space.epochId)
  } else if (change === 'drifted') invalidateEmbeddingSpace(db, space)
  else db.prepare('UPDATE embedding_compatibility_epochs SET lease_expires_at=? WHERE id=?').run(Date.now() - 1, space.epochId)
  const before = stored()
  enqueueIngestBuilds()
  expect(fixture.enqueue).toHaveBeenCalledExactlyOnceWith(
    'ingest.project',
    { type: 'source', id: root.entityId },
    { dedupeKey: 'ingest:source:' + root.entityId, coalesceUnchangedInput: true }
  )
  expect(stored()).toEqual(before)
})
