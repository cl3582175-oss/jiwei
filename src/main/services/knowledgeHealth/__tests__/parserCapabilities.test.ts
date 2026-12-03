import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({ directory: '', sends: 0 }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    once() {},
    on() {}
  },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] },
  net: {
    fetch() {
      fixture.sends++
      throw new Error('NO_PARSER_CAPABILITY_NETWORK')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

const vaultId = 'parser-capabilities-vault',
  ref = { vaultId, entityType: 'source' as const, entityId: 'original' },
  original = Buffer.from('An actual original whose parser capability is observed, never configured by reading.\n')
let database: typeof import('../../../db'), connection: Database.Database

beforeEach(async () => {
  vi.resetModules()
  fixture.sends = 0
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-parser-capabilities-'))
  const vault = join(fixture.directory, 'vault')
  mkdirSync(vault)
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: vault, vaults: [{ id: vaultId, name: 'Parser capabilities fixture', path: vault }] })
  )
  database = await import('../../../db')
  await database.openDatabase()
  connection = database.getSqlite()
  const { payloadHash } = await import('../../../db/derivedPayloads'),
    { storedAssetPath } = await import('../../assetPaths'),
    assetId = payloadHash(original),
    file = storedAssetPath(database.assetsDir(), assetId, 'txt')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, original)
  connection.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(assetId, 'txt', 'text/plain', original.length)
  connection
    .prepare(
      "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('original','Original','file',?,'library',0,1,1,1)"
    )
    .run(assetId)
})
afterEach(() => {
  vi.restoreAllMocks()
  database?.closeDatabase()
  rmSync(fixture.directory, { recursive: true, force: true })
})

async function api() {
  const owner = await import('../parserCapabilities').catch(() => null)
  expect(owner?.parserCapabilities, 'the real read-only parser capability owner must be available').toBeTypeOf('function')
  return owner!
}
function state() {
  return {
    changes: connection.prepare('SELECT total_changes() n').get(),
    profiles: connection.prepare('SELECT * FROM parser_profiles ORDER BY id').all(),
    recipes: connection.prepare('SELECT * FROM processing_recipes ORDER BY id').all(),
    selections: connection.prepare('SELECT * FROM processing_recipe_selection ORDER BY selector').all(),
    jobs: connection.prepare('SELECT * FROM jobs ORDER BY id').all(),
    active: connection.prepare('SELECT * FROM active_index ORDER BY rowid').all()
  }
}
async function configuredDocument() {
  const { DOCUMENT_PROFILE, NATIVE_DOCUMENT_PROFILE, DOCUMENT_PIPELINE_HASH } = await import('../../parsers/documentRuntime'),
    { registerRecipe } = await import('../processingRecipe'),
    parserProfileId = uuidv7()
  connection
    .prepare(
      'INSERT INTO parser_profiles(id,engine,package_version,model_hash,grammar_hash,runtime_capabilities,profile_hash,created_at) VALUES(?,?,?,?,?,?,?,1)'
    )
    .run(
      parserProfileId,
      'jiwei-document-pipeline',
      '2',
      DOCUMENT_PIPELINE_HASH,
      null,
      JSON.stringify({ components: [DOCUMENT_PROFILE.id, NATIVE_DOCUMENT_PROFILE.id], scope: 'local-host-component' }),
      DOCUMENT_PIPELINE_HASH
    )
  const recipeId = registerRecipe(connection, {
    algorithm: 'document-structure',
    version: 2,
    parserProfileId,
    embeddingProfileId: null
  }).id
  return { parserProfileId, recipeId }
}
async function retainedOriginal() {
  const { payloadHash } = await import('../../../db/derivedPayloads'),
    { publishSelectedCorpus } = await import('../../ai/__tests__/selectedRetrievalFixture')
  connection
    .prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','original',0,'paragraph','{}',?,?,1,1)"
    )
    .run(original.toString(), payloadHash(original))
  return publishSelectedCorpus(
    connection,
    vaultId,
    [
      {
        root: ref,
        units: [
          {
            nativeId: 'segment',
            text: original.toString(),
            location: { kind: 'text', start: 0, end: original.length, precision: 'exact', validationStatus: 'verified' }
          }
        ]
      }
    ],
    { originalSnapshots: [{ rootRef: ref, snapshotHash: payloadHash(original) }], registerStoredRecipe: true }
  )
}

it('observes a genuinely missing document bundle without creating a directory or lease', async () => {
  const { DocumentRuntimeStore } = await import('../../parsers/documentRuntime'),
    root = join(fixture.directory, 'missing-component'),
    store = new DocumentRuntimeStore(root)
  expect(store.probeInstalled, 'read-only inspection cannot use the lease-writing acquire path').toBeTypeOf('function')
  expect(await store.probeInstalled()).toMatchObject({ state: 'missing', reasonCode: 'RESOURCE_MISSING' })
  expect(existsSync(root)).toBe(false)
})

