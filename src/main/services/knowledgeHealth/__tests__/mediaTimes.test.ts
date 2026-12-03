import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { storedAssetPath } from '../../assetPaths'
import { createMediaArtifact, buildMediaUnits } from '../../parsers/mediaUnits'
import { RepresentationStore, type RevisionBundle } from '../../ai/representationStore'
import { RepresentationDrafts } from '../drafts'
import { RepresentationOverrides } from '../overrides'
import { replaySavedPatch } from '../overridePatches'
import { overrideRemapAnchors, remapOverridePatch } from '../overrideRemap'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import { SourceIRSchema, type SourceIR } from '@shared/ragCore'
import type { HealthPatch } from '@shared/knowledgeHealth'
import * as embedding from '../../ai/localEmbedding'
import { freezeEmbeddingSpace, localEmbeddingProfile } from '../../ai/embeddingProfile'
import { registerRecipe, selectRecipe } from '../processingRecipe'
import { registerDraftCorrectionJob } from '../draftCorrectionJob'
import { startJobs, stopJobsAndWait } from '../../jobs'

const env = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null
}))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  getDb: () => env.orm,
  assetsDir: () => join(env.directory, 'vault', 'assets')
}))
vi.mock('electron', () => ({
  app: { getPath: () => env.directory, getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false, on() {}, once() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
// Resource availability is controlled only for the queue-boundary fixture.
// This does not execute/attest an installed ASR model or any new transcription.
vi.mock('../../asr', () => ({
  captureInstalledAsr: async () => ({ proof: { hash: 'c'.repeat(64), runtimeHash: 'd'.repeat(64) }, assertCurrentSync() {} })
}))
const vaultId = 'media-time-vault',
  author = 'time-reviewer',
  ref = { vaultId, entityType: 'source' as const, entityId: 'media' },
  bytes = Buffer.from('retained original media bytes'),
  snapshotHash = payloadHash(bytes),
  text = 'Original transcript 😀',
  range = { startMs: 1100, endMs: 2600 }
let db: Database.Database, original: RevisionBundle, sourcePath: string
const owner = () => new RepresentationDrafts(db, vaultId, author)
function parsed(startMs = 1000, endMs = 2500, source = bytes, modelSpeaker = false, modelScene = false) {
  const revisionId = uuidv7(),
    artifact = createMediaArtifact(source, {
      origin: 'asr',
      engine: { name: 'retained-asr', version: '1' },
      capabilities: { audio: 'available', transcript: 'available', frames: 'unavailable' },
      cues: [
        {
          key: 'retained-cue',
          text,
          startMs,
          endMs,
          timePrecision: 'segment',
          ...(modelSpeaker ? { speaker: { ref: 'opaque-speaker', basis: 'model' } } : {}),
          ...(modelScene ? { scene: { ref: 'uncertain-scene-description', basis: 'model' } } : {})
        }
      ]
    }),
    built = buildMediaUnits(artifact, {
      rootRef: ref,
      snapshotHash: payloadHash(source),
      parserProfileId: original?.sourceIR.parserProfileId ?? uuidv7(),
      revisionId
    })
  return { revisionId, artifact, built }
}
const node = (ir = original.sourceIR) => ir.nodes.find((value) => value.text === text)!
function retain(plan: Awaited<ReturnType<RepresentationDrafts['materialize']>>) {
  const layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId),
    bundle: RevisionBundle = {
      ...original,
      revision: { vaultId, id: plan.revisionId },
      parentRevision: original.revision,
      sourceIR: plan.sourceIR,
      origin: 'human',
      author,
      reasonCode: 'HUMAN_CORRECTION',
      units: plan.units.map((unit) => {
        const content = layout.content(layout.bodies.get(unit.unitId)!)
        return {
          unit,
          text: content,
          contentHash: payloadHash(content),
          chunkId: uuidv7(),
          stableOwner: { type: 'semantic_unit', id: unit.unitId }
        }
      })
    }
  new RepresentationStore({ connection: db, vaultId }).writeRevision(bundle)
  return bundle
}
function retainReparse(
  startMs = 1000,
  endMs = 2500,
  recipeId = original.recipeId,
  modelSpeaker = false,
  extraUnverified = false,
  modelScene = false
) {
  const result = parsed(startMs, endMs, bytes, modelSpeaker, modelScene),
    bundle: RevisionBundle = {
      ...original,
      revision: { vaultId, id: result.revisionId },
      parentRevision: original.revision,
      sourceIR: result.built.sourceIR,
      artifactBytes: result.artifact.bytes,
      recipeId,
      units: []
    },
    map = createSourceTextMap(bundle.sourceIR)
  if (extraUnverified)
    bundle.sourceIR.issues.push({ code: 'EXTRA_CUE_UNVERIFIED', spans: [node(bundle.sourceIR).nativeRefs[0]], severity: 'warning' })
  bundle.units = result.built.semanticUnits.map((unit) => {
    const content = unit.orderedSpans
      .map((span) => (bundle.sourceIR.nodes.find((entry) => entry.id === span.unitId)?.text ? map.resolve(span).text : ''))
      .join('')
    return {
      unit,
      text: content,
      contentHash: payloadHash(content),
      chunkId: uuidv7(),
      stableOwner: { type: 'semantic_unit', id: unit.unitId }
    }
  })
  new RepresentationStore({ connection: db, vaultId }).writeRevision(bundle)
  return bundle
}
function patch(ir = original.sourceIR): HealthPatch {
  const value = node(ir),
    mediaRef = value.nativeRefs.find((span) => span.location.kind === 'media')!,
    anchor = { ...mediaRef, textRange: createSourceTextMap(ir).slice(value.id, 0, [...text].length).span.textRange }
  return {
    type: 'media_time',
    operationId: uuidv7(),
    baseRevisionId: mediaRef.revisionId,
    anchor,
    beforeHash: payloadHash(text),
    unitRef: anchor,
    mediaRef,
    beforeRange: value.mediaTimeOverride?.range ?? null,
    range,
    reason: 'HUMAN_MEDIA_TIME_CORRECTION'
  } as unknown as HealthPatch
}
const save = (patches = [patch()]) => ({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches })
beforeEach(() => {
  env.directory = mkdtempSync(join(tmpdir(), 'jiwei-media-time-'))
  const data = join(env.directory, 'vault')
  mkdirSync(data)
  db = openKnowledgeConnection(join(data, 'jiwei.db'))
  env.connection = db
  env.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(join(env.directory, 'jiwei-config.json'), JSON.stringify({ dataDir: data, vaults: [{ id: vaultId, path: data }] }))
  sourcePath = storedAssetPath(join(data, 'assets'), snapshotHash, 'wav')
  mkdirSync(join(sourcePath, '..'), { recursive: true })
  writeFileSync(sourcePath, bytes)
  db.prepare('INSERT INTO assets(id,ext,size,created_at) VALUES(?,?,?,1)').run(snapshotHash, 'wav', bytes.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,asset_id,accessed_at,created_at,updated_at) VALUES('media','Retained media','audio','library',?,1,1,1)"
  ).run(snapshotHash)
  const { revisionId, artifact, built } = parsed(),
    map = createSourceTextMap(built.sourceIR)
  db.prepare(
    "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-input','native-v3','{}',?,1)"
  ).run(built.sourceIR.parserProfileId, payloadHash('native-v3'))
  original = {
    revision: { vaultId, id: revisionId },
    parentRevision: null,
    sourceIR: built.sourceIR,
    artifactBytes: artifact.bytes,
    scope: { rootType: 'source', rootId: 'media', lifecycle: JSON.stringify(['source', 'media', null]) },
    origin: 'machine',
    author: 'machine',
    reasonCode: 'SOURCE_INGEST',
    recipeId: uuidv7(),
    sourceEpoch: (
      db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='media'").get() as { epoch: number }
    ).epoch,
    projections: [],
    nativeMappings: [],
    units: built.semanticUnits.map((unit) => {
      const content = unit.orderedSpans
        .map((span) => (built.sourceIR.nodes.find((entry) => entry.id === span.unitId)?.text ? map.resolve(span).text : ''))
        .join('')
      return {
        unit,
        text: content,
        contentHash: payloadHash(content),
        chunkId: uuidv7(),
        stableOwner: { type: 'semantic_unit', id: unit.unitId }
      }
    })
  }
  new RepresentationStore({ connection: db, vaultId }).writeRevision(original)
})
afterEach(async () => {
  await stopJobsAndWait()
  vi.restoreAllMocks()
  if (db?.open) db.close()
  env.connection = null
  env.orm = null
  original = undefined as unknown as RevisionBundle
  rmSync(env.directory, { recursive: true, force: true })
})

it('saves and reopens typed time intent, previews real before/after values and materializes a separate durable human overlay', async () => {
  let drafts = owner()
  const submitted = patch(),
    machine = structuredClone(original),
    saved = drafts.save(save([submitted]))
  expect(saved.validity).toBe('valid')
  db.close()
  db = openKnowledgeConnection(join(env.directory, 'vault', 'jiwei.db'))
  env.connection = db
  env.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  drafts = owner()
  expect(drafts.load({ ref, baseRevisionId: original.revision.id, draftId: saved.draftId })?.patches).toEqual([submitted])
  const preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(preview.mediaTimeChanges).toEqual([
    expect.objectContaining({
      nodeId: node().id,
      before: null,
      after: expect.objectContaining({ origin: 'human', range, nativeRange: { startMs: 1000, endMs: 2500 }, sourceHash: snapshotHash }),
      durationMs: { state: 'unknown', value: null, reasonCode: 'MEDIA_DURATION_NOT_PROVEN' }
    })
  ])
  expect(preview.impact.sourceRefs).toEqual([ref])
  expect(preview.projectionChanges.state).toBe('unavailable')
  const plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence }),
    corrected = node(plan.sourceIR)
  expect(corrected.mediaTimeOverride).toMatchObject({
    origin: 'human',
    range,
    nativeRange: { startMs: 1000, endMs: 2500 },
    segmentId: 'retained-cue',
    sourceHash: snapshotHash,
    authorRef: author,
    revisionId: plan.revisionId,
    constraintRef: saved.constraintIds[0]
  })
  expect(corrected.nativeRefs[0].location).toMatchObject({ kind: 'media', startMs: 1000, endMs: 2500 })
  expect(original.sourceIR).toEqual(machine.sourceIR)
  expect(readFileSync(sourcePath)).toEqual(bytes)
  const candidate = retain(plan),
    loaded = db.transaction(() => drafts.readRebaseRevision(candidate.revision.id))()
  expect(node(loaded.revision.sourceIR!).mediaTimeOverride).toEqual(corrected.mediaTimeOverride)
  expect(new RepresentationStore({ connection: db, vaultId }).active()).toBeNull()
})

