import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { jsonToYState } from '../../../lib/yjson'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { createNativeNoteArtifact, buildNativeUnits } from '../../parsers/nativeUnits'
import { RepresentationStore } from '../../ai/representationStore'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { storedAssetPath } from '../../assetPaths'
import { freezeEmbeddingSpace, invalidateEmbeddingSpace, localEmbeddingProfile, type EmbeddingSpace } from '../../ai/embeddingProfile'
import type { LocalEmbeddingSession } from '../../ai/localEmbedding'
import { registerRecipe, selectRecipe } from '../processingRecipe'
import type { HealthPatch, HealthResult } from '@shared/knowledgeHealth'
import type { SourceRef } from '@shared/ragCore'

const fixture = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null
}))
// Only the desktop shell/current-connection getter and the tokenizer boundary
// are controlled. Registered-vault policy, original Yjs, draft/preview owners,
// projection planning, queue registration/enqueue and SQLite constraints are real.
vi.mock('../../../db', () => ({
  getSqlite: () => fixture.connection,
  getDb: () => fixture.orm,
  onDatabaseClosing: () => () => {},
  dataDir: () => join(fixture.directory, 'vault'),
  assetsDir: () => join(fixture.directory, 'vault', 'assets')
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getLocale: () => 'en', getAppPath: () => process.cwd(), isPackaged: false, once() {}, on() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  utilityProcess: {
    fork() {
      throw new Error('UNEXPECTED_WORKER_START')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

import * as embedding from '../../ai/localEmbedding'
import { startJobs, stopJobsAndWait } from '../../jobs'
import { registerDraftCorrectionJob } from '../draftCorrectionJob'
import { saveDraft, previewChange, confirmChange } from '../parsingService'
import { gateContext } from '../evaluationService'

const root = { vaultId: 't034-confirmation-vault', entityType: 'note' as const, entityId: 'note' }
const originalText = ['FIRST original clause.', 'SECOND original condition.']
let db: Database.Database, revisionId: string, space: EmbeddingSpace, patches: HealthPatch[]

function value<T>(result: HealthResult<T>): T {
  expect(result.ok, JSON.stringify(result)).toBe(true)
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}
function originals() {
  return {
    docs: db.prepare('SELECT * FROM note_docs').all(),
    blocks: db.prepare('SELECT * FROM blocks ORDER BY id').all(),
    revisions: db.prepare('SELECT * FROM representation_revisions').all(),
    units: db.prepare('SELECT * FROM retrieval_chunk_revisions ORDER BY id').all(),
    active: db.prepare('SELECT * FROM active_index').all()
  }
}
async function preview() {
  const saved = value(await saveDraft({ ref: root, baseRevisionId: revisionId, expectedEditSequence: 0, patches }))
  const result = value(await previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence }))
  expect(result.projectionChanges.state).toBe('ready')
  return result
}

beforeEach(async () => {
  await stopJobsAndWait()
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-t034-confirmation-'))
  mkdirSync(join(fixture.directory, 'vault'))
  db = openKnowledgeConnection(join(fixture.directory, 'vault', 'jiwei.db'))
  fixture.connection = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(fixture.orm, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(fixture.directory, 'vault'), vaults: [{ id: root.vaultId, path: join(fixture.directory, 'vault') }] })
  )
  db.prepare("INSERT INTO meta(key,value) VALUES('user_id','t034-confirmation-user')").run()
  const session: LocalEmbeddingSession = {
    artifactHash: 'a'.repeat(64),
    runtimeHash: 'b'.repeat(64),
    configurationIdentity: 'controlled-t034-tokenizer-no-model',
    maxInputTokens: { state: 'known', value: 8192, unit: 'tokens' },
    assertCurrent() {},
    async count() {
      return { state: 'known', value: 10, unit: 'tokens' }
    },
    async embed() {
      throw new Error('UNEXPECTED_EMBEDDING_DURING_CONFIRMATION')
    }
  }
  // This proves confirmation/storage behavior with a deterministic tokenizer
  // substitute; it does not attest an installed model or its token capacity.
  vi.spyOn(embedding, 'isInstalled').mockResolvedValue(true)
  vi.spyOn(embedding, 'withInstalledEmbeddingSession').mockImplementation(async (operation, owner) => {
    const check = () => {
      owner.signal?.throwIfAborted()
      owner.assertCurrent()
    }
    check()
    const result = await operation({ ...session, assertCurrent: check })
    check()
    return result
  })
  space = freezeEmbeddingSpace(db, localEmbeddingProfile(session))
  const parserProfileId = uuidv7(),
    state = jsonToYState({
      type: 'doc',
      content: originalText.map((text, index) => ({
        type: 'paragraph',
        attrs: { id: `block-${index}` },
        content: [{ type: 'text', text }]
      }))
    })
  db.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('note','T034 source',1,1,1,1)").run()
  db.prepare("INSERT INTO note_docs(note_id,state,updated_at) VALUES('note',?,1)").run(Buffer.from(state))
  for (const [index, text] of originalText.entries())
    db.prepare(
      "INSERT INTO blocks(id,note_id,kind,section,position,text,hash,created_at,updated_at) VALUES(?,'note','paragraph','body',?,?,?,1,1)"
    ).run(`block-${index}`, index, text, payloadHash(text))
  db.prepare(
    "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-input','native-v2','{}',?,1)"
  ).run(parserProfileId, payloadHash('native-v2'))
  const recipe = registerRecipe(db, {
    algorithm: 'native-structure',
    version: 1,
    parserProfileId,
    embeddingProfileId: space.profile.id
  })
  selectRecipe(db, 'native-projection-v1', recipe.id)
  revisionId = uuidv7()
  const artifact = createNativeNoteArtifact(root.entityId, state),
    parsed = buildNativeUnits(artifact, { rootRef: root, snapshotHash: payloadHash(state), parserProfileId, revisionId }),
    layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revisionId),
    textMap = createSourceTextMap(parsed.sourceIR)
  new RepresentationStore({ connection: db, vaultId: root.vaultId }).writeRevision({
    revision: { vaultId: root.vaultId, id: revisionId },
    parentRevision: null,
    sourceIR: parsed.sourceIR,
    artifactBytes: artifact.bytes,
    scope: { rootType: 'note', rootId: root.entityId, lifecycle: JSON.stringify(['source', root.entityId, null]) },
    origin: 'machine',
    sourceEpoch: (db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='note' AND root_id='note'").get() as { epoch: number })
      .epoch,
    recipeId: recipe.id,
    author: 'machine',
    reasonCode: 'SOURCE_INGEST',
    units: parsed.semanticUnits.map((unit) => {
      const text = layout.content(layout.bodies.get(unit.unitId)!)
      return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
    }),
    projections: [],
    nativeMappings: []
  })
  patches = originalText.map((text, index) => {
    const node = parsed.sourceIR.nodes.find((node) => node.text === text)!,
      anchor = textMap.slice(node.id, 0, [...text].length).span,
      common = { operationId: uuidv7(), baseRevisionId: revisionId, anchor, beforeHash: payloadHash(text) }
    return index === 0
      ? { ...common, type: 'text_correct', targetSpan: anchor, replacementText: 'HUMAN complete clause.', reason: 'HUMAN_CORRECTION' }
      : {
          ...common,
          type: 'aux_edit',
          unitRef: anchor,
          field: 'label',
          value: 'HUMAN condition label.',
          origin: 'human',
          reason: 'HUMAN_LABEL'
        }
  })
  registerDraftCorrectionJob()
})
afterEach(async () => {
  await stopJobsAndWait()
  vi.restoreAllMocks()
  if (db?.open) db.close()
  fixture.connection = fixture.orm = null
  rmSync(fixture.directory, { recursive: true, force: true })
})

it('confirms the whole draft through the product owner once and replays the same token without SQLite writes', async () => {
  const plan = await preview(),
    before = originals(),
    input = { previewToken: plan.previewToken, idempotencyKey: 'k'.repeat(16) }
  expect(plan.patches).toHaveLength(2)
  expect(plan.logicalChanges).toContainEqual(expect.objectContaining({ beforeText: originalText[0], afterText: 'HUMAN complete clause.' }))
  expect(plan.logicalChanges.some((change) => change.after?.auxiliary?.some((field) => field.value === 'HUMAN condition label.'))).toBe(
    true
  )
  const receipts = await Promise.all([confirmChange(input), confirmChange(input)]),
    first = value(receipts[0])
  expect(value(receipts[1])).toEqual(first)
  expect(first).toMatchObject({ purpose: 'health_correction', state: 'building', job: { status: 'queued', actualTargets: [root] } })
  expect(db.prepare('SELECT kind,status FROM jobs WHERE id=?').get(first.job.jobId)).toEqual({
    kind: 'health.correction',
    status: 'queued'
  })
  expect(db.prepare('SELECT count(*) n FROM draft_change_confirmations').get()).toEqual({ n: 1 })
  expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='health.correction'").get()).toEqual({ n: 1 })
  const writes = db.prepare('SELECT total_changes() n').get()
  expect(value(await confirmChange(input))).toEqual(first)
  expect(value(await confirmChange({ ...input, idempotencyKey: 'z'.repeat(128) }))).toEqual(first)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(writes)
  expect(originals()).toEqual(before)
})

it.each(['revoked-space', 'expired-space', 'changed-recipe'] as const)(
  'requires a new preview after %s without exposing an internal error or writing a confirmation',
  async (change) => {
    const plan = await preview()
    if (change === 'revoked-space') invalidateEmbeddingSpace(db, space)
    if (change === 'expired-space')
      db.prepare('UPDATE embedding_compatibility_epochs SET lease_expires_at=? WHERE id=?').run(Date.now() - 1, space.epochId)
    if (change === 'changed-recipe') {
      const selected = db
          .prepare(
            "SELECT config FROM processing_recipes WHERE id=(SELECT recipe_id FROM processing_recipe_selection WHERE selector='native-projection-v1')"
          )
          .get() as { config: string },
        recipe = registerRecipe(db, { ...JSON.parse(selected.config), version: 2 })
      selectRecipe(db, 'native-projection-v1', recipe.id)
    }
    const writes = db.prepare('SELECT total_changes() n').get(),
      before = originals()
    expect(await confirmChange({ previewToken: plan.previewToken, idempotencyKey: 'invalidated-config-confirmation' })).toMatchObject({
      ok: false,
      error: { code: 'STALE_PREVIEW' }
    })
    expect(db.prepare('SELECT total_changes() n').get()).toEqual(writes)
    expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='health.correction'").get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT count(*) n FROM draft_change_confirmations').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(plan.previewToken)).toEqual({ consumed_at: null })
    expect(originals()).toEqual(before)
  }
)

it.each(['EMBEDDING_SPACE_UNVERIFIED_EXTRA', 'UNEXPECTED_EMBEDDING_SPACE_UNVERIFIED', 'SQLITE_IOERR'])(
  'preserves an unexpected embedding validation failure %s instead of classifying it by substring',
  async (message) => {
    const plan = await preview(),
      profiles = await import('../../ai/embeddingProfile')
    vi.spyOn(profiles, 'assertEmbeddingSpace').mockImplementation(() => {
      throw new Error(message)
    })
    const writes = db.prepare('SELECT total_changes() n').get()
    expect(await confirmChange({ previewToken: plan.previewToken, idempotencyKey: 'unexpected-validation-failure' })).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL' }
    })
    expect(db.prepare('SELECT total_changes() n').get()).toEqual(writes)
    expect(db.prepare('SELECT count(*) n FROM draft_change_confirmations').get()).toEqual({ n: 0 })
    expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='health.correction'").get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(plan.previewToken)).toEqual({ consumed_at: null })
  }
)

