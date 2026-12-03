import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JobContext } from '../../jobs'
import type { SourceRef } from '@shared/ragCore'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({ directory: '' }))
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
  utilityProcess: {
    fork() {
      throw new Error('UNEXPECTED_WORKER_IN_DIAGNOSTIC_LIFETIME_TEST')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

const vaultId = 'job-diagnostic-lifetime-vault',
  root = { vaultId, entityType: 'source' as const, entityId: 'diagnostic-source' },
  originalBody = 'SOURCE_BODY_MUST_NOT_ENTER_DIAGNOSTIC_JSON',
  componentHash = 'a'.repeat(64),
  sha = (value: string) => createHash('sha256').update(value).digest('hex')
type ObservedContext = JobContext & { observeAttempt?(observation: unknown): boolean }
type Payload = { sourceId: string; revision: number }
type StoredJob = { status: string; attempts: number; error: string | null; result: string | null }
let database: typeof import('../../../db'),
  queue: typeof import('../../jobs'),
  connection: Database.Database,
  lifecycleStop: (() => void) | undefined
const releases: (() => void)[] = []

beforeEach(async () => {
  vi.resetModules()
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-job-diagnostic-lifetime-'))
  const vault = join(fixture.directory, 'vault')
  mkdirSync(vault)
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: vault, vaults: [{ id: vaultId, name: 'Diagnostic fixture', path: vault }] })
  )
  // Real owner, close hooks, vault namespace and guarded queue; no DB mock.
  database = await import('../../../db')
  await database.openDatabase()
  connection = database.getSqlite()
  addSource(root.entityId)
  const parserId = uuidv7()
  connection
    .prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'fixture','1','{}',?,1)"
    )
    .run(parserId, sha('controlled-parser-profile'))
  const { registerRecipe, selectRecipe } = await import('../processingRecipe'),
    recipe = registerRecipe(connection, {
      algorithm: 'document-structure',
      version: 2,
      parserProfileId: parserId,
      embeddingProfileId: null
    })
  selectRecipe(connection, 'document-v1', recipe.id)
  queue = await import('../../jobs')
  lifecycleStop = (await import('../lifecycle')).installKnowledgeLifecycle(connection, vaultId)
})
afterEach(async () => {
  releases.splice(0).forEach((release) => release())
  await queue?.stopJobsAndWait()
  lifecycleStop?.()
  lifecycleStop = undefined
  vi.restoreAllMocks()
  database?.closeDatabase()
  rmSync(fixture.directory, { recursive: true, force: true })
})

function addSource(id: string, body = originalBody) {
  const assetId = sha(body),
    directory = join(fixture.directory, 'vault', 'assets', assetId.slice(0, 2), assetId.slice(2, 4))
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, assetId + '.txt'), body)
  connection.prepare("INSERT OR IGNORE INTO assets(id,ext,size,created_at) VALUES(?,'txt',?,1)").run(assetId, Buffer.byteLength(body))
  connection
    .prepare("INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES(?,'Diagnostic original','file',?,1,1,1)")
    .run(id, assetId)
  return assetId
}
function fact(state: 'completed' | 'failed' = 'failed') {
  return {
    producer: 'document-worker',
    state,
    operation: state === 'completed' ? 'docling' : 'docling-semantic',
    parentPhase: state === 'completed' ? 'VERIFY' : 'SPAWN',
    lastObservedChildPhase: null,
    phaseSamples: [],
    cpuLimitKind: state === 'completed' ? null : 'watchdog',
    cpuSeconds: state === 'completed' ? 18 : 1081.25,
    elapsedMs: state === 'completed' ? 50 : 460000,
    maxRSSBytes: state === 'completed' ? 1024 : 4294967297,
    exitCode: state === 'completed' ? 0 : null,
    exitSignal: state === 'completed' ? null : 'SIGKILL',
    componentProfileHash: componentHash
  }
}
function failure() {
  return queue.redactedJobFailure(Object.assign(new Error('DOCUMENT_CPU_LIMIT'), { permanent: true }), 'DOCUMENT_CPU_LIMIT')
}
function stored(id: string) {
  return connection.prepare('SELECT status,attempts,error,result FROM jobs WHERE id=?').get(id) as StoredJob
}
const waitStatus = (id: string, status: string) => vi.waitFor(() => expect(stored(id).status).toBe(status))
function register(
  run: (payload: Payload, ctx: ObservedContext) => Promise<unknown>,
  options: { preview?: boolean; maxAttempts?: number; lane?: 'user' | 'background' } = {}
) {
  const kind = 'diagnostic-lifetime-' + randomUUID()
  queue.registerJobKind<Payload>(kind, {
    title: () => 'Controlled diagnostic lifetime',
    lane: options.lane,
    maxAttempts: options.maxAttempts ?? 1,
    input: (payload, vaultId) =>
      options.preview
        ? {
            kind: 'local-preview',
            root: { vaultId, entityType: 'source', entityId: payload.sourceId },
            recipe: { parseVersion: 1, worker: 'parseCode' }
          }
        : { kind: 'parser', root: { vaultId, entityType: 'source', entityId: payload.sourceId }, recipeSelector: 'document-v1' },
    run
  })
  return kind
}
function enqueue(kind: string, sourceId = root.entityId, revision = 1) {
  return queue.enqueue(kind, { sourceId, revision })
}
async function failedDiagnostic() {
  let observed: ObservedContext | undefined
  const kind = register(async (_, ctx) => {
      observed = ctx
      ctx.observeAttempt?.(fact())
      throw failure()
    }),
    id = enqueue(kind)
  queue.startJobs()
  await waitStatus(id, 'failed')
  expect(JSON.parse(stored(id).result ?? 'null')).toMatchObject({
    schema: 'job-attempt-failure-v1',
    binding: { jobId: id, root }
  })
  return { id, kind, ctx: observed! }
}
function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => (release = resolve))
  releases.push(release)
  return { promise, release }
}
async function sourceChanged() {
  ;(await import('../../../events')).emit('sources:changed', { id: root.entityId })
}
async function reopen() {
  await queue.stopJobsAndWait()
  const previous = connection
  database.closeDatabase()
  expect(previous.open).toBe(false)
  await database.openDatabase()
  connection = database.getSqlite()
  expect(connection).not.toBe(previous)
  lifecycleStop = (await import('../lifecycle')).installKnowledgeLifecycle(connection, vaultId)
}

