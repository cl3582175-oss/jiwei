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
import { profileDb, closeProfileDb } from '../../../db/profile'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { createMediaArtifact, buildMediaUnits } from '../../parsers/mediaUnits'
import { RepresentationStore, type RevisionBundle } from '../../ai/representationStore'
import { storedAssetPath } from '../../assetPaths'
import { personReferenceChoice } from '../../peopleReferences'
import { removePerson } from '../../people'
import * as embedding from '../../ai/localEmbedding'
import { freezeEmbeddingSpace, localEmbeddingProfile } from '../../ai/embeddingProfile'
import { registerRecipe, selectRecipe } from '../processingRecipe'
import { registerDraftCorrectionJob } from '../draftCorrectionJob'
import { startJobs, stopJobsAndWait } from '../../jobs'
import { RepresentationDrafts } from '../drafts'
import { RepresentationOverrides } from '../overrides'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceIR } from '@shared/ragCore'
import type { SpeakerReferenceValue } from '@shared/personReference'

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
vi.mock('../../ai/indexer', () => ({ requestIndex() {} }))
// Only the installed-resource/encoder boundary is controlled in queue tests.
// Personal migrations, source policy, draft, profile leases and candidate writes are real.
vi.mock('../../asr', () => ({
  captureInstalledAsr: async () => ({ proof: { hash: 'c'.repeat(64), runtimeHash: 'd'.repeat(64) }, assertCurrentSync() {} })
}))
const vaultId = 'speaker-reference-vault',
  author = 'human-speaker-reviewer',
  ref = { vaultId, entityType: 'source' as const, entityId: 'media' },
  bytes = Buffer.from('original media engineering bytes'),
  sourceHash = payloadHash(bytes),
  text = 'Retained transcript text.'
