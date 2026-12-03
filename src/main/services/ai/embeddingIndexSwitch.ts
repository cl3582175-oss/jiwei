import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import log from 'electron-log/main'
import { DomainIdSchema, Sha256Schema, SourceRefSchema } from '@shared/ragCore'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { createPhysicalIndex } from '../../db/vectorIndexes'
import { onMainEvent } from '../../events'
import { enqueue, registerJobKind, redactedJobFailure, type JobContext } from '../jobs'
import { createKnowledgeAccess } from '../knowledgeHealth/access'
import { indexPermissionHash, indexStrategyHash, validateIndexMembership } from '../knowledgeHealth/ingestCandidate'
import { assertOwnedJobInput, JobInputGuard } from '../knowledgeHealth/jobInput'
import { observeKnowledgeLifetime } from '../knowledgeHealth/lifecycle'
import { notifyHealthCommit } from '../knowledgeHealth/notifications'
import { StaleInputError } from '../knowledgeHealth/sourceInput'
import { withInstalledLocalEpochTarget } from '../knowledgeHealth/localEpochAdmission'
import { RebuildStaging } from './activeManifestRebuild'
import { withCloudEmbeddingSession, type CloudEmbeddingSession } from './cloudEmbedding'
import { readVerifiedEmbeddingSpace, type EmbeddingSpace } from './embeddingProfile'
import { normalizeEmbeddingVector } from './embeddingResponse'
import { buildRetrievalProjections } from './projections'
import { RepresentationStore, type OpenedRepresentationVault, type RetainedVectorPlan, type StoredManifest } from './representationStore'
import { assertInputCapacity } from './tokenizer'

const KIND = 'index.switchEmbedding'
const SwitchRequestSchema = z.strictObject({
  vaultId: z.string().min(1),
  manifestId: DomainIdSchema,
  sequence: z.number().int().positive(),
  memberHash: Sha256Schema,
  target: z.strictObject({ profileId: DomainIdSchema, epochId: DomainIdSchema, profileHash: Sha256Schema })
})
type SwitchRequest = z.infer<typeof SwitchRequestSchema>

function assertBaseCurrent(opened: OpenedRepresentationVault, request: SwitchRequest): void {
  const db = opened.connection
  if (request.vaultId !== opened.vaultId || !db.open || getSqlite() !== db) throw new StaleInputError()
  if (
    !db
      .prepare(
        `SELECT 1 FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id
     WHERE a.key='retrieval' AND a.manifest_id=? AND a.sequence=? AND m.member_hash=?`
      )
      .get(request.manifestId, request.sequence, request.memberHash)
  )
    throw new StaleInputError()
}

function members(opened: OpenedRepresentationVault, base: StoredManifest, space: EmbeddingSpace) {
  const access = createKnowledgeAccess(opened.connection, opened.vaultId),
    policy = access.policyStamp(),
    model = space.profile.model,
    sink =
      model.mode === 'local'
        ? { type: 'local' as const }
        : { type: 'cloud' as const, providerId: model.credentialRef, endpointIdentity: model.endpointIdentity }
  return base.roots.flatMap((item) => {
    const root = SourceRefSchema.parse({ vaultId: opened.vaultId, entityType: item.rootType, entityId: item.rootId })
    if (
      access.authorize({ rootRef: root, purpose: 'semantic_judgment', sink: { type: 'local' } }, policy).decision !== 'allowed' ||
      access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } }, policy).decision !== 'allowed'
    )
      return []
    return [
      {
        root,
        revision: { vaultId: opened.vaultId, id: item.revisionId },
        vectorAllowed:
          access.authorize({ rootRef: root, purpose: sink.type === 'local' ? 'local_embedding' : 'cloud_embedding', sink }, policy)
            .decision === 'allowed'
      }
    ]
  })
}

