import { consumeChangePreview } from './previewConfirm'
import { z } from 'zod'
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid'
import type Database from 'better-sqlite3'
import type {
  PublicationPreview,
  PublicationResult,
  RejectionPreview,
  RejectionResult,
  ChangeImpact,
  CandidateCurrentness
} from '@shared/knowledgeHealth'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { DomainIdSchema, Sha256Schema, SourceRefSchema, IndexCandidateReceiptSchema, EmbeddingProfileSchema } from '@shared/ragCore'
import { getSqlite, onDatabaseClosing } from '../../db'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload } from '../../db/derivedPayloads'
import { onMainEvent } from '../../events'
import { RepresentationStore, type OpenedRepresentationVault, type StoredManifest } from '../ai/representationStore'
import { assertEmbeddingSpace } from '../ai/embeddingProfile'
import { serializeLexicalInput } from '../../lib/lexical'
import { cancelJob, isJobExecutionActive } from '../jobs'
import { captureOriginal } from './sourceInput'
import { createKnowledgeAccess } from './access'
import { assertRegisteredKnowledgeConnection } from './vault'
import { indexPermissionHash, validateIndexMembership } from './ingestCandidate'
import { jobConfigurationHash, parserJobScopeHash } from './jobInput'
import { QualityGates, gateProofMatches, type PreparedGate } from './gates'
import { notifyHealthCommit } from './notifications'
import { issuePreviewRevisionAuthority } from './previewRevisionAuthority'
import { DraftCorrectionJobSchema } from './draftCorrectionAuthority'
import { nativeObservationRevisionCurrent } from './nativeObservationInput'

const TTL = 600000,
  encoding = 'health-publication-v1',
  hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  scope = (token: string) => ({ ownerType: 'artifact' as const, ownerId: `change_preview:${token}` as const, lifecycle: encoding }),
  previewSchema = z
    .strictObject({
      encoding: z.literal(encoding),
      vaultId: z.string(),
      actor: z.string(),
      namespace: z.string(),
      session: DomainIdSchema.optional(),
      action: z.enum(['publish', 'reject', 'rollback']),
      candidateId: DomainIdSchema,
      expectedState: z.string(),
      expectedCandidateVersion: z.number().int().nonnegative().safe(),
      baseManifestId: DomainIdSchema,
      expectedSequence: z.number().int().nonnegative().safe(),
      memberHash: Sha256Schema,
      strategyHash: Sha256Schema,
      configurationHash: Sha256Schema,
      permissionHash: Sha256Schema,
      scopeHash: Sha256Schema,
      roots: z.array(SourceRefSchema).min(1).max(20000),
      sourceEpochs: z.array(z.strictObject({ revisionId: DomainIdSchema, epoch: z.number().int().nonnegative().safe() })),
      gateRunId: DomainIdSchema.nullable(),
      evalRunId: DomainIdSchema.nullable(),
      policyId: DomainIdSchema.nullable(),
      gateDigest: Sha256Schema.nullable(),
      reason: z.string().max(2000).nullable(),
      rollback: z
        .strictObject({
          publicationId: DomainIdSchema.nullable(),
          eligible: z.boolean(),
          conflictHash: Sha256Schema
        })
        .optional()
    })
    .superRefine((value, context) => {
      if ((value.action === 'rollback') !== (value.rollback !== undefined))
        context.addIssue({ code: 'custom', message: 'Rollback receipt must bind its action' })
      if (value.rollback?.eligible && !value.rollback.publicationId)
        context.addIssue({ code: 'custom', message: 'Rollback eligibility needs a real publication' })
    })
type FrozenPreview = z.infer<typeof previewSchema>
interface PreviewRow {
  id: string
  action: string
  payload_scope_key: string | null
  impact_payload_id: string | null
  content_hash: string
  permission_hash: string
  config_hash: string
  base_manifest_id: string | null
  expires_at: number
  consumed_at: number | null
  availability: string
}
type GateRow = { id: string; eval_run_id: string; policy_id: string; decision: string; values: string }
type JobRow = { id: string; status: string }
const completedParserInputSchema = z.object({
  version: z.literal(1),
  original: z.strictObject({
    root: SourceRefSchema,
    sourceEpoch: z.number().int().nonnegative().safe(),
    snapshotHash: Sha256Schema,
    inputHash: Sha256Schema
  }),
  policyEpoch: z.number().int().nonnegative().safe(),
  configurationHash: Sha256Schema,
  recipe: z.unknown(),
  parserHash: Sha256Schema,
  embedding: z.strictObject({ id: DomainIdSchema, epoch: DomainIdSchema, hash: Sha256Schema }).nullable(),
  persistenceScope: z.strictObject({ rootType: z.enum(['source', 'note']), rootId: z.string().min(1), lifecycle: z.string().min(1) }),
  scopeHash: Sha256Schema,
  retainedRevisionId: DomainIdSchema.optional()
})
const sessions = new WeakMap<Database.Database, string>()
function session(db: Database.Database): string {
  let id = sessions.get(db)
  if (!id) {
    id = uuidv7()
    sessions.set(db, id)
  }
  return id
}
function matchesGate(row: GateRow | null, digest: string): boolean {
  if (!row || row.decision !== 'pass') return false
  try {
    const value = JSON.parse(row.values)
    return value.encoding === 'health-gate-run-v1' && value.digest === digest
  } catch {
    return false
  }
}
function matchesPublishedGate(row: GateRow | null, prepared: PreparedGate): boolean {
  if (!row || row.decision !== 'pass' || row.eval_run_id !== prepared.input.evalRunId || row.policy_id !== prepared.input.policyVersion)
    return false
  try {
    return gateProofMatches(JSON.parse(row.values), prepared)
  } catch {
    return false
  }
}
function namespace(opened: OpenedRepresentationVault) {
  if (getSqlite() !== opened.connection || opened.connection.readonly) throw new Error('WRONG_VAULT')
  return assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
}
function assertRevisionOwner(db: Database.Database, actor: string, revisionId: string, row: { origin: string; author: string }): void {
  if (
    row.origin === 'human' &&
    row.author !== actor &&
    !db
      .prepare(
        `SELECT 1 FROM index_manifest_entries e JOIN index_publications p
    ON p.to_manifest_id=e.manifest_id WHERE e.revision_id=? AND p.availability='available' LIMIT 1`
      )
      .get(revisionId)
  )
    throw new Error('RESTRICTED')
}
const configuration = (db: Database.Database) =>
  hash({
    settings: jobConfigurationHash(db),
    recipes: db.prepare('SELECT * FROM processing_recipe_selection ORDER BY selector').all(),
    providers: db.prepare('SELECT id,enabled,deleted_at,updated_at FROM providers ORDER BY id').all()
  })
const decisionKey = (opened: OpenedRepresentationVault, actor: string, action: FrozenPreview['action'], idempotencyKey: string) =>
  JSON.stringify([encoding, opened.vaultId, actor, action, idempotencyKey])

/** No graph, new release table, model call, cleanup of source bytes or queue
 * implementation lives here. The existing store owns the active-pointer CAS. */