it.each([0, 15, 129])('refuses an idempotency key of length %s before writing or consuming a ready token', async (length) => {
  const plan = await preview(),
    writes = db.prepare('SELECT total_changes() n').get()
  expect(await confirmChange({ previewToken: plan.previewToken, idempotencyKey: 'k'.repeat(length) })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(writes)
  expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='health.correction'").get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(plan.previewToken)).toEqual({ consumed_at: null })
})

it('refuses reusing an idempotency key for a different ready preview without adding another job', async () => {
  const plan = await preview(),
    second = value(await previewChange({ draftId: plan.draftId, expectedEditSequence: plan.editSequence })),
    idempotencyKey = 'one-key-one-confirmation'
  value(await confirmChange({ previewToken: plan.previewToken, idempotencyKey }))
  const writes = db.prepare('SELECT total_changes() n').get()
  expect(await confirmChange({ previewToken: second.previewToken, idempotencyKey })).toMatchObject({
    ok: false,
    error: { code: 'STALE_PREVIEW' }
  })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(writes)
  expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='health.correction'").get()).toEqual({ n: 1 })
  expect(db.prepare('SELECT count(*) n FROM draft_change_confirmations').get()).toEqual({ n: 1 })
  expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(second.previewToken)).toEqual({ consumed_at: null })
})