function metadataScans(calls: readonly (readonly unknown[])[]): string[] {
  return calls.flatMap(([sql]) => {
    const match =
      typeof sql === 'string'
        ? /^SELECT[\s\S]*\bFROM (retrieval_projections|retrieval_chunk_revisions|source_content_inventory)\s*$/i.exec(sql)
        : null
    return match ? [match[1]] : []
  })
}

it('keeps an empty diagnostic namespace out of representation metadata after ordinary job progress writes', async () => {
  const { representationBundle } = await import('../../ai/__tests__/representationFixture'),
    { RepresentationStore } = await import('../../ai/representationStore'),
    { enforceJobAttemptDiagnosticLifetime } = await import('../../jobAttemptDiagnostics'),
    { emit } = await import('../../../events'),
    bundle = representationBundle(connection, vaultId)
  new RepresentationStore({ connection, vaultId }).writeRevision(bundle)
  emit('notes:changed', { ids: [bundle.sourceIR.rootRef.entityId] })
  expect(connection.prepare('SELECT count(*) n FROM retrieval_chunk_revisions').get()).toEqual({ n: 1 })
  const results = [
      null,
      JSON.stringify({ schema: 'candidate-build-receipt-v1' }),
      JSON.stringify({ schema: 'job-attempt-failure-v0' }),
      '{invalid'
    ],
    ids = results.map((result) => {
      const id = uuidv7()
      connection
        .prepare("INSERT INTO jobs(id,kind,payload,status,result,run_after,created_at,updated_at) VALUES(?,'ordinary','{}','done',?,1,1,1)")
        .run(id, result)
      return id
    }),
    queries = vi.spyOn(connection, 'prepare')
  try {
    for (const progress of [0.25, 0.5, 1]) {
      connection.prepare('UPDATE jobs SET progress=? WHERE id=?').run(progress, ids[0])
      enforceJobAttemptDiagnosticLifetime(connection, vaultId)
    }
    expect(queries.mock.calls.filter(([sql]) => sql.includes("'$.schema')='job-attempt-failure-v1'"))).toHaveLength(3)
    expect(metadataScans(queries.mock.calls)).toEqual([])
    expect(ids.map((id) => stored(id).result)).toEqual(results)
  } finally {
    queries.mockRestore()
  }
})

it.each(['unattested', 'closed', 'wrong vault', 'canonical alias'] as const)(
  'still rejects an empty diagnostic namespace on a %s connection before reading jobs',
  async (mutation) => {
    const { enforceJobAttemptDiagnosticLifetime } = await import('../../jobAttemptDiagnostics'),
      { openKnowledgeConnection } = await import('../../../db/knowledgeConnection'),
      { readBootConfig, writeBootConfig } = await import('../../../lib/config'),
      config = readBootConfig()
    expect(enforceJobAttemptDiagnosticLifetime(connection, vaultId)).toBeUndefined()
    let target = connection
    if (mutation === 'unattested') target = new (await import('better-sqlite3')).default(connection.name, { readonly: true })
    else if (mutation === 'closed') {
      target = openKnowledgeConnection(connection.name, { readonly: true })
      target.close()
    } else if (mutation === 'canonical alias') {
      const alias = join(fixture.directory, 'vault-alias')
      symlinkSync(join(fixture.directory, 'vault'), alias, 'dir')
      writeBootConfig({ ...config, vaults: [...config.vaults!, { id: 'alias', name: 'Alias', path: alias }] })
    }
    const queries = vi.spyOn(target, 'prepare')
    try {
      expect(() => enforceJobAttemptDiagnosticLifetime(target, mutation === 'wrong vault' ? 'unknown-vault' : vaultId)).toThrow(
        'UNTRUSTED_VAULT'
      )
      expect(queries.mock.calls.some(([sql]) => sql.includes('FROM jobs'))).toBe(false)
    } finally {
      queries.mockRestore()
      writeBootConfig(config)
      if (target !== connection && target.open) target.close()
    }
  }
)