let db: Database.Database, original: RevisionBundle, sourcePath: string
const owner = () => new RepresentationDrafts(db, vaultId, author)
const node = (ir: SourceIR = original.sourceIR) => ir.nodes.find((node) => node.text === text)!
function parsed(modelSpeaker = false, key = 'asr:0', endMs = 2000, duplicate = false) {
  const revisionId = uuidv7(),
    parserProfileId = original?.sourceIR.parserProfileId ?? uuidv7(),
    cue = {
      key,
      text,
      startMs: 1000,
      endMs,
      timePrecision: 'segment',
      ...(modelSpeaker ? { speaker: { ref: 'model-speaker-guess', basis: 'model' } } : {})
    },
    artifact = createMediaArtifact(bytes, {
      origin: 'asr',
      engine: { name: 'retained-asr-fixture', version: '1' },
      capabilities: { audio: 'available', transcript: 'available', frames: 'unavailable' },
      cues: [cue, ...(duplicate ? [{ ...cue, key: key + '-duplicate' }] : [])]
    }),
    built = buildMediaUnits(artifact, { rootRef: ref, snapshotHash: sourceHash, parserProfileId, revisionId })
  return { revisionId, artifact, built }
}
function persistParsed(
  result: ReturnType<typeof parsed>,
  parent: RevisionBundle | null = original ?? null,
  recipeId = original?.recipeId ?? uuidv7()
) {
  const layout = createLogicalContentLayout(result.built.sourceIR, result.built.semanticUnits, result.revisionId),
    bundle: RevisionBundle = {
      revision: { vaultId, id: result.revisionId },
      parentRevision: parent?.revision ?? null,
      sourceIR: result.built.sourceIR,
      artifactBytes: result.artifact.bytes,
      scope: { rootType: 'source', rootId: 'media', lifecycle: JSON.stringify(['source', 'media', null]) },
      origin: 'machine',
      author: 'machine',
      reasonCode: 'SOURCE_INGEST',
      recipeId,
      sourceEpoch: (
        db.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='media'").get() as { epoch: number }
      ).epoch,
      projections: [],
      nativeMappings: [],
      units: result.built.semanticUnits.map((unit) => {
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
function persistHuman(plan: Awaited<ReturnType<RepresentationDrafts['materialize']>>) {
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
function patch(
  value: SpeakerReferenceValue | null = { kind: 'person', personRef: personReferenceChoice('person')!.personRef }
): HealthPatch {
  const selected = node(),
    mediaRef = selected.nativeRefs.find((ref) => ref.location.kind === 'media')!,
    anchor = { ...mediaRef, textRange: createSourceTextMap(original.sourceIR).slice(selected.id, 0, [...text].length).span.textRange }
  return {
    type: 'speaker_reference',
    operationId: uuidv7(),
    baseRevisionId: original.revision.id,
    anchor,
    beforeHash: payloadHash(text),
    unitRef: anchor,
    mediaRef,
    beforeReference: selected.speakerReferenceOverride?.reference ?? null,
    reference: value,
    reason: 'EXPLICIT_HUMAN_SPEAKER_REFERENCE'
  } as HealthPatch
}
const save = (patches = [patch()]) => ({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches })
beforeEach(() => {
  closeProfileDb()
  env.directory = mkdtempSync(join(tmpdir(), 'jiwei-speaker-reference-'))
  mkdirSync(join(env.directory, 'vault'))
  db = openKnowledgeConnection(join(env.directory, 'vault', 'jiwei.db'))
  env.connection = db
  env.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(env.orm, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(env.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(env.directory, 'vault'), vaults: [{ id: vaultId, path: join(env.directory, 'vault') }] })
  )
  sourcePath = storedAssetPath(join(env.directory, 'vault', 'assets'), sourceHash, 'wav')
  mkdirSync(join(sourcePath, '..'), { recursive: true })
  writeFileSync(sourcePath, bytes)
  db.prepare('INSERT INTO assets(id,ext,size,created_at) VALUES(?,?,?,1)').run(sourceHash, 'wav', bytes.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,asset_id,accessed_at,created_at,updated_at) VALUES('media','Media','audio','library',?,1,1,1)"
  ).run(sourceHash)
  const result = parsed()
  db.prepare(
    "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-input','native-v3','{}',?,1)"
  ).run(result.built.sourceIR.parserProfileId, payloadHash('native-v3'))
  original = persistParsed(result, null)
  profileDb()
    .prepare(
      "INSERT INTO people(id,name,note,created_at,updated_at) VALUES('person','PRIVATE PROFILE DISPLAY NAME','PRIVATE PERSONAL NOTE',1,1)"
    )
    .run()
})
afterEach(async () => {
  await stopJobsAndWait()
  vi.restoreAllMocks()
  closeProfileDb()
  if (db?.open) db.close()
  env.connection = null
  env.orm = null
  original = undefined as unknown as RevisionBundle
  rmSync(env.directory, { recursive: true, force: true })
})

it('saves real profile-bound reference intent without personal text, reopens it and materializes an independent human attribution for an ASR cue with no machine speaker', async () => {
  let drafts = owner()
  const submitted = patch(),
    saved = drafts.save(save([submitted])),
    profileBefore = profileDb().prepare('SELECT * FROM people').all()
  db.close()
  db = openKnowledgeConnection(join(env.directory, 'vault', 'jiwei.db'))
  env.connection = db
  env.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  closeProfileDb()
  drafts = owner()
  expect(drafts.load({ ref, baseRevisionId: original.revision.id, draftId: saved.draftId })?.patches).toEqual([submitted])
  const preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(preview.speakerReferenceChanges).toEqual([
    expect.objectContaining({
      before: null,
      after: expect.objectContaining({
        origin: 'human',
        originalSpeakerRef: null,
        reference: (submitted as Extract<HealthPatch, { type: 'speaker_reference' }>).reference
      })
    })
  ])
  const plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence }),
    overlay = node(plan.sourceIR).speakerReferenceOverride!
  expect(overlay).toMatchObject({
    origin: 'human',
    originalSpeakerRef: null,
    sourceHash,
    authorRef: author,
    revisionId: plan.revisionId,
    constraintRef: saved.constraintIds[0]
  })
  expect(node(plan.sourceIR).nativeRefs[0].location).toMatchObject({ kind: 'media', startMs: 1000, endMs: 2000 })
  expect('speakerRef' in node(plan.sourceIR).nativeRefs[0].location).toBe(false)
  const bodies = (db.prepare('SELECT bytes FROM derived_payloads').all() as { bytes: Buffer }[])
    .map((row) => row.bytes.toString())
    .join('\n')
  expect(bodies).not.toMatch(/PRIVATE PROFILE DISPLAY NAME|PRIVATE PERSONAL NOTE|centroid|voiceprints/)
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('people','voiceprints','recording_speakers')").all()).toEqual([])
  expect(profileDb().prepare('SELECT * FROM people').all()).toEqual(profileBefore)
  expect(readFileSync(sourcePath)).toEqual(bytes)
})

it('keeps lost references conflicted, permits explicit removal without reviving a deleted person and preserves raw source/history', async () => {
  const drafts = owner(),
    saved = drafts.save(save()),
    first = persistHuman(await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence }))
  original = first
  const pending = drafts.save(save([patch({ kind: 'person', personRef: personReferenceChoice('person')!.personRef })]))
  removePerson('person')
  expect(drafts.load({ ref, baseRevisionId: original.revision.id, draftId: pending.draftId })?.validity).toBe('conflicted')
  await expect(drafts.previewChange({ draftId: pending.draftId, expectedEditSequence: pending.editSequence })).rejects.toThrow(
    'DRAFT_CONFLICT'
  )
  const clearing = drafts.save({ ...save([patch(null)]), draftId: pending.draftId, expectedEditSequence: pending.editSequence }),
    plan = await drafts.materialize({ draftId: clearing.draftId, expectedEditSequence: clearing.editSequence })
  expect(node(plan.sourceIR).speakerReferenceOverride).toBeUndefined()
  expect(node(first.sourceIR).speakerReferenceOverride).toBeDefined()
  expect(readFileSync(sourcePath)).toEqual(bytes)
  expect(db.prepare('SELECT availability FROM representation_revisions WHERE id=?').get(first.revision.id)).toEqual({
    availability: 'available'
  })
})

