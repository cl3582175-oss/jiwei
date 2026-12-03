import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { documentTextArtifact } from '../../parsers/documentText'
import { buildDocumentResults } from '../../parsers/documentPipeline'
import { registerRecipe, selectRecipe } from '../../knowledgeHealth/processingRecipe'
import { freezeEmbeddingSpace, invalidateEmbeddingSpace, localEmbeddingProfile, type EmbeddingSpace } from '../embeddingProfile'
import type { LocalEmbeddingSession } from '../localEmbedding'
import type { JobContext } from '../../jobs'

const fixture = vi.hoisted(() => ({
  directory: '',
  db: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null
}))
vi.mock('../../../db', () => ({
  onDatabaseClosing: () => () => {},
  getSqlite: () => fixture.db,
  getDb: () => fixture.orm,
  dataDir: () => join(fixture.directory, 'vault'),
  assetsDir: () => join(fixture.directory, 'vault', 'assets')
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getLocale: () => 'en', getAppPath: () => process.cwd(), isPackaged: false, once() {}, on() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  utilityProcess: {
    fork: () => {
      throw new Error('UNEXPECTED_WORKER')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

import { enqueue, registerJobKind, startJobs, stopJobsAndWait, cancelJob } from '../../jobs'
import * as embedding from '../localEmbedding'
import * as profiles from '../embeddingProfile'
import { projectParsedSourceJob } from '../projectionJob'

const root = { vaultId: 'projection-cache', entityType: 'source' as const, entityId: 'source' },
  paragraphs = ['ALPHA original complete fact.', 'BETA unchanged complete condition.']
let db: Database.Database, parserId: string, recipeId: string, space: EmbeddingSpace, sourcePath: string
let session: LocalEmbeddingSession, sends: string[][], counts: string[], context: JobContext | undefined
let beforeCount: (() => void | Promise<void>) | undefined, beforeEmbed: (() => void | Promise<void>) | undefined

function original(text: string) {
  const bytes = Buffer.from(text),
    hash = payloadHash(bytes),
    directory = join(fixture.directory, 'vault', 'assets', hash.slice(0, 2), hash.slice(2, 4))
  mkdirSync(directory, { recursive: true })
  sourcePath = join(directory, hash + '.txt')
  writeFileSync(sourcePath, bytes)
  db.prepare("INSERT OR IGNORE INTO assets(id,ext,size,created_at) VALUES(?,'txt',?,1)").run(hash, bytes.length)
  const exists = db.prepare('SELECT 1 FROM sources WHERE id=?').get(root.entityId)
  if (exists) db.prepare('UPDATE sources SET asset_id=? WHERE id=?').run(hash, root.entityId)
  else
    db.prepare(
      "INSERT INTO sources(id,title,kind,asset_id,space,accessed_at,created_at,updated_at) VALUES(?,'cache source','document',?,'library',1,1,1)"
    ).run(root.entityId, hash)
}
beforeEach(async () => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'rag-projection-cache-'))
  mkdirSync(join(fixture.directory, 'vault'))
  db = openKnowledgeConnection(join(fixture.directory, 'vault', 'jiwei.db'))
  fixture.db = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(fixture.directory, 'vault'), vaults: [{ id: root.vaultId, path: join(fixture.directory, 'vault') }] })
  )
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ embedding: { mode: 'local', providerId: null, model: null } })
  )
  original(paragraphs.join('\n\n'))
  sends = []
  counts = []
  context = undefined
  beforeCount = beforeEmbed = undefined
  session = {
    artifactHash: 'a'.repeat(64),
    runtimeHash: 'b'.repeat(64),
    configurationIdentity: 'engineering-model-session-only',
    maxInputTokens: { state: 'known', value: 8192 },
    assertCurrent() {
      throw new Error('UNLEASED_SESSION')
    },
    async count() {
      throw new Error('UNLEASED_SESSION')
    },
    async embed() {
      throw new Error('UNLEASED_SESSION')
    }
  }
  space = freezeEmbeddingSpace(db, localEmbeddingProfile(session))
  parserId = uuidv7()
  db.prepare(
    "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-text-pipeline','1','{}',?,1)"
  ).run(parserId, payloadHash('{}'))
  const recipe = registerRecipe(db, {
    algorithm: 'document-structure',
    version: 3,
    parserProfileId: parserId,
    embeddingProfileId: space.profile.id
  })
  recipeId = recipe.id
  selectRecipe(db, 'text-projection-v1', recipeId)
  // Only the model boundary is controlled. The real queue issues execution/input
  // capabilities, and SQLite, source/profile/config checks and cache are real.
  vi.spyOn(embedding, 'isInstalled').mockResolvedValue(true)
  vi.spyOn(embedding, 'withInstalledEmbeddingSession').mockImplementation(async (operation, owner) => {
    const check = () => {
      owner.signal?.throwIfAborted()
      owner.assertCurrent()
    }
    check()
    const result = await operation({
      ...session,
      assertCurrent: check,
      count: async (text) => {
        check()
        counts.push(text)
        await beforeCount?.()
        check()
        return { state: 'known', value: 10 }
      },
      embed: async (texts) => {
        check()
        sends.push([...texts])
        await beforeEmbed?.()
        check()
        return texts.map((text) => Array.from({ length: 768 }, (_, index) => Number(index === (text.includes('ALPHA') ? 0 : 1))))
      }
    })
    check()
    return result
  })
})
afterEach(async () => {
  await stopJobsAndWait()
  vi.restoreAllMocks()
  db.close()
  fixture.db = null
  rmSync(fixture.directory, { recursive: true, force: true })
})

