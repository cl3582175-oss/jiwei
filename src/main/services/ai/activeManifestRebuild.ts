import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { DomainIdSchema, Sha256Schema, ActiveManifestCandidateReceiptSchema, EmbeddingProfileSchema } from '@shared/ragCore'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { copyVectorRevisionPlan, createPhysicalIndex, type CatalogRow } from '../../db/vectorIndexes'
import { createLogicalContentLayout } from '../../lib/logicalContent'
import { registerJobKind, redactedJobFailure, type JobContext } from '../jobs'
import { JobInputGuard, assertOwnedJobInput, assertRetainedJobInput, jobConfigurationHash } from '../knowledgeHealth/jobInput'
import { observeKnowledgeLifetime } from '../knowledgeHealth/lifecycle'
import { indexPermissionHash, indexStrategyHash, validateIndexMembership } from '../knowledgeHealth/ingestCandidate'
import { createKnowledgeAccess } from '../knowledgeHealth/access'
import { notifyHealthCommit } from '../knowledgeHealth/notifications'
import { StaleInputError } from '../knowledgeHealth/sourceInput'
import { withInstalledLocalEpochTarget } from '../knowledgeHealth/localEpochAdmission'
import { RepresentationStore, type OpenedRepresentationVault, type StoredManifest } from './representationStore'
import { assertEmbeddingSpace } from './embeddingProfile'
import { reconstructNativeProjectionInput } from './projectionSerialization'
import { countEmbeddingInput, assertInputCapacity } from './tokenizer'
import { normalizeEmbeddingVector } from './embeddingResponse'

const RebuildRequestSchema = z.strictObject({
  vaultId: z.string().min(1),
  expectedActive: z.strictObject({
    manifest: z.strictObject({ vaultId: z.string().min(1), id: DomainIdSchema }),
    sequence: z.number().int().positive()
  }),
  baseMemberHash: Sha256Schema,
  frozenMembersHash: Sha256Schema,
  target: z.strictObject({ profileId: DomainIdSchema, epochId: DomainIdSchema, profileHash: Sha256Schema })
})
type RebuildRequest = z.infer<typeof RebuildRequestSchema>
const KIND = 'index.rebuildActiveCandidate'

function retainedVectorPlan(opened: OpenedRepresentationVault, manifest: StoredManifest, revisionId: string) {
  if (manifest.vectorBinding.state !== 'available') return undefined
  return opened.connection
    .prepare('SELECT projection_index_id,state FROM vector_revision_plans WHERE physical_index_id=? AND revision_id=?')
    .get(manifest.vectorBinding.physicalIndexId, revisionId) as
    { projection_index_id: string; state: 'projected' | 'restricted' } | undefined
}