it('still validates representation metadata for a real retained failed diagnostic after ordinary job writes', async () => {
  const { id } = await failedDiagnostic(),
    { enforceJobAttemptDiagnosticLifetime } = await import('../../jobAttemptDiagnostics'),
    before = stored(id),
    queries = vi.spyOn(connection, 'prepare')
  try {
    connection.prepare('UPDATE jobs SET progress=0.5 WHERE id=?').run(id)
    expect(enforceJobAttemptDiagnosticLifetime(connection, vaultId)).toBeUndefined()
    expect(metadataScans(queries.mock.calls)).toEqual(['retrieval_projections', 'retrieval_chunk_revisions', 'source_content_inventory'])
    expect(stored(id)).toEqual(before)
  } finally {
    queries.mockRestore()
  }
})

it('retains only actual final failed queue facts and derives every binding fingerprint from the current owner', async () => {
  let accepted: boolean | undefined, proof: ObservedContext['inputGuard']
  const kind = register(async (_, ctx) => {
      proof = ctx.inputGuard
      ctx.observeAttempt?.(fact('completed'))
      accepted = ctx.observeAttempt?.(fact())
      throw failure()
    }),
    id = enqueue(kind)
  queue.startJobs()
  await waitStatus(id, 'failed')
  expect(proof).toBeDefined()
  expect(stored(id).error).toBe('DOCUMENT_CPU_LIMIT')
  expect(accepted).toBe(true)
  const result = JSON.parse(stored(id).result ?? 'null'),
    saved = connection.prepare('SELECT generation,payload_hash FROM job_input_proofs WHERE job_id=?').get(id) as {
      generation: string
      payload_hash: string
    },
    request = connection.prepare('SELECT sequence FROM job_input_requests WHERE job_id=?').get(id) as { sequence: number }
  expect(result).toMatchObject({
    schema: 'job-attempt-failure-v1',
    measurementScope: 'per-operation-process-cumulative-v1',
    binding: {
      jobId: id,
      attempt: stored(id).attempts,
      requestSequence: request.sequence,
      proofGeneration: saved.generation,
      payloadHash: saved.payload_hash,
      root,
      sourceHash: sha(originalBody),
      sourceEpoch: proof!.proof.original.sourceEpoch,
      policyEpoch: proof!.proof.policyEpoch,
      parserHash: proof!.proof.parserHash,
      persistenceScope: proof!.proof.persistenceScope
    },
    completedStages: [fact('completed')],
    failure: fact(),
    createdAt: expect.any(Number)
  })
  expect(stored(id).result).not.toContain(originalBody)
})

it('refuses copied contexts and a method borrowed from a retired job even when its receiver is another live real root', async () => {
  const first = await failedDiagnostic(),
    firstResult = stored(first.id).result,
    secondRoot: SourceRef = { ...root, entityId: 'second-diagnostic-source' }
  addSource(secondRoot.entityId, 'SECOND_ORIGINAL_MUST_NOT_ENTER_DIAGNOSTICS')
  const accepted: (boolean | undefined)[] = []
  const kind = register(async (_, ctx) => {
      accepted.push(({ ...ctx } as ObservedContext).observeAttempt?.(fact('completed')))
      accepted.push(ctx.observeAttempt?.call({} as ObservedContext, fact('completed')))
      accepted.push(first.ctx.observeAttempt?.(fact('completed')))
      accepted.push(first.ctx.observeAttempt?.call(ctx, fact('completed')))
      accepted.push(ctx.observeAttempt?.(fact()))
      throw failure()
    }),
    id = enqueue(kind, secondRoot.entityId)
  await waitStatus(id, 'failed')
  expect(accepted).toEqual([false, false, false, false, true])
  expect(JSON.parse(stored(id).result ?? 'null')).toMatchObject({
    binding: { jobId: id, root: secondRoot },
    completedStages: [],
    failure: fact()
  })
  expect(stored(first.id).result).toBe(firstResult)
})

