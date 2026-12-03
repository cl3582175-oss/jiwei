import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { readRecipeSelection, registerRecipe, selectRecipe } from '../../knowledgeHealth/processingRecipe'

const fixture = vi.hoisted(() => ({ dir: '', db: null as Database.Database | null, orm: null as ReturnType<typeof drizzle> | null }))
vi.mock('../../../db', () => ({
  onDatabaseClosing: () => () => {},
  getSqlite: () => fixture.db,
  getDb: () => fixture.orm,
  dataDir: () => fixture.dir
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getLocale: () => 'en', getAppPath: () => process.cwd(), isPackaged: false },
  dialog: {},
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
const vaultId = 'table-projection-engineering'
let db: Database.Database
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-table-jobs-'))
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.db = db
  fixture.orm = drizzle(db)
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: vaultId, path: fixture.dir }] })
  )
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(JSON.stringify({ embedding: { mode: 'local' } }))
})
afterEach(() => {
  vi.restoreAllMocks()
  db.close()
  fixture.db = null
  rmSync(fixture.dir, { recursive: true, force: true })
})
async function api() {
  const value = await vi
    .importActual<{
      configureInstalledTableProjection(opened: { connection: Database.Database; vaultId: string }): Promise<{
        parserProfileId: string
        recipeId: string
        profileId: string
      }>
    }>('../tableJobs')
    .catch(() => null)
  expect(value?.configureInstalledTableProjection, 'the real table projection configuration owner must exist').toBeTypeOf('function')
  return value!
}
async function controlledBoundaries() {
  const jobs = await import('../../jobs'),
    local = await import('../../ai/localEmbedding'),
    state = { current: true, modelStarts: 0, beforeCapabilities: () => {}, beforeModel: () => {} }
  const build = {
    hash: 'd'.repeat(64),
    assertCurrent() {
      if (!state.current) throw new Error('WORKER_BUILD_CHANGED')
    }
  }
  vi.spyOn(jobs, 'captureJobWorkerBuild').mockReturnValue(build as never)
  const capability = vi.spyOn(jobs, 'runInWorker').mockImplementation(async (task) => {
    if (task !== 'tableUnitCapabilities') throw new Error('unexpected capability task')
    state.beforeCapabilities()
    return { protocol: 'jiwei-table-units-v1', formats: ['xlsx', 'csv'] } as never
  })
  vi.spyOn(local, 'isInstalled').mockResolvedValue(true)
  vi.spyOn(local, 'withInstalledEmbeddingSession').mockImplementation(async (operation, owner) => {
    owner.assertCurrent()
    state.modelStarts++
    state.beforeModel()
    return operation({
      artifactHash: 'c'.repeat(64),
      runtimeHash: 'b'.repeat(64),
      configurationIdentity: 'controlled-table-configuration-only',
      maxInputTokens: { state: 'known', value: 8192 },
      assertCurrent: owner.assertCurrent,
      count: async () => {
        throw new Error('configuration must not send source text')
      },
      embed: async () => {
        throw new Error('configuration must not encode source text')
      }
    })
  })
  return { state, capability }
}

it('binds an immutable table recipe to the verified utility build and selected model without writing a source representation', async () => {
  const { state } = await controlledBoundaries(),
    table = await api(),
    result = await table.configureInstalledTableProjection({ connection: db, vaultId }),
    selected = readRecipeSelection(db, 'table-projection-v1'),
    parser = db.prepare('SELECT * FROM parser_profiles WHERE id=?').get(result.parserProfileId) as { runtime_capabilities: string }
  expect(selected.id).toBe(result.recipeId)
  expect(selected.config).toEqual({
    algorithm: 'table-structure',
    version: 1,
    parserProfileId: result.parserProfileId,
    embeddingProfileId: result.profileId
  })
  expect(JSON.parse(parser.runtime_capabilities)).toEqual({ protocol: 'jiwei-table-pipeline-v1', formats: ['xlsx', 'csv'] })
  expect(state.modelStarts).toBe(1)
  expect(db.prepare('SELECT count(*) AS n FROM representation_revisions').get()).toEqual({ n: 0 })
})

it('rejects an unsupported table capability response before model startup or profile publication', async () => {
  const { state, capability } = await controlledBoundaries(),
    table = await api()
  capability.mockResolvedValue({ protocol: 'jiwei-table-units-v1', formats: ['xlsx', 'csv', 'unknown'] } as never)
  await expect(table.configureInstalledTableProjection({ connection: db, vaultId })).rejects.toThrow()
  expect(state.modelStarts).toBe(0)
  expect(db.prepare('SELECT count(*) AS n FROM parser_profiles').get()).toEqual({ n: 0 })
})

it('does not replace a selection changed and restored during the first capability await', async () => {
  const { state } = await controlledBoundaries(),
    table = await api(),
    previous = registerRecipe(db, { algorithm: 'prior-configuration', version: 1, parserProfileId: null, embeddingProfileId: null }),
    other = registerRecipe(db, { algorithm: 'other-configuration', version: 1, parserProfileId: null, embeddingProfileId: null })
  selectRecipe(db, 'table-projection-v1', previous.id)
  state.beforeCapabilities = () => {
    selectRecipe(db, 'table-projection-v1', other.id)
    selectRecipe(db, 'table-projection-v1', previous.id)
  }
  await expect(table.configureInstalledTableProjection({ connection: db, vaultId })).rejects.toThrow('RECIPE_SELECTION_CHANGED')
  expect(state.modelStarts).toBe(0)
  expect(readRecipeSelection(db, 'table-projection-v1')).toMatchObject({ id: previous.id, revision: 3 })
})

it('does not publish a table recipe when its actual utility build changes during model startup', async () => {
  const { state } = await controlledBoundaries(),
    table = await api()
  state.beforeModel = () => {
    state.current = false
  }
  await expect(table.configureInstalledTableProjection({ connection: db, vaultId })).rejects.toThrow('WORKER_BUILD_CHANGED')
  expect(db.prepare('SELECT count(*) AS n FROM processing_recipe_selection').get()).toEqual({ n: 0 })
})