it('rejects stale native frames, swapped nodes, invalid ranges and duplicate time intent through the actual draft owner', () => {
  const valid = patch() as unknown as Record<string, unknown>,
    mediaRef = valid.mediaRef as { location: object }
  for (const invalid of [
    { ...valid, beforeRange: range },
    { ...valid, beforeHash: 'b'.repeat(64) },
    { ...valid, range: { startMs: 2, endMs: 1 } },
    { ...valid, mediaRef: { ...mediaRef, location: { ...mediaRef.location, endMs: 2600 } } },
    { ...valid, mediaRef: { ...mediaRef, unitId: original.sourceIR.nodes[0].id } }
  ])
    expect(() => owner().save(save([invalid as unknown as HealthPatch]))).toThrow()
  expect(() =>
    owner().save(save([valid as unknown as HealthPatch, { ...valid, operationId: uuidv7() } as unknown as HealthPatch]))
  ).toThrow('DRAFT_CONFLICT')
  expect(db.prepare('SELECT count(*) n FROM representation_drafts').get()).toEqual({ n: 0 })
})

it('clears only the current human time overlay and keeps original human history and undo/redo intact', async () => {
  const drafts = owner(),
    saved = drafts.save(save()),
    first = retain(await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })),
    previous = node(first.sourceIR).mediaTimeOverride!
  original = first
  const clearing = { ...patch(), range: null } as HealthPatch,
    next = drafts.save(save([clearing])),
    undone = drafts.edit({ draftId: next.draftId, expectedEditSequence: next.editSequence, action: 'undo' }),
    redone = drafts.edit({ draftId: next.draftId, expectedEditSequence: undone.editSequence, action: 'redo' }),
    plan = await drafts.materialize({ draftId: next.draftId, expectedEditSequence: redone.editSequence })
  expect(node(plan.sourceIR).mediaTimeOverride).toBeUndefined()
  expect(node(first.sourceIR).mediaTimeOverride).toEqual(previous)
  expect(plan.units.flatMap((unit) => unit.manualConstraintRefs)).not.toContain(previous.constraintRef)
})

