import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { IndexCandidateReceipt, SourceSpanRef } from '@shared/ragCore'

const fixture = vi.hoisted(() => ({ directory: '', db: null as Database.Database | null, orm: null as ReturnType<typeof drizzle> | null }))
vi.mock('../../../db', () => ({
  getSqlite: () => fixture.db,
  getDb: () => fixture.orm,
  dataDir: () => join(fixture.directory, 'vault'),
  assetsDir: () => join(fixture.directory, 'vault', 'assets'),
  onDatabaseClosing: () => () => {}
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getAppPath: () => process.cwd(), isPackaged: false, on() {}, once() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { jsonToYState } from '../../../lib/yjson'
import { LEXICAL_NORMALIZATION, LEXICAL_SERIALIZATION } from '../../../lib/lexical'
import { localEmbeddingProfile, freezeEmbeddingSpace } from '../../ai/embeddingProfile'
import type { LocalEmbeddingSession } from '../../ai/localEmbedding'
import { RepresentationStore, type RevisionBundle } from '../../ai/representationStore'
import { createNativeNoteArtifact, buildNativeUnits } from '../../parsers/nativeUnits'
import { enqueue, registerJobKind, startJobs, stopJobsAndWait, cancelJob, type JobContext } from '../../jobs'
import { initializeVaultRegistry } from '../../vaults'
import { userId } from '../../device'
import { registerRecipe, readRecipeSelection, selectRecipe } from '../processingRecipe'
import { RepresentationDrafts } from '../drafts'
import { RepresentationOverrides } from '../overrides'
import { buildIndexCandidate } from '../candidate'
import { requiresIndexCandidate } from '../ingestCandidate'
import { overrideConflicts, prepareOverrideRebase } from '../parsingService'

const vaultId = 'ordinary-rebase-vault',
  ref = { vaultId, entityType: 'note' as const, entityId: 'original-note' },
  originalAuthor = 'original-human-author',
  texts = ['ALPHA-033 原始完整事实😀。', 'BETA-033 必须一起读取的上下文。', 'GAMMA-033 独立事实。'],
  blocks = texts.map((_, index) => 'original-block-' + index)
let db: Database.Database

function writeNote(values: { text: string; id: string }[]) {
  const bytes = jsonToYState({
    type: 'doc',
    content: values.map(({ text, id }) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] }))
  })
  db.prepare('UPDATE note_docs SET state=?,updated_at=updated_at+1 WHERE note_id=?').run(Buffer.from(bytes), ref.entityId)
}

function machineBundle(): RevisionBundle {
  const state = (db.prepare('SELECT state FROM note_docs WHERE note_id=?').get(ref.entityId) as { state: Buffer }).state,
    artifact = createNativeNoteArtifact(ref.entityId, state),
    recipe = readRecipeSelection(db, 'native-projection-v1'),
    revisionId = uuidv7(),
    parsed = buildNativeUnits(artifact, {
      rootRef: ref,
      snapshotHash: artifact.sourceHash,
      parserProfileId: recipe.config.parserProfileId!,
      revisionId
    }),
    layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revisionId),
    sourceEpoch = (
      db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='note' AND root_id=?").get(ref.entityId) as { epoch: number }
    ).epoch
  return {
    revision: { vaultId, id: revisionId },
    parentRevision: null,
    sourceIR: parsed.sourceIR,
    artifactBytes: artifact.bytes,
    scope: { rootType: 'note', rootId: ref.entityId, lifecycle: JSON.stringify(['source', ref.entityId, null]) },
    origin: 'machine',
    sourceEpoch,
    recipeId: recipe.id,
    author: 'ordinary-ingest',
    reasonCode: 'SOURCE_INGEST',
    units: parsed.semanticUnits.map((unit) => {
      const text = layout.content(layout.bodies.get(unit.unitId)!)
      return { unit, text, chunkId: uuidv7(), contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
    }),
    projections: [],
    nativeMappings: []
  }
}