it('rejects a cumulative CPU or RSS terminal measurement below an already observed child sample', async () => {
  const sample = { phase: 'IMPORT', cpuSeconds: 9, elapsedMs: 12, maxRSSBytes: 8192 },
    withSample = { ...fact(), lastObservedChildPhase: 'IMPORT', phaseSamples: [sample] },
    accepted: (boolean | undefined)[] = []
  const kind = register(async (_, ctx) => {
      accepted.push(ctx.observeAttempt?.({ ...withSample, cpuSeconds: 8 }))
      accepted.push(ctx.observeAttempt?.({ ...withSample, cpuSeconds: null }))
      accepted.push(ctx.observeAttempt?.({ ...withSample, maxRSSBytes: 8191 }))
      accepted.push(ctx.observeAttempt?.({ ...withSample, maxRSSBytes: null }))
      accepted.push(ctx.observeAttempt?.(withSample))
      throw failure()
    }),
    id = enqueue(kind)
  queue.startJobs()
  await waitStatus(id, 'failed')
  expect(accepted).toEqual([false, false, false, false, true])
  expect(JSON.parse(stored(id).result ?? 'null')).toMatchObject({ failure: withSample })
})

it('keeps concurrent real roots distinct when borrowing a still-active method', async () => {
  const pending = gate(),
    secondRoot: SourceRef = { ...root, entityId: 'concurrent-diagnostic-source' }
  addSource(secondRoot.entityId, 'CONCURRENT_ORIGINAL_NOT_IN_RESULT')
  let firstCtx: ObservedContext | undefined
  const firstKind = register(
      async (_, ctx) => {
        firstCtx = ctx
        await pending.promise
        ctx.observeAttempt?.(fact())
        throw failure()
      },
      { lane: 'user' }
    ),
    firstId = enqueue(firstKind)
  queue.startJobs()
  await vi.waitFor(() => expect(firstCtx).toBeDefined())
  const accepted: (boolean | undefined)[] = [],
    secondKind = register(
      async (_, ctx) => {
        accepted.push(firstCtx!.observeAttempt?.call(ctx, fact('completed')))
        accepted.push(ctx.observeAttempt?.(fact()))
        throw failure()
      },
      { lane: 'background' }
    ),
    secondId = enqueue(secondKind, secondRoot.entityId)
  await waitStatus(secondId, 'failed')
  pending.release()
  await waitStatus(firstId, 'failed')
  expect(accepted).toEqual([false, true])
  for (const [id, expectedRoot] of [
    [firstId, root],
    [secondId, secondRoot]
  ] as const)
    expect(JSON.parse(stored(id).result ?? 'null')).toMatchObject({ binding: { jobId: id, root: expectedRoot }, completedStages: [] })
})

it('rejects body, path, stderr, credentials, missing fields and malformed samples before accepting one strict observation', async () => {
  const extraFields = ['body', 'text', 'path', 'stdout', 'stderr', 'stack', 'cause', 'apiKey', 'binding', 'sourceHash'],
    invalid: unknown[] = extraFields.map((key) => ({ ...fact(), [key]: 'PRIVATE_DIAGNOSTIC_FIELD_MUST_NOT_PERSIST' }))
  for (const key of Object.keys(fact())) {
    const missing: Record<string, unknown> = { ...fact() }
    delete missing[key]
    invalid.push(missing)
  }
  const sample = { phase: 'IMPORT', cpuSeconds: 1, elapsedMs: 2, maxRSSBytes: 128 }
  invalid.push(
    { ...fact(), cpuSeconds: Number.NaN },
    { ...fact(), elapsedMs: Infinity },
    { ...fact(), maxRSSBytes: 1.1 },
    { ...fact(), maxRSSBytes: -1 },
    { ...fact(), exitSignal: 'untrusted-signal' },
    { ...fact(), componentProfileHash: '/private/source/path' },
    { ...fact(), lastObservedChildPhase: 'WRITE' },
    { ...fact(), lastObservedChildPhase: 'IMPORT', phaseSamples: [{ ...sample, stderr: originalBody }] },
    { ...fact(), lastObservedChildPhase: 'IMPORT', phaseSamples: [sample, sample] },
    { ...fact(), lastObservedChildPhase: 'IMPORT', phaseSamples: [{ ...sample, phase: 'CONFIGURE' }, sample] },
    { ...fact(), lastObservedChildPhase: 'CONFIGURE', phaseSamples: [sample, { ...sample, phase: 'CONFIGURE', cpuSeconds: 0 }] },
    { ...fact(), lastObservedChildPhase: 'CONFIGURE', phaseSamples: [sample, { ...sample, phase: 'CONFIGURE', elapsedMs: 1 }] },
    { ...fact(), lastObservedChildPhase: 'CONFIGURE', phaseSamples: [sample, { ...sample, phase: 'CONFIGURE', maxRSSBytes: 127 }] }
  )
  const accepted: (boolean | undefined)[] = [],
    kind = register(async (_, ctx) => {
      for (const observation of invalid) accepted.push(ctx.observeAttempt?.(observation))
      accepted.push(ctx.observeAttempt?.(fact()))
      throw failure()
    }),
    id = enqueue(kind)
  queue.startJobs()
  await waitStatus(id, 'failed')
  expect(accepted).toEqual([...invalid.map(() => false), true])
  expect(JSON.parse(stored(id).result ?? 'null').failure).toEqual(fact())
  expect(stored(id).result).not.toContain('PRIVATE_DIAGNOSTIC_FIELD_MUST_NOT_PERSIST')
  expect(stored(id).result).not.toContain(originalBody)
})