it('replays only inside the same original and unchanged native time frame, including corrected-to-machine reparse inheritance', async () => {
  const drafts = owner(),
    saved = drafts.save(save()),
    source = db.transaction(() => drafts.readRebaseDraft(saved.draftId, saved.editSequence))(),
    target = parsed()
  const replay = replaySavedPatch(original.sourceIR, target.built.sourceIR, source.constraints)
  expect(replay).toMatchObject({ state: 'mapped', patch: { type: 'media_time', beforeRange: null, range } })
  expect(replaySavedPatch(original.sourceIR, parsed(1000, 2900).built.sourceIR, source.constraints)).toMatchObject({
    state: 'conflicted',
    reasonCode: 'MEDIA_TIME_NATIVE_FRAME_CHANGED'
  })
  expect(
    replaySavedPatch(original.sourceIR, parsed(1000, 2500, Buffer.from('different original')).built.sourceIR, source.constraints)
  ).toMatchObject({ state: 'conflicted', reasonCode: 'MEDIA_TIME_SOURCE_CHANGED' })
  const first = retain(await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence }))
  original = first
  const update = drafts.save(save([{ ...patch(), range: { startMs: 1150, endMs: 2650 } } as HealthPatch])),
    adoptedSource = db.transaction(() => drafts.readRebaseDraft(update.draftId, update.editSequence))(),
    after = replaySavedPatch(original.sourceIR, parsed().built.sourceIR, adoptedSource.constraints)
  expect(after).toMatchObject({ state: 'mapped', patch: { type: 'media_time', beforeRange: null, range: { startMs: 1150, endMs: 2650 } } })
})