/** Keep the serving revisions while adding vectors or changing a vector generation. */
export function enqueueEmbeddingIndexSwitch(opened: OpenedRepresentationVault, space: EmbeddingSpace, retry = false): boolean {
  const store = new RepresentationStore(opened),
    active = store.active()
  if (!active) return false
  const base = store.getManifest(active.manifest)
  if (base.embeddingProfileId === space.profile.id && (base.compatibilityEpoch === space.epochId || space.profile.model.mode === 'local'))
    return false
  if (!members(opened, base, space).some((member) => member.vectorAllowed)) return false
  const db = opened.connection,
    profileHash = db.prepare('SELECT profile_hash FROM embedding_profiles WHERE id=?').pluck().get(space.profile.id),
    request = SwitchRequestSchema.parse({
      vaultId: opened.vaultId,
      manifestId: active.manifest.id,
      sequence: active.sequence,
      memberHash: base.memberHash,
      target: { profileId: space.profile.id, epochId: space.epochId, profileHash }
    }),
    payload = JSON.stringify(request)
  if (!retry && db.prepare(`SELECT 1 FROM jobs WHERE kind=? AND payload=? AND status IN ('failed','canceled') LIMIT 1`).get(KIND, payload))
    return true
  enqueue(KIND, request, { dedupeKey: KIND, coalesceUnchangedInput: true })
  return true
}

export function registerEmbeddingIndexSwitchJob(): void {
  registerJobKind<SwitchRequest>(KIND, {
    lane: 'background',
    title: () => '切换知识库向量模型',
    pausable: true,
    maxAttempts: 1,
    input: (raw, vaultId) => {
      const request = SwitchRequestSchema.parse(raw),
        opened = { connection: getSqlite(), vaultId }
      assertBaseCurrent(opened, request)
      const base = new RepresentationStore(opened).getManifest({ vaultId, id: request.manifestId }),
        space = readVerifiedEmbeddingSpace(opened.connection, request.target.profileId, request.target.epochId),
        primary = members(opened, base, space).find((member) => member.vectorAllowed)
      if (!primary) throw new StaleInputError('SOURCE_UNAUTHORIZED')
      return { kind: 'retained-revision', root: primary.root, revisionId: primary.revision.id, projectionTarget: request.target }
    },
    async run(raw, ctx) {
      try {
        return await buildSwitch(SwitchRequestSchema.parse(raw), ctx)
      } catch (error) {
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'EMBEDDING_INDEX_SWITCH_FAILED'
        throw redactedJobFailure(error, code)
      }
    }
  })
}