it('rechecks source permission before stale embedding state or a previously confirmed receipt', async () => {
  const plan = await preview(),
    input = { previewToken: plan.previewToken, idempotencyKey: 'confirmed-then-permission-revoked' }
  value(await confirmChange(input))
  invalidateEmbeddingSpace(db, space)
  db.prepare("UPDATE notes SET ai_excluded=1 WHERE id='note'").run()
  const writes = db.prepare('SELECT total_changes() n').get()
  expect(await confirmChange(input)).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(writes)
  expect(db.prepare("SELECT count(*) n FROM jobs WHERE kind='health.correction'").get()).toEqual({ n: 1 })
  expect(db.prepare('SELECT count(*) n FROM draft_change_confirmations').get()).toEqual({ n: 1 })
})

/** Disposable vectors/tokenization are controlled inputs. The actual draft,
 * confirmation, queue, input-proof and candidate owners produce every receipt. */
async function completedCorrection(retainFile = false) {
  vi.mocked(embedding.withInstalledEmbeddingSession).mockImplementation(async (operation, owner) => {
    const check = () => {
      owner.signal?.throwIfAborted()
      owner.assertCurrent()
    }
    check()
    const result = await operation({
      artifactHash: 'a'.repeat(64),
      runtimeHash: 'b'.repeat(64),
      configurationIdentity: 'controlled-t034-tokenizer-no-model',
      maxInputTokens: { state: 'known', value: 8192, unit: 'tokens' },
      assertCurrent: check,
      count: async () => ({ state: 'known', value: 10, unit: 'tokens' }),
      embed: async (texts) => texts.map(() => [1, ...Array<number>(767).fill(0)])
    })
    check()
    return result
  })
  const state = (db.prepare("SELECT state FROM note_docs WHERE note_id='note'").get() as { state: Buffer }).state,
    roots: Parameters<typeof publishSelectedCorpus>[2] = [
      { root, units: originalText.map((text, index) => ({ nativeId: `block-${index}`, text, vectors: [[1, ...Array(767).fill(0)]] })) }
    ],
    originalSnapshots: { rootRef: SourceRef; snapshotHash: string }[] = [{ rootRef: root, snapshotHash: payloadHash(state) }]
  if (retainFile) {
    const retained = { vaultId: root.vaultId, entityType: 'source' as const, entityId: 'retained-file' },
      bytes = Buffer.from('RETAINED original file bytes.'),
      hash = payloadHash(bytes),
      path = storedAssetPath(join(fixture.directory, 'vault', 'assets'), hash, 'txt')
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, bytes)
    db.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES(?,'txt',?,1)").run(hash, bytes.length)
    db.prepare(
      "INSERT INTO sources(id,title,kind,asset_id,space,accessed_at,created_at,updated_at) VALUES('retained-file','Retained original','file',?,'library',1,1,1)"
    ).run(hash)
    db.prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('retained-segment','retained-file',0,'paragraph','{}',?,?,1,1)"
    ).run(bytes.toString(), payloadHash(bytes))
    roots.push({ root: retained, units: [{ nativeId: 'retained-segment', text: bytes.toString(), vectors: [[1, ...Array(767).fill(0)]] }] })
    originalSnapshots.push({ rootRef: retained, snapshotHash: hash })
  }
  publishSelectedCorpus(db, root.vaultId, roots, { space, originalSnapshots, registerStoredRecipe: true })
  const plan = await preview(),
    receipt = value(await confirmChange({ previewToken: plan.previewToken, idempotencyKey: 'currentness-engineering-confirmation' }))
  startJobs()
  await vi.waitFor(
    () => expect(db.prepare('SELECT status,error FROM jobs WHERE id=?').get(receipt.job.jobId)).toEqual({ status: 'done', error: null }),
    { timeout: 10000, interval: 20 }
  )
  await stopJobsAndWait()
  return receipt
}