function memberSnapshotHash(opened: OpenedRepresentationVault, manifestId: string): string {
  const db = opened.connection
  const plans = db
    .prepare(
      `SELECT p.revision_id,p.projection_index_id,p.state FROM index_manifests m
     JOIN vector_revision_plans p ON p.physical_index_id=json_extract(m.vector_binding,'$.physicalIndexId')
     JOIN index_manifest_entries entries ON entries.manifest_id=m.id AND entries.revision_id=p.revision_id
     WHERE m.id=? ORDER BY p.revision_id`
    )
    .all(manifestId)
  return payloadHash(
    JSON.stringify({
      roots: db
        .prepare(
          `SELECT r.id,r.root_type,r.root_id,r.source_epoch,r.original_content_hash,r.content_hash,r.parent_revision_id,r.origin,r.author,r.reason,r.recipe_id,r.parser_profile_id,r.payload_scope_key,r.availability FROM index_manifest_entries m JOIN representation_revisions r ON r.id=m.revision_id WHERE m.manifest_id=? ORDER BY r.root_type,r.root_id`
        )
        .all(manifestId),
      artifacts: db
        .prepare(
          `SELECT a.id,a.revision_id,a.parser_profile_id,a.snapshot_hash,a.artifact_hash,a.format_family,a.capabilities,a.provenance,a.source_maps_payload_id,a.body_payload_id,a.source_ir_payload_id,a.source_ir_hash,a.source_ir_serialization_version,a.payload_scope_key,a.availability,
        b.id bodyId,b.scope_key bodyScope,b.content_hash bodyHash,length(b.bytes) bodyLength,
        ir.id irId,ir.scope_key irScope,ir.content_hash irHash,length(ir.bytes) irLength,
        maps.id mapsId,maps.scope_key mapsScope,maps.content_hash mapsHash,length(maps.bytes) mapsLength
        FROM index_manifest_entries m JOIN parser_artifacts a ON a.revision_id=m.revision_id
        LEFT JOIN derived_payloads b ON b.id=a.body_payload_id LEFT JOIN derived_payloads ir ON ir.id=a.source_ir_payload_id
        LEFT JOIN derived_payloads maps ON maps.id=a.source_maps_payload_id WHERE m.manifest_id=? ORDER BY a.id`
        )
        .all(manifestId),
      chunks: db
        .prepare(
          `SELECT c.id,c.revision_id,c.logical_unit_id,c.ordinal,c.kind,c.content_hash,c.enabled,c.availability,c.payload_scope_key,c.body_payload_id,c.aux_payload_id,c.parent_chunk_id,c.relations,c.ordered_span_refs,c.manual_constraint_refs,
          b.id bodyId,b.scope_key bodyScope,b.content_hash bodyHash,length(b.bytes) bodyLength,
          aux.id auxId,aux.scope_key auxScope,aux.content_hash auxHash,length(aux.bytes) auxLength
          FROM index_manifest_entries m JOIN retrieval_chunk_revisions c ON c.revision_id=m.revision_id
          LEFT JOIN derived_payloads b ON b.id=c.body_payload_id LEFT JOIN derived_payloads aux ON aux.id=c.aux_payload_id
          WHERE m.manifest_id=? ORDER BY c.id`
        )
        .all(manifestId),
      projections: db
        .prepare(
          `SELECT p.id,p.revision_id,p.chunk_revision_id,p.embedding_profile_id,p.serialization_version,p.actual_input_hash,p.representation_context_hash,p.token_measurement,p.coverage,p.index_state,p.metadata_payload_id,p.metadata_hash,p.payload_scope_key,p.availability,
          metadata.id metadataId,metadata.scope_key metadataScope,metadata.content_hash metadataHash,length(metadata.bytes) metadataLength,
          c.enabled,c.content_hash,c.manual_constraint_refs FROM index_manifest_entries m JOIN retrieval_projections p ON p.revision_id=m.revision_id
          JOIN retrieval_chunk_revisions c ON c.id=p.chunk_revision_id LEFT JOIN derived_payloads metadata ON metadata.id=p.metadata_payload_id
          JOIN index_manifests manifest ON manifest.id=m.manifest_id
          LEFT JOIN vector_revision_plans plan ON plan.physical_index_id=json_extract(manifest.vector_binding,'$.physicalIndexId')
            AND plan.revision_id=p.revision_id
          WHERE m.manifest_id=? AND p.projection_index_id IS plan.projection_index_id ORDER BY p.id`
        )
        .all(manifestId),
      ...(plans.length ? { vectorPlans: plans } : {}),
      lexical: db
        .prepare(
          `SELECT e.id,e.chunk_revision_id,e.lexical_index_id,e.serialization_version,e.actual_input_hash,e.fts_rowid,e.state,e.reason_code,
          l.generation,l.schema_hash,l.serialization_version catalogSerialization,l.state catalogState,
          EXISTS(SELECT 1 FROM rag_lexical_fts f WHERE f.rowid=e.fts_rowid) termsPresent
          FROM manifest_lexical_members m JOIN lexical_index_entries e ON e.id=m.lexical_entry_id
          JOIN lexical_index_catalog l ON l.id=e.lexical_index_id WHERE m.manifest_id=? ORDER BY e.id`
        )
        .all(manifestId)
    })
  )
}

/** Freeze metadata only. The explicit reindex issuer supplies an admitted
 * target; neither this descriptor nor a serialized job payload grants authority. */