it('requires an explicit durable human remap before applying a correction to a changed native clock frame', async () => {
  const drafts = owner(),
    saved = drafts.save(save()),
    target = retainReparse(1000, 2900)
  const overrides = new RepresentationOverrides(db, vaultId, author),
    rebased = overrides.prepareAndAdopt({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: saved.draftId, expectedEditSequence: saved.editSequence }
    })
  expect(rebased).toMatchObject({ baseRevisionId: target.revision.id, validity: 'conflicted' })
  const source = db.transaction(() => drafts.readRebaseDraft(saved.draftId, saved.editSequence))(),
    slots = overrideRemapAnchors(source.constraints),
    targetNode = node(target.sourceIR),
    nativeRef = targetNode.nativeRefs.find((span) => span.location.kind === 'media')!,
    targets = slots.map((span) => ({
      ...nativeRef,
      ...(span.textRange
        ? { textRange: createSourceTextMap(target.sourceIR).slice(targetNode.id, 0, [...text].length).span.textRange }
        : {})
    })),
    resolved = overrides.resolveAndAdopt({
      ref,
      candidateRevisionId: target.revision.id,
      rebaseId: rebased.rebase!.rebaseId,
      expectedVersion: rebased.rebase!.currentVersion,
      constraintId: saved.constraintIds[0],
      decision: 'remap',
      verifiedTargetAnchors: targets,
      reason: 'EXPLICIT_HUMAN_REVIEW_OF_REPARSED_CUE'
    })
  expect(resolved.draft.validity).toBe('valid')
  const plan = await drafts.materialize({ draftId: resolved.draft.draftId, expectedEditSequence: resolved.draft.editSequence })
  expect(node(plan.sourceIR).mediaTimeOverride).toMatchObject({ range, nativeRange: { startMs: 1000, endMs: 2900 } })
  const changed = parsed(1000, 2500, Buffer.from('different original')),
    replacement = { ref, revision: { sourceIR: changed.built.sourceIR, revision: { id: changed.revisionId } } } as Parameters<
      typeof remapOverridePatch
    >[2]
  expect(() => remapOverridePatch(source.constraints, targets, replacement)).toThrow('MEDIA_TIME_SOURCE_CHANGED')
})