it('preserves unknown measurements as null instead of inventing zero values', async () => {
  const observation = {
    ...fact(),
    parentPhase: 'ADMISSION',
    cpuLimitKind: null,
    cpuSeconds: null,
    elapsedMs: null,
    maxRSSBytes: null,
    exitCode: null,
    exitSignal: null,
    componentProfileHash: null
  }
  let accepted: boolean | undefined
  const kind = register(async (_, ctx) => {
      accepted = ctx.observeAttempt?.(observation)
      throw failure()
    }),
    id = enqueue(kind)
  queue.startJobs()
  await waitStatus(id, 'failed')
  expect(accepted).toBe(true)
  expect(JSON.parse(stored(id).result ?? 'null').failure).toEqual(observation)
})

it('keeps successful business output and retires its diagnostic issuer', async () => {
  let ctx: ObservedContext | undefined, accepted: boolean | undefined
  const business = { schema: 'controlled-business-output-v1', published: true },
    kind = register(async (_, owner) => {
      ctx = owner
      accepted = owner.observeAttempt?.(fact())
      return business
    }),
    id = enqueue(kind)
  queue.startJobs()
  await waitStatus(id, 'done')
  expect(accepted).toBe(true)
  expect(JSON.parse(stored(id).result ?? 'null')).toEqual(business)
  expect(ctx!.observeAttempt?.(fact())).toBe(false)
})

it.each(['automatic retry', 'deferred'] as const)(
  'does not retain observations from a nonterminal %s and binds only its final attempt',
  async (mode) => {
    let runs = 0
    const contexts: ObservedContext[] = [],
      accepted: (boolean | undefined)[] = [],
      kind = register(
        async (_, ctx) => {
          contexts.push(ctx)
          accepted.push(ctx.observeAttempt?.(fact('completed')))
          accepted.push(ctx.observeAttempt?.({ ...fact(), cpuSeconds: ++runs }))
          if (runs === 1) {
            if (mode === 'deferred') throw new queue.JobDeferred(60_000, 'waiting')
            throw queue.redactedJobFailure(new Error('temporary document failure'), 'DOCUMENT_CPU_LIMIT')
          }
          throw failure()
        },
        { maxAttempts: mode === 'deferred' ? 1 : 2 }
      ),
      id = enqueue(kind)
    queue.startJobs()
    await vi.waitFor(() => {
      expect(runs).toBe(1)
      expect(stored(id).status).toBe('queued')
    })
    expect(stored(id).result).toBeNull()
    expect(contexts[0].observeAttempt?.(fact())).toBe(false)
    queue.runJobNow(id)
    await waitStatus(id, 'failed')
    expect(accepted).toEqual([true, true, true, true])
    expect(JSON.parse(stored(id).result ?? 'null')).toMatchObject({
      binding: { jobId: id, attempt: mode === 'deferred' ? 1 : 2 },
      completedStages: [fact('completed')],
      failure: { ...fact(), cpuSeconds: 2 }
    })
  }
)

it.each(['cancel', 'revoke'] as const)('rejects late measurements and discards in-memory observations after %s', async (mutation) => {
  const pending = gate()
  let ctx: ObservedContext | undefined, initial: boolean | undefined, late: boolean | undefined
  const kind = register(async (_, owner) => {
      ctx = owner
      initial = owner.observeAttempt?.(fact('completed'))
      await pending.promise
      late = owner.observeAttempt?.(fact())
      throw failure()
    }),
    id = enqueue(kind)
  queue.startJobs()
  await vi.waitFor(() => expect(initial).toBe(true))
  if (mutation === 'cancel') queue.cancelJob(id)
  else {
    connection.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
    await sourceChanged()
  }
  expect(ctx!.signal?.aborted).toBe(true)
  expect(ctx!.observeAttempt?.(fact())).toBe(false)
  pending.release()
  await waitStatus(id, mutation === 'cancel' ? 'canceled' : 'failed')
  await queue.stopJobsAndWait()
  expect(late).toBe(false)
  expect(stored(id).result).toBeNull()
})