async function run({ linkContext = false, projectionCache = true }: { linkContext?: boolean; projectionCache?: boolean } = {}) {
  let result: Awaited<ReturnType<typeof projectParsedSourceJob>> | undefined, error: unknown
  let request: Parameters<typeof projectParsedSourceJob>[2] | undefined
  const kind = 'engineering.projection-cache.' + uuidv7()
  registerJobKind(kind, {
    title: () => '',
    maxAttempts: 1,
    ...(projectionCache ? { projectionCache: true as const } : {}),
    input: () => ({ kind: 'parser', root, recipeSelector: 'text-projection-v1' }),
    run: async (_payload, ctx) => {
      context = ctx
      try {
        const proof = ctx.inputGuard!.proof,
          revisionId = uuidv7(),
          parsed = buildDocumentResults(documentTextArtifact(readFileSync(sourcePath), 'txt'), {
            rootRef: root,
            snapshotHash: proof.original.snapshotHash,
            revisionId,
            parserProfileId: parserId,
            recipeId,
            sourceEpoch: proof.original.sourceEpoch,
            policyEpoch: proof.policyEpoch,
            embeddingProfileId: null
          }),
          ir = parsed.sourceIR.data!,
          units = parsed.semanticUnits.data!
        if (linkContext) {
          const first = units.find((unit) =>
              unit.orderedSpans.some((span) => ir.nodes.find((node) => node.id === span.unitId)?.text?.includes('ALPHA'))
            )!,
            second = units.find((unit) =>
              unit.orderedSpans.some((span) => ir.nodes.find((node) => node.id === span.unitId)?.text?.includes('BETA'))
            )!
          first.relations.push({
            id: uuidv7(),
            type: 'requires_context',
            basis: 'parser',
            validationState: 'verified',
            version: 1,
            from: first.orderedSpans[0],
            to: second.orderedSpans[0]
          })
        }
        request = {
          sourceIR: ir,
          semanticUnits: units,
          revisionId,
          recipeSelector: 'text-projection-v1',
          sourceFamily: null
        }
        result = await projectParsedSourceJob({ connection: db, vaultId: root.vaultId }, ctx, request)
        return ctx.commit!(() => ({ completed: result!.vectors.length }))
      } catch (cause) {
        error = cause
        throw cause
      }
    }
  })
  const id = enqueue(kind, {})
  startJobs()
  await vi.waitFor(() => {
    const row = db.prepare('SELECT status FROM jobs WHERE id=?').get(id) as { status: string }
    expect(['done', 'failed', 'canceled']).toContain(row.status)
  })
  await stopJobsAndWait()
  return {
    result,
    error,
    request,
    context,
    status: (db.prepare('SELECT status FROM jobs WHERE id=?').get(id) as { status: string }).status
  }
}
const stored = () => ({
  cache: db
    .prepare('SELECT actual_input_hash,representation_context_hash,vector_payload_id,availability FROM embedding_cache_entries ORDER BY id')
    .all(),
  payloads: db.prepare('SELECT count(*) n FROM derived_payloads').get(),
  active: db.prepare('SELECT * FROM active_index ORDER BY key').all(),
  manifests: db.prepare('SELECT count(*) n FROM index_manifests').get()
})