it('adopts actual same-original reparse constraints into a new draft and keeps their original human author on materialization', async () => {
  const drafts = owner(),
    saved = drafts.save(save()),
    target = retainReparse(),
    overrides = new RepresentationOverrides(db, vaultId, author),
    adopted = overrides.prepareAndAdopt({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: saved.draftId, expectedEditSequence: saved.editSequence }
    })
  expect(adopted).toMatchObject({ baseRevisionId: target.revision.id, validity: 'valid' })
  const plan = await drafts.materialize({ draftId: adopted.draftId, expectedEditSequence: adopted.editSequence }),
    corrected = node(plan.sourceIR)
  expect(corrected.mediaTimeOverride).toMatchObject({
    range,
    sourceHash: snapshotHash,
    authorRef: author,
    revisionId: plan.revisionId,
    constraintRef: adopted.constraintIds[0]
  })
  expect(corrected.nativeRefs[0].location).toMatchObject({ startMs: 1000, endMs: 2500 })
  expect(readFileSync(sourcePath)).toEqual(bytes)
})

it('admits a typed structural request without promoting a model speaker and still denies revoked sources', async () => {
  const model = parsed(1000, 2500, bytes, true)
  expect(
    healthInputs.saveDraft.safeParse({
      ref,
      baseRevisionId: model.revisionId,
      expectedEditSequence: 0,
      patches: [patch(model.built.sourceIR)]
    }).success
  ).toBe(true)
  expect(node(model.built.sourceIR).nativeRefs[0].location.validationStatus).toBe('unverified')
  const drafts = owner(),
    saved = drafts.save(save())
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='media'").run()
  await expect(drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })).rejects.toThrow('RESTRICTED')
  expect(() => drafts.load({ ref, baseRevisionId: original.revision.id, draftId: saved.draftId })).toThrow('RESTRICTED')
})

it('rejects a human time overlay relabeled to a different revision, original hash or native range at the IR boundary', async () => {
  const drafts = owner(),
    saved = drafts.save(save()),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  for (const mutation of [{ sourceHash: 'b'.repeat(64) }, { revisionId: uuidv7() }, { nativeRange: { startMs: 0, endMs: 500 } }]) {
    const ir: SourceIR = structuredClone(plan.sourceIR)
    Object.assign(node(ir).mediaTimeOverride!, mutation)
    expect(SourceIRSchema.safeParse(ir).success).toBe(false)
  }
})