it('reads a genuine fresh correction currentness without a preview, queue, index, evaluation or other SQLite write', async () => {
  const receipt = await completedCorrection(),
    before = db.prepare('SELECT total_changes() n').get(),
    active = new RepresentationStore({ connection: db, vaultId: root.vaultId }).active(),
    context = value(await gateContext({ vaultId: root.vaultId, candidateManifestId: receipt.candidateManifestId }))
  expect(context.candidate).toMatchObject({
    manifestId: receipt.candidateManifestId,
    state: 'candidate_ready',
    currentness: { state: 'current', reasonCodes: [] }
  })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(new RepresentationStore({ connection: db, vaultId: root.vaultId }).active()).toEqual(active)
  expect(db.prepare('SELECT count(*) n FROM eval_plans').get()).toEqual({ n: 0 })
})

const correctionChanges = ['recipe', 'recipe-restored', 'parser', 'policy', 'configuration', 'source', 'embedding'] as const
function changeCorrectionInputs(change: (typeof correctionChanges)[number]) {
  if (change === 'recipe' || change === 'recipe-restored' || change === 'parser') {
    const selected = db.prepare("SELECT recipe_id FROM processing_recipe_selection WHERE selector='native-projection-v1'").get() as {
        recipe_id: string
      },
      stored = db.prepare('SELECT config FROM processing_recipes WHERE id=?').get(selected.recipe_id) as { config: string },
      config = { ...JSON.parse(stored.config), version: 2 }
    if (change === 'parser') {
      config.parserProfileId = uuidv7()
      db.prepare(
        "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-input','changed','{}',?,1)"
      ).run(config.parserProfileId, payloadHash('changed-native-parser'))
    }
    const replacement = registerRecipe(db, config)
    selectRecipe(db, 'native-projection-v1', replacement.id)
    if (change === 'recipe-restored') selectRecipe(db, 'native-projection-v1', selected.recipe_id)
  } else if (change === 'policy') {
    // Restore visibility, keeping the monotonic revocation epoch advanced.
    db.prepare("UPDATE notes SET ai_excluded=1 WHERE id='note'").run()
    db.prepare("UPDATE notes SET ai_excluded=0 WHERE id='note'").run()
  } else if (change === 'configuration') db.prepare("INSERT INTO settings(key,value) VALUES('retrieval','{}')").run()
  else if (change === 'source')
    db.prepare("UPDATE note_docs SET state=?,updated_at=2 WHERE note_id='note'").run(
      Buffer.from(jsonToYState({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'CHANGED original.' }] }] }))
    )
  else invalidateEmbeddingSpace(db, space)
}
function advanceActive() {
  const state = (db.prepare("SELECT state FROM note_docs WHERE note_id='note'").get() as { state: Buffer }).state,
    generation = (db.prepare('SELECT max(generation)+1 n FROM vector_index_catalog').get() as { n: number }).n
  publishSelectedCorpus(
    db,
    root.vaultId,
    [{ root, units: originalText.map((text, index) => ({ nativeId: `block-${index}`, text, vectors: [[1, ...Array(767).fill(0)]] })) }],
    { space, generation, originalSnapshots: [{ rootRef: root, snapshotHash: payloadHash(state) }], registerStoredRecipe: true }
  )
}
it.each(correctionChanges)(
  'reports a genuine correction stale after its %s binding changes before any evaluation preparation',
  async (change) => {
    const receipt = await completedCorrection()
    changeCorrectionInputs(change)
    const before = db.prepare('SELECT total_changes() n').get(),
      context = value(await gateContext({ vaultId: root.vaultId, candidateManifestId: receipt.candidateManifestId }))
    expect(context.candidate.currentness).toEqual({ state: 'stale', reasonCodes: ['STALE_INPUT'] })
    expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
    expect(db.prepare('SELECT count(*) n FROM eval_plans').get()).toEqual({ n: 0 })
  }
)