it('warms the ordinary parser cache and reuses exact complete inputs across new immutable revision IDs', async () => {
  const first = await run()
  expect(first.status, String(first.error)).toBe('done')
  expect(first.result?.vectors).toHaveLength(2)
  expect(sends).toHaveLength(2)
  expect(stored().cache).toHaveLength(2)
  const countBefore = counts.length,
    before = stored()
  const second = await run()
  expect(second.status, String(second.error)).toBe('done')
  expect(sends).toHaveLength(2)
  expect(counts.length).toBeGreaterThan(countBefore)
  expect(second.result?.vectors.map((value) => value.vector)).toEqual(first.result?.vectors.map((value) => value.vector))
  expect(second.result?.projectionPlan.result.revisionId).not.toBe(first.result?.projectionPlan.result.revisionId)
  expect(stored()).toEqual(before)
})

it('returns standalone projection vectors without creating a persistent cache entry', async () => {
  const before = stored()
  const result = await run({ projectionCache: false })
  expect(result.status, String(result.error)).toBe('done')
  expect(result.result?.vectors).toHaveLength(2)
  expect(sends).toHaveLength(2)
  expect(stored()).toEqual(before)
})

it('reuses only an unchanged context-free input after an actual source snapshot/epoch change', async () => {
  const first = await run()
  expect(first.status, String(first.error)).toBe('done')
  original(['ALPHA changed full fact.', paragraphs[1]].join('\n\n'))
  const second = await run()
  expect(second.status, String(second.error)).toBe('done')
  expect(sends).toHaveLength(3)
  expect(stored().cache).toHaveLength(3)
  expect(second.result?.projectionPlan.result.sourceEpoch).toBeGreaterThan(first.result!.projectionPlan.result.sourceEpoch)
})

it('keeps revision-bound required context in the existing key instead of borrowing a same-text vector across different references', async () => {
  const first = await run({ linkContext: true }),
    second = await run({ linkContext: true })
  expect(first.status, String(first.error)).toBe('done')
  expect(second.status, String(second.error)).toBe('done')
  expect(sends).toHaveLength(3)
  expect(first.result?.projectionPlan.inputs.map((item) => item.input.actualInputHash)).toEqual(
    second.result?.projectionPlan.inputs.map((item) => item.input.actualInputHash)
  )
  expect(stored().cache).toHaveLength(3)
})

it('commits no partial cache or payload when a later model send fails', async () => {
  const before = stored()
  beforeEmbed = () => {
    if (sends.length === 2) throw new Error('CONTROLLED_EMBEDDING_FAILURE')
  }
  const result = await run()
  expect(result.status).toBe('failed')
  expect(result.error).toMatchObject({ message: 'CONTROLLED_EMBEDDING_FAILURE' })
  expect(stored()).toEqual(before)
})

it('rolls back the whole new cache batch if a later real SQLite cache write fails', async () => {
  const before = stored()
  db.exec(
    "CREATE TRIGGER controlled_cache_write_failure BEFORE INSERT ON embedding_cache_entries WHEN (SELECT count(*) FROM embedding_cache_entries)>0 BEGIN SELECT RAISE(ABORT,'CONTROLLED_CACHE_WRITE_FAILURE'); END"
  )
  const result = await run()
  expect(result.status).toBe('failed')
  expect(result.error).toMatchObject({ message: 'CONTROLLED_CACHE_WRITE_FAILURE' })
  expect(sends).toHaveLength(2)
  expect(stored()).toEqual(before)
})