export function freezeActiveManifestRebuild(opened: OpenedRepresentationVault, target: RebuildRequest['target']): RebuildRequest {
  const store = new RepresentationStore(opened),
    expectedActive = store.active()
  if (!expectedActive) throw new StaleInputError()
  const base = store.getManifest(expectedActive.manifest)
  const request = RebuildRequestSchema.parse({
    vaultId: opened.vaultId,
    expectedActive,
    baseMemberHash: base.memberHash,
    frozenMembersHash: memberSnapshotHash(opened, base.ref.id),
    target
  })
  baseManifest(opened, request, store)
  return request
}

function assertBaseCurrent(opened: OpenedRepresentationVault, request: RebuildRequest): void {
  const row = opened.connection
    .prepare(
      `SELECT a.manifest_id,a.sequence,m.member_hash,m.embedding_profile_id,m.compatibility_epoch FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id WHERE a.key='retrieval'`
    )
    .get() as
    | {
        manifest_id: string
        sequence: number
        member_hash: string
        embedding_profile_id: string | null
        compatibility_epoch: string | null
      }
    | undefined
  if (
    request.vaultId !== opened.vaultId ||
    request.expectedActive.manifest.vaultId !== opened.vaultId ||
    row?.manifest_id !== request.expectedActive.manifest.id ||
    row.sequence !== request.expectedActive.sequence ||
    row.member_hash !== request.baseMemberHash ||
    row.embedding_profile_id !== request.target.profileId ||
    row.compatibility_epoch === request.target.epochId
  )
    throw new StaleInputError()
}

function baseManifest(opened: OpenedRepresentationVault, request: RebuildRequest, store = new RepresentationStore(opened)): StoredManifest {
  assertBaseCurrent(opened, request)
  const active = store.active()
  if (
    request.vaultId !== opened.vaultId ||
    request.expectedActive.manifest.vaultId !== opened.vaultId ||
    active?.manifest.id !== request.expectedActive.manifest.id ||
    active.sequence !== request.expectedActive.sequence
  )
    throw new StaleInputError()
  const manifest = store.getManifest(active.manifest)
  if (
    !manifest.roots.length ||
    manifest.memberHash !== request.baseMemberHash ||
    manifest.embeddingProfileId !== request.target.profileId ||
    manifest.compatibilityEpoch === request.target.epochId
  )
    throw new StaleInputError()
  if (memberSnapshotHash(opened, manifest.ref.id) !== request.frozenMembersHash) throw new StaleInputError()
  return manifest
}

/** No source bodies enter staging. SQLite owns this temporary table's lifetime;
 * invalidation synchronously drops it even while a model request is pending. */
export class RebuildStaging {
  readonly name = `rag_rebuild_${uuidv7().replaceAll('-', '')}`
  private live = true
  constructor(private readonly opened: OpenedRepresentationVault) {
    opened.connection.exec(
      `CREATE TEMP TABLE ${this.name}(ordinal INTEGER PRIMARY KEY,entry_id TEXT NOT NULL,projection_id TEXT UNIQUE NOT NULL,chunk_id TEXT NOT NULL,input_hash TEXT NOT NULL,embedding BLOB NOT NULL)`
    )
  }
  dispose(): void {
    // The first DROP may itself belong to a caller transaction that later
    // rolls back. Retire writes permanently, but retry this owned DROP in the
    // final cleanup instead of treating the earlier attempt as durable.
    this.live = false
    if (this.opened.connection.open) this.opened.connection.exec(`DROP TABLE IF EXISTS temp.${this.name}`)
  }
  insert(ordinal: number, projectionId: string, chunkId: string, inputHash: string, embedding: Buffer): void {
    if (!this.live) throw new StaleInputError()
    this.opened.connection
      .prepare(`INSERT INTO temp.${this.name}(ordinal,entry_id,projection_id,chunk_id,input_hash,embedding) VALUES(?,?,?,?,?,?)`)
      .run(ordinal, uuidv7(), projectionId, chunkId, inputHash, embedding)
  }