function span(bundle: RevisionBundle, text: string): SourceSpanRef {
  const node = bundle.sourceIR.nodes.find((node) => node.text === text)!
  return createSourceTextMap(bundle.sourceIR).slice(node.id, 0, [...text].length).span
}

/** Real saved/applied constraints and searchable SQLite baseline. The baseline
 * uses the raw storage fixture boundary, not a fabricated publication approval.
 * Its lexical entries are real; engineering vectors below make no quality claim. */
async function appliedBaseline() {
  const store = new RepresentationStore({ connection: db, vaultId }),
    machine = machineBundle()
  store.writeRevision(machine)
  const writer = new RepresentationDrafts(db, vaultId, originalAuthor),
    from = span(machine, texts[0]),
    to = span(machine, texts[1]),
    label = span(machine, texts[2]),
    context: Extract<HealthPatch, { type: 'relation_edit' }> = {
      type: 'relation_edit',
      operationId: uuidv7(),
      baseRevisionId: machine.revision.id,
      anchor: from,
      beforeHash: from.textRange!.rangeHash,
      edit: { action: 'add', from, to, relationType: 'requires_context', reason: '原作者确认必须补读', basis: '人工核验原件' }
    },
    added: Extract<HealthPatch, { type: 'relation_edit' }> = {
      ...context,
      operationId: uuidv7(),
      edit: { ...context.edit, to: label, relationType: 'refers_to', reason: '原作者确认增加关系' }
    },
    removed: HealthPatch = {
      ...added,
      operationId: uuidv7(),
      edit: { ...added.edit, action: 'remove', edgeId: added.operationId, expectedVersion: 1, reason: '原作者确认删除关系' }
    },
    patches: HealthPatch[] = [
      {
        type: 'aux_edit',
        operationId: uuidv7(),
        baseRevisionId: machine.revision.id,
        anchor: label,
        beforeHash: label.textRange!.rangeHash,
        unitRef: label,
        field: 'label',
        value: '原作者保留的标签',
        origin: 'human',
        reason: 'HUMAN_AUXILIARY_EDIT'
      },
      context,
      added,
      removed
    ],
    saved = writer.save({ ref, baseRevisionId: machine.revision.id, expectedEditSequence: 0, patches }),
    materialized = await writer.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence }),
    layout = createLogicalContentLayout(materialized.sourceIR, materialized.units, materialized.revisionId),
    human: RevisionBundle = {
      ...machine,
      revision: { vaultId, id: materialized.revisionId },
      parentRevision: machine.revision,
      sourceIR: materialized.sourceIR,
      origin: 'human',
      author: originalAuthor,
      reasonCode: 'APPLIED_CONSTRAINT_FIXTURE',
      units: materialized.units.map((unit) => {
        const text = layout.content(layout.bodies.get(unit.unitId)!)
        return { unit, text, chunkId: uuidv7(), contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
      })
    }
  store.writeRevision(human)
  const lexical = { vaultId, id: uuidv7() },
    schemaHash = payloadHash(`rag_lexical_fts(text,identifiers,fields)/${LEXICAL_SERIALIZATION}/${LEXICAL_NORMALIZATION}`)
  db.prepare(
    "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,?,'building',1)"
  ).run(lexical.id, schemaHash, LEXICAL_SERIALIZATION)
  const entries = human.units
      .filter((item) => item.unit.enabled)
      .map((item) =>
        store.writeLexicalEntry({
          id: { vaultId, id: uuidv7() },
          lexicalIndex: lexical,
          chunkRevision: { vaultId, id: item.chunkId },
          scope: human.scope
        })
      ),
    profile = readRecipeSelection(db, 'native-projection-v1').config.embeddingProfileId!,
    epoch = (db.prepare('SELECT id FROM embedding_compatibility_epochs WHERE profile_id=?').get(profile) as { id: string }).id,
    manifestInput = {
      id: { vaultId, id: uuidv7() },
      baseManifest: null,
      roots: [{ root: ref, revision: human.revision }],
      projectionEntries: [],
      lexicalEntries: entries,
      lexicalBinding: {
        lexicalIndexId: lexical.id,
        generation: 1,
        schemaHash,
        serializationVersion: LEXICAL_SERIALIZATION,
        memberHash: payloadHash(JSON.stringify(entries.map((item) => item.id).sort()))
      },
      vectorBinding: { state: 'vector_unavailable' as const, reasonCode: 'ENGINEERING_LEXICAL_BASELINE' },
      embeddingProfileId: profile,
      compatibilityEpoch: epoch,
      strategyHash: payloadHash('engineering lexical baseline'),
      purpose: 'health_correction' as const
    },
    manifest = store.createManifest(manifestInput)
  db.prepare("UPDATE lexical_index_catalog SET state='ready' WHERE id=?").run(lexical.id)
  // Arrange an historical precondition in this new disposable DB. Never create
  // a passing score/approval, and restore the exact guard before tested work.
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
  const unapproved = store.createManifest({ ...manifestInput, id: { vaultId, id: uuidv7() }, baseManifest: manifest.ref })
  expect(() => db.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(unapproved.ref.id)).toThrow('MANIFEST_GATE_REQUIRED')
  expect(store.getManifest(unapproved.ref).state).toBe('candidate_ready')
  return { store, machine, human, saved, patches, active: store.active()!, manifest: store.getManifest(manifest.ref) }
}