it('runs confirmed time intent through the actual correction queue into a separate candidate with a controlled engineering encoder', async () => {
  const session: embedding.LocalEmbeddingSession = {
    artifactHash: 'a'.repeat(64),
    runtimeHash: 'b'.repeat(64),
    configurationIdentity: 'engineering-media-time-queue-boundary',
    maxInputTokens: { state: 'known', value: 8192 },
    assertCurrent() {},
    async count() {
      return { state: 'known', value: 10, unit: 'tokens' }
    },
    async embed(inputs) {
      return inputs.map(() => [1, ...Array<number>(767).fill(0)])
    }
  }
  vi.spyOn(embedding, 'isInstalled').mockResolvedValue(true)
  vi.spyOn(embedding, 'withInstalledEmbeddingSession').mockImplementation(async (operation, resource) => {
    const check = () => {
      resource.signal?.throwIfAborted()
      resource.assertCurrent()
    }
    check()
    const result = await operation({ ...session, assertCurrent: check })
    check()
    return result
  })
  const space = freezeEmbeddingSpace(db, localEmbeddingProfile(session)),
    recipe = registerRecipe(db, {
      algorithm: 'native-structure',
      version: 1,
      parserProfileId: original.sourceIR.parserProfileId,
      embeddingProfileId: space.profile.id
    })
  selectRecipe(db, 'media-projection-v1', recipe.id)
  original = retainReparse(1000, 2500, recipe.id)
  const drafts = owner(),
    saved = drafts.save(save()),
    preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(preview.projectionChanges.state).toBe('ready')
  registerDraftCorrectionJob()
  const receipt = await drafts.confirmChange({ previewToken: preview.previewToken, idempotencyKey: 'engineering-media-time-confirmation' })
  expect(receipt.state).toBe('building')
  startJobs()
  await vi.waitFor(
    () => expect(db.prepare('SELECT status,error FROM jobs WHERE id=?').get(receipt.job.jobId)).toEqual({ status: 'done', error: null }),
    { timeout: 10000, interval: 20 }
  )
  const store = new RepresentationStore({ connection: db, vaultId }),
    candidate = store.getManifest({ vaultId, id: receipt.candidateManifestId })
  expect(candidate).toMatchObject({ state: 'candidate_ready', purpose: 'health_correction' })
  const revision = db.transaction(() => drafts.readRebaseRevision(candidate.roots[0].revisionId))()
  expect(node(revision.revision.sourceIR!).mediaTimeOverride).toMatchObject({
    range,
    nativeRange: { startMs: 1000, endMs: 2500 },
    sourceHash: snapshotHash,
    authorRef: author
  })
  expect(store.active()).toBeNull()
  expect(readFileSync(sourcePath)).toEqual(bytes)
}, 15000)

it('authorizes only the two human annotation operations from the real retained unique cue and rejects missing or copied capabilities', async () => {
  original = retainReparse(1000, 2500, original.recipeId, true)
  const drafts = owner(),
    base = db.transaction(() => drafts.readRebaseRevision(original.revision.id))(),
    submitted = patch(),
    { captureHumanMediaCueAuthority, authorizeHumanMediaCue } = await import('../humanMediaCue'),
    authority = captureHumanMediaCueAuthority({ connection: db, vaultId }, author, base, [submitted])
  expect(() => authorizeHumanMediaCue(undefined, base.revision.sourceIR!, submitted, submitted.anchor)).toThrow(
    'HUMAN_MEDIA_CUE_AUTHORITY_REQUIRED'
  )
  expect(() => authorizeHumanMediaCue({ ...authority } as typeof authority, base.revision.sourceIR!, submitted, submitted.anchor)).toThrow(
    'HUMAN_MEDIA_CUE_AUTHORITY_REQUIRED'
  )
  expect(authorizeHumanMediaCue(authority, base.revision.sourceIR!, submitted, submitted.anchor).cueHash).toMatch(/^[a-f0-9]{64}$/)
  expect(() => authorizeHumanMediaCue(authority, structuredClone(base.revision.sourceIR!), submitted, submitted.anchor)).toThrow(
    'HUMAN_MEDIA_CUE_AUTHORITY_REQUIRED'
  )
  expect(() =>
    authorizeHumanMediaCue(authority, base.revision.sourceIR!, { ...submitted, operationId: uuidv7() }, submitted.anchor)
  ).toThrow('HUMAN_MEDIA_CUE_AUTHORITY_REQUIRED')
  expect(() => JSON.stringify(authority)).toThrow('HUMAN_MEDIA_CUE_NOT_SERIALIZABLE')
  expect(drafts.save(save([submitted])).validity).toBe('valid')
  const generic = {
    type: 'text_correct',
    operationId: uuidv7(),
    baseRevisionId: submitted.baseRevisionId,
    anchor: submitted.anchor,
    targetSpan: submitted.anchor,
    beforeHash: submitted.beforeHash,
    replacementText: 'Human text',
    reason: 'HUMAN_TEXT'
  } as HealthPatch
  expect(() => authorizeHumanMediaCue(authority, base.revision.sourceIR!, generic, generic.anchor)).toThrow(
    'HUMAN_MEDIA_CUE_AUTHORITY_REQUIRED'
  )
  expect(() => drafts.save(save([generic]))).toThrow()
  expect(node().nativeRefs[0].location.validationStatus).toBe('unverified')
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='media'").run()
  expect(() => authorizeHumanMediaCue(authority, base.revision.sourceIR!, submitted, submitted.anchor)).toThrow('RESTRICTED')
})