it.each(['revoke', 'soft delete', 'hard delete'] as const)(
  'synchronously removes existing diagnostic bytes after %s and never revives them on restoration',
  async (mutation) => {
    const { id } = await failedDiagnostic(),
      before = stored(id)
    if (mutation === 'revoke') connection.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
    else if (mutation === 'soft delete') connection.prepare('UPDATE sources SET deleted_at=? WHERE id=?').run(Date.now(), root.entityId)
    else connection.prepare('DELETE FROM sources WHERE id=?').run(root.entityId)
    await sourceChanged()
    expect(stored(id)).toEqual({ ...before, result: null })
    if (mutation === 'hard delete') addSource(root.entityId)
    else connection.prepare('UPDATE sources SET ai_excluded=0,deleted_at=NULL WHERE id=?').run(root.entityId)
    await sourceChanged()
    expect(stored(id)).toEqual({ ...before, result: null })
  }
)

it('clears the old namespace on manual retry and changed payload, then issues a fresh proof instead of reusing a retired context', async () => {
  let runs = 0
  const contexts: ObservedContext[] = [],
    accepted: (boolean | undefined)[] = [],
    kind = register(async (_, ctx) => {
      if (contexts.length) accepted.push(contexts[0].observeAttempt?.call(ctx, fact('completed')))
      contexts.push(ctx)
      accepted.push(ctx.observeAttempt?.({ ...fact(), cpuSeconds: ++runs }))
      throw failure()
    }),
    id = enqueue(kind)
  queue.startJobs()
  await waitStatus(id, 'failed')
  const before = JSON.parse(stored(id).result ?? 'null')
  expect(before).toMatchObject({ schema: 'job-attempt-failure-v1', binding: { jobId: id, root }, failure: { cpuSeconds: 1 } })
  queue.retryJob(id)
  expect(stored(id)).toMatchObject({ status: 'queued', attempts: 0, error: null, result: null })
  expect(connection.prepare('SELECT 1 FROM job_input_proofs WHERE job_id=?').get(id)).toBeUndefined()
  expect(queue.patchQueuedPayload(id, { revision: 2 })).toBe(true)
  expect(stored(id).result).toBeNull()
  expect(contexts[0].observeAttempt?.(fact())).toBe(false)
  await waitStatus(id, 'failed')
  const after = JSON.parse(stored(id).result ?? 'null')
  expect(accepted).toEqual([true, false, true])
  expect(after).toMatchObject({
    binding: { jobId: id, root, attempt: stored(id).attempts },
    completedStages: [],
    failure: { cpuSeconds: 2 }
  })
  expect(after.binding.proofGeneration).not.toBe(before.binding.proofGeneration)
  expect(after.binding.requestSequence).toBeGreaterThan(before.binding.requestSequence)
  expect(after.binding.payloadHash).not.toBe(before.binding.payloadHash)
})

it('preserves a still-authorized failed diagnostic through the actual database close and reopen path', async () => {
  const { id, ctx } = await failedDiagnostic(),
    before = stored(id)
  await reopen()
  expect(stored(id)).toEqual(before)
  expect(ctx.observeAttempt?.(fact())).toBe(false)
})

it.each([30 * 86_400_000 - 1, 30 * 86_400_000] as const)(
  'enforces the 30-day diagnostic boundary at cold startup after %i milliseconds',
  async (elapsed) => {
    const { id } = await failedDiagnostic(),
      before = stored(id),
      createdAt = JSON.parse(before.result!).createdAt as number
    await queue.stopJobsAndWait()
    vi.spyOn(Date, 'now').mockReturnValue(createdAt + elapsed)
    await reopen()
    expect(stored(id)).toEqual({ ...before, result: elapsed < 30 * 86_400_000 ? before.result : null })
  }
)

it('expires diagnostic bytes through ordinary job housekeeping without deleting the failed job or original error', async () => {
  const { id } = await failedDiagnostic(),
    before = stored(id),
    createdAt = JSON.parse(before.result!).createdAt as number
  await queue.stopJobsAndWait()
  vi.spyOn(Date, 'now').mockReturnValue(createdAt + 30 * 86_400_000)
  queue.pruneJobs()
  expect(stored(id)).toEqual({ ...before, result: null })
})