export class PublicationOwner {
  constructor(
    private readonly opened: OpenedRepresentationVault,
    private readonly actor: string
  ) {}
  private existingDecision(action: FrozenPreview['action'], idempotencyKey: string): { id: string } | undefined {
    const key = decisionKey(this.opened, this.actor, action, idempotencyKey),
      table = action === 'reject' ? 'index_candidate_decisions' : 'index_publications'
    // Pre-0066 deterministic v5 IDs are lookup-only legacy receipts. New IDs
    // always come from uuidv7(); no history is rewritten to pass a validator.
    return this.opened.connection
      .prepare(
        `SELECT id FROM ${table} WHERE actor=? AND
      (idempotency_key_hash=? OR (idempotency_key_hash IS NULL AND id=?)) LIMIT 1`
      )
      .get(this.actor, payloadHash(key), uuidv5(key, uuidv5.URL)) as { id: string } | undefined
  }
  candidateVersion(candidateId: string): number {
    DomainIdSchema.parse(candidateId)
    const db = this.opened.connection
    namespace(this.opened)
    const manifest = new RepresentationStore(this.opened).getManifest({ vaultId: this.opened.vaultId, id: candidateId }),
      access = createKnowledgeAccess(db, this.opened.vaultId)
    for (const root of manifest.roots) {
      const ref = SourceRefSchema.parse({ vaultId: this.opened.vaultId, entityType: root.rootType, entityId: root.rootId }),
        metadata = access.visibleMetadata(ref)
      if (
        !metadata ||
        metadata.private ||
        access.authorize({ rootRef: ref, purpose: 'semantic_judgment', sink: { type: 'local' } }).decision !== 'allowed'
      )
        throw new Error('RESTRICTED')
      const revision = db.prepare('SELECT origin,author FROM representation_revisions WHERE id=?').get(root.revisionId) as
        { origin: string; author: string } | undefined
      if (!revision) throw new Error('RESTRICTED')
      assertRevisionOwner(db, this.actor, root.revisionId, revision)
    }
    return (
      db
        .prepare(
          `SELECT (SELECT count(*) FROM quality_gate_runs g JOIN eval_runs r ON r.id=g.eval_run_id
      JOIN eval_plans p ON p.id=r.eval_plan_id WHERE p.candidate_manifest_id=?) +
      (SELECT count(*) FROM index_candidate_decisions WHERE candidate_manifest_id=?) n`
        )
        .get(candidateId, candidateId) as { n: number }
    ).n
  }
  /** Confirmed correction freshness only. This does not create a preview,
   * capture a write/send capability or change historical evaluation eligibility.
   * Other producers need their own complete proof; absence is never current. */
  async captureCandidateCurrentness(candidateId: string): Promise<() => CandidateCurrentness> {
    const opened = this.opened,
      db = opened.connection,
      unavailable = (reasonCode = 'NO_PAYLOAD'): CandidateCurrentness => ({ state: 'unavailable', reasonCodes: [reasonCode] }),
      stale = (reasonCode = 'STALE_INPUT'): CandidateCurrentness => ({ state: 'stale', reasonCodes: [reasonCode] }),
      current = (): CandidateCurrentness => ({ state: 'current', reasonCodes: [] }),
      manifest = new RepresentationStore(opened).getManifest({ vaultId: opened.vaultId, id: candidateId })
    namespace(opened)
    if (manifest.purpose !== 'health_correction') return () => unavailable('CANDIDATE_UNAVAILABLE')
    const readProducer = () =>
      db
        .prepare(
          `SELECT j.id,j.payload,j.result,p.preview_id,i.payload_hash,i.proof FROM draft_change_plans p
      JOIN draft_change_confirmations c ON c.preview_id=p.preview_id AND c.actor=p.actor
      JOIN change_previews v ON v.id=p.preview_id AND v.action='draft_change' AND v.consumed_at IS NOT NULL
      JOIN jobs j ON j.id=c.job_id AND j.kind='health.correction' AND j.status='done'
      LEFT JOIN job_input_proofs i ON i.job_id=j.id WHERE p.candidate_manifest_id=? AND p.actor=?`
        )
        .all(candidateId, this.actor) as {
        id: string
        payload: string
        result: string | null
        preview_id: string
        payload_hash: string | null
        proof: string | null
      }[]
    let provenProducer = false
    const failure = (cause: unknown): CandidateCurrentness =>
      provenProducer &&
      cause instanceof Error &&
      ['STALE_INPUT', 'STALE_PREVIEW', 'SOURCE_INTEGRITY', 'EMBEDDING_SPACE_UNVERIFIED', 'RECIPE_UNCONFIGURED'].includes(cause.message)
        ? stale()
        : unavailable()
    try {
      const rows = readProducer()
      if (rows.length !== 1) return () => unavailable()
      const row = rows[0],
        job = DraftCorrectionJobSchema.parse(JSON.parse(row.payload)),
        receipt = IndexCandidateReceiptSchema.parse(JSON.parse(row.result ?? 'null')),
        proof = completedParserInputSchema.parse(JSON.parse(row.proof ?? 'null'))
      if (
        job.vaultId !== opened.vaultId ||
        job.actor !== this.actor ||
        job.previewId !== row.preview_id ||
        row.payload_hash !== payloadHash(row.payload) ||
        receipt.manifest.vaultId !== opened.vaultId ||
        receipt.manifest.id !== candidateId ||
        receipt.memberHash !== manifest.memberHash ||
        manifest.baseManifestId !== (receipt.expectedActive?.manifest.id ?? null) ||
        receipt.configurationHash !== proof.configurationHash ||
        receipt.policyEpoch !== proof.policyEpoch ||
        hash(receipt.builtRoot) !== hash(proof.original.root) ||
        proof.retainedRevisionId !== undefined
      )
        return () => unavailable()
      provenProducer = true
      const { RepresentationDrafts } = await import('./drafts'),
        { canBuildDraftChange, createFrozenCorrectionInputCheck } = await import('./draftChanges'),
        { base, frozen } = new RepresentationDrafts(db, opened.vaultId, this.actor).readConfirmedChange(row.preview_id, row.id)
      if (
        !frozen.recipe ||
        !canBuildDraftChange(frozen) ||
        frozen.candidateManifestId !== candidateId ||
        receipt.recipeId !== frozen.recipe.id ||
        receipt.recipeRevision !== frozen.recipe.revision ||
        hash(receipt.expectedActive) !== hash(frozen.active) ||
        hash(proof.original) !== hash(frozen.original) ||
        proof.scopeHash !== parserJobScopeHash(frozen.original.root) ||
        hash(proof.recipe) !== hash(frozen.recipe) ||
        proof.configurationHash !== frozen.configurationHash ||
        proof.policyEpoch !== frozen.policyEpoch ||
        (proof.embedding?.id ?? null) !== (frozen.profile?.id ?? null) ||
        (proof.embedding?.epoch ?? null) !== frozen.compatibilityEpoch ||
        manifest.embeddingProfileId !== (frozen.profile?.id ?? null) ||
        manifest.compatibilityEpoch !== frozen.compatibilityEpoch ||
        payloadScopeKey(proof.persistenceScope) !== payloadScopeKey(base.scope) ||
        !manifest.roots.some((root) => root.revisionId === frozen.materialization.revisionId)
      )
        return () => unavailable()
      const assertInputsCurrent = createFrozenCorrectionInputCheck(opened, frozen),
        captured = await this.capture(candidateId, true),
        epochs = (values: readonly { revisionId: string; epoch: number }[]) =>
          hash([...values].sort((a, b) => a.revisionId.localeCompare(b.revisionId))),
        read = (): CandidateCurrentness => {
          namespace(opened)
          if (hash(readProducer()) !== hash(rows)) return unavailable()
          try {
            assertInputsCurrent()
            const parser = db.prepare('SELECT * FROM parser_profiles WHERE id=?').get(frozen.recipe!.config.parserProfileId),
              profile = proof.embedding
                ? (db.prepare('SELECT profile_hash FROM embedding_profiles WHERE id=?').get(proof.embedding.id) as
                    { profile_hash: string } | undefined)
                : null
            if (
              epochs(receipt.sourceEpochs) !== epochs(captured.sourceEpochs) ||
              receipt.strategyHash !== captured.strategyHash ||
              receipt.permissionHash !== captured.permissionHash ||
              !captured.originalProofs.some((original) => hash(original) === hash(proof.original)) ||
              hash(parser) !== proof.parserHash ||
              profile?.profile_hash !== proof.embedding?.hash ||
              captured.manifest.roots.some(
                (root, index) => !nativeObservationRevisionCurrent(opened, captured.roots[index], root.revisionId)
              )
            )
              return stale()
            captured.assertCurrent()
            if (
              !['candidate_ready', 'evaluating', 'gate_passed', 'gate_blocked', 'unconfigured', 'active', 'superseded'].includes(
                captured.manifest.state
              )
            )
              return stale()
            if (hash(receipt.expectedActive) !== hash(captured.active)) return stale('ACTIVE_BINDING_CHANGED')
            if (['active', 'superseded'].includes(captured.manifest.state)) return stale()
            return current()
          } catch (cause) {
            return failure(cause)
          }
        }
      return read
    } catch (cause) {
      namespace(opened)
      const result = failure(cause)
      return () => result
    }
  }
  private async capture(candidateId: string, requireIntegrity: boolean) {
    const opened = this.opened,
      db = opened.connection,
      identity = namespace(opened),
      store = new RepresentationStore(opened),
      manifest = store.getManifest({ vaultId: opened.vaultId, id: candidateId }),
      active = store.active(),
      access = createKnowledgeAccess(db, opened.vaultId)
    if (!active || !manifest.roots.length || manifest.roots.length > 20000 || !this.actor.trim()) throw new Error('CANDIDATE_UNAVAILABLE')
    const roots = manifest.roots.map((value) =>
        SourceRefSchema.parse({ vaultId: opened.vaultId, entityType: value.rootType, entityId: value.rootId })
      ),
      authorize = () => {
        for (const root of roots) {
          const metadata = access.visibleMetadata(root)
          if (
            !metadata ||
            metadata.private ||
            access.authorize({ rootRef: root, purpose: 'semantic_judgment', sink: { type: 'local' } }).decision !== 'allowed' ||
            access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } }).decision !== 'allowed'
          )
            throw new Error('RESTRICTED')
        }
      }
    authorize()
    const policy = access.policyStamp().epoch,
      permissionHash = indexPermissionHash(access, roots),
      configurationHash = configuration(db),
      originals: Awaited<ReturnType<typeof captureOriginal>>[] = []
    // Bounded file descriptors; every source is fully hashed before the CAS.
    for (let offset = 0; offset < roots.length; offset += 4)
      originals.push(...(await Promise.all(roots.slice(offset, offset + 4).map((root) => captureOriginal(opened, root)))))
    const sourceEpochs = manifest.roots.map((root, index) => {
        const row = db
            .prepare(
              'SELECT source_epoch,original_content_hash,availability,author,origin FROM representation_revisions WHERE id=? AND root_type=? AND root_id=?'
            )
            .get(root.revisionId, root.rootType, root.rootId) as
            { source_epoch: number; original_content_hash: string; availability: string; author: string; origin: string } | undefined,
          proof = originals[index].proof
        if (
          !row ||
          row.availability !== 'available' ||
          row.source_epoch !== proof.sourceEpoch ||
          row.original_content_hash !== proof.snapshotHash
        )
          throw new Error('STALE_INPUT')
        assertRevisionOwner(db, this.actor, root.revisionId, row)
        return { revisionId: root.revisionId, epoch: proof.sourceEpoch }
      }),
      strategyHash = (db.prepare('SELECT strategy_hash FROM index_manifests WHERE id=?').get(candidateId) as { strategy_hash: string })
        .strategy_hash,
      scopeHash = hash({ roots, sourceEpochs, originals: originals.map((value) => value.proof) }),
      expectedState = manifest.state,
      expectedCandidateVersion = this.candidateVersion(candidateId),
      assertCurrent = () => {
        if (namespace(opened) !== identity || access.policyStamp().epoch !== policy || configuration(db) !== configurationHash)
          throw new Error('STALE_PREVIEW')
        authorize()
        originals.forEach((original) => original.assertCurrent())
        if (indexPermissionHash(access, roots) !== permissionHash) throw new Error('STALE_PREVIEW')
        const fresh = store.getManifest(manifest.ref)
        if (
          fresh.memberHash !== manifest.memberHash ||
          fresh.state !== expectedState ||
          this.candidateVersion(candidateId) !== expectedCandidateVersion ||
          hash(store.active()) !== hash(active) ||
          (requireIntegrity && !validateIndexMembership(opened, fresh))
        )
          throw new Error('STALE_PREVIEW')
      }
    assertCurrent()
    return {
      manifest,
      active,
      roots,
      originalProofs: originals.map((original) => original.proof),
      sourceEpochs,
      strategyHash,
      permissionHash,
      configurationHash,
      scopeHash,
      expectedState,
      expectedCandidateVersion,
      identity,
      assertCurrent
    }
  }
  private gate(candidateId: string, baselineId: string): GateRow | null {
    return (
      (this.opened.connection
        .prepare(
          `SELECT g.id,g.eval_run_id,g.policy_id,g.decision,g."values" FROM quality_gate_runs g
      JOIN eval_runs r ON r.id=g.eval_run_id JOIN eval_plans p ON p.id=r.eval_plan_id
      WHERE p.candidate_manifest_id=? AND p.baseline_manifest_id=? ORDER BY g.rowid DESC LIMIT 1`
        )
        .get(candidateId, baselineId) as GateRow | undefined) ?? null
    )
  }
  private save(value: FrozenPreview) {
    const token = uuidv7(),
      now = Date.now(),
      expiresAt = now + TTL,
      db = this.opened.connection,
      parsed = previewSchema.parse({ ...value, session: session(db) }),
      payload = putDerivedPayload(db, scope(token), Buffer.from(JSON.stringify(parsed)))
    db.prepare(
      `INSERT INTO change_previews(id,action,base_manifest_id,content_hash,permission_hash,config_hash,impact_payload_id,payload_scope_key,expires_at,availability,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,'available',?)`
    ).run(
      token,
      value.action,
      value.baseManifestId,
      value.memberHash,
      value.permissionHash,
      value.strategyHash,
      payload,
      payloadScopeKey(scope(token)),
      expiresAt,
      now
    )
    return {
      previewToken: token,
      expiresAt,
      vaultId: value.vaultId,
      scopeHash: value.scopeHash,
      baseManifestId: value.baseManifestId,
      permissionHash: value.permissionHash,
      configurationHash: value.configurationHash
    }
  }
  private read(token: string, action: FrozenPreview['action'] | 'publication') {
    const actions = action === 'publication' ? ['publish', 'rollback'] : [action],
      identity = namespace(this.opened),
      row = this.opened.connection.prepare('SELECT * FROM change_previews WHERE id=?').get(token) as PreviewRow | undefined
    if (
      !row ||
      !actions.includes(row.action) ||
      row.availability !== 'available' ||
      !row.impact_payload_id ||
      row.payload_scope_key !== payloadScopeKey(scope(token))
    )
      throw new Error('PREVIEW_UNAVAILABLE')
    const bytes = readDerivedPayload(this.opened.connection, row.impact_payload_id, scope(token))
    if (!bytes || bytes.byteLength > 8 * 1024 * 1024) throw new Error('PREVIEW_UNAVAILABLE')
    const value = previewSchema.parse(JSON.parse(bytes.toString()))
    if (
      value.vaultId !== this.opened.vaultId ||
      value.actor !== this.actor ||
      value.namespace !== identity ||
      !actions.includes(value.action) ||
      value.memberHash !== row.content_hash ||
      value.permissionHash !== row.permission_hash ||
      value.strategyHash !== row.config_hash ||
      value.baseManifestId !== row.base_manifest_id
    )
      throw new Error('PREVIEW_UNAVAILABLE')
    return { row, value }
  }
  private impact(manifest: StoredManifest): ChangeImpact {
    const db = this.opened.connection
    return {
      sourceRefs: manifest.roots.map((root) =>
        SourceRefSchema.parse({ vaultId: this.opened.vaultId, entityType: root.rootType, entityId: root.rootId })
      ),
      semanticUnitIds: (
        db
          .prepare(
            `SELECT c.logical_unit_id id FROM retrieval_chunk_revisions c JOIN index_manifest_entries m ON m.revision_id=c.revision_id WHERE m.manifest_id=? ORDER BY c.id`
          )
          .all(manifest.ref.id) as { id: string }[]
      ).map((value) => value.id),
      projectionIds: (
        db
          .prepare(
            `SELECT e.projection_id id FROM index_revision_entries e JOIN manifest_projection_members m ON m.index_entry_id=e.id WHERE m.manifest_id=? ORDER BY e.id`
          )
          .all(manifest.ref.id) as { id: string }[]
      ).map((value) => value.id),
      indexIds: [manifest.ref.id],
      evidenceBundleIds: [],
      caseIds: [],
      caseCount: { state: 'unknown', value: null, reasonCode: 'PUBLICATION_CASE_IMPACT_NOT_COLLECTED' },
      citationCount: { state: 'unknown', value: null, reasonCode: 'PUBLICATION_CITATION_IMPACT_NOT_COLLECTED' },
      unencodedSpans: [],
      overrideConflicts: []
    }
  }
  /** A historical ingest may have intentionally served lexical-only content.
   * Check its actual retained decoder, immutable FTS input and (when present)
   * verified vector epoch; do not label an absent vector engine as complete. */
  private rollbackIntegrity(manifest: StoredManifest): boolean {
    const db = this.opened.connection,
      access = createKnowledgeAccess(db, this.opened.vaultId),
      store = new RepresentationStore(this.opened),
      binding = manifest.lexicalBinding,
      catalog = db.prepare('SELECT * FROM lexical_index_catalog WHERE id=?').get(binding.lexicalIndexId) as
        { generation: number; schema_hash: string; serialization_version: string; state: string } | undefined
    if (
      !catalog ||
      !['building', 'ready', 'retired'].includes(catalog.state) ||
      catalog.generation !== binding.generation ||
      catalog.schema_hash !== binding.schemaHash ||
      catalog.serialization_version !== binding.serializationVersion
    )
      return false
    let entries = 0
    for (const root of manifest.roots) {
      const request = {
          rootRef: SourceRefSchema.parse({ vaultId: this.opened.vaultId, entityType: root.rootType, entityId: root.rootId }),
          purpose: 'semantic_judgment' as const,
          sink: { type: 'local' as const }
        },
        scope = access.storedReadScope(request, root.revisionId)
      if (!scope) return false
      const authority = issuePreviewRevisionAuthority(root.revisionId, {
          connection: db,
          vaultId: this.opened.vaultId,
          scope,
          check: () => {
            if (hash(access.storedReadScope(request, root.revisionId)) !== hash(scope)) throw new Error('RESTRICTED')
          }
        }),
        revision = store.readSnapshotRevision({ vaultId: this.opened.vaultId, id: root.revisionId }, authority),
        units = revision.units.filter((value) => value.unit.enabled),
        lexical = db
          .prepare(
            `SELECT e.id,e.chunk_revision_id,e.serialization_version,e.actual_input_hash,e.fts_rowid,
          c.logical_unit_id,c.aux_payload_id,c.payload_scope_key FROM manifest_lexical_members m
          JOIN lexical_index_entries e ON e.id=m.lexical_entry_id
          JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
          WHERE m.manifest_id=? AND c.revision_id=? AND c.enabled=1 AND c.availability='available'
          AND e.state='ready' ORDER BY e.id`
          )
          .all(manifest.ref.id, root.revisionId) as {
          id: string
          chunk_revision_id: string
          serialization_version: string
          actual_input_hash: string
          fts_rowid: number | null
          logical_unit_id: string
          aux_payload_id: string | null
          payload_scope_key: string | null
        }[]
      if (
        revision.availability !== 'available' ||
        revision.legacy ||
        !revision.sourceIR ||
        !revision.artifactBytes ||
        !units.length ||
        lexical.length !== units.length ||
        new Set(lexical.map((value) => value.chunk_revision_id)).size !== units.length
      )
        return false
      const byId = new Map(units.map((value) => [value.chunkId, value]))
      for (const entry of lexical) {
        const unit = byId.get(entry.chunk_revision_id)
        if (
          !unit ||
          unit.text === null ||
          entry.serialization_version !== binding.serializationVersion ||
          entry.payload_scope_key !== payloadScopeKey(scope) ||
          entry.fts_rowid === null ||
          !db.prepare('SELECT rowid FROM rag_lexical_fts WHERE rowid=?').get(entry.fts_rowid)
        )
          return false
        const auxiliary = entry.aux_payload_id ? readDerivedPayload(db, entry.aux_payload_id, scope) : null
        if (
          !auxiliary ||
          serializeLexicalInput(binding.serializationVersion, unit.text, auxiliary.toString(), {
            unitId: entry.logical_unit_id,
            revisionId: root.revisionId
          }).inputHash !== entry.actual_input_hash
        )
          return false
      }
      entries += lexical.length
    }
    if (!entries || entries !== manifest.lexicalEntries.length) return false
    if (manifest.vectorBinding.state === 'available') {
      const row = db.prepare('SELECT profile FROM embedding_profiles WHERE id=?').get(manifest.vectorBinding.profileId) as
        { profile: string } | undefined
      if (!row) return false
      assertEmbeddingSpace(db, {
        profile: EmbeddingProfileSchema.parse(JSON.parse(row.profile)),
        epochId: manifest.vectorBinding.compatibilityEpoch
      })
      return validateIndexMembership(this.opened, manifest)
    }
    return manifest.projectionEntries.length === 0
  }
  private rollbackConflicts(manifest: StoredManifest, activeId: string) {
    const db = this.opened.connection,
      jobs = new Map<string, { job: JobRow; disclosed: boolean }>(),
      candidates = db
        .prepare('SELECT id FROM index_manifests WHERE base_manifest_id IN (?,?) OR id IN (?,?) ORDER BY id')
        .all(activeId, manifest.ref.id, activeId, manifest.ref.id) as { id: string }[]
    for (const candidate of candidates) {
      let disclosed = true
      try {
        this.candidateVersion(candidate.id)
      } catch {
        disclosed = false
      }
      for (const job of this.jobs(candidate.id)) jobs.set(job.id, { job, disclosed })
    }
    const roots = new Set(manifest.roots.map((root) => JSON.stringify([root.rootType, root.rootId])))
    // A pending guarded parser has no result/candidate yet. Its real stored
    // input proof, not an arbitrary JSON manifest field, binds it to the source.
    for (const row of db
      .prepare(
        `SELECT j.id,j.status,j.payload,p.payload_hash,p.proof FROM jobs j
      JOIN job_input_proofs p ON p.job_id=j.id ORDER BY j.id`
      )
      .iterate() as Iterable<{
      id: string
      status: string
      payload: string
      payload_hash: string
      proof: string
    }>) {
      try {
        const proof = JSON.parse(row.proof),
          source = SourceRefSchema.parse(proof.original?.root)
        if (
          proof.version === 1 &&
          source.vaultId === this.opened.vaultId &&
          payloadHash(row.payload) === row.payload_hash &&
          Sha256Schema.safeParse(proof.original?.snapshotHash).success &&
          roots.has(JSON.stringify([source.entityType, source.entityId]))
        )
          jobs.set(row.id, { job: { id: row.id, status: row.status }, disclosed: true })
      } catch {
        /* Unproven JSON never establishes a producer. */
      }
    }
    const observations = [...jobs.values()]
      .map(({ job, disclosed }) => {
        let live: boolean | 'unknown'
        try {
          live = isJobExecutionActive(db, job.id)
        } catch {
          live = 'unknown'
        }
        return { ...job, live, disclosed, unfinished: ['queued', 'running', 'paused'].includes(job.status) || live !== false }
      })
      .sort((a, b) => a.id.localeCompare(b.id))
    return {
      blocked: observations.some((value) => value.unfinished),
      jobIds: observations.filter((value) => value.unfinished && value.disclosed).map((value) => value.id),
      digest: hash(observations)
    }
  }
  private async previewRollback(
    input: HealthInput<'previewPublication'> & { target: { type: 'rollback'; rollbackToManifestId: string }; reason?: string }
  ): Promise<PublicationPreview> {
    const captured = await this.capture(input.target.rollbackToManifestId, false),
      db = this.opened.connection,
      store = new RepresentationStore(this.opened)
    if (captured.active.sequence !== input.expectedActiveSequence) throw new Error('STALE_INPUT')
    if (captured.manifest.state !== 'superseded') throw new Error('ROLLBACK_TARGET_UNAVAILABLE')
    let provenance: ReturnType<RepresentationStore['rollbackProvenance']> | null = null
    try {
      provenance = store.rollbackProvenance(captured.manifest.ref)
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'ROLLBACK_PUBLICATION_MISMATCH') throw error
    }
    const gateRow = provenance?.gateRun
        ? (db.prepare('SELECT id,eval_run_id,policy_id,decision,"values" FROM quality_gate_runs WHERE id=?').get(provenance.gateRun.id) as
            GateRow | undefined)
        : undefined,
      prepared =
        captured.manifest.purpose === 'health_correction' && gateRow
          ? await new QualityGates(this.opened, this.actor).prepare({
              vaultId: this.opened.vaultId,
              candidateManifestId: captured.manifest.ref.id,
              evalRunId: gateRow.eval_run_id,
              policyVersion: gateRow.policy_id
            })
          : null,
      gate: PublicationPreview['gate'] = prepared?.decision ?? {
        decision: captured.manifest.purpose === 'ingest' ? 'incomparable' : 'unconfigured',
        policyVersion: null,
        rules: [],
        caseVerdicts: [],
        reasons: [captured.manifest.purpose === 'ingest' ? 'INGEST_HISTORY_HAS_NO_QUALITY_GATE' : 'QUALITY_GATE_NOT_COLLECTED']
      }
    return db
      .transaction(() => {
        captured.assertCurrent()
        prepared?.assertCurrent()
        if (provenance && store.rollbackProvenance(captured.manifest.ref).publication.id !== provenance.publication.id)
          throw new Error('STALE_PREVIEW')
        const conflicts = this.rollbackConflicts(captured.manifest, captured.active.manifest.id),
          integrity = this.rollbackIntegrity(captured.manifest),
          reasons = [
            ...(!provenance ? ['ROLLBACK_PUBLICATION_MISMATCH'] : []),
            ...(!integrity ? ['ROLLBACK_INTEGRITY_FAILED'] : []),
            ...(conflicts.blocked ? ['ROLLBACK_CONFLICTING_WORK', 'CANCEL_CANDIDATE_AND_REPREVIEW'] : []),
            ...(captured.manifest.purpose === 'health_correction' &&
            (!prepared || prepared.decision.decision !== 'pass' || !matchesPublishedGate(gateRow ?? null, prepared))
              ? ['QUALITY_GATE_BLOCKED']
              : [])
          ],
          eligible = reasons.length === 0,
          preview = this.save({
            encoding,
            vaultId: this.opened.vaultId,
            actor: this.actor,
            namespace: captured.identity,
            action: 'rollback',
            candidateId: captured.manifest.ref.id,
            expectedState: captured.expectedState,
            expectedCandidateVersion: captured.expectedCandidateVersion,
            baseManifestId: captured.active.manifest.id,
            expectedSequence: captured.active.sequence,
            memberHash: captured.manifest.memberHash,
            strategyHash: captured.strategyHash,
            configurationHash: captured.configurationHash,
            permissionHash: captured.permissionHash,
            scopeHash: captured.scopeHash,
            roots: captured.roots,
            sourceEpochs: captured.sourceEpochs,
            gateRunId: gateRow?.id ?? null,
            evalRunId: gateRow?.eval_run_id ?? null,
            policyId: gateRow?.policy_id ?? null,
            gateDigest: prepared?.digest ?? null,
            reason: input.reason ?? null,
            rollback: { publicationId: provenance?.publication.id ?? null, eligible, conflictHash: conflicts.digest }
          })
        return {
          ...preview,
          fromManifestId: captured.active.manifest.id,
          toManifestId: captured.manifest.ref.id,
          expectedActiveSequence: captured.active.sequence,
          gate,
          integrity: integrity ? ('complete' as const) : ('failed' as const),
          impact: this.impact(captured.manifest),
          action: 'rollback' as const,
          rollbackEligibility:
            eligible && provenance
              ? { state: 'eligible' as const, publicationId: provenance.publication.id, conflictingJobIds: [], reasons: [] }
              : {
                  state: 'blocked' as const,
                  publicationId: provenance?.publication.id ?? null,
                  conflictingJobIds: conflicts.jobIds,
                  reasons
                }
        }
      })
      .immediate()
  }
  /** A revision selector may identify only one actual published generation.
   * Ambiguous history requires an exact manifest selection through the existing
   * publication endpoint; it never silently rolls back an arbitrary library. */
  async previewHistoryRestore(raw: Extract<HealthInput<'previewGovernance'>, { type: 'history_restore' }>): Promise<PublicationPreview> {
    const action = healthInputs.previewGovernance.parse(raw)
    if (action.type !== 'history_restore') throw new Error('INVALID_INPUT')
    if (action.vaultId !== this.opened.vaultId || action.ref.vaultId !== this.opened.vaultId) throw new Error('WRONG_VAULT')
    namespace(this.opened)
    const db = this.opened.connection,
      active = new RepresentationStore(this.opened).active(),
      access = createKnowledgeAccess(db, this.opened.vaultId),
      visible = access.visibleMetadata(action.ref)
    if (
      !visible ||
      visible.private ||
      access.authorize({ rootRef: action.ref, purpose: 'semantic_judgment', sink: { type: 'local' } }).decision !== 'allowed'
    )
      throw new Error('RESTRICTED')
    if (!active) throw new Error('STALE_INPUT')
    const candidates = db
      .prepare(
        `SELECT DISTINCT m.id FROM index_manifests m JOIN index_manifest_entries e ON e.manifest_id=m.id
       JOIN index_publications p ON p.to_manifest_id=m.id AND p.availability='available'
       JOIN representation_revisions r ON r.id=e.revision_id
       WHERE m.state='superseded' AND r.availability='available'
       AND e.root_type=? AND e.root_id=? AND e.revision_id=? AND r.root_type=e.root_type AND r.root_id=e.root_id
       ORDER BY m.id LIMIT 2`
      )
      .all(action.ref.entityType, action.ref.entityId, action.revisionId) as { id: string }[]
    if (!candidates.length) throw new Error('NOT_FOUND')
    if (candidates.length !== 1) throw new Error('DRAFT_CONFLICT')
    return this.previewRollback({
      vaultId: this.opened.vaultId,
      target: { type: 'rollback', rollbackToManifestId: candidates[0].id },
      expectedActiveSequence: active.sequence,
      reason: action.reason
    })
  }
  async previewPublication(raw: HealthInput<'previewPublication'>): Promise<PublicationPreview> {
    const input = healthInputs.previewPublication.parse(raw)
    if (input.vaultId !== this.opened.vaultId) throw new Error('WRONG_VAULT')
    if (input.target.type === 'rollback') return this.previewRollback({ ...input, target: input.target })
    const captured = await this.capture(input.target.candidateManifestId, false)
    if (
      captured.active.sequence !== input.expectedActiveSequence ||
      captured.manifest.baseManifestId !== captured.active.manifest.id ||
      captured.manifest.purpose !== 'health_correction' ||
      !['candidate_ready', 'evaluating', 'gate_passed', 'gate_blocked', 'unconfigured'].includes(captured.manifest.state)
    )
      throw new Error('STALE_INPUT')
    const gateRow = this.gate(captured.manifest.ref.id, captured.active.manifest.id),
      prepared = gateRow
        ? await new QualityGates(this.opened, this.actor).prepare({
            vaultId: this.opened.vaultId,
            candidateManifestId: captured.manifest.ref.id,
            evalRunId: gateRow.eval_run_id,
            policyVersion: gateRow.policy_id
          })
        : null,
      gate =
        prepared?.decision.decision === 'pass' && !matchesGate(gateRow, prepared.digest)
          ? { ...prepared.decision, decision: 'blocked' as const, reasons: [...prepared.decision.reasons, 'GATE_ASSESSMENT_STALE'] }
          : (prepared?.decision ?? {
              decision: 'unconfigured' as const,
              policyVersion: null,
              rules: [],
              caseVerdicts: [],
              reasons: ['QUALITY_GATE_NOT_COLLECTED']
            })
    return this.opened.connection
      .transaction(() => {
        captured.assertCurrent()
        prepared?.assertCurrent()
        const preview = this.save({
          encoding,
          vaultId: this.opened.vaultId,
          actor: this.actor,
          namespace: captured.identity,
          action: 'publish',
          candidateId: captured.manifest.ref.id,
          expectedState: captured.expectedState,
          expectedCandidateVersion: captured.expectedCandidateVersion,
          baseManifestId: captured.active.manifest.id,
          expectedSequence: captured.active.sequence,
          memberHash: captured.manifest.memberHash,
          strategyHash: captured.strategyHash,
          configurationHash: captured.configurationHash,
          permissionHash: captured.permissionHash,
          scopeHash: captured.scopeHash,
          roots: captured.roots,
          sourceEpochs: captured.sourceEpochs,
          gateRunId: gateRow?.id ?? null,
          evalRunId: gateRow?.eval_run_id ?? null,
          policyId: gateRow?.policy_id ?? null,
          gateDigest: prepared?.digest ?? null,
          reason: null
        })
        return {
          ...preview,
          fromManifestId: captured.active.manifest.id,
          toManifestId: captured.manifest.ref.id,
          expectedActiveSequence: captured.active.sequence,
          gate,
          integrity: validateIndexMembership(this.opened, captured.manifest) ? ('complete' as const) : ('failed' as const),
          impact: this.impact(captured.manifest),
          action: 'publish' as const
        }
      })
      .immediate()
  }
  async confirmPublication(raw: HealthInput<'confirmPublication'>): Promise<PublicationResult> {
    const input = healthInputs.confirmPublication.parse(raw),
      { row, value } = this.read(input.previewToken, 'publication'),
      db = this.opened.connection,
      rollingBack = value.action === 'rollback',
      id = this.existingDecision(value.action, input.idempotencyKey)?.id ?? uuidv7(),
      existing = db
        .prepare('SELECT preview_id,actor,from_manifest_id,to_manifest_id,rollback_of FROM index_publications WHERE id=?')
        .get(id) as
        { preview_id: string; actor: string; from_manifest_id: string; to_manifest_id: string; rollback_of: string | null } | undefined
    if (existing) {
      if (
        existing.preview_id !== input.previewToken ||
        existing.actor !== this.actor ||
        existing.from_manifest_id !== value.baseManifestId ||
        existing.to_manifest_id !== value.candidateId ||
        existing.rollback_of !== (value.rollback?.publicationId ?? null)
      )
        throw new Error('IDEMPOTENCY_CONFLICT')
      return { fromManifestId: value.baseManifestId, toManifestId: value.candidateId, sequence: value.expectedSequence + 1, auditId: id }
    }
    if (row.consumed_at !== null || row.expires_at <= Date.now() || value.session !== session(db)) throw new Error('STALE_PREVIEW')
    try {
      const captured = await this.capture(value.candidateId, !rollingBack),
        gateRequired = !rollingBack || captured.manifest.purpose === 'health_correction'
      if (
        captured.expectedState !== value.expectedState ||
        captured.expectedCandidateVersion !== value.expectedCandidateVersion ||
        captured.scopeHash !== value.scopeHash ||
        captured.permissionHash !== value.permissionHash ||
        captured.configurationHash !== value.configurationHash ||
        captured.active.manifest.id !== value.baseManifestId ||
        captured.active.sequence !== value.expectedSequence ||
        captured.manifest.memberHash !== value.memberHash ||
        captured.strategyHash !== value.strategyHash ||
        (gateRequired && (!value.gateRunId || !value.evalRunId || !value.policyId || !value.gateDigest))
      )
        throw new Error('STALE_PREVIEW')
      const prepared = gateRequired
          ? await new QualityGates(this.opened, this.actor).prepare({
              vaultId: this.opened.vaultId,
              candidateManifestId: value.candidateId,
              evalRunId: value.evalRunId!,
              policyVersion: value.policyId!
            })
          : null,
        gate = rollingBack
          ? (db.prepare('SELECT id,eval_run_id,policy_id,decision,"values" FROM quality_gate_runs WHERE id=?').get(value.gateRunId) as
              GateRow | undefined)
          : this.gate(value.candidateId, value.baseManifestId)
      if (
        gateRequired &&
        (!prepared ||
          prepared.decision.decision !== 'pass' ||
          prepared.digest !== value.gateDigest ||
          gate?.id !== value.gateRunId ||
          !(rollingBack ? matchesPublishedGate(gate ?? null, prepared) : matchesGate(gate ?? null, prepared.digest)))
      )
        throw new Error('QUALITY_GATE_BLOCKED')
      const assertRollback = () => {
        if (!rollingBack) return
        const frozen = value.rollback
        if (!frozen?.eligible || !frozen.publicationId) throw new Error('ROLLBACK_BLOCKED')
        const provenance = new RepresentationStore(this.opened).rollbackProvenance(captured.manifest.ref),
          conflicts = this.rollbackConflicts(captured.manifest, captured.active.manifest.id)
        if (
          provenance.publication.id !== frozen.publicationId ||
          (captured.manifest.purpose === 'health_correction' && provenance.gateRun?.id !== value.gateRunId)
        )
          throw new Error('STALE_PREVIEW')
        if (conflicts.blocked || conflicts.digest !== frozen.conflictHash) throw new Error('ROLLBACK_CONFLICTING_WORK')
        if (!this.rollbackIntegrity(captured.manifest)) throw new Error('ROLLBACK_INTEGRITY_FAILED')
      }
      const result = db
        .transaction(() => {
          if (this.existingDecision(value.action, input.idempotencyKey)) throw new Error('PUBLICATION_CONFIRMATION_RACED')
          captured.assertCurrent()
          prepared?.assertCurrent()
          assertRollback()
          const stored = db
            .prepare('SELECT consumed_at,expires_at,availability FROM change_previews WHERE id=?')
            .get(input.previewToken) as PreviewRow
          if (stored.consumed_at !== null || stored.expires_at <= Date.now() || stored.availability !== 'available')
            throw new Error('STALE_PREVIEW')
          const published = new RepresentationStore(this.opened).activate(
            {
              publication: { vaultId: this.opened.vaultId, id },
              manifest: captured.manifest.ref,
              expectedActive: captured.active,
              proof: {
                memberHash: value.memberHash,
                strategyHash: value.strategyHash,
                permissionHash: value.permissionHash,
                policyEpoch: createKnowledgeAccess(db, this.opened.vaultId).policyStamp().epoch,
                sourceEpochs: value.sourceEpochs
              },
              actor: this.actor,
              reasonCode: rollingBack ? 'HEALTH_CONTENT_ROLLED_BACK' : 'HEALTH_CANDIDATE_PUBLISHED',
              gateRun: gateRequired ? { vaultId: this.opened.vaultId, id: value.gateRunId! } : null,
              preview: { vaultId: this.opened.vaultId, id: input.previewToken },
              rollbackOf: rollingBack ? { vaultId: this.opened.vaultId, id: value.rollback!.publicationId! } : null,
              idempotencyKeyHash: payloadHash(decisionKey(this.opened, this.actor, value.action, input.idempotencyKey))
            },
            {
              validate: () => {
                captured.assertCurrent()
                prepared?.assertCurrent()
                assertRollback()
                return true
              }
            }
          )
          return { fromManifestId: value.baseManifestId, toManifestId: value.candidateId, sequence: published.sequence, auditId: id }
        })
        .immediate()
      notifyHealthCommit('publication', this.opened.vaultId, [value.candidateId])
      return result
    } catch (error) {
      if (this.existingDecision(value.action, input.idempotencyKey)) return this.confirmPublication(input)
      throw error
    }
  }
  private jobs(candidateId: string): JobRow[] {
    const db = this.opened.connection,
      ids = new Set(
        (
          db
            .prepare(
              `SELECT c.job_id id FROM draft_change_confirmations c
      JOIN draft_change_plans p ON p.preview_id=c.preview_id WHERE p.candidate_manifest_id=?`
            )
            .all(candidateId) as { id: string }[]
        ).map((value) => value.id)
      )
    const manifest = new RepresentationStore(this.opened).getManifest({ vaultId: this.opened.vaultId, id: candidateId })
    for (const row of db
      .prepare(
        `SELECT j.id,j.payload,j.result,p.payload_hash,p.proof FROM jobs j JOIN job_input_proofs p ON p.job_id=j.id
      WHERE json_extract(CASE WHEN json_valid(j.result) THEN j.result ELSE 'null' END,'$.manifest.id')=?`
      )
      .all(candidateId) as { id: string; payload: string; result: string; payload_hash: string; proof: string }[]) {
      try {
        const receipt = IndexCandidateReceiptSchema.parse(JSON.parse(row.result)),
          proof = JSON.parse(row.proof),
          source = proof.original?.root
        if (
          receipt.manifest.vaultId === this.opened.vaultId &&
          receipt.memberHash === manifest.memberHash &&
          payloadHash(row.payload) === row.payload_hash &&
          receipt.configurationHash === proof.configurationHash &&
          source?.vaultId === receipt.builtRoot.vaultId &&
          source.entityType === receipt.builtRoot.entityType &&
          source.entityId === receipt.builtRoot.entityId
        )
          ids.add(row.id)
      } catch {
        /* A lookalike JSON result is not a candidate producer. */
      }
    }
    if ((db.prepare('PRAGMA table_info(eval_runs)').all() as { name: string }[]).some((value) => value.name === 'job_id'))
      for (const row of db
        .prepare(
          `SELECT r.job_id id FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE p.candidate_manifest_id=? AND r.job_id IS NOT NULL`
        )
        .all(candidateId) as { id: string }[])
        ids.add(row.id)
    return [...ids].flatMap((id) => {
      const row = db.prepare('SELECT id,status FROM jobs WHERE id=?').get(id) as JobRow | undefined
      return row ? [row] : []
    })
  }
  private pins(candidateId: string) {
    return this.opened.connection
      .prepare('SELECT owner_type kind,count(*) count FROM index_pins WHERE manifest_id=? GROUP BY owner_type ORDER BY owner_type')
      .all(candidateId) as { kind: 'candidate' | 'reader' | 'history' | 'evaluation' | 'active'; count: number }[]
  }
  async previewRejection(raw: HealthInput<'previewRejection'>): Promise<RejectionPreview> {
    const input = healthInputs.previewRejection.parse(raw)
    if (input.vaultId !== this.opened.vaultId) throw new Error('WRONG_VAULT')
    const captured = await this.capture(input.candidateManifestId, false)
    if (
      captured.active.manifest.id === input.candidateManifestId ||
      captured.manifest.purpose !== 'health_correction' ||
      ['active', 'superseded', 'rejecting', 'rejected'].includes(captured.manifest.state)
    )
      throw new Error('CANDIDATE_NOT_REJECTABLE')
    if (captured.expectedCandidateVersion !== input.expectedCandidateVersion) throw new Error('STALE_INPUT')
    return this.opened.connection
      .transaction(() => {
        captured.assertCurrent()
        const preview = this.save({
            encoding,
            vaultId: this.opened.vaultId,
            actor: this.actor,
            namespace: captured.identity,
            action: 'reject',
            candidateId: captured.manifest.ref.id,
            expectedState: captured.expectedState,
            expectedCandidateVersion: captured.expectedCandidateVersion,
            baseManifestId: captured.active.manifest.id,
            expectedSequence: captured.active.sequence,
            memberHash: captured.manifest.memberHash,
            strategyHash: captured.strategyHash,
            configurationHash: captured.configurationHash,
            permissionHash: captured.permissionHash,
            scopeHash: captured.scopeHash,
            roots: captured.roots,
            sourceEpochs: captured.sourceEpochs,
            gateRunId: null,
            evalRunId: null,
            policyId: null,
            gateDigest: null,
            reason: input.reason ?? null
          }),
          pins = this.pins(input.candidateManifestId)
        return {
          ...preview,
          candidateManifestId: input.candidateManifestId,
          expectedCandidateVersion: input.expectedCandidateVersion,
          jobsToCancel: this.jobs(input.candidateManifestId)
            .filter((value) => ['queued', 'running', 'paused'].includes(value.status))
            .map((value) => value.id),
          retainedPins: pins.filter(
            (value): value is { kind: 'reader' | 'history' | 'evaluation' | 'active'; count: number } => value.kind !== 'candidate'
          ),
          releasablePins: pins.find((value) => value.kind === 'candidate')?.count ?? 0,
          reason: input.reason ?? null
        }
      })
      .immediate()
  }
  private settle(candidateId: string, auditId: string): RejectionResult {
    const db = this.opened.connection
    return db
      .transaction((): RejectionResult => {
        namespace(this.opened)
        const store = new RepresentationStore(this.opened),
          manifest = store.getManifest({ vaultId: this.opened.vaultId, id: candidateId }),
          active = store.active()
        if (!active || active.manifest.id === candidateId || !['rejecting', 'rejected'].includes(manifest.state))
          throw new Error('CANDIDATE_NOT_REJECTABLE')
        let waiting = false
        for (const job of this.jobs(candidateId)) {
          if (['queued', 'running', 'paused'].includes(job.status)) {
            waiting = true
            break
          }
          try {
            if (typeof isJobExecutionActive !== 'function' || isJobExecutionActive(db, job.id)) waiting = true
          } catch {
            waiting = true
          }
        }
        if (!waiting && manifest.state === 'rejecting')
          db.prepare("UPDATE index_manifests SET state='rejected' WHERE id=? AND state='rejecting'").run(candidateId)
        if (!waiting) store.releaseCandidatePin(manifest.ref)
        const retainedPinCount = this.pins(candidateId)
          .filter((value) => value.kind !== 'candidate')
          .reduce((sum, value) => sum + value.count, 0)
        return {
          candidateId,
          state: waiting ? 'rejecting' : 'rejected',
          auditId,
          activeManifestId: active.manifest.id,
          cleanup: waiting ? 'waiting_for_safe_cancel' : retainedPinCount ? 'retained_by_pins' : 'delayed_reclaim',
          retainedPinCount
        }
      })
      .immediate()
  }
  async confirmRejection(raw: HealthInput<'confirmRejection'>): Promise<RejectionResult> {
    const input = healthInputs.confirmRejection.parse(raw),
      { row, value } = this.read(input.previewToken, 'reject'),
      db = this.opened.connection,
      id = this.existingDecision('reject', input.idempotencyKey)?.id ?? uuidv7(),
      existing = db.prepare('SELECT candidate_manifest_id,preview_id,actor FROM index_candidate_decisions WHERE id=?').get(id) as
        { candidate_manifest_id: string; preview_id: string; actor: string } | undefined
    if (existing) {
      if (
        existing.preview_id !== input.previewToken ||
        existing.actor !== this.actor ||
        existing.candidate_manifest_id !== value.candidateId
      )
        throw new Error('IDEMPOTENCY_CONFLICT')
      return this.settle(value.candidateId, id)
    }
    if (row.consumed_at !== null || row.expires_at <= Date.now() || value.session !== session(db)) throw new Error('STALE_PREVIEW')
    try {
      const captured = await this.capture(value.candidateId, false),
        effects: (() => void)[] = []
      if (
        captured.expectedState !== value.expectedState ||
        captured.expectedCandidateVersion !== value.expectedCandidateVersion ||
        captured.scopeHash !== value.scopeHash ||
        captured.permissionHash !== value.permissionHash ||
        captured.configurationHash !== value.configurationHash ||
        captured.active.manifest.id !== value.baseManifestId ||
        captured.active.sequence !== value.expectedSequence
      )
        throw new Error('STALE_PREVIEW')
      db.transaction(() => {
        if (this.existingDecision('reject', input.idempotencyKey)) throw new Error('PUBLICATION_CONFIRMATION_RACED')
        captured.assertCurrent()
        consumeChangePreview(this.opened.connection, 'reject', input.previewToken, Date.now())
        if (
          db.prepare("UPDATE index_manifests SET state='rejecting' WHERE id=? AND state=?").run(value.candidateId, value.expectedState)
            .changes !== 1
        )
          throw new Error('STALE_PREVIEW')
        const reasonScope = { ownerType: 'artifact' as const, ownerId: `index_candidate_decision:${id}` as const, lifecycle: encoding },
          reasonPayload = value.reason ? putDerivedPayload(db, reasonScope, Buffer.from(value.reason)) : null
        db.prepare(
          `INSERT INTO index_candidate_decisions(id,candidate_manifest_id,action,from_state,to_state,preview_id,actor,reason,payload_scope_key,reason_payload_id,availability,created_at,idempotency_key_hash)
        VALUES(?,?,'reject',?,'rejecting',?,?,'CANDIDATE_REJECTED',?,?,'available',?,?)`
        ).run(
          id,
          value.candidateId,
          value.expectedState,
          input.previewToken,
          this.actor,
          reasonPayload ? payloadScopeKey(reasonScope) : null,
          reasonPayload,
          Date.now(),
          payloadHash(decisionKey(this.opened, this.actor, 'reject', input.idempotencyKey))
        )
        for (const job of this.jobs(value.candidateId))
          if (['queued', 'running', 'paused'].includes(job.status)) cancelJob(job.id, (effect) => effects.push(effect))
      }).immediate()
      effects.forEach((effect) => effect())
      const result = this.settle(value.candidateId, id)
      installPublicationRecovery(this.opened, this.actor)
      notifyHealthCommit('candidate', this.opened.vaultId, [value.candidateId])
      return result
    } catch (error) {
      if (this.existingDecision('reject', input.idempotencyKey)) return this.confirmRejection(input)
      throw error
    }
  }
  recoverRejections(): RejectionResult[] {
    namespace(this.opened)
    return (
      this.opened.connection
        .prepare(
          `SELECT d.id,d.candidate_manifest_id FROM index_candidate_decisions d
      JOIN index_manifests m ON m.id=d.candidate_manifest_id WHERE d.action='reject' AND d.actor=? AND m.state='rejecting' ORDER BY d.rowid`
        )
        .all(this.actor) as { id: string; candidate_manifest_id: string }[]
    ).map((row) => this.settle(row.candidate_manifest_id, row.id))
  }
}

