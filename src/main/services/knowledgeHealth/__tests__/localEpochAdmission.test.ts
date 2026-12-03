import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import RawDatabase from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import type { LocalEmbeddingSession } from '../../ai/localEmbedding'
import type { EmbeddingSpace } from '../../ai/embeddingProfile'
import type { LocalEpochAdmission } from '../localEpochAdmission'
import type { JobExecutionLease } from '../../jobs'

const fixture = vi.hoisted(() => ({
  directory: '',
  session: null as LocalEmbeddingSession | null,
  beforeSession: null as null | (() => void),
  leaseCalls: 0,
  installedError: null as Error | null,
  runtimeCurrent: true,
  executionLease: {} as object,
  executionActive: true,
  count: vi.fn(),
  embed: vi.fn()
}))
vi.mock('electron', () => ({ app: { getPath: () => fixture.directory, getLocale: () => 'zh-CN' }, net: {}, BrowserWindow: {} }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../events', () => ({ emit() {} }))
vi.mock('../../../db', () => ({
  onDatabaseClosing: () => () => {},
  getSqlite: () => {
    throw new Error('UNEXPECTED_GLOBAL_SQLITE')
  }
}))
vi.mock('../../jobs', () => ({
  assertJobExecution: (lease: object) => {
    if (lease !== fixture.executionLease || !fixture.executionActive) throw new Error('STALE_INPUT')
  }
}))
vi.mock('../../settings', () => ({
  getSettings: (db: Database.Database) => ({
    ai: JSON.parse((db.prepare("SELECT value FROM settings WHERE key='ai'").get() as { value: string }).value)
  })
}))
// A transport/session double, never evidence that an installed model was run.
vi.mock('../../ai/localEmbedding', () => ({
  withInstalledEmbeddingSession: async (
    operation: (session: LocalEmbeddingSession) => Promise<unknown>,
    owner: { signal?: AbortSignal; assertCurrent(): void }
  ) => {
    fixture.leaseCalls++
    owner.signal?.throwIfAborted()
    owner.assertCurrent()
    if (fixture.installedError) throw fixture.installedError
    fixture.beforeSession?.()
    owner.assertCurrent()
    return operation(fixture.session!)
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { createPhysicalIndex } from '../../../db/vectorIndexes'
import {
  localEmbeddingProfile,
  freezeEmbeddingSpace,
  invalidateEmbeddingSpace,
  createEmbeddingCache,
  remoteEmbeddingProfile
} from '../../ai/embeddingProfile'
import { serializeEmbeddingInput } from '../../ai/tokenizer'
import { withInstalledLocalEpochAdmission, readInstalledLocalEpochAdmission, withInstalledLocalEpochTarget } from '../localEpochAdmission'

const vaultId = 'local-epoch-vault'
let db: Database.Database,
  space: EmbeddingSpace,
  active: { manifestId: string; sequence: number; memberHash: string },
  oldPhysicalTable: string
const opened = () => ({ connection: db, vaultId })
const owner = () => ({ assertCurrent() {} })
const targetOwner = () => ({ ...owner(), executionLease: fixture.executionLease as JobExecutionLease })
const latest = () =>
  db
    .prepare('SELECT id,epoch,state FROM embedding_compatibility_epochs WHERE profile_id=? ORDER BY epoch DESC LIMIT 1')
    .get(space.profile.id) as { id: string; epoch: number; state: string }
const expected = () => ({ active: { ...active }, profileId: space.profile.id, baselineEpochId: space.epochId, latestEpochId: latest().id })
function selectActive(
  selected: EmbeddingSpace,
  vectorBinding: unknown = { state: 'vector_unavailable', reasonCode: 'ENGINEERING_FIXTURE' }
) {
  const manifestId = uuidv7(),
    lexicalBinding = { state: 'unavailable' },
    memberHash = payloadHash(JSON.stringify({ lexicalBinding, vectorBinding, roots: [], projections: [], lexical: [] }))
  db.prepare(
    "INSERT INTO index_manifests(id,member_hash,embedding_profile_id,compatibility_epoch,lexical_binding,vector_binding,strategy_hash,purpose,state,created_at) VALUES(?,?,?,?,?,?,?,'ingest','building',1)"
  ).run(
    manifestId,
    memberHash,
    selected.profile.id,
    selected.epochId,
    JSON.stringify(lexicalBinding),
    JSON.stringify(vectorBinding),
    payloadHash('strategy')
  )
  for (const state of ['candidate_ready', 'active']) db.prepare('UPDATE index_manifests SET state=? WHERE id=?').run(state, manifestId)
  const prior = db.prepare("SELECT sequence FROM active_index WHERE key='retrieval'").get() as { sequence: number } | undefined
  const sequence = (prior?.sequence ?? 0) + 1
  if (prior) db.prepare("UPDATE active_index SET manifest_id=?,sequence=? WHERE key='retrieval'").run(manifestId, sequence)
  else db.prepare("INSERT INTO active_index(key,manifest_id,sequence) VALUES('retrieval',?,?)").run(manifestId, sequence)
  active = { manifestId, sequence, memberHash }
}
function protectedIdentity() {
  const tables = [
    'embedding_profiles',
    'embedding_cache_entries',
    'derived_payloads',
    'vector_index_catalog',
    'index_manifests',
    'active_index',
    oldPhysicalTable
  ]
  return payloadHash(
    JSON.stringify({
      tables: tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all()),
      baselineEpoch: db.prepare('SELECT * FROM embedding_compatibility_epochs WHERE id=?').all(space.epochId)
    })
  )
}
beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-local-epoch-'))
  mkdirSync(join(fixture.directory, 'vault'))
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ vaults: [{ id: vaultId, name: 'Fixture', path: join(fixture.directory, 'vault') }] })
  )
  db = openKnowledgeConnection(join(fixture.directory, 'vault/jiwei.db'))
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(JSON.stringify({ embedding: { mode: 'local' }, localCompute: 'cpu' }))
  fixture.leaseCalls = 0
  fixture.installedError = null
  fixture.beforeSession = null
  fixture.runtimeCurrent = true
  fixture.executionLease = {}
  fixture.executionActive = true
  fixture.count.mockReset().mockResolvedValue({ state: 'known', value: 10, unit: 'tokens' })
  fixture.embed.mockReset().mockImplementation(async (inputs: string[]) => inputs.map(() => [1, ...Array(767).fill(0)]))
  fixture.session = Object.freeze({
    assertCurrent: () => {
      if (!fixture.runtimeCurrent) throw new Error('EMBEDDING_SESSION_CHANGED')
    },
    artifactHash: 'a'.repeat(64),
    runtimeHash: 'b'.repeat(64),
    configurationIdentity: JSON.stringify({
      runtimeHash: 'b'.repeat(64),
      slot: 8192,
      slots: 4,
      batch: 8192,
      microBatch: 8192,
      special: 'runtime-default-add-special',
      computeMode: 'cpu',
      variant: 'cpu',
      backend: 'cpu'
    }),
    maxInputTokens: { state: 'known' as const, value: 8192, unit: 'tokens' },
    count: fixture.count,
    embed: fixture.embed
  })
  space = freezeEmbeddingSpace(db, localEmbeddingProfile(fixture.session))
  const physical = createPhysicalIndex(db, space.profile.id, space.epochId, 1),
    vector = new Float32Array(768)
  vector[0] = 1
  oldPhysicalTable = physical.table_name
  db.prepare(`INSERT INTO ${oldPhysicalTable}(rowid,embedding) VALUES(1,?)`).run(Buffer.from(vector.buffer))
  // Empty membership is sufficient for epoch admission. Full human/source
  // membership and candidate construction belong to the rebuild integration.
  selectActive(space, {
    state: 'available',
    profileId: space.profile.id,
    compatibilityEpoch: space.epochId,
    physicalIndexId: physical.id,
    generation: physical.generation,
    schemaHash: physical.schema_hash,
    memberHash: payloadHash('[]')
  })
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('source','Fixture','file','library',1,1,1)"
  ).run()
  createEmbeddingCache(db, vaultId).write(
    space,
    serializeEmbeddingInput(space.profile, 'doc', 'retained original'),
    Array.from(vector),
    { vaultId, entityType: 'source', entityId: 'source' },
    null
  )
})
afterEach(() => {
  db?.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it.each(['drifted', 'expired'] as const)(
  'appends a same-profile %s recovery epoch while preserving the old index, cache and active',
  async (state) => {
    if (state === 'drifted') invalidateEmbeddingSpace(db, space)
    else db.prepare('UPDATE embedding_compatibility_epochs SET lease_expires_at=1 WHERE id=?').run(space.epochId)
    const before = protectedIdentity()
    let receipt: LocalEpochAdmission | undefined
    const result = await withInstalledLocalEpochAdmission(opened(), expected(), owner(), (admission) => {
      receipt = admission
      const admitted = readInstalledLocalEpochAdmission(opened(), admission)
      expect(admitted.mode).toBe('created')
      expect(admitted.space.profile.id).toBe(space.profile.id)
      expect(admitted.space.epochId).not.toBe(space.epochId)
      expect(() => JSON.stringify(admission)).toThrow()
      expect(() => readInstalledLocalEpochAdmission(opened(), { ...admission })).toThrow()
      expect(() => readInstalledLocalEpochAdmission({ ...opened(), vaultId: 'other-vault' }, admission)).toThrow()
      return admitted.space.epochId
    })
    expect(result).toEqual({ state: 'admitted', value: latest().id })
    expect(latest()).toMatchObject({ epoch: 1, state: 'verified' })
    expect(protectedIdentity()).toBe(before)
    expect(() => readInstalledLocalEpochAdmission(opened(), receipt!)).toThrow()
    expect(fixture.embed).not.toHaveBeenCalled()
  }
)

it('reuses a previously admitted verified target when active is still old and reports a healthy current epoch as not required', async () => {
  expect(
    await withInstalledLocalEpochAdmission(opened(), expected(), owner(), () => {
      throw new Error('UNEXPECTED_CALLBACK')
    })
  ).toEqual({ state: 'not_required' })
  invalidateEmbeddingSpace(db, space)
  await withInstalledLocalEpochAdmission(opened(), expected(), owner(), () => 'first request')
  const target = latest().id
  const retried = await withInstalledLocalEpochAdmission(opened(), expected(), owner(), (handle) => {
    const admission = readInstalledLocalEpochAdmission(opened(), handle)
    expect(admission.mode).toBe('reused')
    expect(admission.previousEpochId).toBe(space.epochId)
    return admission.space.epochId
  })
  expect(retried).toEqual({ state: 'admitted', value: target })
  expect(latest().epoch).toBe(1)
})

it.each(['callback-failed', 'async-callback', 'cancel-on-enqueue'] as const)(
  'rolls back epoch creation and enqueue writes for %s',
  async (kind) => {
    invalidateEmbeddingSpace(db, space)
    const controller = new AbortController(),
      before = protectedIdentity(),
      count = db.prepare('SELECT count(*) n FROM jobs').get()
    await expect(
      withInstalledLocalEpochAdmission(opened(), expected(), { signal: controller.signal, assertCurrent() {} }, () => {
        db.prepare("INSERT INTO jobs(id,kind,payload,status,created_at,updated_at) VALUES(?,'fixture','{}','queued',1,1)").run(uuidv7())
        if (kind === 'callback-failed') throw new Error('CONTROLLED_ENQUEUE_FAILED')
        if (kind === 'cancel-on-enqueue') controller.abort(new Error('CONTROLLED_CANCELED'))
        return kind === 'async-callback' ? Promise.resolve('not a synchronous enqueue') : 'queued'
      })
    ).rejects.toThrow()
    expect(latest().id).toBe(space.epochId)
    expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual(count)
    expect(protectedIdentity()).toBe(before)
  }
)

it.each(['missing', 'capacity', 'runtime', 'configuration', 'latest', 'active', 'ai', 'canceled'] as const)(
  'rejects changed %s before admission',
  async (kind) => {
    invalidateEmbeddingSpace(db, space)
    const frozen = expected(),
      controller = new AbortController()
    if (kind === 'missing') fixture.installedError = new Error('EMBEDDING_MODEL_NOT_INSTALLED')
    if (kind === 'capacity')
      fixture.session = { ...fixture.session!, maxInputTokens: { state: 'unknown', value: null, reasonCode: 'UNMEASURED' } }
    if (kind === 'runtime') fixture.session = { ...fixture.session!, runtimeHash: 'c'.repeat(64) }
    if (kind === 'configuration') fixture.session = { ...fixture.session!, configurationIdentity: 'changed-compute-profile' }
    if (kind === 'latest')
      fixture.beforeSession = () =>
        db
          .prepare(
            "INSERT INTO embedding_compatibility_epochs(id,profile_id,policy_version,epoch,served_identity,state,reason_code,created_at) VALUES(?,?,'pinned-v1',1,?,'verified','PINNED_IDENTITY',1)"
          )
          .run(uuidv7(), space.profile.id, JSON.stringify(space.profile.model))
    if (kind === 'active') fixture.beforeSession = () => selectActive(space)
    if (kind === 'ai')
      fixture.beforeSession = () =>
        db.prepare("UPDATE settings SET value=? WHERE key='ai'").run(JSON.stringify({ embedding: { mode: 'cloud' } }))
    if (kind === 'canceled') controller.abort(new Error('CONTROLLED_CANCELED'))
    let called = false
    await expect(
      withInstalledLocalEpochAdmission(opened(), frozen, { signal: controller.signal, assertCurrent() {} }, () => {
        called = true
      })
    ).rejects.toThrow()
    expect(called).toBe(false)
    expect(latest().epoch).toBe(kind === 'latest' ? 1 : 0)
  }
)

it('rejects opaque and unverified profiles without manufacturing a new local profile', async () => {
  const remote = freezeEmbeddingSpace(db, remoteEmbeddingProfile('provider', 'https://opaque.invalid/v1', 'same-model'))
  space = remote
  selectActive(remote)
  await expect(withInstalledLocalEpochAdmission(opened(), expected(), owner(), () => {})).rejects.toThrow()
  expect(fixture.leaseCalls).toBe(0)
  expect(latest().epoch).toBe(0)
})

it('reacquires only the fixed target, and escaped sessions cannot count or embed after the callback', async () => {
  invalidateEmbeddingSpace(db, space)
  let target: { profileId: string; epochId: string; profileHash: string } | undefined
  await withInstalledLocalEpochAdmission(opened(), expected(), owner(), (handle) => {
    const current = readInstalledLocalEpochAdmission(opened(), handle)
    target = { profileId: current.space.profile.id, epochId: current.space.epochId, profileHash: current.profileHash }
  })
  let escaped: LocalEmbeddingSession | undefined
  const before = db.prepare('SELECT count(*) n FROM embedding_compatibility_epochs').get()
  await withInstalledLocalEpochTarget(opened(), target!, targetOwner(), async (session) => {
    escaped = session
    expect(await session.count('complete input')).toMatchObject({ state: 'known', value: 10 })
    expect(await session.embed(['complete input'])).toHaveLength(1)
  })
  expect(() => escaped!.assertCurrent()).toThrow()
  await expect(escaped!.count('late input')).rejects.toThrow()
  await expect(escaped!.embed(['late input'])).rejects.toThrow()
  expect(fixture.embed).toHaveBeenCalledTimes(1)
  invalidateEmbeddingSpace(db, { ...space, epochId: target!.epochId })
  await expect(withInstalledLocalEpochTarget(opened(), target!, targetOwner(), async () => {})).rejects.toThrow()
  expect(db.prepare('SELECT count(*) n FROM embedding_compatibility_epochs').get()).toEqual(before)
})

it('allows safe completion checks after commit but rejects count/embed once the real execution lease retires', async () => {
  invalidateEmbeddingSpace(db, space)
  const result = await withInstalledLocalEpochAdmission(opened(), expected(), owner(), (handle) => {
    const current = readInstalledLocalEpochAdmission(opened(), handle)
    return { profileId: current.space.profile.id, epochId: current.space.epochId, profileHash: current.profileHash }
  })
  if (result.state !== 'admitted') throw new Error('EXPECTED_ADMITTED')
  await withInstalledLocalEpochTarget(opened(), result.value, targetOwner(), async (session) => {
    fixture.executionActive = false
    expect(() => session.assertCurrent()).not.toThrow()
    await expect(session.count('after commit')).rejects.toThrow('STALE_INPUT')
    await expect(session.embed(['after commit'])).rejects.toThrow('STALE_INPUT')
  })
  expect(fixture.count).not.toHaveBeenCalled()
  expect(fixture.embed).not.toHaveBeenCalled()
})

it('keeps automatic freeze on its original invalid epoch instead of granting recovery', () => {
  invalidateEmbeddingSpace(db, space)
  expect(freezeEmbeddingSpace(db, localEmbeddingProfile(fixture.session!)).epochId).toBe(space.epochId)
  expect(latest()).toMatchObject({ epoch: 0, state: 'drifted' })
})

it('delegates a healthy active/latest to the existing reindex path without intercepting a deliberate compute-profile change', async () => {
  fixture.session = { ...fixture.session!, configurationIdentity: 'new user-selected compute profile' }
  expect(
    await withInstalledLocalEpochAdmission(opened(), expected(), owner(), () => {
      throw new Error('UNEXPECTED_CALLBACK')
    })
  ).toEqual({ state: 'not_required' })
  expect(fixture.leaseCalls).toBe(0)
  expect(latest().epoch).toBe(0)
})

it.each(['drifted', 'expired', 'superseded', 'wrong-profile', 'copied-lease'] as const)(
  'fixed target reacquisition rejects %s without appending another epoch',
  async (kind) => {
    invalidateEmbeddingSpace(db, space)
    const admitted = await withInstalledLocalEpochAdmission(opened(), expected(), owner(), (handle) => {
      const current = readInstalledLocalEpochAdmission(opened(), handle)
      return { profileId: current.space.profile.id, epochId: current.space.epochId, profileHash: current.profileHash }
    })
    if (admitted.state !== 'admitted') throw new Error('EXPECTED_ADMITTED')
    if (kind === 'drifted') invalidateEmbeddingSpace(db, { ...space, epochId: admitted.value.epochId })
    if (kind === 'expired')
      db.prepare('UPDATE embedding_compatibility_epochs SET lease_expires_at=1 WHERE id=?').run(admitted.value.epochId)
    if (kind === 'superseded')
      db.prepare(
        "INSERT INTO embedding_compatibility_epochs(id,profile_id,policy_version,epoch,served_identity,state,reason_code,created_at) VALUES(?,?,'pinned-v1',2,?,'verified','PINNED_IDENTITY',1)"
      ).run(uuidv7(), space.profile.id, JSON.stringify(space.profile.model))
    if (kind === 'wrong-profile') fixture.session = { ...fixture.session!, configurationIdentity: 'different compute backend' }
    const before = db.prepare('SELECT * FROM embedding_compatibility_epochs ORDER BY epoch').all()
    let entered = false
    const guard =
      kind === 'copied-lease' ? { ...targetOwner(), executionLease: { ...fixture.executionLease } as JobExecutionLease } : targetOwner()
    await expect(
      withInstalledLocalEpochTarget(opened(), admitted.value, guard, async () => {
        entered = true
      })
    ).rejects.toThrow()
    expect(entered).toBe(false)
    expect(db.prepare('SELECT * FROM embedding_compatibility_epochs ORDER BY epoch').all()).toEqual(before)
    expect(fixture.embed).not.toHaveBeenCalled()
  }
)

it('rejects an unattested connection before leasing a model or issuing a receipt', async () => {
  const copied = new RawDatabase(db.name)
  try {
    await expect(withInstalledLocalEpochAdmission({ connection: copied, vaultId }, expected(), owner(), () => {})).rejects.toThrow(
      'UNTRUSTED_VAULT'
    )
    expect(fixture.leaseCalls).toBe(0)
  } finally {
    copied.close()
  }
})