async function ordinaryReparse(
  beforeBuild?: (ctx: JobContext, bundle: RevisionBundle) => void,
  terminal: 'done' | 'failed' | 'canceled' = 'done'
) {
  const kind = 'fixture.ordinary-reparse.' + uuidv7()
  registerJobKind(kind, {
    title: () => 'controlled ordinary reparse',
    maxAttempts: 1,
    input: () => ({ kind: 'parser', root: ref, recipeSelector: 'native-projection-v1' }),
    run: async (_payload, ctx) => {
      const bundle = machineBundle(),
        profileId = ctx.inputGuard!.proof.embedding!.id,
        profile = JSON.parse(
          (db.prepare('SELECT profile FROM embedding_profiles WHERE id=?').get(profileId) as { profile: string }).profile
        )
      bundle.projections = bundle.units.map((item) => ({
        projection: {
          projectionId: uuidv7(),
          semanticUnitId: item.unit.unitId,
          revisionId: bundle.revision.id,
          orderedSourceSpans: item.unit.orderedSpans,
          contextRefs: [],
          profileId,
          serializationVersion: 'engineering-v1',
          actualInputHash: payloadHash(item.text),
          tokenMeasurement: { state: 'exact', tokens: 1, tokenizerId: profile.tokenizer.id, version: profile.tokenizer.version },
          coverageState: 'complete',
          indexState: 'pending'
        },
        actualInput: Buffer.from(item.text),
        representationContextHash: payloadHash('engineering context')
      }))
      expect(requiresIndexCandidate({ connection: db, vaultId }, bundle)).toBe(true)
      beforeBuild?.(ctx, bundle)
      return buildIndexCandidate(
        { connection: db, vaultId },
        ctx,
        bundle,
        bundle.projections.map(({ projection }) => ({
          projectionId: projection.projectionId,
          actualInputHash: projection.actualInputHash,
          vector: [1, ...Array(767).fill(0)]
        }))
      )
    }
  })
  const id = enqueue(kind, {})
  startJobs()
  await vi.waitFor(
    () => {
      const job = db.prepare('SELECT status,error FROM jobs WHERE id=?').get(id) as { status: string; error: string | null }
      expect(job.status, job.error ?? '').toBe(terminal)
      if (terminal === 'done') expect(job.error).toBeNull()
    },
    { timeout: 10000 }
  )
  if (terminal !== 'done') return { jobId: id, result: null, revisionId: '' }
  const result = JSON.parse(
      (db.prepare('SELECT result FROM jobs WHERE id=?').get(id) as { result: string }).result
    ) as IndexCandidateReceipt,
    manifest = new RepresentationStore({ connection: db, vaultId }).getManifest(result.manifest)
  return { jobId: id, result, revisionId: manifest.roots.find((item) => item.rootId === ref.entityId)!.revisionId }
}