it('rejects actual corrupt inventory bytes without installing, repairing or creating a lease', async () => {
  const { DocumentRuntimeStore, DOCUMENT_PROFILE } = await import('../../parsers/documentRuntime'),
    root = join(fixture.directory, 'corrupt-component'),
    bundle = join(root, DOCUMENT_PROFILE.inventoryHash)
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(bundle, 'inventory.json'), '[]')
  const store = new DocumentRuntimeStore(root)
  expect(store.probeInstalled).toBeTypeOf('function')
  expect(await store.probeInstalled()).toMatchObject({ state: 'stale', reasonCode: 'RESOURCE_INVENTORY_MISMATCH' })
  expect(readdirSync(root)).toEqual([DOCUMENT_PROFILE.inventoryHash])
  expect(readdirSync(bundle)).toEqual(['inventory.json'])
})

it.runIf(!!process.env.JIWEI_PARSER_CAPABILITY_COMPONENT_ROOT)(
  'observes the existing approved native inventory with a live read-only guard and no registration',
  async () => {
    const { DocumentRuntimeStore } = await import('../../parsers/documentRuntime'),
      before = state(),
      observed = await new DocumentRuntimeStore(process.env.JIWEI_PARSER_CAPABILITY_COMPONENT_ROOT!, 'native').probeInstalled()
    expect(observed.state).toBe('available')
    if (observed.state !== 'available') throw new Error('EXISTING_COMPONENT_UNAVAILABLE')
    await observed.assertCurrent()
    expect(state()).toEqual(before)
    expect(existsSync(join(fixture.directory, 'components'))).toBe(false)
    expect(fixture.sends).toBe(0)
  },
  60000
)

it('returns the formal capability fields and actual missing components without configuring a registered document parser', async () => {
  const selected = await configuredDocument(),
    owner = await api(),
    before = state(),
    result = await owner.parserCapabilities({ ref, ...selected })
  expect(result).toMatchObject({
    ok: true,
    data: {
      ref,
      ...selected,
      capabilities: { parse: { status: 'unavailable' } },
      limitations: expect.arrayContaining(['RESOURCE_MISSING'])
    }
  })
  if (!result.ok) throw new Error('CAPABILITY_READ_FAILED')
  expect(Object.keys(result.data).sort()).toEqual(['capabilities', 'components', 'limitations', 'parserProfileId', 'recipeId', 'ref'])
  expect(result.data.components.filter((item) => item.kind === 'runtime')).toHaveLength(2)
  expect(result.data.components.filter((item) => item.kind === 'runtime').every((item) => item.state === 'missing')).toBe(true)
  expect(state()).toEqual(before)
  expect(existsSync(join(fixture.directory, 'components'))).toBe(false)
  expect(fixture.sends).toBe(0)
})

it('keeps an unmeasured original unknown and rejects foreign, private and deleted roots before exposing parser metadata', async () => {
  const owner = await api(),
    before = state()
  expect(await owner.parserCapabilities({ ref })).toMatchObject({
    ok: true,
    data: { parserProfileId: null, recipeId: null, capabilities: { parse: { status: 'unknown' } }, components: [] }
  })
  expect(await owner.parserCapabilities({ ref: { ...ref, vaultId: 'another-vault' } })).toMatchObject({
    ok: false,
    error: { code: 'WRONG_VAULT' }
  })
  expect(state()).toEqual(before)
  connection.prepare("UPDATE sources SET space='attachment' WHERE id='original'").run()
  expect(await owner.parserCapabilities({ ref })).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  connection.prepare("UPDATE sources SET deleted_at=99 WHERE id='original'").run()
  expect(await owner.parserCapabilities({ ref })).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
})