const recovery = new WeakMap<Database.Database, Map<string, () => void>>()
/** Called by Main startup and after an explicitly confirmed rejection. It only
 * resumes that durable action; a candidate is never rejected by observation. */
export function installPublicationRecovery(opened: OpenedRepresentationVault, actor: string): void {
  namespace(opened)
  let actors = recovery.get(opened.connection)
  if (!actors) {
    actors = new Map()
    recovery.set(opened.connection, actors)
  }
  if (actors.has(actor)) return
  let queued = false,
    disposed = false,
    retry: ReturnType<typeof setTimeout> | null = null
  const run = () => {
      if (queued || disposed) return
      if (retry) {
        clearTimeout(retry)
        retry = null
      }
      queued = true
      setImmediate(() => {
        queued = false
        if (disposed || !opened.connection.open || getSqlite() !== opened.connection) return
        let waiting: boolean
        try {
          waiting = new PublicationOwner(opened, actor).recoverRejections().some((value) => value.state === 'rejecting')
        } catch {
          /* Retain rejecting and all pins until proof is available. */
          waiting = true
        }
        // The queue can emit canceled before its real execution finally exits.
        // Poll only a previously confirmed action, with no model/job restart.
        if (waiting && !disposed) {
          retry = setTimeout(run, 1000)
          retry.unref()
        }
      })
    },
    off = onMainEvent('jobs:changed', run),
    close = onDatabaseClosing((connection) => {
      if (connection === opened.connection) {
        dispose()
        actors!.delete(actor)
      }
    }),
    dispose = () => {
      disposed = true
      if (retry) {
        clearTimeout(retry)
        retry = null
      }
      off()
      close()
    }
  actors.set(actor, dispose)
  run()
}