it('still counts a warm cache input under the current owner and rejects a configuration change during that await', async () => {
  expect((await run()).status).toBe('done')
  const before = stored(),
    countBefore = counts.length
  beforeCount = () => {
    db.prepare("UPDATE settings SET value=json_set(value,'$.localCompute','cpu') WHERE key='ai'").run()
  }
  const result = await run()
  expect(result.status).toBe('failed')
  expect(result.result).toBeUndefined()
  expect(counts.length).toBeGreaterThan(countBefore)
  expect(sends).toHaveLength(2)
  expect(stored()).toEqual(before)
})

it('rejects a changed live model configuration before reading or returning a warm cached vector', async () => {
  expect((await run()).status).toBe('done')
  const before = stored(),
    countBefore = counts.length
  session = { ...session, configurationIdentity: 'changed-live-configuration' }
  const result = await run()
  expect(result.status).toBe('failed')
  expect(result.error).toMatchObject({ message: 'EMBEDDING_SESSION_PROFILE_MISMATCH' })
  expect(result.result).toBeUndefined()
  expect(sends).toHaveLength(2)
  expect(counts).toHaveLength(countBefore)
  expect(stored()).toEqual(before)
})

it.each(['revoke', 'configuration', 'epoch', 'cancel'] as const)(
  'rejects %s across an actual model await without persisting new cache data',
  async (mutation) => {
    const before = stored()
    beforeEmbed = () => {
      if (mutation === 'revoke') db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
      else if (mutation === 'configuration')
        db.prepare("UPDATE settings SET value=json_set(value,'$.localCompute','cpu') WHERE key='ai'").run()
      else if (mutation === 'epoch') invalidateEmbeddingSpace(db, space)
      else cancelJob(context!.jobId!)
    }
    const result = await run()
    expect(result.status).toBe(mutation === 'cancel' ? 'canceled' : 'failed')
    expect(result.result).toBeUndefined()
    expect(stored()).toEqual(before)
  }
)

it('never resurrects an immutable detached cache entry when the current authorized job has to encode again', async () => {
  expect((await run()).status).toBe('done')
  expect(stored().cache).toHaveLength(2)
  db.prepare("UPDATE embedding_cache_entries SET availability='detached'").run()
  const before = stored(),
    result = await run()
  expect(result.status, String(result.error)).toBe('done')
  expect(sends).toHaveLength(4)
  expect(stored()).toEqual(before)
})

it.each(['cancel', 'revoke'] as const)('yields a real warm-cache hit to a pending %s before delivering vectors', async (mutation) => {
  expect((await run()).status).toBe('done')
  const before = stored(),
    actualFactory = profiles.createEmbeddingCache,
    connection = db
  let scheduled = false,
    hits = 0,
    finish!: () => void,
    mutationError: unknown
  const applied = new Promise<void>((resolve) => {
    finish = resolve
  })
  vi.spyOn(profiles, 'createEmbeddingCache').mockImplementation((...args) => {
    const actual = actualFactory(...args)
    return Object.freeze({
      ...actual,
      read: (...input: Parameters<typeof actual.read>) => {
        const vector = actual.read(...input)
        if (vector) {
          hits++
          if (!scheduled) {
            scheduled = true
            const jobId = context!.jobId!
            setImmediate(() => {
              try {
                if (mutation === 'cancel') cancelJob(jobId)
                else connection.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
              } catch (cause) {
                mutationError = cause
              } finally {
                finish()
              }
            })
          }
        }
        return vector
      }
    })
  })
  const result = await run()
  expect(scheduled).toBe(true)
  await applied
  expect(result.result?.vectors.length ?? 0).toBe(0)
  expect(mutationError).toBeUndefined()
  expect(result.status).toBe(mutation === 'cancel' ? 'canceled' : 'failed')
  expect(hits).toBe(1)
  expect(sends).toHaveLength(2)
  expect(stored()).toEqual(before)
  await expect(projectParsedSourceJob({ connection: db, vaultId: root.vaultId }, result.context!, result.request!)).rejects.toThrow()
  expect(hits).toBe(1)
  expect(stored()).toEqual(before)
})