it('accepts a separate human label for a uniquely proven model-speaker cue while retaining the machine speaker, clock and uncertainty', async () => {
  original = persistParsed(parsed(true))
  const drafts = owner(),
    speaker = patch({ kind: 'label', label: 'Human local role' }),
    time = {
      type: 'media_time',
      operationId: uuidv7(),
      baseRevisionId: original.revision.id,
      anchor: speaker.anchor,
      beforeHash: speaker.beforeHash,
      unitRef: speaker.anchor,
      mediaRef: (speaker as Extract<HealthPatch, { type: 'speaker_reference' }>).mediaRef,
      beforeRange: null,
      range: { startMs: 900, endMs: 2100 },
      reason: 'HUMAN_TIME'
    } as HealthPatch,
    saved = drafts.save(save([speaker, time])),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(node(plan.sourceIR).speakerReferenceOverride).toMatchObject({
    reference: { kind: 'label', label: 'Human local role' },
    originalSpeakerRef: 'model-speaker-guess'
  })
  expect(node(plan.sourceIR).mediaTimeOverride).toMatchObject({ range: { startMs: 900, endMs: 2100 } })
  expect(node(plan.sourceIR).nativeRefs[0].location).toMatchObject({
    speakerRef: 'model-speaker-guess',
    startMs: 1000,
    endMs: 2000,
    validationStatus: 'unverified'
  })
})