async function buildSwitch(request: SwitchRequest, ctx: JobContext) {
  const primary = ctx.inputGuard,
    execution = ctx.executionLease,
    commit = ctx.commit
  if (!primary?.proof.embedding || !execution || !commit) throw new Error('INGEST_JOB_AUTHORITY_REQUIRED')
  const db = getSqlite(),
    opened = { connection: db, vaultId: request.vaultId },
    store = new RepresentationStore(opened),
    ref = (id = uuidv7()) => ({ vaultId: opened.vaultId, id }),
    base = store.getManifest(ref(request.manifestId)),
    space = readVerifiedEmbeddingSpace(db, request.target.profileId, request.target.epochId),
    roots = members(opened, base, space),
    guards = new Map<string, JobInputGuard>(),
    plans = new Map<string, RetainedVectorPlan | null>(),
    lifetime = new AbortController(),
    signal = ctx.signal ? AbortSignal.any([ctx.signal, lifetime.signal]) : lifetime.signal
  const rootTitle = (root: (typeof roots)[number]['root']) =>
    db
      .prepare(`SELECT title FROM ${root.entityType === 'note' ? 'notes' : 'sources'} WHERE id=?`)
      .pluck()
      .get(root.entityId)
  let current: { guard: JobInputGuard; title: string } | undefined,
    staging: RebuildStaging | undefined,
    committed = false
  const assertCurrent = () => {
    signal.throwIfAborted()
    if (committed) return
    assertBaseCurrent(opened, request)
    assertOwnedJobInput(primary, db, opened.vaultId, execution)
    if (current) {
      current.guard.assertCurrent()
      if (rootTitle(current.guard.proof.original.root) !== current.title) throw new StaleInputError()
    }
  }
  const onAbort = () => {
    plans.clear()
    staging?.dispose()
  }
  const invalidate = () => lifetime.abort(new StaleInputError())
  const stop = observeKnowledgeLifetime(db, assertCurrent, invalidate)
  const offPublish = onMainEvent('knowledgeHealth:changed', () => {
    try {
      assertCurrent()
    } catch {
      invalidate()
    }
  })
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    assertCurrent()
    for (const { revision, vectorAllowed } of roots) {
      const guard =
        revision.id === primary.proof.retainedRevisionId
          ? primary
          : await JobInputGuard.captureRetained(opened, revision.id, signal, execution, { projectionTarget: request.target })
      guards.set(revision.id, guard)
      if (Boolean(guard.proof.embedding) !== vectorAllowed) throw new StaleInputError()
    }
    staging = new RebuildStaging(opened)
    const stage = staging
    const vectorPlan = async (session: CloudEmbeddingSession) => {
      const profile = space.profile
      let ordinal = 0
      for (const { root, revision, vectorAllowed } of roots) {
        const guard = guards.get(revision.id)!
        if (!vectorAllowed) {
          plans.set(revision.id, null)
          continue
        }
        const title = rootTitle(root)
        if (typeof title !== 'string') throw new StaleInputError()
        current = { guard, title }
        session.assertCurrent()
        const retained = store.readRetainedJobRevision(revision, guard, execution)
        const total = db.prepare('SELECT count(*) FROM retrieval_chunk_revisions WHERE revision_id=?').pluck().get(revision.id)
        if (!retained.sourceIR || !retained.artifactBytes || retained.units.length !== total) throw new Error('REBUILD_MEMBER_UNAVAILABLE')
        const plan = await buildRetrievalProjections(
          {
            sourceIR: retained.sourceIR,
            semanticUnits: retained.units.map(({ unit }) => unit),
            profile,
            revisionId: revision.id,
            recipeId: (guard.proof.recipe as { id: string }).id,
            sourceEpoch: guard.proof.original.sourceEpoch,
            policyEpoch: guard.proof.policyEpoch,
            title
          },
          session
        )
        if (plan.result.status !== 'complete') throw new Error('REBUILD_VECTOR_COVERAGE_INCOMPLETE')
        const projections = new Map((plan.result.data ?? []).map((projection) => [projection.projectionId, projection])),
          chunks = new Map(retained.units.map(({ unit, chunkId }) => [unit.unitId, chunkId]))
        const metadata: RetainedVectorPlan['projections'][number][] = []
        for (const { projectionId, input } of plan.inputs) {
          session.assertCurrent()
          assertInputCapacity(profile, input)
          const vectors = await session.embed([input.text])
          session.assertCurrent()
          if (vectors.length !== 1) throw new Error('EMBEDDING_RESPONSE_COUNT_INVALID')
          const projection = projections.get(projectionId)!
          const vector = normalizeEmbeddingVector(vectors[0], profile.outputDimension)
          stage.insert(
            ++ordinal,
            projectionId,
            chunks.get(projection.semanticUnitId)!,
            input.actualInputHash,
            Buffer.from(Float32Array.from(vector).buffer)
          )
          metadata.push({ projection, contextHash: input.representationContextHash })
        }
        plans.set(revision.id, { title, projections: metadata })
        session.clearCountedInputs?.()
        ctx.progress(plans.size / roots.length)
      }
      current = undefined
      session.assertCurrent()
      const proofGuards = [...guards.values()],
        access = createKnowledgeAccess(db, opened.vaultId),
        permissionHash = () =>
          indexPermissionHash(
            access,
            roots.map(({ root }) => root)
          ),
        permission = permissionHash(),
        strategyHash = indexStrategyHash(primary, proofGuards)
      stop()
      offPublish()
      const result = commit(() => {
        session.assertCurrent()
        const generation = db.prepare('SELECT COALESCE(MAX(generation),0)+1 FROM vector_index_catalog').pluck().get() as number,
          physical = createPhysicalIndex(db, profile.id, space.epochId, generation)
        for (const { revision, root } of roots) {
          const plan = plans.get(revision.id)
          if (plan === undefined || (plan && rootTitle(root) !== plan.title)) throw new StaleInputError()
          store.writeRetainedVectorPlan(physical, guards.get(revision.id)!, execution, plan)
        }
        const entries = stage.writeToPhysical(physical)
        db.prepare("UPDATE vector_index_catalog SET state='ready' WHERE id=?").run(physical.id)
        const lexical = db
          .prepare(
            `SELECT m.lexical_entry_id id FROM manifest_lexical_members m
           JOIN lexical_index_entries e ON e.id=m.lexical_entry_id JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
           WHERE m.manifest_id=? AND c.revision_id IN (SELECT value FROM json_each(?)) ORDER BY id`
          )
          .all(base.ref.id, JSON.stringify(roots.map(({ revision }) => revision.id))) as { id: string }[]
        const manifest = store.createGuardedManifest(
          {
            id: ref(),
            baseManifest: base.ref,
            roots,
            lexicalEntries: lexical.map(({ id }) => ref(id)),
            lexicalBinding: { ...base.lexicalBinding, memberHash: payloadHash(JSON.stringify(lexical.map(({ id }) => id))) },
            projectionEntries: entries,
            vectorBinding: {
              state: 'available',
              physicalIndexId: physical.id,
              generation,
              schemaHash: physical.schema_hash,
              profileId: profile.id,
              compatibilityEpoch: space.epochId,
              memberHash: payloadHash(JSON.stringify(entries.map(({ id }) => id).sort()))
            },
            embeddingProfileId: profile.id,
            compatibilityEpoch: space.epochId,
            strategyHash,
            purpose: 'ingest'
          },
          proofGuards,
          execution
        )
        return store.activateGuarded(
          {
            publication: ref(),
            manifest: manifest.ref,
            expectedActive: { manifest: base.ref, sequence: request.sequence },
            proof: {
              memberHash: manifest.memberHash,
              strategyHash,
              policyEpoch: primary.proof.policyEpoch,
              permissionHash: permission,
              sourceEpochs: roots.map(({ revision }) => ({
                revisionId: revision.id,
                epoch: guards.get(revision.id)!.proof.original.sourceEpoch
              }))
            },
            actor: 'embedding-settings',
            reasonCode: 'EMBEDDING_SPACE_SWITCH',
            gateRun: null,
            preview: null,
            rollbackOf: null
          },
          proofGuards,
          {
            validate: ({ manifest: candidate }) => {
              session.assertCurrent()
              return permissionHash() === permission && validateIndexMembership(opened, candidate)
            }
          },
          execution
        )
      })
      committed = true
      return result
    }
    const owner = { signal, assertCurrent }
    const result =
      space.profile.model.mode === 'remote'
        ? await withCloudEmbeddingSession(db, space, owner, vectorPlan)
        : await withInstalledLocalEpochTarget(opened, request.target, { ...owner, executionLease: execution }, vectorPlan)
    notifyHealthCommit('publication', opened.vaultId, [result.manifest.id])
    try {
      const { configureInstalledIngest, enqueueIngestBuilds } = await import('./ingestIndex')
      if (!db.open || getSqlite() !== db) return result
      await configureInstalledIngest(opened)
      if (db.open && getSqlite() === db) enqueueIngestBuilds()
    } catch {
      log.warn('[index]', 'POST_SWITCH_RECIPE_CONFIGURATION_UNAVAILABLE')
    }
    return result
  } finally {
    stop()
    offPublish()
    signal.removeEventListener('abort', onAbort)
    staging?.dispose()
    for (const guard of guards.values()) if (guard !== primary) guard.dispose()
  }
}