it('keeps real cache invalidation and existing payload cleanup independent of diagnostic cleanup failure', async () => {
  const { id } = await failedDiagnostic(),
    before = stored(id),
    { onMainEvent, emit } = await import('../../../events'),
    { createKnowledgeAccess, authorizedPayloadScope } = await import('../access'),
    { putDerivedPayload, readDerivedPayload } = await import('../../../db/derivedPayloads'),
    scope = authorizedPayloadScope(
      createKnowledgeAccess(connection, vaultId).authorize({
        rootRef: root,
        purpose: 'persistence',
        sink: { type: 'local' }
      })
    )
  expect(scope).not.toBeNull()
  const payloadId = putDerivedPayload(connection, scope!, Buffer.from('EXISTING_AUTHORIZED_DERIVED_BYTES'))
  expect(readDerivedPayload(connection, payloadId, scope!)?.toString()).toBe('EXISTING_AUTHORIZED_DERIVED_BYTES')
  const invalidated: boolean[] = [],
    stop = onMainEvent('knowledge:invalidated', () => invalidated.push(true))
  try {
    connection.exec(`CREATE TEMP TRIGGER reject_diagnostic_cleanup BEFORE UPDATE OF result ON jobs
      WHEN NEW.result IS NULL AND
      json_extract(CASE WHEN json_valid(OLD.result) THEN OLD.result ELSE 'null' END,'$.schema')='job-attempt-failure-v1'
      BEGIN SELECT RAISE(ABORT,'CONTROLLED_DIAGNOSTIC_CLEANUP_FAILURE'); END`)
    connection.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
    // Event dispatch catches observer failures. Revocation still has to reach
    // live cache owners before any best-effort durable cleanup can reject.
    emit('sources:changed', { id: root.entityId })
    expect(invalidated).toEqual([true])
    expect(connection.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(payloadId)).toBeUndefined()
    expect(stored(id)).toEqual(before)
  } finally {
    stop()
    connection.exec('DROP TRIGGER reject_diagnostic_cleanup')
  }
  // A failed best-effort erase must remain retryable after the SQL fault ends.
  emit('sources:changed', { id: root.entityId })
  expect(stored(id)).toEqual({ ...before, result: null })
})

it.each(['public', 'excluded', 'temporary draft', 'incognito'] as const)(
  'permits a real %s local preview without granting diagnostic persistence',
  async (mode) => {
    const baseline = await failedDiagnostic(),
      sourceId = 'local-preview-source'
    addSource(sourceId, 'PREVIEW_ORIGINAL_MUST_NOT_ENTER_DIAGNOSTICS')
    if (mode !== 'public') connection.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(sourceId)
    if (mode === 'temporary draft' || mode === 'incognito') {
      connection.prepare("UPDATE sources SET space='attachment' WHERE id=?").run(sourceId)
      const conversationId = mode === 'incognito' ? 'private-diagnostic-conversation' : 'incognito-draft:diagnostic'
      if (mode === 'incognito') {
        const { chatStorage } = await import('../../ai/chatStorage')
        chatStorage(connection).insertConversation({
          id: conversationId,
          title: 'VOLATILE_INCOGNITO_TITLE',
          incognito: true,
          createdAt: 1,
          updatedAt: 1
        })
        expect(chatStorage(connection).conversation(conversationId)?.title).toBe('VOLATILE_INCOGNITO_TITLE')
        expect(connection.prepare('SELECT title FROM conversations WHERE id=?').get(conversationId)).toEqual({ title: 'Incognito session' })
      }
      connection
        .prepare('INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES(?,?,1)')
        .run(conversationId, sourceId)
      const { createKnowledgeAccess } = await import('../access'),
        persistence = createKnowledgeAccess(connection, vaultId).authorize({
          rootRef: { ...root, entityId: sourceId },
          purpose: 'persistence',
          sink: { type: 'local' }
        })
      expect(persistence).toMatchObject({ decision: 'denied', retention: { bodyStorage: 'forbidden' } })
    }
    let accepted: boolean | undefined, proof: ObservedContext['inputGuard']
    const kind = register(
        async (_, ctx) => {
          proof = ctx.inputGuard
          accepted = ctx.observeAttempt?.(fact())
          throw failure()
        },
        { preview: true }
      ),
      id = enqueue(kind, sourceId)
    await waitStatus(id, 'failed')
    expect(proof).toBeDefined()
    expect(proof!.proof).toMatchObject({ parserHash: null, persistenceScope: null })
    expect(accepted).toBe(false)
    expect(stored(id)).toMatchObject({ status: 'failed', error: 'DOCUMENT_CPU_LIMIT', result: null })
    expect(stored(baseline.id).result).not.toBeNull()
  }
)

it('rejects a persistence-forbidden parser before it can run or acquire an issuer', async () => {
  const baseline = await failedDiagnostic(),
    sourceId = 'excluded-parser-source',
    run = vi.fn(async (_: Payload, ctx: ObservedContext) => {
      ctx.observeAttempt?.(fact())
      throw failure()
    })
  addSource(sourceId)
  connection.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(sourceId)
  const kind = register(run)
  expect(() => enqueue(kind, sourceId)).toThrow('SOURCE_UNAUTHORIZED')
  expect(run).not.toHaveBeenCalled()
  expect(connection.prepare('SELECT 1 FROM jobs WHERE kind=?').get(kind)).toBeUndefined()
  expect(stored(baseline.id).result).not.toBeNull()
})