it('does not treat model-speaker uncertainty as permission for a second unverified native condition', async () => {
  original = retainReparse(1000, 2500, original.recipeId, true, true)
  const drafts = owner(),
    base = db.transaction(() => drafts.readRebaseRevision(original.revision.id))(),
    submitted = patch(),
    { captureHumanMediaCueAuthority, authorizeHumanMediaCue } = await import('../humanMediaCue'),
    authority = captureHumanMediaCueAuthority({ connection: db, vaultId }, author, base, [submitted])
  expect(() => authorizeHumanMediaCue(authority, base.revision.sourceIR!, submitted, submitted.anchor)).toThrow(
    'HUMAN_MEDIA_CUE_UNVERIFIED'
  )
  expect(() => drafts.save(save([submitted]))).toThrow()
})

it('does not turn uncertainty in a separate model scene label into uncertainty in an already verified native clock', async () => {
  original = retainReparse(1000, 2500, original.recipeId, false, false, true)
  expect(node().nativeRefs[0].location.validationStatus).toBe('verified')
  const drafts = owner(),
    saved = drafts.save(save()),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(node(plan.sourceIR).mediaTimeOverride?.range).toEqual(range)
  expect(plan.sourceIR.issues.some((issue) => issue.code === 'MODEL_SCENE_UNVERIFIED')).toBe(true)
})

it('invalidates an issued cue authority after actual retained parser bytes are erased instead of authorizing its cached observation', async () => {
  const drafts = owner(),
    base = db.transaction(() => drafts.readRebaseRevision(original.revision.id))(),
    submitted = patch(),
    { captureHumanMediaCueAuthority, authorizeHumanMediaCue } = await import('../humanMediaCue'),
    authority = captureHumanMediaCueAuthority({ connection: db, vaultId }, author, base, [submitted])
  expect(authorizeHumanMediaCue(authority, base.revision.sourceIR!, submitted, submitted.anchor).cueHash).toMatch(/^[a-f0-9]{64}$/)
  const row = db.prepare('SELECT body_payload_id FROM parser_artifacts WHERE revision_id=?').get(original.revision.id) as {
    body_payload_id: string
  }
  db.prepare('DELETE FROM derived_payloads WHERE id=?').run(row.body_payload_id)
  expect(() => authorizeHumanMediaCue(authority, base.revision.sourceIR!, submitted, submitted.anchor)).toThrow(
    'HUMAN_MEDIA_CUE_UNAVAILABLE'
  )
  expect(() => captureHumanMediaCueAuthority({ connection: db, vaultId }, author, base, [submitted])).toThrow('HUMAN_MEDIA_CUE_UNAVAILABLE')
  expect(readFileSync(sourcePath)).toEqual(bytes)
})
