import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
const f = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-strategy-work-'))
  fs.mkdirSync(path.join(dir, 'out/main'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'out/main/worker.js'), '// controlled compiled entry; plain text parser runs in Main\n')
  return {
    dir,
    sql: null as Database.Database | null,
    orm: null as ReturnType<typeof drizzle> | null,
    sends: 0,
    calls: 0,
    ready: true,
    actor: 'engineering-owner',
    artifact: 'a',
    capacity: 8192,
    countedTokens: null as number | null,
    beforeSend: undefined as (() => void) | undefined,
    closing: new Set<(db: Database.Database) => void>()
  }
})
vi.mock('electron', () => ({
  app: {
    getPath: () => f.dir,
    getAppPath: () => f.dir,
    getVersion: () => 'fixture',
    getLocale: () => 'en',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle() {}, on() {} },
  nativeTheme: {},
  dialog: {},
  utilityProcess: {
    fork() {
      const callbacks = new Map<string, ((message: unknown) => void)[]>()
      return {
        on(event: string, callback: (message: unknown) => void) {
          callbacks.set(event, [...(callbacks.get(event) ?? []), callback])
        },
        postMessage(message: { id?: string; task?: string; payload?: unknown; cancel?: string }) {
          if (message.cancel) return
          void (async () => {
            const result =
              message.task === 'nativeUnitCapabilities'
                ? { protocol: 'jiwei-native-units-v3', families: ['note', 'recognition', 'media', 'subtitles'] }
                : message.task === 'nativeUnits'
                  ? (await import('../../parsers/nativeUnits')).parseNativeUnitInput(message.payload)
                  : (() => {
                      throw new Error('UNEXPECTED_WORKER_TASK')
                    })()
            for (const callback of callbacks.get('message') ?? []) callback({ id: message.id, ok: true, result })
          })().catch((error) => {
            for (const callback of callbacks.get('message') ?? []) callback({ id: message.id, ok: false, error: error.message })
          })
        },
        kill() {
          for (const callback of callbacks.get('exit') ?? []) callback(0)
        }
      }
    }
  },
  net: {
    fetch() {
      f.sends++
      throw new Error('NO_NETWORK_AUTHORIZED')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../device', async (original) => ({ ...(await original<object>()), userId: () => f.actor }))
vi.mock('../../../events', () => ({ emit() {}, onMainEvent: () => () => {} }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => f.sql,
  getDb: () => f.orm,
  dataDir: () => f.dir,
  assetsDir: () => join(f.dir, 'assets'),
  onDatabaseClosing: (close: (db: Database.Database) => void) => {
    f.closing.add(close)
    return () => f.closing.delete(close)
  }
}))
vi.mock('../../ai/localEmbedding', async (original) => ({
  ...(await original<object>()),
  isInstalled: async () => f.ready,
  withInstalledEmbeddingSession: async (
    work: (session: import('../../ai/localEmbedding').LocalEmbeddingSession) => Promise<unknown>,
    owner: { assertCurrent(): void }
  ) => {
    owner.assertCurrent()
    if (!f.ready) throw new Error('LOCAL_EMBEDDING_UNAVAILABLE')
    return work({
      ...transport,
      artifactHash: f.artifact.repeat(64),
      maxInputTokens: { state: 'known', value: f.capacity },
      count: async (text) => ({ state: 'known', value: f.countedTokens ?? Math.max(1, text.length) }),
      assertCurrent: owner.assertCurrent,
      embed: async (texts) => {
        owner.assertCurrent()
        f.beforeSend?.()
        owner.assertCurrent()
        f.calls++
        return texts.map((text) =>
          text.includes('Beta.') || text.includes('Gamma.') ? [0, 1, ...Array(766).fill(0)] : [1, ...Array(767).fill(0)]
        )
      }
    })
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions, putDerivedPayload, payloadScopeKey } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'
import { configureInstalledTextProjection } from '../../parsers/textProjection'
import { readStrategyBuildContext, previewStrategyReprocess, confirmStrategyReprocess, readStrategyReprocessJob } from '../strategyWork'
import { startJobs, stopJobsAndWait } from '../../jobs'
import { readRecipeSelection, selectRecipe } from '../processingRecipe'
import { strategyCandidateOwned, strategyRecipeCandidateOwned } from '../strategyVisibility'
import { listStrategyVersions, readStrategyComparison } from '../strategies'
import { GovernanceTargetReader } from '../governanceTargets'
import { jsonToYState } from '../../../lib/yjson'
import { captureOriginal } from '../sourceInput'
import { v7 as uuidv7 } from 'uuid'
const transport: import('../../ai/localEmbedding').LocalEmbeddingSession = {
    artifactHash: 'a'.repeat(64),
    runtimeHash: 'b'.repeat(64),
    configurationIdentity: 'strategy-work-engineering',
    maxInputTokens: { state: 'known', value: 8192 },
    assertCurrent() {},
    count: async (text) => ({ state: 'known', value: Math.max(1, text.length) }),
    embed: async () => {
      throw new Error('OWNER_REQUIRED')
    }
  },
  vaultId = 'strategy-work-engineering',
  actor = 'engineering-owner',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  bytes = Buffer.from('Pressure is 12 kPa.\n\nThermal limit is 40 C.\n')
let db: Database.Database
const opened = () => ({ connection: db, vaultId })
beforeAll(async () => {
  db = openKnowledgeConnection(join(f.dir, 'jiwei.db'))
  f.sql = db
  f.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(f.orm, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(f.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: f.dir, vaults: [{ id: vaultId, name: 'Fixture', path: f.dir }] })
  )
  const hash = payloadHash(bytes),
    path = storedAssetPath(join(f.dir, 'assets'), hash, 'txt')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(hash, 'txt', 'text/plain', bytes.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,accessed_at,created_at,updated_at) VALUES('original','Original','file',?,'library',1,1,1)"
  ).run(hash)
  await configureInstalledTextProjection(opened())
  ;(await import('../../ai/ingestIndex')).registerIngestJob()
})
afterAll(async () => {
  await stopJobsAndWait()
  for (const close of f.closing) close(db)
  db.close()
  f.sql = null
  rmSync(f.dir, { recursive: true, force: true })
})
async function request() {
  const context = await readStrategyBuildContext(opened(), actor, { ref: root })
  expect(context.state).toBe('ready')
  return context.options[0].request
}
async function terminal(jobId: string) {
  startJobs()
  await vi.waitFor(
    () => {
      const row = db.prepare('SELECT status,error FROM jobs WHERE id=?').get(jobId) as { status: string; error: string | null }
      expect(['done', 'failed', 'canceled'], JSON.stringify(row)).toContain(row.status)
    },
    { timeout: 15000, interval: 20 }
  )
  await stopJobsAndWait()
  return db.prepare('SELECT status,result,error FROM jobs WHERE id=?').get(jobId) as {
    status: string
    result: string | null
    error: string | null
  }
}
it('uses the actual preview-confirm-queue-parser-projection-candidate owners and records an actor-readable candidate without activation', async () => {
  const defaultRecipe = readRecipeSelection(db, 'text-projection-v1'),
    active = db.prepare('SELECT * FROM active_index').all(),
    before = f.calls,
    preview = await previewStrategyReprocess(opened(), actor, await request())
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(preview.requiredCapabilities.every((capability) => capability.state === 'available')).toBe(true)
  const receipt = await confirmStrategyReprocess(opened(), actor, {
      previewToken: preview.previewToken,
      idempotencyKey: 'strategy-first-confirmation'
    }),
    replay = await confirmStrategyReprocess(opened(), actor, {
      previewToken: preview.previewToken,
      idempotencyKey: 'strategy-first-confirmation'
    })
  expect(replay.jobId).toBe(receipt.jobId)
  const result = await terminal(receipt.jobId)
  expect(result, result.error ?? '').toMatchObject({ status: 'done' })
  const candidate = JSON.parse(result.result!),
    revision = db
      .prepare('SELECT revision_id FROM index_manifest_entries WHERE manifest_id=? AND root_id=?')
      .get(candidate.manifest.id, root.entityId) as { revision_id: string }
  expect(candidate.state).toBe('candidate_ready')
  expect(f.calls).toBeGreaterThan(before)
  expect(readRecipeSelection(db, 'text-projection-v1')).toEqual(defaultRecipe)
  expect(db.prepare('SELECT * FROM active_index').all()).toEqual(active)
  expect(db.prepare('SELECT count(*) n FROM index_publications').get()).toEqual({ n: 0 })
  expect(strategyCandidateOwned(db, actor, candidate.manifest.id, revision.revision_id)).toBe(true)
  expect(strategyRecipeCandidateOwned(db, actor, candidate)).toBe(true)
  expect(strategyRecipeCandidateOwned(db, actor, { ...candidate, memberHash: '0'.repeat(64) })).toBe(false)
  expect(strategyRecipeCandidateOwned(db, 'other', candidate)).toBe(false)
  expect(strategyCandidateOwned(db, actor, candidate.manifest.id, 'unrelated-revision')).toBe(false)
  expect(strategyCandidateOwned(db, 'other', candidate.manifest.id, revision.revision_id)).toBe(false)
  expect(readStrategyReprocessJob(opened(), actor, { jobId: receipt.jobId })).toMatchObject({
    status: 'complete',
    reasonCodes: ['CANDIDATE_READY_SEPARATE_GATE_REQUIRED']
  })
  expect(
    (await listStrategyVersions(opened(), actor, { ref: root })).items.some((version) => version.ref.manifestId === candidate.manifest.id)
  ).toBe(true)
  expect((await listStrategyVersions(opened(), 'other', { ref: root })).items).toEqual([])
  const view = await readStrategyComparison(opened(), actor, {
    ref: root,
    left: { revisionId: revision.revision_id, manifestId: candidate.manifest.id },
    right: { revisionId: revision.revision_id, manifestId: candidate.manifest.id }
  })
  expect(view.left.units.items.map((unit) => unit.textPreview).join('\n')).toContain('12 kPa')
  expect(
    new GovernanceTargetReader(opened(), actor).detail({
      ref: root,
      target: { type: 'manifest', vaultId, manifestId: candidate.manifest.id }
    }).state
  ).toBe('available')
  expect(
    new GovernanceTargetReader(opened(), 'other').detail({
      ref: root,
      target: { type: 'manifest', vaultId, manifestId: candidate.manifest.id }
    }).state
  ).toBe('restricted')
  const saved = result.result!
  db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify({ ...candidate, memberHash: '0'.repeat(64) }), receipt.jobId)
  expect(strategyCandidateOwned(db, actor, candidate.manifest.id, revision.revision_id)).toBe(false)
  db.prepare('UPDATE jobs SET result=? WHERE id=?').run(saved, receipt.jobId)
  expect(strategyCandidateOwned(db, actor, candidate.manifest.id, revision.revision_id)).toBe(true)
  expect(f.sends).toBe(0)
})
it('rejects stale source/slot baselines, keeps missing installed resources blocked, and never restarts a canceled confirmation', async () => {
  const input = await request(),
    preview = await previewStrategyReprocess(opened(), actor, input),
    before = db.prepare('SELECT count(*) n FROM jobs').get()
  db.prepare("UPDATE sources SET title='changed' WHERE id='original'").run()
  await expect(
    confirmStrategyReprocess(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: 'strategy-stale-source' })
  ).rejects.toThrow('STALE_PREVIEW')
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual(before)
  f.ready = false
  await expect(previewStrategyReprocess(opened(), actor, await request())).rejects.toThrow('LOCAL_EMBEDDING_UNAVAILABLE')
  f.ready = true
  const baseline = readRecipeSelection(db, 'text-projection-v1')
  f.artifact = 'c'
  const otherInstalled = await configureInstalledTextProjection(opened())
  f.artifact = 'a'
  selectRecipe(db, 'text-projection-v1', baseline.id)
  const slotPreview = await previewStrategyReprocess(opened(), actor, await request())
  selectRecipe(db, 'strategy-text-projection-v1', otherInstalled.recipeId)
  selectRecipe(db, 'strategy-text-projection-v1', baseline.id)
  await expect(
    confirmStrategyReprocess(opened(), actor, { previewToken: slotPreview.previewToken, idempotencyKey: 'strategy-slot-change-restore' })
  ).rejects.toThrow('STALE_PREVIEW')
  const fresh = await previewStrategyReprocess(opened(), actor, await request()),
    receipt = await confirmStrategyReprocess(opened(), actor, {
      previewToken: fresh.previewToken,
      idempotencyKey: 'strategy-cancel-restart'
    })
  const { taskAction } = await import('../checks')
  f.actor = 'another-owner'
  expect(await taskAction({ vaultId, jobId: receipt.jobId, action: 'cancel' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  f.actor = actor
  startJobs()
  expect(await taskAction({ vaultId, jobId: receipt.jobId, action: 'cancel' })).toMatchObject({ ok: true, data: { status: 'canceled' } })
  await stopJobsAndWait()
  expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(receipt.jobId)).toEqual({ status: 'canceled' })
  const calls = f.calls
  startJobs()
  await new Promise((resolve) => setImmediate(resolve))
  await stopJobsAndWait()
  expect(f.calls).toBe(calls)
  const selected = readRecipeSelection(db, 'strategy-text-projection-v1')
  selectRecipe(db, 'strategy-text-projection-v1', selected.id)
  expect(readRecipeSelection(db, 'text-projection-v1').id).toBe(selected.id)
  expect(f.sends).toBe(0)
})
it('derives an actual structural alternate from a recipe produced by the real calibration owner and builds both through the native parser', async () => {
  const note = { vaultId, entityType: 'note' as const, entityId: 'strategy-note' },
    text = 'Alpha. Beta. Gamma.',
    state = jsonToYState({ type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'body' }, content: [{ type: 'text', text }] }] })
  db.prepare(
    "INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?, 'Boundary engineering contract',1,1,1,1)"
  ).run(note.entityId)
  db.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(note.entityId, Buffer.from(state))
  const original = await captureOriginal(opened(), note),
    datasetId = uuidv7(),
    versionId = uuidv7(),
    payloadScope = { ownerType: 'dataset_version' as const, ownerId: versionId, lifecycle: 'frozen-prose-labels-v1' }
  db.prepare("INSERT INTO eval_datasets(id,name,created_at,updated_at) VALUES(?,'Controlled boundary contract',1,1)").run(datasetId)
  db.prepare(
    "INSERT INTO eval_dataset_versions(id,dataset_id,version,collection_hash,state,annotation_provenance,created_at) VALUES(?,?,1,?,'draft','\"human_confirmed\"',1)"
  ).run(versionId, datasetId, payloadHash(text))
  // Explicit engineering label fixtures, bound to the actual original. The
  // real calibration implementation computes its own report and thresholds;
  // these simulated confirmations establish no real human/model acceptance.
  for (const [index, expected] of ['split', 'continue'].entries()) {
    const leftText = index ? 'Beta. ' : 'Alpha. ',
      rightText = index ? 'Gamma.' : 'Beta. ',
      span = {
        rootRef: note,
        originalHash: original.proof.snapshotHash,
        location: { kind: 'native', recordId: note.entityId, blockId: 'body', precision: 'unit' }
      },
      humanOrigin = { authorRef: actor, confirmedAt: 2, basis: 'Engineering contract fixture, not human acceptance' },
      atomIds: string[] = []
    for (const quote of [leftText, rightText]) {
      const id = uuidv7()
      atomIds.push(id)
      db.prepare(
        `INSERT INTO eval_evidence_atoms(id,payload_scope_key,dataset_version_id,source_key,root_type,root_id,original_hash,native_spans,assertion_payload_id,units,equivalence_policy,human_origin,human_basis_payload_id,availability,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,'[]','{"version":"1","acceptedExpressions":[]}',?,?,'available',1)`
      ).run(
        id,
        payloadScopeKey(payloadScope),
        versionId,
        note.entityId,
        'note',
        note.entityId,
        original.proof.snapshotHash,
        JSON.stringify([span]),
        putDerivedPayload(db, payloadScope, Buffer.from(quote)),
        JSON.stringify({ authorRef: actor, confirmedAt: 2 }),
        putDerivedPayload(db, payloadScope, Buffer.from(humanOrigin.basis))
      )
    }
    const label = {
      version: 'prose-boundary-label-v1',
      origin: 'independent_original_annotation',
      sourceFamily: 'native_note',
      expected,
      left: { text: leftText, spans: [span] },
      right: { text: rightText, spans: [span] },
      humanOrigin
    }
    db.prepare(
      `INSERT INTO eval_cases(id,payload_scope_key,version_id,scenario,format,scope,expected_atom_refs,expected_answer_payload_id,must_pass,author,status,availability,created_at)
      VALUES(?,?,?,'prose_boundary','native_note','{}',?,?,1,?,'confirmed','available',1)`
    ).run(
      uuidv7(),
      payloadScopeKey(payloadScope),
      versionId,
      JSON.stringify(atomIds),
      putDerivedPayload(db, payloadScope, Buffer.from(JSON.stringify(label))),
      actor
    )
  }
  db.prepare("UPDATE eval_dataset_versions SET frozen_at=3,state='frozen' WHERE id=?").run(versionId)
  const { configureInstalledNativeProjection } = await import('../../parsers/nativeJobs'),
    configured = await configureInstalledNativeProjection(opened(), 'note', {
      datasetVersionId: versionId,
      locale: 'en',
      abbreviations: [],
      groupSentences: 1,
      merge: 'compatible_siblings'
    })
  expect(configured.proseBoundary, JSON.stringify(configured.proseBoundary)).toMatchObject({ state: 'ready' })
  const selected = readRecipeSelection(db, 'native-projection-v1'),
    options = await readStrategyBuildContext(opened(), actor, { ref: note }),
    semantic = options.options.find((option) => option.kind === 'registered' && option.request.recipeId === selected.id)!,
    structural = options.options.find((option) => option.kind === 'structural_from_registered')!
  expect(structural).toBeDefined()
  const semanticPreview = await previewStrategyReprocess(opened(), actor, semantic.request),
    semanticJob = await confirmStrategyReprocess(opened(), actor, {
      previewToken: semanticPreview.previewToken,
      idempotencyKey: 'actual-semantic-candidate'
    }),
    semanticResult = await terminal(semanticJob.jobId)
  expect(semanticResult, semanticResult.error ?? '').toMatchObject({ status: 'done' })
  const structuralPreview = await previewStrategyReprocess(opened(), actor, structural.request)
  expect(structuralPreview.work.type === 'reprocess' && structuralPreview.work.recipeId).not.toBe(selected.id)
  const structuralJob = await confirmStrategyReprocess(opened(), actor, {
      previewToken: structuralPreview.previewToken,
      idempotencyKey: 'actual-structural-alternate'
    }),
    structuralResult = await terminal(structuralJob.jobId)
  expect(structuralResult, structuralResult.error ?? '').toMatchObject({ status: 'done' })
  expect(readRecipeSelection(db, 'native-projection-v1')).toEqual(selected)
  const a = JSON.parse(semanticResult.result!),
    b = JSON.parse(structuralResult.result!),
    revision = (manifest: string) =>
      (
        db.prepare('SELECT revision_id FROM index_manifest_entries WHERE manifest_id=? AND root_id=?').get(manifest, note.entityId) as {
          revision_id: string
        }
      ).revision_id,
    compared = await readStrategyComparison(opened(), actor, {
      ref: note,
      left: { revisionId: revision(a.manifest.id), manifestId: a.manifest.id },
      right: { revisionId: revision(b.manifest.id), manifestId: b.manifest.id }
    })
  expect(compared.left.version.recipe).toMatchObject({ id: selected.id, semanticSourceFamilies: ['native_note'] })
  expect(compared.right.version.recipe.state === 'available' && compared.right.version.recipe.semanticSourceFamilies).toEqual([])
  expect(compared.left.units.items.some((unit) => unit.semanticBoundary.state === 'suggested')).toBe(true)
  const semanticBody = compared.left.units.items.filter((unit) => unit.semanticBoundary.state === 'suggested'),
    structuralBody = compared.right.units.items.find((unit) => unit.textPreview === text)
  expect(semanticBody).toHaveLength(2)
  expect(semanticBody.map((unit) => unit.textPreview).join('')).toBe(text)
  expect(structuralBody).toMatchObject({
    basis: 'structure',
    semanticBoundary: { state: 'unavailable', reasonCode: 'PROSE_POLICY_UNCONFIGURED' }
  })
  const { enqueueIndexCandidatePublication } = await import('../../ai/ingestIndex'),
    publication = enqueueIndexCandidatePublication({
      candidate: b,
      gateRun: { vaultId, id: uuidv7() },
      preview: { vaultId, id: uuidv7() }
    }),
    intent = JSON.parse((db.prepare('SELECT intent FROM job_input_requests WHERE job_id=?').get(publication) as { intent: string }).intent)
  expect(intent.recipe.id).toBe(b.recipeId)
  expect(intent.recipe.revision).toBe(b.recipeRevision)
  const denied = await terminal(publication)
  expect(denied).toMatchObject({ status: 'failed' })
  expect(denied.error).toMatch(/GATE/)
  expect(db.prepare('SELECT count(*) n FROM active_index').get()).toEqual({ n: 0 })
  expect(f.sends).toBe(0)
})
it('enforces the reviewed aggregate projection token cap before a physical embedding and keeps the confirmed job terminal', async () => {
  // A controlled tokenizer/session contract exercises the aggregate budget;
  // this asserts no real model context capacity or provider behavior.
  f.capacity = 16_777_216
  f.countedTokens = 8_388_609
  try {
    await configureInstalledTextProjection(opened())
    const input = await request(),
      { strategy: _strategy, ...withoutStrategy } = input,
      preview = await previewStrategyReprocess(opened(), actor, withoutStrategy),
      calls = f.calls,
      revisions = db.prepare('SELECT count(*) n FROM representation_revisions').get(),
      receipt = await confirmStrategyReprocess(opened(), actor, {
        previewToken: preview.previewToken,
        idempotencyKey: 'aggregate-projection-budget'
      }),
      result = await terminal(receipt.jobId)
    expect(result).toMatchObject({ status: 'failed', error: 'RESOURCE_LIMIT' })
    expect(f.calls).toBe(calls)
    expect(db.prepare('SELECT count(*) n FROM representation_revisions').get()).toEqual(revisions)
    const replay = await confirmStrategyReprocess(opened(), actor, {
      previewToken: preview.previewToken,
      idempotencyKey: 'aggregate-projection-budget'
    })
    expect(replay.jobId).toBe(receipt.jobId)
    startJobs()
    await new Promise((resolve) => setImmediate(resolve))
    await stopJobsAndWait()
    expect(f.calls).toBe(calls)
    expect(db.prepare('SELECT count(*) n FROM active_index').get()).toEqual({ n: 0 })
  } finally {
    f.capacity = 8192
    f.countedTokens = null
  }
})