it.each(['proof generation', 'request sequence', 'payload'] as const)(
  'discards a running attempt after its durable %s changes and refuses late facts',
  async (mutation) => {
    const pending = gate()
    let initial: boolean | undefined, late: boolean | undefined
    const kind = register(async (_, ctx) => {
        initial = ctx.observeAttempt?.(fact('completed'))
        await pending.promise
        late = ctx.observeAttempt?.(fact())
        throw failure()
      }),
      id = enqueue(kind)
    queue.startJobs()
    await vi.waitFor(() => expect(initial).toBe(true))
    if (mutation === 'proof generation') connection.prepare('UPDATE job_input_proofs SET generation=? WHERE job_id=?').run(uuidv7(), id)
    else if (mutation === 'request sequence')
      connection.prepare('UPDATE job_input_requests SET sequence=sequence+100 WHERE job_id=?').run(id)
    else connection.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify({ sourceId: root.entityId, revision: 2 }), id)
    pending.release()
    await waitStatus(id, 'failed')
    expect(late).toBe(false)
    expect(stored(id).result).toBeNull()
  }
)

it('keeps a historical failure when only the original version changes and its persistence grant remains valid', async () => {
  const { id } = await failedDiagnostic(),
    before = stored(id)
  connection.prepare("UPDATE sources SET title='A later source version',updated_at=2 WHERE id=?").run(root.entityId)
  await sourceChanged()
  expect(stored(id)).toEqual(before)
  await reopen()
  expect(stored(id)).toEqual(before)
})

it.each([
  'job id',
  'attempt',
  'request sequence',
  'proof generation',
  'payload',
  'root',
  'vault',
  'source hash',
  'source epoch',
  'policy epoch',
  'parser hash',
  'scope',
  'extra body',
  'future',
  'missing proof',
  'not failed'
] as const)('clears an invalid %s at actual cold startup while retaining the failed-job record', async (mutation) => {
  const { id } = await failedDiagnostic(),
    before = stored(id),
    receipt = JSON.parse(before.result!)
  await queue.stopJobsAndWait()
  if (mutation === 'job id') receipt.binding.jobId = uuidv7()
  else if (mutation === 'attempt') receipt.binding.attempt++
  else if (mutation === 'request sequence') connection.prepare('UPDATE job_input_requests SET sequence=sequence+100 WHERE job_id=?').run(id)
  else if (mutation === 'proof generation') connection.prepare('UPDATE job_input_proofs SET generation=? WHERE job_id=?').run(uuidv7(), id)
  else if (mutation === 'payload')
    connection.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify({ sourceId: root.entityId, revision: 2 }), id)
  else if (mutation === 'root') {
    addSource('other-authorized-source', 'OTHER_AUTHORIZED_ORIGINAL')
    receipt.binding.root.entityId = 'other-authorized-source'
  } else if (mutation === 'vault') receipt.binding.root.vaultId = 'different-vault'
  else if (mutation === 'source hash') receipt.binding.sourceHash = 'b'.repeat(64)
  else if (mutation === 'source epoch') receipt.binding.sourceEpoch++
  else if (mutation === 'policy epoch') receipt.binding.policyEpoch++
  else if (mutation === 'parser hash') receipt.binding.parserHash = 'b'.repeat(64)
  else if (mutation === 'scope') receipt.binding.persistenceScope.lifecycle = '["source","different-owner",null]'
  else if (mutation === 'extra body') receipt.body = originalBody
  else if (mutation === 'future') receipt.createdAt = Date.now() + 86_400_000
  else if (mutation === 'missing proof') connection.prepare('DELETE FROM job_input_proofs WHERE job_id=?').run(id)
  else connection.prepare("UPDATE jobs SET status='done' WHERE id=?").run(id)
  connection.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(receipt), id)
  await reopen()
  expect(stored(id)).toEqual({ ...before, status: mutation === 'not failed' ? 'done' : before.status, result: null })
})

it.each(['candidate-build-receipt-v1', 'job-attempt-failure-v0'] as const)(
  'preserves existing %s business results across retry, payload changes, cancellation, failure, startup and diagnostic housekeeping',
  async (schema) => {
    const business = { schema, manifest: { id: 'existing-business-receipt' }, completed: 7 }
    let runs = 0
    const kind = register(async () => {
        if (++runs === 1) return business
        throw failure()
      }),
      id = enqueue(kind)
    queue.startJobs()
    await waitStatus(id, 'done')
    const retained = stored(id).result
    expect(JSON.parse(retained!)).toEqual(business)
    queue.retryJob(id)
    expect(stored(id)).toMatchObject({ status: 'queued', result: retained })
    expect(queue.patchQueuedPayload(id, { revision: 2 })).toBe(true)
    expect(stored(id).result).toBe(retained)
    queue.cancelJob(id)
    expect(stored(id)).toMatchObject({ status: 'canceled', result: retained })
    queue.retryJob(id)
    await waitStatus(id, 'failed')
    expect(stored(id).result).toBe(retained)
    await reopen()
    expect(stored(id).result).toBe(retained)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 86_400_000)
    queue.pruneJobs()
    expect(stored(id)).toMatchObject({ status: 'failed', error: 'DOCUMENT_CPU_LIMIT', result: retained })
  }
)
