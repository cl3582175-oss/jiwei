import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-strategy-'))
  return {
    dir,
    connection: null as Database.Database | null,
    orm: null as ReturnType<typeof drizzle> | null,
    closing: new Set<(db: Database.Database) => void>(),
    sends: 0,
    embeddingEnabled: false,
    embeddingCalls: 0,
    beforeEmbedding: undefined as (() => void) | undefined
  }
})
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false, on() {}, once() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle() {}, on() {} },
  net: {
    fetch() {
      fixture.sends++
      throw new Error('NO_NETWORK_AUTHORIZED')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../ai/localEmbedding', async (original) => ({
  ...(await original<object>()),
  withInstalledEmbeddingSession: async (
    operation: (session: import('../../ai/localEmbedding').LocalEmbeddingSession) => Promise<unknown>,
    owner: { assertCurrent(): void; signal?: AbortSignal }
  ) => {
    owner.assertCurrent()
    if (!fixture.embeddingEnabled) throw new Error('CONTROLLED_MODEL_UNAVAILABLE')
    return operation({
      ...transport,
      assertCurrent: owner.assertCurrent,
      embed: async (texts) => {
        owner.assertCurrent()
        fixture.beforeEmbedding?.()
        owner.assertCurrent()
        fixture.embeddingCalls++
        return texts.map(() => [1, ...Array(767).fill(0)])
      }
    })
  }
}))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => fixture.orm,
  assetsDir: () => join(fixture.dir, 'assets'),
  onDatabaseClosing: (close: (db: Database.Database) => void) => {
    fixture.closing.add(close)
    return () => fixture.closing.delete(close)
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { freezeEmbeddingSpace, localEmbeddingProfile } from '../../ai/embeddingProfile'
const transport: import('../../ai/localEmbedding').LocalEmbeddingSession = {
  artifactHash: 'a'.repeat(64),
  runtimeHash: 'b'.repeat(64),
  configurationIdentity: 'strategy-controlled-transport',
  maxInputTokens: { state: 'known', value: 8192 },
  assertCurrent() {},
  count: async () => ({ state: 'known', value: 7 }),
  embed: async () => {
    throw new Error('OWNER_REQUIRED')
  }
}
const vaultId = 'strategy-engineering-fixture',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  original = Buffer.from('Pressure 12 kPa.\nThermal limit 40 C.\n'),
  originalHash = payloadHash(original)
let db: Database.Database, left: ReturnType<typeof publishSelectedCorpus>, right: ReturnType<typeof publishSelectedCorpus>
const opened = () => ({ connection: db, vaultId })
beforeAll(() => {
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.connection = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(fixture.orm, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: vaultId, name: 'Fixture', path: fixture.dir }] })
  )
  const file = storedAssetPath(join(fixture.dir, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, original)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'txt', 'text/plain', original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('original','Original','file',?,'library',0,1,1,1)"
  ).run(originalHash)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','original',0,'paragraph','{}',?,?,1,1)"
  ).run(original.toString(), originalHash)
  const options = { originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }], registerStoredRecipe: true }
  left = publishSelectedCorpus(
    db,
    vaultId,
    [
      {
        root,
        units: [
          {
            nativeId: 'segment',
            text: original.toString(),
            location: { kind: 'text', start: 0, end: original.length, precision: 'exact', validationStatus: 'verified' }
          }
        ]
      }
    ],
    options
  )
  right = publishSelectedCorpus(
    db,
    vaultId,
    [
      {
        root,
        units: [
          {
            nativeId: 'segment',
            text: 'Pressure 12 kPa.\n',
            location: { kind: 'text', start: 0, end: 17, precision: 'exact', validationStatus: 'verified' }
          },
          {
            nativeId: 'tail',
            text: 'Thermal limit 40 C.\n',
            location: { kind: 'text', start: 17, end: original.length, precision: 'exact', validationStatus: 'verified' }
          }
        ]
      }
    ],
    options
  )
})
afterAll(() => {
  for (const close of fixture.closing) close(db)
  db.close()
  fixture.connection = null
  rmSync(fixture.dir, { recursive: true, force: true })
})
it('reads actual stored recipes and retained manifest membership without changing selection or active state', async () => {
  const api = await import('../strategies').catch(() => null)
  expect(api?.listStrategyVersions).toBeTypeOf('function')
  const before = {
      active: db.prepare('SELECT * FROM active_index').all(),
      recipes: db.prepare('SELECT * FROM processing_recipe_selection').all(),
      jobs: db.prepare('SELECT count(*) n FROM jobs').get()
    },
    versions = await api!.listStrategyVersions(opened(), 'engineering-actor', { ref: root, pageSize: 1 })
  expect(versions.items).toHaveLength(1)
  expect(versions.nextCursor).toBeTruthy()
  const next = await api!.listStrategyVersions(opened(), 'engineering-actor', { ref: root, pageSize: 1, cursor: versions.nextCursor! })
  expect(next.items).toHaveLength(1)
  expect(
    [...versions.items, ...next.items].every((item) => item.recipe.state === 'available' && item.recipe.algorithm === 'native-structure')
  ).toBe(true)
  expect(db.prepare('SELECT * FROM active_index').all()).toEqual(before.active)
  expect(db.prepare('SELECT * FROM processing_recipe_selection').all()).toEqual(before.recipes)
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual(before.jobs)
  expect(fixture.sends).toBe(0)
})
it('compares actual native units and projection context, with bounded paging and no invented quality score', async () => {
  const api = await import('../strategies').catch(() => null)
  expect(api?.readStrategyComparison).toBeTypeOf('function')
  const input = {
      ref: root,
      left: { revisionId: left.bundles[0].revision.id, manifestId: left.manifest.ref.id },
      right: { revisionId: right.bundles[0].revision.id, manifestId: right.manifest.ref.id },
      pageSize: 1
    },
    compared = await api!.readStrategyComparison(opened(), 'engineering-actor', input)
  expect(compared.comparability).toMatchObject({ state: 'same_original' })
  expect(compared.left.units.total).toMatchObject({ state: 'known', value: 1 })
  expect(compared.right.units.total).toMatchObject({ state: 'known', value: 2 })
  expect(compared.right.units.items).toHaveLength(1)
  expect(compared.right.units.nextCursor).toBeTruthy()
  expect(compared.query).toBeNull()
  expect(compared.publication).toBe('separate_gate_required')
  const second = await api!.readStrategyComparison(opened(), 'engineering-actor', {
    ...input,
    rightCursor: compared.right.units.nextCursor!
  })
  expect(second.right.units.items[0].unitId).not.toBe(compared.right.units.items[0].unitId)
  expect(second.right.units.items[0].textPreview).toContain('Thermal')
  await expect(
    api!.readStrategyComparison(opened(), 'engineering-actor', { ...input, left: { ...input.left, manifestId: right.manifest.ref.id } })
  ).rejects.toThrow('INVALID_INPUT')
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  await expect(
    api!.readStrategyComparison(opened(), 'engineering-actor', {
      ...input,
      query: 'pressure',
      budget: { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 1000, maxCost: 0, currency: 'USD' }
    })
  ).rejects.toThrow('RESTRICTED')
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='original'").run()
})
it('runs the formal scoped retriever against both fixed manifests without selecting a producer or manufacturing an evaluation job', async () => {
  const api = await import('../strategies'),
    input = {
      ref: root,
      left: { revisionId: left.bundles[0].revision.id, manifestId: left.manifest.ref.id },
      right: { revisionId: right.bundles[0].revision.id, manifestId: right.manifest.ref.id },
      query: 'Pressure Thermal',
      budget: { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 5000, maxCost: 0, currency: 'USD' }
    }
  const active = db.prepare('SELECT * FROM active_index').all(),
    manifests = db.prepare('SELECT count(*) n FROM index_manifests').get(),
    jobs = db.prepare('SELECT count(*) n FROM jobs').get(),
    compared = await api.readStrategyComparison(opened(), 'engineering-actor', input)
  expect(compared.query).toMatchObject({
    kind: 'local_retrieval_diagnostic',
    left: { hitN: { state: 'known', value: 1 }, queryModelCalls: { state: 'known', value: 0 } },
    right: { hitN: { state: 'known', value: 2 }, queryModelCalls: { state: 'known', value: 0 } },
    actualModelUsd: { state: 'known', value: 0 }
  })
  expect(db.prepare('SELECT * FROM active_index').all()).toEqual(active)
  expect(db.prepare('SELECT count(*) n FROM index_manifests').get()).toEqual(manifests)
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual(jobs)
  expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  expect(fixture.sends).toBe(0)
})
it('rejects copied leases, wider scope, writes, policy revocation and released ownership', async () => {
  const { captureStrategyReaders, assertStrategyReadRequest } = await import('../strategyRead'),
    { createRequestReadSession } = await import('../../ai/requestReadSession'),
    selected = { revisionId: left.bundles[0].revision.id, manifestId: left.manifest.ref.id },
    input = {
      conversationId: null,
      requestedHardScope: [root],
      currentSupplements: [],
      purpose: 'semantic_judgment' as const,
      sink: { type: 'local' as const },
      queryEmbeddingSink: null,
      constraints: []
    },
    capture = await captureStrategyReaders(opened(), 'engineering-actor', root, [selected], {
      maxTokens: 0,
      maxModelCalls: 0,
      maxDurationMs: 5000,
      maxCost: 0,
      currency: 'USD'
    })
  try {
    const lease = capture.leases[0]
    expect(() => JSON.stringify(lease)).toThrow('STRATEGY_READ_NOT_SERIALIZABLE')
    expect(() => assertStrategyReadRequest({ ...lease }, opened(), input)).toThrow('STRATEGY_READ_UNOWNED')
    expect(() => assertStrategyReadRequest(lease, opened(), { ...input, requestedHardScope: null })).toThrow('RESTRICTED')
    expect(() =>
      assertStrategyReadRequest(lease, opened(), {
        ...input,
        requestedHardScope: [...input.requestedHardScope, { ...root, entityId: 'other' }]
      })
    ).toThrow('RESTRICTED')
    expect(() => assertStrategyReadRequest(lease, opened(), { ...input, purpose: 'persistence' })).toThrow('RESTRICTED')
    const reader = createRequestReadSession(opened(), input, { fixedStrategy: lease })
    try {
      expect(reader.bindings[0]).toMatchObject({ revisionId: selected.revisionId, manifestId: selected.manifestId })
      db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
      expect(() => reader.assertCurrent()).toThrow('READ_SESSION_POLICY_CHANGED')
      expect(() => capture.assertCurrent()).toThrow('RESTRICTED')
    } finally {
      reader.release()
      db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='original'").run()
    }
  } finally {
    capture.release()
  }
  expect(() => capture.assertCurrent()).toThrow('STRATEGY_READ_UNOWNED')
  expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
})
it('maps actual deadline expiry and owner cancellation to safe read codes', async () => {
  const { captureStrategyReaders } = await import('../strategyRead'),
    selected = { revisionId: left.bundles[0].revision.id, manifestId: left.manifest.ref.id },
    budget = { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 5000, maxCost: 0, currency: 'USD' },
    controller = new AbortController(),
    canceled = await captureStrategyReaders(opened(), 'engineering-actor', root, [selected], budget, controller.signal)
  try {
    controller.abort()
    expect(() => canceled.assertCurrent()).toThrow('CANCELED')
  } finally {
    canceled.release()
  }
  const timed = await captureStrategyReaders(opened(), 'engineering-actor', root, [selected], { ...budget, maxDurationMs: 30 })
  try {
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(() => timed.assertCurrent()).toThrow('READ_TIMEOUT')
  } finally {
    timed.release()
  }
})
it('shares actual query invocation reservations across both fixed hybrid readers and checks revocation before sending', async () => {
  const api = await import('../strategies'),
    { compareStrategyQueries } = await import('../strategyRead'),
    space = freezeEmbeddingSpace(db, localEmbeddingProfile(transport)),
    options = { space, originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }], registerStoredRecipe: true },
    corpus = [{ root, units: [{ nativeId: 'segment', text: original.toString(), vectors: [[1, ...Array(767).fill(0)]] }] }],
    a = publishSelectedCorpus(db, vaultId, corpus, { ...options, generation: 41 }),
    b = publishSelectedCorpus(db, vaultId, corpus, { ...options, generation: 42 }),
    input = {
      ref: root,
      left: { revisionId: a.bundles[0].revision.id, manifestId: a.manifest.ref.id },
      right: { revisionId: b.bundles[0].revision.id, manifestId: b.manifest.ref.id },
      query: 'Pressure thermal vector',
      budget: { maxTokens: 64, maxModelCalls: 2, maxDurationMs: 5000, maxCost: 0, currency: 'USD' }
    }
  fixture.embeddingEnabled = true
  fixture.embeddingCalls = 0
  try {
    const result = await api.readStrategyComparison(opened(), 'engineering-actor', input)
    expect(result.query?.left.queryModelCalls).toMatchObject({ state: 'known', value: 1 })
    expect(result.query?.right.queryModelCalls).toMatchObject({ state: 'known', value: 1 })
    expect(result.query?.actualModelUsd).toMatchObject({ state: 'unknown' })
    expect(fixture.embeddingCalls).toBe(2)
    fixture.embeddingCalls = 0
    await api.readStrategyComparison(opened(), 'engineering-actor', { ...input, budget: { ...input.budget, maxModelCalls: 1 } })
    expect(fixture.embeddingCalls).toBe(1)
    fixture.embeddingCalls = 0
    await api.readStrategyComparison(opened(), 'engineering-actor', { ...input, budget: { ...input.budget, maxTokens: 7 } })
    expect(fixture.embeddingCalls).toBe(1)
    fixture.embeddingCalls = 0
    fixture.beforeEmbedding = () => db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
    await expect(api.readStrategyComparison(opened(), 'engineering-actor', input)).rejects.toThrow('RESTRICTED')
    expect(fixture.embeddingCalls).toBe(0)
    db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='original'").run()
    const controller = new AbortController()
    fixture.beforeEmbedding = () => controller.abort()
    await expect(
      compareStrategyQueries(opened(), 'engineering-actor', root, [input.left, input.right], input.query, input.budget, controller.signal)
    ).rejects.toThrow('CANCELED')
    expect(fixture.embeddingCalls).toBe(0)
  } finally {
    fixture.beforeEmbedding = undefined
    fixture.embeddingEnabled = false
    db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='original'").run()
  }
  expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  expect(fixture.sends).toBe(0)
})
it('reads every auxiliary field with actual attribution and leaves unrecorded author times unknown', async () => {
  const { AuxiliaryFieldSchema } = await import('@shared/auxiliaryFields'),
    { readAuxiliaryMetadata } = await import('../strategies'),
    represented = publishSelectedCorpus(
      db,
      vaultId,
      [
        {
          root,
          units: [
            {
              nativeId: 'segment',
              text: original.toString(),
              auxiliary: AuxiliaryFieldSchema.options.map((field) => ({
                field,
                value: 'Attributed ' + field,
                origin: 'model' as const,
                authorRef: 'engineering-model'
              }))
            }
          ]
        }
      ],
      { originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }], registerStoredRecipe: true }
    ),
    revision = represented.bundles[0],
    unit = revision.units[0].unit,
    byUnit = await readAuxiliaryMetadata(opened(), 'engineering-actor', {
      ref: root,
      revisionId: revision.revision.id,
      unitId: unit.unitId
    }),
    byNative = await readAuxiliaryMetadata(opened(), 'engineering-actor', {
      ref: root,
      revisionId: revision.revision.id,
      unitId: unit.orderedSpans[0].unitId
    })
  expect(byNative.fields).toEqual(byUnit.fields)
  expect(byUnit.fields.map((field) => field.field)).toEqual(AuxiliaryFieldSchema.options)
  expect(
    byUnit.fields.every(
      (field) => field.authorRef === 'engineering-model' && field.origin === 'model' && field.recordedAt.state === 'unknown'
    )
  ).toBe(true)
  expect(byUnit.revisionCreatedAt).toBeGreaterThan(0)
})
it('keeps another author unpublished revision and ownerless candidate hidden, including manifest-free body reads', async () => {
  const api = await import('../strategies'),
    input = [
      {
        root,
        units: [
          {
            nativeId: 'segment',
            text: 'PRIVATE OTHER AUTHOR',
            auxiliary: [{ field: 'aliases' as const, value: 'PRIVATE ALIAS', origin: 'model' as const, authorRef: 'other' }]
          }
        ]
      }
    ],
    options = { originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }], registerStoredRecipe: true, activate: false },
    privateRevision = publishSelectedCorpus(db, vaultId, input, { ...options, revisionOrigin: 'human', author: 'other' }),
    selection = { revisionId: privateRevision.bundles[0].revision.id, manifestId: privateRevision.manifest.ref.id },
    compare = { ref: root, left: selection, right: selection },
    metadata = { ref: root, revisionId: selection.revisionId, unitId: privateRevision.bundles[0].units[0].unit.unitId }
  const hidden = await api.listStrategyVersions(opened(), 'engineering-actor', { ref: root })
  expect(hidden.items.some((version) => version.ref.revisionId === selection.revisionId)).toBe(false)
  expect(hidden.total).toMatchObject({ state: 'unknown', reasonCode: 'RELATED_RECORDS_NOT_DISCLOSED' })
  await expect(api.readStrategyComparison(opened(), 'engineering-actor', compare)).rejects.toThrow('RESTRICTED')
  await expect(api.readAuxiliaryMetadata(opened(), 'engineering-actor', metadata)).rejects.toThrow('RESTRICTED')
  expect((await api.readAuxiliaryMetadata(opened(), 'other', metadata)).fields[0].value).toBe('PRIVATE ALIAS')
  const candidate = publishSelectedCorpus(db, vaultId, input, { ...options, purpose: 'health_correction', author: 'engineering-actor' }),
    candidateRef = { revisionId: candidate.bundles[0].revision.id, manifestId: candidate.manifest.ref.id }
  for (const manifestId of [candidateRef.manifestId, null])
    await expect(
      api.readStrategyComparison(opened(), 'engineering-actor', { ref: root, left: { ...candidateRef, manifestId }, right: selection })
    ).rejects.toThrow('RESTRICTED')
  await expect(
    api.readAuxiliaryMetadata(opened(), 'engineering-actor', {
      ref: root,
      revisionId: candidateRef.revisionId,
      unitId: candidate.bundles[0].units[0].unit.unitId
    })
  ).rejects.toThrow('RESTRICTED')
  // Read-model fixture for a retained historical publication. This exercises
  // visibility, not a gate/activation decision; no active pointer is changed.
  const active = db.prepare('SELECT * FROM active_index').all()
  db.prepare(
    `INSERT INTO index_publications(id,to_manifest_id,actor,reason,created_at,availability)
    VALUES(?,?,'other','ENGINEERING_RETAINED_PUBLICATION',1,'available')`
  ).run((await import('uuid')).v7(), selection.manifestId)
  expect((await api.readStrategyComparison(opened(), 'engineering-actor', compare)).left.units.items[0].textPreview).toBe(
    'PRIVATE OTHER AUTHOR'
  )
  expect((await api.readAuxiliaryMetadata(opened(), 'engineering-actor', metadata)).fields[0].value).toBe('PRIVATE ALIAS')
  expect(db.prepare('SELECT * FROM active_index').all()).toEqual(active)
})