  writeToPhysical(physical: CatalogRow): { vaultId: string; id: string }[] {
    const { connection: db, vaultId } = this.opened
    if (!this.live || !db.inTransaction || physical.state !== 'building') throw new StaleInputError()
    const entries: { vaultId: string; id: string }[] = [],
      insert = db.prepare(`INSERT INTO ${physical.table_name}(rowid,embedding) VALUES(?,?)`),
      record = db.prepare(
        `INSERT INTO index_revision_entries(id,projection_id,chunk_revision_id,embedding_profile_id,compatibility_epoch,
         physical_index_id,actual_input_hash,vec_rowid,state,created_at) VALUES(?,?,?,?,?,?,?,?,'ready',?)`
      ),
      read = db.prepare(`SELECT * FROM temp.${this.name} WHERE ordinal>? ORDER BY ordinal LIMIT 1`),
      now = Date.now()
    let after = 0
    for (;;) {
      // sqlite-vec writes require the read statement to finish before each insert.
      const item = read.get(after) as
        { ordinal: number; entry_id: string; projection_id: string; chunk_id: string; input_hash: string; embedding: Buffer } | undefined
      if (!item) break
      after = item.ordinal
      insert.run(BigInt(after), item.embedding)
      record.run(
        item.entry_id,
        item.projection_id,
        item.chunk_id,
        physical.embedding_profile_id,
        physical.compatibility_epoch,
        physical.id,
        item.input_hash,
        after,
        now
      )
      entries.push({ vaultId, id: item.entry_id })
    }
    return entries
  }
}

/** Registered only by the fixed Main ingest owner. The primary retained input
 * supplies the real single-input queue lease; every selected member gets its
 * own retained capability under that same live attempt. */
export function registerActiveManifestRebuildJob(): void {
  registerJobKind<RebuildRequest>(KIND, {
    lane: 'background',
    pausable: true,
    maxAttempts: 1,
    title: () => '重建完整检索候选',
    input: (raw, vaultId) => {
      const request = RebuildRequestSchema.parse(raw),
        opened = { connection: getSqlite(), vaultId },
        manifest = baseManifest(opened, request),
        root = [...manifest.roots]
          .sort((a, b) => a.rootType.localeCompare(b.rootType) || a.rootId.localeCompare(b.rootId))
          .find((item) => retainedVectorPlan(opened, manifest, item.revisionId)?.state !== 'restricted')
      if (!root) throw new StaleInputError('SOURCE_UNAUTHORIZED')
      return {
        kind: 'retained-revision',
        root: { vaultId, entityType: root.rootType as 'source' | 'note', entityId: root.rootId },
        revisionId: root.revisionId,
        ...(retainedVectorPlan(opened, manifest, root.revisionId) ? { projectionTarget: request.target } : {})
      }
    },
    async run(raw, ctx) {
      try {
        return await rebuildActiveManifest(
          { connection: getSqlite(), vaultId: ctx.inputGuard!.proof.original.root.vaultId },
          RebuildRequestSchema.parse(raw),
          ctx
        )
      } catch (error) {
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'ACTIVE_REBUILD_FAILED'
        throw Object.assign(redactedJobFailure(error, code), { permanent: true })
      }
    }
  })
}