it('does not silently substitute a proposed parser that disagrees with the actual selected recipe', async () => {
  const selected = await configuredDocument(),
    owner = await api(),
    before = state()
  expect(await owner.parserCapabilities({ ref, ...selected, parserProfileId: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
  expect(state()).toEqual(before)
  expect(existsSync(join(fixture.directory, 'components'))).toBe(false)
})

it('reads the actual current retained IR capabilities without acquiring or deleting an index pin', async () => {
  const retained = await retainedOriginal(),
    owner = await api(),
    before = { state: state(), pins: connection.prepare('SELECT * FROM index_pins ORDER BY id').all() },
    result = await owner.parserCapabilities({ ref })
  expect(result).toMatchObject({
    ok: true,
    data: {
      parserProfileId: retained.bundles[0].sourceIR.parserProfileId,
      recipeId: retained.bundles[0].recipeId,
      capabilities: {
        parse: { status: 'unknown', reasonCode: 'PARSER_PROFILE_UNAPPROVED' },
        preview: { status: 'supported' },
        locate: { status: 'supported' },
        edit: { status: 'supported' }
      }
    }
  })
  expect({ state: state(), pins: connection.prepare('SELECT * FROM index_pins ORDER BY id').all() }).toEqual(before)
})

it('inspects an explicitly proposed parser without implicitly borrowing the current different recipe', async () => {
  await retainedOriginal()
  const proposed = await configuredDocument(),
    owner = await api(),
    before = state()
  expect(await owner.parserCapabilities({ ref, parserProfileId: proposed.parserProfileId })).toMatchObject({
    ok: true,
    data: { parserProfileId: proposed.parserProfileId, recipeId: null, capabilities: { parse: { status: 'unavailable' } } }
  })
  expect(state()).toEqual(before)
})

it.each(['source-deletion', 'original-drift'] as const)(
  'reauthorizes the actual source and original after an installed-resource await on %s',
  async (change) => {
    const selected = await configuredDocument(),
      owner = await api(),
      { DocumentRuntimeStore } = await import('../../parsers/documentRuntime'),
      { payloadHash } = await import('../../../db/derivedPayloads'),
      { storedAssetPath } = await import('../../assetPaths'),
      probe = DocumentRuntimeStore.prototype.probeInstalled
    vi.spyOn(DocumentRuntimeStore.prototype, 'probeInstalled').mockImplementationOnce(async function (
      this: import('../../parsers/documentRuntime').DocumentRuntimeStore,
      signal
    ) {
      const observed = await probe.call(this, signal)
      if (change === 'source-deletion') connection.prepare("UPDATE sources SET deleted_at=99 WHERE id='original'").run()
      else writeFileSync(storedAssetPath(database.assetsDir(), payloadHash(original), 'txt'), 'A changed original')
      return observed
    })
    const result = await owner.parserCapabilities({ ref, ...selected })
    expect(result).toMatchObject({ ok: false, error: { code: change === 'source-deletion' ? 'RESTRICTED' : 'STALE_INPUT' } })
    expect(JSON.stringify(result)).not.toContain('Original')
    expect(existsSync(join(fixture.directory, 'components'))).toBe(false)
  }
)

it('does not return cached IR support after its actual retained revision is restricted across an await', async () => {
  const retained = await retainedOriginal(),
    owner = await api(),
    { RepresentationStore } = await import('../../ai/representationStore'),
    read = RepresentationStore.prototype.readSnapshotRevision
  vi.spyOn(RepresentationStore.prototype, 'readSnapshotRevision').mockImplementationOnce(function (
    this: import('../../ai/representationStore').RepresentationStore,
    revision,
    authority
  ) {
    const result = read.call(this, revision, authority)
    queueMicrotask(() => {
      connection.prepare("UPDATE representation_revisions SET availability='restricted' WHERE id=?").run(retained.bundles[0].revision.id)
    })
    return result
  })
  expect(await owner.parserCapabilities({ ref })).toMatchObject({ ok: false, error: { code: 'NO_PAYLOAD' } })
})

it('distinguishes a present compiled application resource from actually missing ASR model resources without starting either', async () => {
  const appRoot = join(fixture.directory, 'application'),
    compiled = join(appRoot, 'out', 'main')
  mkdirSync(compiled, { recursive: true })
  writeFileSync(join(compiled, 'worker.js'), 'export const fixtureResource = 1;\n')
  const { app } = await import('electron')
  vi.spyOn(app, 'getAppPath').mockReturnValue(appRoot)
  const { captureJobWorkerBuild } = await import('../../jobs'),
    { payloadHash } = await import('../../../db/derivedPayloads'),
    build = captureJobWorkerBuild(),
    parserProfileId = uuidv7(),
    capabilities = JSON.stringify({
      protocol: 'jiwei-native-pipeline-v1',
      family: 'media',
      workerBuildHash: build.hash,
      speech: { hash: 'a'.repeat(64), runtimeHash: 'b'.repeat(64) }
    })
  connection
    .prepare(
      'INSERT INTO parser_profiles(id,engine,package_version,model_hash,grammar_hash,runtime_capabilities,profile_hash,created_at) VALUES(?,?,?,?,?,?,?,1)'
    )
    .run(parserProfileId, 'jiwei-native-pipeline', '1', 'a'.repeat(64), null, capabilities, payloadHash(capabilities))
  const owner = await api(),
    before = state(),
    result = await owner.parserCapabilities({ ref, parserProfileId })
  expect(result).toMatchObject({
    ok: true,
    data: {
      capabilities: { parse: { status: 'unavailable', reasonCode: 'MEDIA_ENGINE_UNAVAILABLE' } },
      components: expect.arrayContaining([
        expect.objectContaining({ kind: 'runtime', id: build.hash, state: 'available' }),
        expect.objectContaining({ kind: 'model', state: 'missing', reasonCode: 'MEDIA_ENGINE_UNAVAILABLE' })
      ])
    }
  })
  expect(state()).toEqual(before)
  expect(existsSync(join(fixture.directory, 'models'))).toBe(false)
  expect(fixture.sends).toBe(0)
})