it('classifies only a changed active generation after complete current-input verification and remains stale', async () => {
  const receipt = await completedCorrection()
  advanceActive()
  const before = db.prepare('SELECT total_changes() n').get(),
    context = value(await gateContext({ vaultId: root.vaultId, candidateManifestId: receipt.candidateManifestId }))
  expect(context.candidate.currentness).toEqual({ state: 'stale', reasonCodes: ['ACTIVE_BINDING_CHANGED'] })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it.each(correctionChanges)('never hides an additional %s change behind an active-only reason', async (change) => {
  const receipt = await completedCorrection()
  advanceActive()
  changeCorrectionInputs(change)
  const before = db.prepare('SELECT total_changes() n').get(),
    context = value(await gateContext({ vaultId: root.vaultId, candidateManifestId: receipt.candidateManifestId }))
  expect(context.candidate.currentness).toEqual({ state: 'stale', reasonCodes: ['STALE_INPUT'] })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it.each(['missing', 'malformed'] as const)('keeps a %s historical input proof unavailable without writes or throwing', async (change) => {
  const receipt = await completedCorrection()
  advanceActive()
  if (change === 'missing') db.prepare('DELETE FROM job_input_proofs WHERE job_id=?').run(receipt.job.jobId)
  else db.prepare("UPDATE job_input_proofs SET proof='{}' WHERE job_id=?").run(receipt.job.jobId)
  const before = db.prepare('SELECT total_changes() n').get(),
    context = value(await gateContext({ vaultId: root.vaultId, candidateManifestId: receipt.candidateManifestId }))
  expect(context.candidate.currentness).toEqual({ state: 'unavailable', reasonCodes: ['NO_PAYLOAD'] })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it.each(['pending', 'active-advanced'] as const)('rejects a valid SHA proof for the wrong parser scope while %s', async (state) => {
  const receipt = await completedCorrection()
  if (state === 'active-advanced') advanceActive()
  const stored = db.prepare('SELECT proof FROM job_input_proofs WHERE job_id=?').get(receipt.job.jobId) as { proof: string },
    proof = JSON.parse(stored.proof),
    wrongScope = payloadHash(JSON.stringify({ kind: 'parser', root, purpose: 'metadata' }))
  expect(wrongScope).toMatch(/^[a-f0-9]{64}$/)
  expect(wrongScope).not.toBe(proof.scopeHash)
  db.prepare('UPDATE job_input_proofs SET proof=? WHERE job_id=?').run(
    JSON.stringify({ ...proof, scopeHash: wrongScope }),
    receipt.job.jobId
  )
  const before = db.prepare('SELECT total_changes() n').get(),
    context = value(await gateContext({ vaultId: root.vaultId, candidateManifestId: receipt.candidateManifestId }))
  expect(context.candidate.currentness).toEqual({ state: 'unavailable', reasonCodes: ['NO_PAYLOAD'] })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('hashes every retained original instead of trusting unchanged SQLite epochs or the producer root alone', async () => {
  const receipt = await completedCorrection(true),
    read = () => gateContext({ vaultId: root.vaultId, candidateManifestId: receipt.candidateManifestId })
  expect(value(await read()).candidate.currentness).toEqual({ state: 'current', reasonCodes: [] })
  advanceActive()
  const asset = db.prepare("SELECT asset_id FROM sources WHERE id='retained-file'").get() as { asset_id: string },
    before = db.prepare('SELECT total_changes() n').get()
  writeFileSync(storedAssetPath(join(fixture.directory, 'vault', 'assets'), asset.asset_id, 'txt'), 'CORRUPTED retained file bytes.')
  expect(value(await read()).candidate.currentness).toEqual({ state: 'stale', reasonCodes: ['STALE_INPUT'] })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})