async function rebuildActiveManifest(opened: OpenedRepresentationVault, request: RebuildRequest, ctx: JobContext) {
  const primary = ctx.inputGuard,
    execution = ctx.executionLease,
    db = opened.connection
  if (!primary || !execution || !ctx.commit) throw new Error('INGEST_JOB_AUTHORITY_REQUIRED')
  const primaryRevisionId = primary.proof.retainedRevisionId
  if (!primaryRevisionId) throw new Error('INGEST_JOB_AUTHORITY_REQUIRED')
  assertRetainedJobInput(primary, db, opened.vaultId, execution, primaryRevisionId)
  const store = new RepresentationStore(opened),
    base = baseManifest(opened, request, store),
    retained = new Map(base.roots.map((root) => [root.revisionId, retainedVectorPlan(opened, base, root.revisionId)])),
    guards: JobInputGuard[] = [],
    abort = new AbortController(),
    signal = ctx.signal ? AbortSignal.any([ctx.signal, abort.signal]) : abort.signal
  if (
    !base.roots.some(
      (root) =>
        root.revisionId === primaryRevisionId &&
        root.rootType === primary.proof.original.root.entityType &&
        root.rootId === primary.proof.original.root.entityId
    )
  )
    throw new StaleInputError()
  let stage: RebuildStaging | undefined,
    current: JobInputGuard | undefined,
    stopLifetime = () => {},
    committed = false
  const invalidate = () => {
    abort.abort(new StaleInputError())
    stage?.dispose()
  }
  const onAbort = () => stage?.dispose()
  signal.addEventListener('abort', onAbort, { once: true })
  const row = db.prepare('SELECT profile,profile_hash FROM embedding_profiles WHERE id=?').get(request.target.profileId) as
    { profile: string; profile_hash: string } | undefined
  if (!row || row.profile_hash !== request.target.profileHash || payloadHash(row.profile) !== row.profile_hash) throw new StaleInputError()
  const profile = EmbeddingProfileSchema.parse(JSON.parse(row.profile)),
    space = { profile, epochId: request.target.epochId }
  const assertOwner = () => {
    signal.throwIfAborted()
    if (!committed) {
      assertRetainedJobInput(primary, db, opened.vaultId, execution, primaryRevisionId)
      current?.assertCurrent()
    } else if (
      getSqlite() !== db ||
      jobConfigurationHash(db) !== primary.proof.configurationHash ||
      createKnowledgeAccess(db, opened.vaultId).policyStamp().epoch !== primary.proof.policyEpoch
    )
      throw new StaleInputError()
    assertBaseCurrent(opened, request)
    const latest = db
      .prepare('SELECT id FROM embedding_compatibility_epochs WHERE profile_id=? ORDER BY epoch DESC LIMIT 1')
      .get(profile.id) as { id: string } | undefined
    if (
      latest?.id !== space.epochId ||
      primary.proof.embedding?.id !== profile.id ||
      primary.proof.embedding.epoch !== space.epochId ||
      primary.proof.embedding.hash !== row.profile_hash
    )
      throw new StaleInputError()
    try {
      assertEmbeddingSpace(db, space)
    } catch {
      throw new StaleInputError()
    }
  }
  const assertAll = () => {
    assertOwner()
    for (const guard of guards) {
      assertOwnedJobInput(guard, db, opened.vaultId, execution)
      if (
        (retained.get(guard.proof.retainedRevisionId!)?.state !== 'restricted' &&
          (guard.proof.embedding?.id !== profile.id || guard.proof.embedding.epoch !== space.epochId)) ||
        guard.proof.policyEpoch !== primary.proof.policyEpoch ||
        guard.proof.configurationHash !== primary.proof.configurationHash
      )
        throw new StaleInputError()
    }
  }
  // Before commit, every physical model boundary owns the entire frozen input
  // set, including originals that changed without an application notification.
  // A durable commit retires those leases; only safe metadata/session checks
  // may finish afterwards. Model methods still require the real live lease.
  const assertSessionOwner = () => (committed ? assertOwner() : assertAll())
  const memberInputs = (root: StoredManifest['roots'][number]) => {
    const plan = retained.get(root.revisionId)
    if (plan?.state === 'restricted') return []
    current = guards.find((guard) => guard.proof.retainedRevisionId === root.revisionId)!
    assertAll()
    const revision = store.readRetainedJobRevision(
      { vaultId: opened.vaultId, id: root.revisionId },
      current,
      execution,
      plan?.projection_index_id
    )
    if (revision.availability !== 'available' || revision.legacy || !revision.sourceIR || revision.units.some((unit) => unit.text === null))
      throw new Error('REBUILD_MEMBER_UNAVAILABLE')
    const artifacts = db
      .prepare('SELECT availability,body_payload_id,source_ir_payload_id FROM parser_artifacts WHERE revision_id=?')
      .all(root.revisionId) as { availability: string; body_payload_id: string | null; source_ir_payload_id: string | null }[]
    if (
      artifacts.length !== 1 ||
      artifacts.some((artifact) => artifact.availability !== 'available' || !artifact.body_payload_id || !artifact.source_ir_payload_id) ||
      !revision.artifactBytes
    )
      throw new Error('REBUILD_MEMBER_UNAVAILABLE')
    const chunks = db
      .prepare('SELECT id,availability FROM retrieval_chunk_revisions WHERE revision_id=? ORDER BY id')
      .all(root.revisionId) as { id: string; availability: string }[]
    if (
      chunks.length !== revision.units.length ||
      chunks.some((chunk) => chunk.availability !== 'available' || !revision.units.some((unit) => unit.chunkId === chunk.id))
    )
      throw new Error('REBUILD_MEMBER_UNAVAILABLE')
    const layout = createLogicalContentLayout(
        revision.sourceIR,
        revision.units.map((unit) => unit.unit),
        root.revisionId
      ),
      title = (
        db.prepare(`SELECT title FROM ${root.rootType === 'note' ? 'notes' : 'sources'} WHERE id=?`).get(root.rootId) as { title: string }
      ).title
    const expected = db
      .prepare(
        `SELECT p.id,p.chunk_revision_id,p.actual_input_hash,p.representation_context_hash,p.embedding_profile_id
         FROM retrieval_projections p JOIN retrieval_chunk_revisions c ON c.id=p.chunk_revision_id
         WHERE p.revision_id=? AND p.projection_index_id IS ? AND c.enabled=1 ORDER BY p.id`
      )
      .all(root.revisionId, plan?.projection_index_id ?? null) as {
      id: string
      chunk_revision_id: string
      actual_input_hash: string
      representation_context_hash: string
      embedding_profile_id: string
    }[]
    const projections = revision.projections.filter(
      (projection) => revision.units.find((unit) => unit.unit.unitId === projection.semanticUnitId)?.unit.enabled
    )
    if (
      projections.length !== expected.length ||
      expected.some((item) => !projections.some((projection) => projection.projectionId === item.id))
    )
      throw new Error('REBUILD_PROJECTION_COVERAGE_MISMATCH')
    return projections.map((projection) => {
      const metadata = expected.find((item) => item.id === projection.projectionId)!,
        input = reconstructNativeProjectionInput(layout, projection, profile, title)
      if (
        projection.profileId !== profile.id ||
        metadata.embedding_profile_id !== profile.id ||
        projection.coverageState !== 'complete' ||
        projection.tokenMeasurement.state !== 'exact' ||
        input.actualInputHash !== projection.actualInputHash ||
        input.actualInputHash !== metadata.actual_input_hash ||
        input.representationContextHash !== metadata.representation_context_hash
      )
        throw new Error('REBUILD_PROJECTION_INPUT_MISMATCH')
      return { projection, metadata, input }
    })
  }
  try {
    for (const root of base.roots)
      guards.push(
        root.revisionId === primaryRevisionId
          ? primary
          : await JobInputGuard.captureRetained(
              opened,
              root.revisionId,
              signal,
              execution,
              retained.get(root.revisionId) ? { projectionTarget: request.target } : undefined
            )
      )
    assertAll()
    // Check every selected member before spending any model requests. Bodies
    // are decoded one member at a time and reconstructed again under its guard
    // during encoding, rather than retaining the whole corpus in memory.
    for (const root of base.roots) memberInputs(root)
    stopLifetime = observeKnowledgeLifetime(db, assertAll, invalidate)
    stage = new RebuildStaging(opened)
    return await withInstalledLocalEpochTarget(
      opened,
      request.target,
      { signal, assertCurrent: assertSessionOwner, executionLease: execution },
      async (session) => {
        session.assertCurrent()
        let ordinal = 0
        for (const root of base.roots) {
          for (const { projection, metadata, input } of memberInputs(root)) {
            assertOwner()
            session.assertCurrent()
            const counted = await countEmbeddingInput(input, session.count)
            assertOwner()
            session.assertCurrent()
            assertInputCapacity(profile, counted)
            if (
              projection.tokenMeasurement.state !== 'exact' ||
              counted.tokens.state !== 'known' ||
              counted.tokens.value !== projection.tokenMeasurement.tokens
            )
              throw new Error('REBUILD_PROJECTION_TOKEN_MISMATCH')
            const vectors = await session.embed([input.text])
            assertOwner()
            session.assertCurrent()
            if (vectors.length !== 1) throw new Error('EMBEDDING_RESPONSE_COUNT_INVALID')
            const vector = normalizeEmbeddingVector(vectors[0], profile.outputDimension)
            stage!.insert(
              ++ordinal,
              projection.projectionId,
              metadata.chunk_revision_id,
              projection.actualInputHash,
              Buffer.from(new Float32Array(vector).buffer)
            )
          }
        }
        assertAll()
        session.assertCurrent()
        const access = createKnowledgeAccess(db, opened.vaultId),
          roots = base.roots.map((root) => ({
            root: { vaultId: opened.vaultId, entityType: root.rootType as 'source' | 'note', entityId: root.rootId },
            revision: { vaultId: opened.vaultId, id: root.revisionId }
          })),
          permissionHash = indexPermissionHash(
            access,
            roots.map((root) => root.root)
          ),
          strategyHash = indexStrategyHash(primary, guards)
        // No await follows this retirement before the atomic commit. The
        // critical section still rechecks every live guard at both ends. Its
        // durable jobs:changed notification may forward attachments:changed;
        // that must not revalidate an execution lease that commit just retired.
        stopLifetime()
        const result = ctx.commit!(() => {
          assertAll()
          session.assertCurrent()
          if (memberSnapshotHash(opened, base.ref.id) !== request.frozenMembersHash) throw new StaleInputError()
          const generation = (db.prepare('SELECT COALESCE(MAX(generation),0)+1 n FROM vector_index_catalog').get() as { n: number }).n,
            physical = createPhysicalIndex(db, profile.id, space.epochId, generation)
          if (base.vectorBinding.state === 'available')
            for (const root of base.roots) copyVectorRevisionPlan(db, base.vectorBinding.physicalIndexId, physical.id, root.revisionId)
          const entries = stage!.writeToPhysical(physical)
          db.prepare("UPDATE vector_index_catalog SET state='ready' WHERE id=?").run(physical.id)
          const lexicalEntries = (
            db
              .prepare('SELECT lexical_entry_id id FROM manifest_lexical_members WHERE manifest_id=? ORDER BY lexical_entry_id')
              .all(base.ref.id) as { id: string }[]
          ).map(({ id }) => ({ vaultId: opened.vaultId, id }))
          const manifest = store.createGuardedManifest(
            {
              id: { vaultId: opened.vaultId, id: uuidv7() },
              baseManifest: base.ref,
              roots,
              projectionEntries: entries,
              lexicalEntries,
              lexicalBinding: base.lexicalBinding,
              vectorBinding: {
                state: 'available',
                physicalIndexId: physical.id,
                generation,
                schemaHash: physical.schema_hash,
                profileId: profile.id,
                compatibilityEpoch: space.epochId,
                memberHash: payloadHash(JSON.stringify(entries.map((entry) => entry.id).sort()))
              },
              embeddingProfileId: profile.id,
              compatibilityEpoch: space.epochId,
              strategyHash,
              purpose: 'health_correction'
            },
            guards,
            execution
          )
          if (!validateIndexMembership(opened, manifest)) throw new Error('REBUILD_INDEX_COVERAGE_MISMATCH')
          assertAll()
          session.assertCurrent()
          return ActiveManifestCandidateReceiptSchema.parse({
            state: 'candidate_ready',
            purpose: 'health_correction',
            manifest: manifest.ref,
            expectedActive: request.expectedActive,
            producer: {
              kind: 'retained_revision',
              root: primary.proof.original.root,
              revisionId: primaryRevisionId,
              recipeId: (primary.proof.recipe as { id: string }).id,
              recipeHash: (primary.proof.recipe as { hash: string }).hash
            },
            frozenMembersHash: request.frozenMembersHash,
            target: request.target,
            memberHash: manifest.memberHash,
            strategyHash,
            configurationHash: primary.proof.configurationHash,
            permissionHash,
            policyEpoch: primary.proof.policyEpoch,
            sourceEpochs: roots.map((root) => ({
              revisionId: root.revision.id,
              epoch: guards.find((guard) => guard.proof.retainedRevisionId === root.revision.id)!.proof.original.sourceEpoch
            }))
          })
        })
        // commit has atomically retired this execution lease. The installed
        // session's final unwind still checks its runtime/target/connection, but
        // cannot reuse completed parser capabilities or issue another send.
        committed = true
        notifyHealthCommit('candidate', opened.vaultId, [result.manifest.id])
        return result
      }
    )
  } finally {
    stopLifetime()
    signal.removeEventListener('abort', onAbort)
    stage?.dispose()
    for (const guard of guards) if (guard !== primary) guard.dispose()
  }
}