function assertMachineInheritanceCannotActivate(prior: Awaited<ReturnType<typeof appliedBaseline>>, receipt: IndexCandidateReceipt) {
  // Even a uniquely mapped plan is correspondence, not human confirmation or
  // publication approval. The final storage boundary must reject it first.
  expect(() =>
    prior.store.activate(
      {
        publication: { vaultId, id: uuidv7() },
        manifest: receipt.manifest,
        expectedActive: prior.active,
        proof: {
          memberHash: receipt.memberHash,
          strategyHash: receipt.strategyHash,
          policyEpoch: receipt.policyEpoch,
          permissionHash: receipt.permissionHash,
          sourceEpochs: receipt.sourceEpochs
        },
        actor: userId(),
        reasonCode: 'CANDIDATE_PUBLISH',
        gateRun: null,
        preview: null,
        rollbackOf: null
      },
      {
        validate() {
          throw new Error('ACTIVATION_VALIDATOR_MUST_NOT_RUN')
        }
      }
    )
  ).toThrow('CORRECTION_REQUIRES_HUMAN_REVISION')
  expect(prior.store.active()).toEqual(prior.active)
}

beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-ordinary-rebase-'))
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
    JSON.stringify({
      dataDir: join(fixture.directory, 'vault'),
      vaults: [{ id: vaultId, name: 'Engineering', path: join(fixture.directory, 'vault') }]
    })
  )
  initializeVaultRegistry()
  db.prepare('INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,?,1,1,1,1)').run(
    ref.entityId,
    'Original native note'
  )
  db.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(
    ref.entityId,
    Buffer.from(jsonToYState({ type: 'doc', content: [] }))
  )
  writeNote(texts.map((text, index) => ({ text, id: blocks[index] })))
  const parser = uuidv7(),
    space = freezeEmbeddingSpace(
      db,
      localEmbeddingProfile({
        artifactHash: 'a'.repeat(64),
        runtimeHash: 'b'.repeat(64),
        configurationIdentity: 'engineering',
        maxInputTokens: { state: 'known', value: 8192 }
      } as LocalEmbeddingSession)
    )
  db.prepare(
    "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-input','native-v2','{}',?,1)"
  ).run(parser, payloadHash('engineering parser'))
  const recipe = registerRecipe(db, {
    algorithm: 'native-structure',
    version: 2,
    parserProfileId: parser,
    embeddingProfileId: space.profile.id
  })
  selectRecipe(db, 'native-projection-v1', recipe.id)
})
afterEach(async () => {
  await stopJobsAndWait()
  if (db?.open) db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it('prepares applied ordinary inheritance for the actual UI user while retaining the machine original and prior confirmations', async () => {
  let execution!: JobContext
  const prior = await appliedBaseline(),
    originalBytes = db.prepare('SELECT state FROM note_docs WHERE note_id=?').get(ref.entityId),
    originalConstraints = db.prepare('SELECT * FROM manual_unit_constraints ORDER BY id').all(),
    next = await ordinaryReparse((ctx) => {
      execution = ctx
    }),
    query = { ref, candidateRevisionId: next.revisionId },
    owner = new RepresentationOverrides(db, vaultId, userId()),
    plans = db.prepare('SELECT id,actor FROM override_rebase_plans WHERE new_revision_id=?').all(next.revisionId)
  expect(plans).toEqual([{ id: expect.any(String), actor: userId() }])
  assertMachineInheritanceCannotActivate(prior, next.result!)
  expect(userId()).not.toBe(originalAuthor)
  const ready = owner.assertReady(query)
  expect(ready.sourceConstraintIds).toEqual(prior.saved.constraintIds)
  expect(ready.validated.filter((item) => item.patch.type === 'relation_edit').map((item) => item.relationEdit)).toMatchObject([
    { action: 'add', relation: { type: 'requires_context', basis: 'human', validationState: 'confirmed' } },
    { action: 'add', relation: { type: 'refers_to', basis: 'human', validationState: 'confirmed' } },
    { action: 'remove', relation: { type: 'refers_to', basis: 'human', validationState: 'confirmed' } }
  ])
  const readable = await overrideConflicts({ ...query, rebaseId: ready.rebaseId })
  expect(readable.ok).toBe(true)
  if (!readable.ok) throw new Error(readable.error.code)
  expect(readable.data.items.every((item) => item.state === 'mapped' && item.sourceAuthor === originalAuthor)).toBe(true)
  expect(db.prepare('SELECT * FROM representation_drafts WHERE base_revision_id=?').all(next.revisionId)).toEqual([])
  const adopted = await prepareOverrideRebase(query)
  expect(adopted.ok).toBe(true)
  if (!adopted.ok) throw new Error(adopted.error.code)
  expect(adopted.data).toMatchObject({ validity: 'valid', rebase: { rebaseId: ready.rebaseId, state: 'ready' } })
  const reader = new RepresentationDrafts(db, vaultId, userId()),
    inherited = db.transaction(() => reader.readRebaseDraft(adopted.data.draftId, adopted.data.editSequence))(),
    materialized = await reader.materialize({ draftId: adopted.data.draftId, expectedEditSequence: adopted.data.editSequence }),
    machine = db.transaction(() => reader.readRebaseRevision(next.revisionId, ref))().revision
  expect(inherited.constraints.every((item) => item.provenance?.originalAuthor === originalAuthor)).toBe(true)
  expect(materialized.units.flatMap((unit) => unit.auxiliary ?? []).some((field) => field.value === '原作者保留的标签')).toBe(true)
  expect(materialized.units.flatMap((unit) => unit.relations).some((edge) => edge.type === 'requires_context')).toBe(true)
  expect(materialized.units.flatMap((unit) => unit.relations).some((edge) => edge.type === 'refers_to')).toBe(false)
  expect(machine.units.every((item) => !item.unit.manualConstraintRefs.length && item.unit.basis !== 'human')).toBe(true)
  expect(db.prepare('SELECT * FROM manual_unit_constraints WHERE author=? ORDER BY id').all(originalAuthor)).toEqual(originalConstraints)
  expect(db.prepare('SELECT state FROM note_docs WHERE note_id=?').get(ref.entityId)).toEqual(originalBytes)
  expect(prior.store.active()).toEqual(prior.active)
  expect(db.prepare('SELECT count(*) n FROM draft_change_confirmations').get()).toEqual({ n: 0 })
  const after = db.prepare('SELECT count(*) n FROM override_rebase_plans').get()
  expect(() => execution.commit!(() => owner.prepare(query))).toThrow('STALE_INPUT')
  expect(db.prepare('SELECT count(*) n FROM override_rebase_plans').get()).toEqual(after)
})

it.each(['from', 'to', 'missing-required-context'] as const)(
  'exposes a real ordinary %s ambiguity as a conflicted applied relation without changing the serving index',
  async (endpoint) => {
    const prior = await appliedBaseline(),
      index = endpoint === 'from' ? 0 : 1,
      changed = texts.flatMap((text, at) =>
        at !== index
          ? [{ text, id: blocks[at] }]
          : endpoint === 'missing-required-context'
            ? []
            : [
                { text, id: uuidv7() },
                { text, id: uuidv7() }
              ]
      )
    writeNote(changed)
    const next = await ordinaryReparse(),
      query = { ref, candidateRevisionId: next.revisionId },
      owner = new RepresentationOverrides(db, vaultId, userId())
    expect(
      db.prepare('SELECT count(*) n FROM override_rebase_plans WHERE new_revision_id=? AND actor=?').get(next.revisionId, userId())
    ).toEqual({ n: 1 })
    expect(() => owner.assertReady(query)).toThrow('DRAFT_CONFLICT')
    assertMachineInheritanceCannotActivate(prior, next.result!)
    const plan = db.prepare('SELECT id FROM override_rebase_plans WHERE new_revision_id=? AND actor=?').get(next.revisionId, userId()) as {
      id: string
    }
    const conflicts = await overrideConflicts({ ...query, rebaseId: plan.id })
    expect(conflicts.ok).toBe(true)
    if (!conflicts.ok) throw new Error(conflicts.error.code)
    expect(
      conflicts.data.items.find(
        (item) => item.originalPatch?.type === 'relation_edit' && item.originalPatch.edit.relationType === 'requires_context'
      )?.state
    ).toMatch(/conflicted|orphaned/)
    const adopted = await prepareOverrideRebase(query)
    if (!adopted.ok) throw new Error(adopted.error.code)
    expect(adopted.data).toMatchObject({ validity: 'conflicted', rebase: { state: 'conflicted' } })
    await expect(
      new RepresentationDrafts(db, vaultId, userId()).materialize({
        draftId: adopted.data.draftId,
        expectedEditSequence: adopted.data.editSequence
      })
    ).rejects.toThrow('DRAFT_CONFLICT')
    expect(prior.store.active()).toEqual(prior.active)
    expect(prior.store.getManifest(prior.manifest.ref)).toEqual(prior.manifest)
  }
)

function persistedBuildState() {
  return {
    active: db.prepare('SELECT * FROM active_index').all(),
    revisions: db.prepare('SELECT * FROM representation_revisions ORDER BY id').all(),
    vectorCatalogs: db.prepare('SELECT * FROM vector_index_catalog ORDER BY id').all(),
    lexicalCatalogs: db.prepare('SELECT * FROM lexical_index_catalog ORDER BY id').all(),
    plans: db.prepare('SELECT * FROM override_rebase_plans ORDER BY id').all(),
    edits: db.prepare('SELECT * FROM override_rebase_edits ORDER BY id').all(),
    decisions: db.prepare('SELECT * FROM override_rebase_decisions ORDER BY id').all(),
    drafts: db.prepare('SELECT * FROM representation_drafts ORDER BY id').all(),
    constraints: db.prepare('SELECT * FROM manual_unit_constraints ORDER BY id').all(),
    confirmations: db.prepare('SELECT * FROM draft_change_confirmations ORDER BY preview_id').all(),
    publications: db.prepare('SELECT * FROM index_publications ORDER BY id').all()
  }
}

it('rolls back the entire ordinary candidate when saving its actual rebase snapshot fails', async () => {
  await appliedBaseline()
  const before = persistedBuildState()
  db.exec(`CREATE TRIGGER controlled_rebase_storage_failure BEFORE INSERT ON override_rebase_edits
    BEGIN SELECT RAISE(ABORT,'CONTROLLED_REBASE_STORAGE_FAILURE'); END`)
  const failed = await ordinaryReparse(undefined, 'failed')
  expect(db.prepare('SELECT error FROM jobs WHERE id=?').get(failed.jobId)).toEqual({ error: 'CONTROLLED_REBASE_STORAGE_FAILURE' })
  expect(persistedBuildState()).toEqual(before)
})

it.each(['cancel', 'revoke', 'cross-root'] as const)(
  'rejects ordinary %s before a candidate or inherited plan can commit',
  async (failure) => {
    await appliedBaseline()
    const before = persistedBuildState(),
      failed = await ordinaryReparse(
        (ctx, bundle) => {
          if (failure === 'cancel') cancelJob(ctx.jobId!)
          else if (failure === 'revoke') db.prepare('UPDATE notes SET ai_excluded=1 WHERE id=?').run(ref.entityId)
          else bundle.sourceIR.rootRef = { ...ref, entityId: 'another-root' }
        },
        failure === 'cancel' ? 'canceled' : 'failed'
      )
    expect(persistedBuildState()).toEqual(before)
    expect(db.prepare('SELECT result FROM jobs WHERE id=?').get(failed.jobId)).toEqual({ result: null })
  }
)