it('inherits only the same original unique clock/text and refuses changed-clock, duplicate-cue and cross-profile identities', async () => {
  const drafts = owner(),
    saved = drafts.save(save()),
    target = persistParsed(parsed(false, 'asr:99')),
    overrides = new RepresentationOverrides(db, vaultId, author),
    adopted = overrides.prepareAndAdopt({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: saved.draftId, expectedEditSequence: saved.editSequence }
    })
  expect(adopted.validity).toBe('valid')
  const plan = await drafts.materialize({ draftId: adopted.draftId, expectedEditSequence: adopted.editSequence })
  expect(node(plan.sourceIR).speakerReferenceOverride?.authorRef).toBe(author)
  const foreign = patch({ kind: 'person', personRef: { ...personReferenceChoice('person')!.personRef, profileRef: uuidv7() } })
  expect(() => drafts.save(save([foreign]))).toThrow('DRAFT_CONFLICT')
  const changed = persistParsed(parsed(false, 'asr:0', 2500)),
    failed = overrides.prepareAndAdopt({
      ref,
      candidateRevisionId: changed.revision.id,
      sourceDraft: { draftId: saved.draftId, expectedEditSequence: saved.editSequence }
    })
  expect(failed.validity).toBe('conflicted')
  original = persistParsed(parsed(false, 'asr:0', 2000, true))
  expect(() => drafts.save(save([patch({ kind: 'label', label: 'Ambiguous label' })]))).toThrow('HUMAN_MEDIA_CUE_AMBIGUOUS')
})

async function queueSetup(onEmbed: () => void = () => {}) {
  const session: embedding.LocalEmbeddingSession = {
    artifactHash: 'a'.repeat(64),
    runtimeHash: 'b'.repeat(64),
    configurationIdentity: 'engineering-person-reference-queue',
    maxInputTokens: { state: 'known', value: 8192 },
    assertCurrent() {},
    async count() {
      return { state: 'known', value: 10, unit: 'tokens' }
    },
    async embed(inputs) {
      onEmbed()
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
  original = persistParsed(parsed(), original, recipe.id)
  const drafts = owner(),
    saved = drafts.save(save()),
    preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(preview.projectionChanges.state).toBe('ready')
  registerDraftCorrectionJob()
  const receipt = await drafts.confirmChange({ previewToken: preview.previewToken, idempotencyKey: 'engineering-person-reference-confirm' })
  startJobs()
  return { drafts, receipt }
}
it('runs a person reference through the actual correction queue into a separate candidate without copying the personal profile', async () => {
  const { drafts, receipt } = await queueSetup()
  await vi.waitFor(
    () => expect(db.prepare('SELECT status,error FROM jobs WHERE id=?').get(receipt.job.jobId)).toEqual({ status: 'done', error: null }),
    { timeout: 10000, interval: 20 }
  )
  const store = new RepresentationStore({ connection: db, vaultId }),
    candidate = store.getManifest({ vaultId, id: receipt.candidateManifestId })
  expect(candidate).toMatchObject({ state: 'candidate_ready', purpose: 'health_correction' })
  const loaded = db.transaction(() => drafts.readRebaseRevision(candidate.roots[0].revisionId))()
  expect(node(loaded.revision.sourceIR!).speakerReferenceOverride?.reference.kind).toBe('person')
  expect(store.active()).toBeNull()
}, 15000)
it.each(['deleted', 'closed_and_reopened', 'artifact_erased'] as const)(
  'rechecks the actual profile after an asynchronous encode and prevents a candidate when the profile identity was %s in flight',
  async (change) => {
    const { receipt } = await queueSetup(() => {
      if (change === 'deleted') removePerson('person')
      else if (change === 'closed_and_reopened') {
        closeProfileDb()
        profileDb()
      } else
        db.prepare('DELETE FROM derived_payloads WHERE id=(SELECT body_payload_id FROM parser_artifacts WHERE revision_id=?)').run(
          original.revision.id
        )
    })
    await vi.waitFor(
      () => expect((db.prepare('SELECT status FROM jobs WHERE id=?').get(receipt.job.jobId) as { status: string }).status).toBe('failed'),
      { timeout: 10000, interval: 20 }
    )
    expect(db.prepare('SELECT count(*) n FROM index_manifests WHERE id=?').get(receipt.candidateManifestId)).toEqual({ n: 0 })
    expect(readFileSync(sourcePath)).toEqual(bytes)
  },
  15000
)
