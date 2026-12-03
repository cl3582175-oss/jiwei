import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import type {
  DraftInfo,
  DraftView,
  DraftResult,
  HealthPatch,
  SourceRef,
  ParsingWorkspace,
  ParsingRevision,
  OverrideConflict
} from '@shared/knowledgeHealth'
import {
  EpochSchema,
  DomainIdSchema,
  SourceRefSchema,
  ManualBoundaryConstraintSchema,
  sameSource,
  type ManualBoundaryConstraint,
  type SourceSpanRef
} from '@shared/ragCore'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload, type RootPayloadScope } from '../../db/derivedPayloads'
import { RepresentationStore } from '../ai/representationStore'
import { qualifySpan, structuralSpan } from '../ai/representationEncoding'
import { authorizedPayloadScope, createKnowledgeAccess, type KnowledgeAccess } from './access'
import { authorizePreviewRevision } from './previewPolicy'
import { validateDraftPatches, validateInheritedDraftPatches, mapPatchSpans, type ValidatedDraftPatch } from './draftValidation'
import { prepareConstraintReplay, type ReplayedPatch } from './overridePatches'
import { createSourceTextMap } from '../../lib/sourceSpans'
import { isDeepStrictEqual } from 'node:util'
import {
  readOverridePlan,
  readOverrideSnapshot,
  rebaseBindingHash,
  mapBoundary,
  type PlanRow,
  type RebaseSnapshot
} from './overrideSnapshots'
import { validateResolvedSnapshot } from './overrideValidation'
import { captureHumanMediaCueAuthority, assertHumanMediaCueCurrent } from './humanMediaCue'
import { captureSpeakerReferenceState } from './speakerReferences'
import { healthPageStart, nextHealthCursor } from './healthPages'
import { materializeDraft } from './draftMaterialization'
import { createDraftChangePreview, confirmDraftChange, readFrozenDraftChange, type DraftChangeRow } from './draftChanges'

const adoptionSchema = z.strictObject({
  rebaseId: DomainIdSchema,
  version: EpochSchema,
  editId: DomainIdSchema,
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  bindingHash: z.string().regex(/^[a-f0-9]{64}$/),
  operations: z.array(DomainIdSchema).max(200),
  normalized: z.array(z.strictObject({ operationId: DomainIdSchema, boundaries: z.array(z.unknown()).max(200) })).max(200)
})
type DraftAdoption = Omit<z.infer<typeof adoptionSchema>, 'normalized'> & {
  normalized: { operationId: string; boundaries: ManualBoundaryConstraint[] }[]
}
const adoptInput = z.strictObject({
  ref: SourceRefSchema,
  candidateRevisionId: DomainIdSchema,
  rebaseId: DomainIdSchema,
  expectedVersion: EpochSchema
})

type DraftRow = {
  id: string
  base_revision_id: string
  base_content_hash: string
  patches_payload_id: string | null
  payload_scope_key: string
  edit_sequence: number
  author: string
  state: string
  availability: string
}
const snapshotSchema = z.strictObject({
  version: z.literal('health-draft-v1'),
  patches: z.array(z.unknown()).max(200),
  constraintIds: z.array(DomainIdSchema).max(200),
  affectedUnitIds: z.array(DomainIdSchema),
  undo: z.array(EpochSchema),
  redo: z.array(EpochSchema),
  adoption: adoptionSchema.optional()
})
type Snapshot = Omit<z.infer<typeof snapshotSchema>, 'patches' | 'adoption'> & { patches: HealthPatch[]; adoption?: DraftAdoption }
const empty = (): Snapshot => ({ version: 'health-draft-v1', patches: [], constraintIds: [], affectedUnitIds: [], undo: [], redo: [] })
export type SavedDraftConstraint = ValidatedDraftPatch & {
  constraintId: string
  revisionId: string
  draftId: string
  editSequence: number
  author: string
  reason: string
  beforeHash: string
  provenance?: {
    rebaseId: string
    rebaseVersion: number
    sourceConstraintId: string
    sourceRevisionId: string
    originalConstraintId: string
    originalAuthor: string
    originalBeforeHash: string
  }
}
export type RebaseRevision = ReturnType<RepresentationDrafts['readRebaseRevision']>
export type RebaseConstraintGroup = { base: RebaseRevision; patches: HealthPatch[]; constraints: SavedDraftConstraint[] }
export type RebaseSource = RebaseConstraintGroup & {
  draftId: string | null
  editSequence: number | null
  groups: RebaseConstraintGroup[]
}
type AdoptionContext = {
  plan: PlanRow
  snapshot: RebaseSnapshot
  latestVersion: number
  latestCanceled: boolean
  patches: HealthPatch[]
  normalized: Map<string, ManualBoundaryConstraint[]>
  ancestors: ReadonlySet<string>
  originIds: ReadonlySet<string>
  origins: Map<string, SavedDraftConstraint>
}

/** Main-owned durable draft service. Creating this owner checks the real opened
 * vault registry; neither metadata visibility nor a caller-provided grant suffices. */
export class RepresentationDrafts {
  private readonly access: KnowledgeAccess
  private readonly store: RepresentationStore
  constructor(
    private readonly connection: Database.Database,
    private readonly vaultId: string,
    private readonly author: string
  ) {
    if (!author) throw new Error('RESTRICTED')
    this.access = createKnowledgeAccess(connection, vaultId)
    this.store = new RepresentationStore({ connection, vaultId })
  }
  workspace(raw: HealthInput<'loadParsingWorkspace'>): ParsingWorkspace {
    const parsed = healthInputs.loadParsingWorkspace.safeParse(raw)
    if (!parsed.success) throw new Error('INVALID_INPUT')
    return this.connection.transaction(() => {
      const input = parsed.data
      if (input.ref.vaultId !== this.vaultId) throw new Error('WRONG_VAULT')
      this.authorize(input.ref)
      const { entityType, entityId } = input.ref,
        epoch = this.connection
          .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
          .get(entityType, entityId) as { epoch: number } | undefined
      if (!epoch) throw new Error('STALE_INPUT')
      const membership = this.connection
          .prepare(
            `SELECT count(*) n,max(id) latest FROM representation_revisions
        WHERE root_type=? AND root_id=? AND origin IN ('machine','human') AND availability='available' AND deleted_at IS NULL`
          )
          .get(entityType, entityId) as { n: number; latest: string | null },
        digest = payloadHash(
          JSON.stringify([
            'parsing-workspace',
            this.vaultId,
            this.author,
            input.ref,
            epoch.epoch,
            this.access.policyStamp().epoch,
            membership,
            input.pageSize
          ])
        ),
        window = healthPageStart(this.connection, digest, input.cursor),
        rows = this.connection
          .prepare(
            `SELECT r.id,r.parent_revision_id,r.origin,r.source_epoch,r.created_at,
          d.id draft_id,d.edit_sequence draft_sequence,pd.id parent_draft_id,pd.edit_sequence parent_draft_sequence
          FROM representation_revisions r
          LEFT JOIN representation_drafts d ON d.base_revision_id=r.id AND d.author=? AND d.state='draft' AND d.deleted_at IS NULL
          LEFT JOIN representation_revisions p ON p.id=r.parent_revision_id AND p.root_type=r.root_type AND p.root_id=r.root_id
          LEFT JOIN representation_drafts pd ON pd.base_revision_id=p.id AND pd.author=? AND pd.state='draft' AND pd.deleted_at IS NULL
          WHERE r.root_type=? AND r.root_id=? AND r.origin IN ('machine','human') AND r.availability='available' AND r.deleted_at IS NULL
          ORDER BY r.created_at DESC,r.id DESC LIMIT ? OFFSET ?`
          )
          .all(this.author, this.author, entityType, entityId, input.pageSize, window.offset) as {
          id: string
          parent_revision_id: string | null
          origin: 'machine' | 'human'
          source_epoch: number
          created_at: number
          draft_id: string | null
          draft_sequence: number | null
          parent_draft_id: string | null
          parent_draft_sequence: number | null
        }[],
        items: ParsingRevision[] = rows.map((row) => ({
          revisionId: row.id,
          parentRevisionId: row.parent_revision_id,
          origin: row.origin,
          sourceEpoch: row.source_epoch,
          current: row.source_epoch === epoch.epoch,
          createdAt: row.created_at,
          draft: row.draft_id ? { draftId: row.draft_id, editSequence: row.draft_sequence! } : null,
          parentDraft: row.parent_draft_id ? { draftId: row.parent_draft_id, editSequence: row.parent_draft_sequence! } : null
        })),
        active = this.store.active(),
        activeRevisionId = active
          ? (this.store.getManifest(active.manifest).roots.find((r) => r.rootType === entityType && r.rootId === entityId)?.revisionId ??
            null)
          : null,
        end = window.offset + items.length
      return {
        ref: input.ref,
        activeRevisionId,
        revisions: {
          items,
          total: { state: 'known' as const, value: membership.n },
          nextCursor: end < membership.n ? nextHealthCursor(this.connection, digest, { offset: end, expiresAt: window.expiresAt }) : null
        }
      }
    })()
  }
  private parse<K extends 'saveDraft' | 'loadDraft' | 'editDraft' | 'discardDraft'>(name: K, raw: HealthInput<K>): HealthInput<K> {
    const parsed = healthInputs[name].safeParse(raw)
    if (!parsed.success) throw new Error('INVALID_INPUT')
    return parsed.data as HealthInput<K>
  }
  /** Historical readers may expose available members only. A whole-draft plan
   * must not mistake that partial collection for the complete immutable base. */
  private assertCompleteMaterializationBase(base: RebaseRevision) {
    const members = this.connection
      .prepare(
        `SELECT
      (SELECT count(*) FROM retrieval_chunk_revisions WHERE revision_id=?) units,
      (SELECT count(*) FROM retrieval_projections WHERE revision_id=? AND projection_index_id IS NULL) projections`
      )
      .get(base.revision.revision.id, base.revision.revision.id) as { units: number; projections: number }
    if (members.units !== base.revision.units.length || members.projections !== base.revision.projections.length)
      throw new Error('NO_PAYLOAD')
  }
  /** Main-only whole-draft plan. No SourceIR, grant, normalized constraint or
   * success flag supplied by renderer is accepted by this owner. */
  private materializationInput(raw: HealthInput<'previewChange'>, allowConflicts = false) {
    const parsed = healthInputs.previewChange.safeParse(raw)
    if (!parsed.success) throw new Error('INVALID_INPUT')
    return this.connection.transaction(() => {
      const row = this.row(parsed.data.draftId)
      if (row.edit_sequence !== parsed.data.expectedEditSequence) throw new Error('DRAFT_CONFLICT')
      const base = this.base(row.base_revision_id)
      this.assertCompleteMaterializationBase(base)
      const snapshot = this.read(row, base.scope),
        { info, overrideChanges } = this.review(row, snapshot, base, allowConflicts)
      if (
        info.validity !== 'valid' &&
        (!allowConflicts ||
          (info.rebase?.state !== 'conflicted' &&
            !(info.conflicts.length > 0 && info.conflicts.every((item) => item.reasonCode === 'REBASE_REQUIRED'))))
      )
        throw new Error('DRAFT_CONFLICT')
      const source = this.readConstraintSnapshot(row, base, row.edit_sequence)
      return {
        row,
        base,
        source,
        info,
        overrideChanges,
        allowConflicts,
        policy: this.access.policyStamp().epoch,
        speakerReferences: captureSpeakerReferenceState(base.revision.sourceIR!, source.patches),
        mediaAuthority: this.mediaAuthority(base, source.patches)
      }
    })()
  }
  private assertMaterialization(captured: ReturnType<RepresentationDrafts['materializationInput']>, full = false) {
    captured.speakerReferences.assertCurrent()
    if (captured.mediaAuthority) assertHumanMediaCueCurrent(captured.mediaAuthority)
    const row = this.row(captured.row.id)
    if (row.edit_sequence !== captured.row.edit_sequence || this.access.policyStamp().epoch !== captured.policy)
      throw new Error('STALE_INPUT')
    const epoch = this.connection
      .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
      .get(captured.base.ref.entityType, captured.base.ref.entityId) as { epoch: number } | undefined
    if (epoch?.epoch !== captured.base.row.source_epoch) throw new Error('STALE_INPUT')
    if (full) {
      const base = this.base(captured.row.base_revision_id, captured.base.ref)
      this.assertCompleteMaterializationBase(base)
      const snapshot = this.read(row, base.scope)
      const { info, overrideChanges } = this.review(row, snapshot, base, captured.allowConflicts)
      if (
        captured.allowConflicts
          ? !isDeepStrictEqual(info, captured.info) || !isDeepStrictEqual(overrideChanges, captured.overrideChanges)
          : info.validity !== 'valid'
      )
        throw new Error('DRAFT_CONFLICT')
      this.readConstraintSnapshot(row, base, row.edit_sequence)
    }
  }
  private async materializeCaptured(captured: ReturnType<RepresentationDrafts['materializationInput']>) {
    const assertCurrent = () => this.assertMaterialization(captured)
    const plan = await materializeDraft(captured.base, captured.source.patches, captured.source.constraints, {
      assertCurrent,
      mediaAuthority: captured.mediaAuthority,
      authorize: (span) => {
        // This exact same-root snapshot was authorized above. Span geometry is
        // still checked by the validator; no cached grant crosses policy epochs.
        if (!sameSource(span.rootRef, captured.base.ref)) throw new Error('RESTRICTED')
      }
    })
    this.connection.transaction(() => {
      this.assertMaterialization(captured, true)
    })()
    return plan
  }
  async materialize(raw: HealthInput<'previewChange'>) {
    return this.materializeCaptured(this.materializationInput(raw))
  }
  async previewChange(raw: HealthInput<'previewChange'>) {
    const captured = this.materializationInput(raw, true)
    if (!captured.source.patches.length && captured.info.validity === 'valid' && !captured.overrideChanges.length)
      throw new Error('INVALID_INPUT')
    const plan = await this.materializeCaptured(captured)
    return createDraftChangePreview(
      { connection: this.connection, vaultId: this.vaultId },
      this.author,
      {
        base: captured.base,
        draftId: captured.row.id,
        editSequence: captured.row.edit_sequence,
        draft: captured.info,
        overrideChanges: captured.overrideChanges,
        patches: captured.source.patches,
        constraintIds: captured.source.constraints.map((item) => item.constraintId)
      },
      plan,
      {
        assertCurrent: () => this.assertMaterialization(captured),
        assertPersist: () => this.assertMaterialization(captured, true)
      }
    )
  }
  async confirmChange(raw: HealthInput<'confirmChange'>) {
    return confirmDraftChange({ connection: this.connection, vaultId: this.vaultId }, this.author, raw, (id, revisionId, sequence) => {
      const captured = this.materializationInput({ draftId: id, expectedEditSequence: sequence })
      if (captured.base.revision.revision.id !== revisionId) throw new Error('STALE_PREVIEW')
      return captured.base
    })
  }
  /** Main-only historical read for an already confirmed queue attempt. Later
   * edits/discard never replace the exact immutable edit that was approved. */
  readConfirmedChange(previewId: string, jobId: string) {
    DomainIdSchema.parse(previewId)
    return this.connection.transaction(() => {
      const plan = this.connection.prepare('SELECT * FROM draft_change_plans WHERE preview_id=?').get(previewId) as
          DraftChangeRow | undefined,
        confirmation = this.connection.prepare('SELECT actor,job_id FROM draft_change_confirmations WHERE preview_id=?').get(previewId) as
          { actor: string; job_id: string } | undefined
      if (!plan || !confirmation) throw new Error('NOT_FOUND')
      if (plan.actor !== this.author || confirmation.actor !== this.author || confirmation.job_id !== jobId) throw new Error('RESTRICTED')
      const row = this.connection.prepare('SELECT * FROM representation_drafts WHERE id=?').get(plan.draft_id) as DraftRow | undefined
      if (!row || row.author !== this.author || row.base_revision_id !== plan.base_revision_id || row.edit_sequence < plan.edit_sequence)
        throw new Error('NO_PAYLOAD')
      const base = this.base(plan.base_revision_id),
        snapshot = this.read(row, base.scope, plan.edit_sequence),
        source = this.readConstraintSnapshot(row, base, plan.edit_sequence),
        frozen = readFrozenDraftChange({ connection: this.connection, vaultId: this.vaultId }, this.author, previewId, base).frozen
      if (
        this.info(row, snapshot, base).validity !== 'valid' ||
        JSON.stringify(source.patches) !== JSON.stringify(frozen.preview.patches) ||
        JSON.stringify(source.constraints.map((item) => item.constraintId)) !== JSON.stringify(frozen.materialization.constraintIds)
      )
        throw new Error('DRAFT_CONFLICT')
      return { base, frozen }
    })()
  }
  private row(id: string): DraftRow {
    const row = this.connection.prepare('SELECT * FROM representation_drafts WHERE id=? AND deleted_at IS NULL').get(id) as
      DraftRow | undefined
    if (!row) throw new Error('NOT_FOUND')
    if (row.author !== this.author) throw new Error('RESTRICTED')
    if (row.state !== 'draft') throw new Error('DRAFT_CONFLICT')
    if (row.availability !== 'available' || !row.patches_payload_id) throw new Error('NO_PAYLOAD')
    return row
  }
  private base(revisionId: string, ref?: SourceRef, requireCurrent = true) {
    const row = this.connection
      .prepare(
        'SELECT root_type,root_id,content_hash,source_epoch,origin,recipe_id,parent_revision_id FROM representation_revisions WHERE id=?'
      )
      .get(revisionId) as
      | {
          root_type: 'note' | 'source'
          root_id: string
          content_hash: string
          source_epoch: number
          origin: string
          recipe_id: string
          parent_revision_id: string | null
        }
      | undefined
    if (!row) throw new Error('NOT_FOUND')
    const root: SourceRef = { vaultId: this.vaultId, entityType: row.root_type, entityId: row.root_id }
    if (ref && (ref.vaultId !== this.vaultId || ref.entityType !== root.entityType || ref.entityId !== root.entityId))
      throw new Error('WRONG_VAULT')
    const scope = this.authorize(root)
    const authority = authorizePreviewRevision(this.connection, this.vaultId, root, revisionId, { access: this.access })
    const revision = this.store.readSnapshotRevision({ vaultId: this.vaultId, id: revisionId }, authority)
    if (!revision.sourceIR || revision.legacy || revision.availability !== 'available') throw new Error('NO_PAYLOAD')
    const epoch = this.connection
      .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
      .get(root.entityType, root.entityId) as { epoch: number } | undefined
    if (!epoch) throw new Error('STALE_INPUT')
    const stale = epoch.epoch !== row.source_epoch
    if (requireCurrent && stale) throw new Error('STALE_INPUT')
    return { ref: root, scope, row, revision, stale }
  }
  private authorize(ref: SourceRef): RootPayloadScope {
    const auth = this.access.authorize({ rootRef: ref, purpose: 'persistence', sink: { type: 'local' }, conversationId: null }),
      scope = authorizedPayloadScope(auth)
    // This IPC has no conversation authority: private/ephemeral inputs cannot be
    // promoted to durable library corrections by naming an accessible ID.
    if (!scope || auth.sourceClass !== 'knowledge' || auth.retention.class !== 'source') throw new Error('RESTRICTED')
    return scope
  }
  private authorizeSpan(span: SourceSpanRef): void {
    if (span.rootRef.entityType === 'web') throw new Error('RESTRICTED')
    this.authorize(span.rootRef)
  }
  private spanAuthorizer(): (span: SourceSpanRef) => void {
    if (!this.connection.inTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
    // Validation is synchronous under the caller's SQLite snapshot. Only root
    // authorization is shared within this call; every native ref/range is still
    // checked, and the next validation obtains a fresh live authorization.
    const roots = new Set<string>()
    return (span) => {
      const key = JSON.stringify(span.rootRef)
      if (!roots.has(key)) {
        this.authorizeSpan(span)
        roots.add(key)
      }
    }
  }
  private mediaAuthority(base: RebaseRevision, patches: readonly HealthPatch[]) {
    return patches.some((patch) => ['media_time', 'speaker_reference'].includes(patch.type))
      ? captureHumanMediaCueAuthority({ connection: this.connection, vaultId: this.vaultId }, this.author, base, patches)
      : undefined
  }
  /** Read an actual immutable plan edit, never the mutable source draft
   * pointer. This authenticates stored intent, not permission to read bodies. */
  private frozenAdoption(base: RebaseRevision, adoption: DraftAdoption, author: string): AdoptionContext {
    const plan = readOverridePlan(this.connection, base.revision.revision.id, author, adoption.rebaseId),
      frozen = readOverrideSnapshot(this.connection, this.vaultId, plan, base.scope, adoption.version),
      latest = readOverrideSnapshot(this.connection, this.vaultId, plan, base.scope)
    if (
      plan.base_revision_id !== base.row.parent_revision_id ||
      plan.binding_hash !== adoption.bindingHash ||
      frozen.editId !== adoption.editId ||
      frozen.contentHash !== adoption.contentHash ||
      frozen.snapshot.canceled
    )
      throw new Error('NO_PAYLOAD')
    const patches = new Map<string, HealthPatch>(),
      normalized = new Map<string, ManualBoundaryConstraint[]>(),
      entries = new Map(frozen.snapshot.entries.map((entry) => [entry.constraintId, entry]))
    for (const entry of frozen.snapshot.entries)
      if (entry.state === 'mapped') {
        if (!entry.patch) throw new Error('NO_PAYLOAD')
        const prior = patches.get(entry.patch.operationId)
        if (prior && !isDeepStrictEqual(prior, entry.patch)) throw new Error('NO_PAYLOAD')
        patches.set(entry.patch.operationId, entry.patch)
      }
    for (const item of adoption.normalized) {
      if (!patches.has(item.operationId) || normalized.has(item.operationId)) throw new Error('NO_PAYLOAD')
      for (const boundary of item.boundaries) {
        const entry = entries.get(boundary.id)
        if (
          !entry ||
          entry.state !== 'mapped' ||
          entry.patch?.operationId !== item.operationId ||
          boundary.operationId !== item.operationId ||
          boundary.baseRevisionId !== base.revision.revision.id ||
          (entry.boundaries && !entry.boundaries.some((stored) => isDeepStrictEqual(stored, boundary)))
        )
          throw new Error('NO_PAYLOAD')
      }
      normalized.set(item.operationId, item.boundaries)
    }
    if (
      new Set(adoption.operations).size !== adoption.operations.length ||
      adoption.operations.some((id) => !patches.has(id)) ||
      normalized.size !== patches.size ||
      [...normalized.values()].reduce((n, values) => n + values.length, 0) > 200
    )
      throw new Error('NO_PAYLOAD')
    const ancestors = new Set<string>(),
      seen = new Set<string>([base.revision.revision.id])
    let parent: string | null = base.row.parent_revision_id
    while (parent) {
      if (seen.has(parent)) throw new Error('NO_PAYLOAD')
      seen.add(parent)
      const row = this.connection
        .prepare('SELECT root_type,root_id,parent_revision_id,payload_scope_key FROM representation_revisions WHERE id=?')
        .get(parent) as { root_type: string; root_id: string; parent_revision_id: string | null; payload_scope_key: string } | undefined
      if (
        !row ||
        row.root_type !== base.ref.entityType ||
        row.root_id !== base.ref.entityId ||
        row.payload_scope_key !== payloadScopeKey(base.scope)
      )
        throw new Error('NO_PAYLOAD')
      ancestors.add(parent)
      parent = row.parent_revision_id
    }
    return {
      plan,
      snapshot: frozen.snapshot,
      latestVersion: latest.version,
      latestCanceled: latest.snapshot.canceled,
      patches: [...patches.values()],
      normalized,
      ancestors,
      originIds: new Set(
        frozen.snapshot.entries
          .filter((entry) => entry.state === 'mapped' && entry.patch && adoption.operations.includes(entry.patch.operationId))
          .map((entry) => entry.constraintId)
      ),
      origins: new Map()
    }
  }
  private adoptionOrigin(
    base: RebaseRevision,
    context: AdoptionContext,
    operationId: string,
    boundary?: ManualBoundaryConstraint
  ): SavedDraftConstraint {
    const entries = context.snapshot.entries.filter(
      (entry) => entry.state === 'mapped' && entry.patch?.operationId === operationId && (!boundary || entry.constraintId === boundary.id)
    )
    if (entries.length !== 1) throw new Error('NO_PAYLOAD')
    const original = this.originRecord(base, context, entries[0].constraintId)
    if (original.patch.operationId !== operationId) throw new Error('NO_PAYLOAD')
    return original
  }
  private originRecord(base: RebaseRevision, context: AdoptionContext, id: string): SavedDraftConstraint {
    if (!context.snapshot.sourceConstraintIds.includes(id)) throw new Error('NO_PAYLOAD')
    const cached = context.origins.get(id)
    if (cached) return cached
    type OriginRow = {
      draft_id: string
      revision_id: string
      edit_sequence: number
      root_type: string
      root_id: string
      payload_scope_key: string
    }
    const lookup = this.connection.prepare(
        'SELECT draft_id,revision_id,edit_sequence,root_type,root_id,payload_scope_key FROM manual_unit_constraints WHERE id=?'
      ),
      stored = lookup.get(id) as OriginRow | undefined
    if (
      !stored ||
      !context.ancestors.has(stored.revision_id) ||
      stored.root_type !== base.ref.entityType ||
      stored.root_id !== base.ref.entityId ||
      stored.payload_scope_key !== payloadScopeKey(base.scope)
    )
      throw new Error('NO_PAYLOAD')
    const row = this.connection.prepare('SELECT * FROM representation_drafts WHERE id=?').get(stored.draft_id) as DraftRow | undefined
    if (!row || row.base_revision_id !== stored.revision_id || stored.edit_sequence > row.edit_sequence) throw new Error('NO_PAYLOAD')
    // Read each exact historical script once for the selected inherited IDs.
    // Discarded/superseded and unrelated private payloads are never added to
    // this set. The context is local to this synchronous authorized transaction.
    const selected = new Set([id])
    for (const candidateId of context.originIds) {
      const candidate = lookup.get(candidateId) as OriginRow | undefined
      if (
        !candidate ||
        candidate.draft_id !== stored.draft_id ||
        candidate.revision_id !== stored.revision_id ||
        candidate.edit_sequence !== stored.edit_sequence
      )
        continue
      if (
        candidate.root_type !== base.ref.entityType ||
        candidate.root_id !== base.ref.entityId ||
        candidate.payload_scope_key !== payloadScopeKey(base.scope)
      )
        throw new Error('NO_PAYLOAD')
      selected.add(candidateId)
    }
    for (const constraint of this.readConstraintSnapshot(
      row,
      this.base(stored.revision_id, base.ref, false),
      stored.edit_sequence,
      selected
    ).constraints)
      context.origins.set(constraint.constraintId, constraint)
    const original = context.origins.get(id)
    if (!original) throw new Error('NO_PAYLOAD')
    return original
  }
  private validateWorking(
    base: RebaseRevision,
    snapshot: Snapshot,
    author: string,
    checkReferences = true
  ): { validated: ValidatedDraftPatch[]; context?: AdoptionContext } {
    if (checkReferences) captureSpeakerReferenceState(base.revision.sourceIR!, snapshot.patches).assertCurrent()
    if (!snapshot.adoption)
      return {
        validated: validateDraftPatches(
          base.revision.sourceIR!,
          base.revision.units.map((item) => item.unit),
          snapshot.patches,
          this.spanAuthorizer(),
          base.row.recipe_id,
          this.mediaAuthority(base, snapshot.patches)
        )
      }
    const context = this.frozenAdoption(base, snapshot.adoption, author),
      inherited = new Set(snapshot.adoption.operations),
      expected = new Map(context.patches.map((patch) => [patch.operationId, patch])),
      replays = snapshot.patches
        .filter((patch) => inherited.has(patch.operationId))
        .map((patch) => {
          if (!isDeepStrictEqual(patch, expected.get(patch.operationId))) throw new Error('NO_PAYLOAD')
          return { patch, boundaries: context.normalized.get(patch.operationId)! }
        })
    if (replays.length !== inherited.size) throw new Error('NO_PAYLOAD')
    const validated = validateInheritedDraftPatches(
      base.revision.sourceIR!,
      base.revision.units.map((item) => item.unit),
      snapshot.patches,
      this.spanAuthorizer(),
      base.row.recipe_id,
      replays,
      this.mediaAuthority(base, snapshot.patches)
    )
    return { validated, context }
  }
  /** Main-only reparse input. This repeats live authorization; returned data is
   * not a transferable read grant and is never accepted from the renderer. */
  readRebaseRevision(revisionId: string, ref?: SourceRef, requireCurrent = true) {
    return this.base(revisionId, ref, requireCurrent)
  }
  /** The materialized parent's exact refs are the authority for applied
   * intent. Naming a draft/root/author never discovers another user's work.
   * This is not a publication or activation receipt. */
  readRebaseSource(revisionId: string, sourceDraft?: { draftId: string; expectedEditSequence: number }): RebaseSource {
    const target = this.base(revisionId)
    if (!target.row.parent_revision_id) throw new Error('STALE_INPUT')
    const base = this.base(target.row.parent_revision_id, target.ref, false)
    if (payloadScopeKey(base.scope) !== payloadScopeKey(target.scope)) throw new Error('RESTRICTED')
    const ids = [...new Set(base.revision.units.flatMap((item) => item.unit.manualConstraintRefs))],
      references = ids.map((id) => {
        const record = this.connection
          .prepare(
            'SELECT revision_id,draft_id,edit_sequence,root_type,root_id,payload_scope_key,availability,patch_payload_id FROM manual_unit_constraints WHERE id=?'
          )
          .get(id) as
          | {
              revision_id: string
              draft_id: string
              edit_sequence: number
              root_type: string
              root_id: string
              payload_scope_key: string
              availability: string
              patch_payload_id: string | null
            }
          | undefined
        if (!record || record.availability !== 'available' || !record.patch_payload_id) throw new Error('NO_PAYLOAD')
        if (
          record.root_type !== base.ref.entityType ||
          record.root_id !== base.ref.entityId ||
          record.payload_scope_key !== payloadScopeKey(base.scope)
        )
          throw new Error('RESTRICTED')
        return { id, ...record }
      }),
      needed = new Set(references.map((row) => row.revision_id)),
      origins = new Map<string, { base: RebaseRevision; depth: number }>(),
      seen = new Set<string>([base.revision.revision.id])
    let ancestor = base.row.parent_revision_id,
      depth = 0
    while (ancestor !== null && needed.size) {
      if (seen.has(ancestor)) throw new Error('NO_PAYLOAD')
      seen.add(ancestor)
      depth++
      const row = this.connection
        .prepare('SELECT parent_revision_id,root_type,root_id,payload_scope_key FROM representation_revisions WHERE id=?')
        .get(ancestor) as
        | {
            parent_revision_id: string | null
            root_type: string
            root_id: string
            payload_scope_key: string | null
          }
        | undefined
      if (!row) throw new Error('NO_PAYLOAD')
      if (
        row.root_type !== base.ref.entityType ||
        row.root_id !== base.ref.entityId ||
        row.payload_scope_key !== payloadScopeKey(base.scope)
      )
        throw new Error('RESTRICTED')
      if (needed.delete(ancestor)) origins.set(ancestor, { base: this.base(ancestor, base.ref, false), depth })
      ancestor = row.parent_revision_id
    }
    if (needed.size) throw new Error('NO_PAYLOAD')
    const bySnapshot = new Map<string, typeof references>()
    for (const reference of references) {
      const key = JSON.stringify([reference.revision_id, reference.draft_id, reference.edit_sequence]),
        values = bySnapshot.get(key) ?? []
      values.push(reference)
      bySnapshot.set(key, values)
    }
    const applied = [...bySnapshot.values()]
      .map((refs) => {
        const first = refs[0],
          origin = origins.get(first.revision_id)!,
          row = this.connection.prepare('SELECT * FROM representation_drafts WHERE id=?').get(first.draft_id) as DraftRow | undefined
        if (!row || row.base_revision_id !== first.revision_id || first.edit_sequence > row.edit_sequence) throw new Error('NO_PAYLOAD')
        // Historical applied bytes survive changes/discard of the private work
        // pointer. Decode its exact old immutable edit, then expose only refs
        // actually used by this parent (never the whole foreign draft).
        const allowed = new Set(refs.map((ref) => ref.id)),
          historical = this.readConstraintSnapshot(row, origin.base, first.edit_sequence, allowed),
          constraints = historical.constraints.filter((item) => allowed.has(item.constraintId)),
          operations = new Set(constraints.map((item) => item.patch.operationId))
        if (constraints.length !== allowed.size) throw new Error('NO_PAYLOAD')
        return {
          base: origin.base,
          patches: historical.patches.filter((patch) => operations.has(patch.operationId)),
          constraints,
          depth: origin.depth,
          draftId: first.draft_id,
          sequence: first.edit_sequence
        }
      })
      .sort((a, b) => b.depth - a.depth || a.draftId.localeCompare(b.draftId) || a.sequence - b.sequence)
    const working = sourceDraft ? this.readRebaseDraft(sourceDraft.draftId, sourceDraft.expectedEditSequence) : null
    if (
      working &&
      (working.base.revision.revision.id !== base.revision.revision.id ||
        payloadScopeKey(working.base.scope) !== payloadScopeKey(base.scope))
    )
      throw new Error('STALE_INPUT')
    const groups: RebaseConstraintGroup[] = [...applied, ...(working ? [working] : [])],
      patches = groups.flatMap((group) => group.patches),
      constraints = groups.flatMap((group) => group.constraints)
    if (new Set(patches.map((patch) => patch.operationId)).size !== patches.length) throw new Error('DRAFT_CONFLICT')
    if (constraints.length > 200 || patches.length > 200) throw new Error('INVALID_INPUT')
    return { base, groups, patches, constraints, draftId: working?.draftId ?? null, editSequence: working?.editSequence ?? null }
  }
  /** Main-only validation data supplied by the durable override owner after it
   * rereads the actual plan/decision audit. Never a queued or renderer receipt. */
  validateRebasePatches(
    revisionId: string,
    patches: HealthPatch[],
    sourceDraft?: { draftId: string; expectedEditSequence: number },
    decisions?: { replays: readonly ReplayedPatch[]; remappedOperations: ReadonlySet<string> }
  ) {
    const base = this.base(revisionId),
      source = this.readRebaseSource(revisionId, sourceDraft),
      replay = prepareConstraintReplay(source.groups, base),
      replays = decisions?.replays ?? [...replay.mappings.values()].flatMap((item) => (item.state === 'mapped' ? [item] : []))
    captureSpeakerReferenceState(base.revision.sourceIR!, patches).assertCurrent()
    if (decisions) {
      const operations = new Set(source.patches.map((patch) => patch.operationId)),
        constraints = new Map(source.constraints.map((item) => [item.constraintId, item]))
      if (
        patches.some((patch) => !operations.has(patch.operationId)) ||
        [...decisions.remappedOperations].some((id) => !operations.has(id)) ||
        replays.some(
          (item) =>
            !operations.has(item.patch.operationId) ||
            item.boundaries.some((boundary) => constraints.get(boundary.id)?.patch.operationId !== item.patch.operationId)
        )
      )
        throw new Error('NO_PAYLOAD')
    }
    const validated = validateInheritedDraftPatches(
      base.revision.sourceIR!,
      base.revision.units.map((item) => item.unit),
      patches,
      this.spanAuthorizer(),
      base.row.recipe_id,
      replays,
      this.mediaAuthority(base, patches)
    )
    if (validated.some((item) => item.patch.type === 'chunk_toggle')) {
      const textMap = createSourceTextMap(base.revision.sourceIR!),
        union = (refs: SourceSpanRef[]) => {
          const ranges = refs
              .map((ref) => ({ unitId: ref.unitId, view: ref.view, ...textMap.resolve(ref).span.textRange }))
              .map(({ rangeHash: _hash, ...range }) => range)
              .sort((a, b) => a.unitId.localeCompare(b.unitId) || a.view.localeCompare(b.view) || a.start - b.start || a.end - b.end),
            merged: typeof ranges = []
          for (const range of ranges) {
            const previous = merged.at(-1)
            if (previous && previous.unitId === range.unitId && previous.view === range.view && range.start <= previous.end)
              previous.end = Math.max(previous.end, range.end)
            else merged.push({ ...range })
          }
          return JSON.stringify(merged)
        }
      for (const item of validated)
        if (item.patch.type === 'chunk_toggle' && !decisions?.remappedOperations.has(item.patch.operationId)) {
          const originals = source.constraints.filter((constraint) => constraint.patch.operationId === item.patch.operationId)
          if (!originals.length) continue
          const expected = originals.flatMap((constraint) =>
            constraint.anchors.map((span) => {
              const mapped = replay.mappers.get(constraint.revisionId)!(span)
              if (mapped.state !== 'mapped') throw new Error('DRAFT_CONFLICT')
              return mapped.candidate
            })
          )
          if (union(expected) !== union(item.anchors)) throw new Error('DRAFT_CONFLICT')
        }
    }
    return validated
  }
  readRebaseDraft(draftId: string, expectedEditSequence: number) {
    const row = this.row(draftId)
    if (row.edit_sequence !== expectedEditSequence) throw new Error('DRAFT_CONFLICT')
    return this.readConstraintSnapshot(row, this.base(row.base_revision_id, undefined, false), row.edit_sequence)
  }
  private readConstraintSnapshot(
    row: DraftRow,
    base: RebaseRevision,
    sequence: number,
    selected?: ReadonlySet<string>
  ): { base: RebaseRevision; draftId: string; editSequence: number; patches: HealthPatch[]; constraints: SavedDraftConstraint[] } {
    if (row.base_content_hash !== base.row.content_hash) throw new Error('NO_PAYLOAD')
    const snapshot = this.read(row, base.scope, sequence, selected),
      // Historical intent is opaque metadata. Verify all stored source/patch
      // integrity here; current person readability is a separate live write/
      // materialization gate and does not erase the original source or history.
      { validated, context } = this.validateWorking(base, snapshot, row.author, false),
      expected = validated.flatMap((item) => (item.boundaries.length ? item.boundaries : [null]).map((boundary) => ({ item, boundary })))
    if (expected.length !== snapshot.constraintIds.length) throw new Error('NO_PAYLOAD')
    if (context && selected) {
      // Translate this layer's selected target IDs back to its exact inherited
      // source IDs before batching. Recursive reads must not grow the set to
      // private operations which were never materialized by the parent.
      const origins = new Set<string>()
      for (const [index, { item, boundary }] of expected.entries()) {
        if (!selected.has(snapshot.constraintIds[index]) || !snapshot.adoption!.operations.includes(item.patch.operationId)) continue
        for (const entry of context.snapshot.entries)
          if (
            entry.state === 'mapped' &&
            entry.patch?.operationId === item.patch.operationId &&
            (!boundary || entry.constraintId === boundary.id)
          )
            origins.add(entry.constraintId)
      }
      context.originIds = origins
    }
    const local = (span: SourceSpanRef) => qualifySpan(span, ''),
      constraints = expected.flatMap(({ item, boundary }, index): SavedDraftConstraint[] => {
        const id = snapshot.constraintIds[index]
        if (selected && !selected.has(id)) return []
        const stored = this.connection.prepare('SELECT * FROM manual_unit_constraints WHERE id=?').get(id) as {
            patch_payload_id: string
            operation: string
            before_hash: string
            after_hash: string
            author: string
            reason: string
          },
          origin = snapshot.adoption?.operations.includes(item.patch.operationId)
            ? this.adoptionOrigin(base, context!, item.patch.operationId, boundary ?? undefined)
            : undefined,
          normalized = boundary
            ? {
                ...boundary,
                id,
                anchors: boundary.anchors.map(local),
                intent:
                  boundary.intent.type === 'must_link'
                    ? { ...boundary.intent, spans: boundary.intent.spans.map(local) }
                    : { ...boundary.intent, left: local(boundary.intent.left), right: local(boundary.intent.right) }
              }
            : null,
          bytes = readDerivedPayload(this.connection, stored.patch_payload_id, base.scope),
          value = {
            version: 'health-constraint-v1',
            patch: mapPatchSpans(item.patch, local),
            boundaries: normalized ? [normalized] : [],
            ...(item.relationEdit
              ? {
                  relationEdit: {
                    ...item.relationEdit,
                    relation: {
                      ...item.relationEdit.relation,
                      from: local(item.relationEdit.relation.from),
                      to: local(item.relationEdit.relation.to)
                    }
                  }
                }
              : {})
          }
        if (
          !bytes ||
          bytes.toString() !== JSON.stringify(value) ||
          stored.operation !== item.patch.type ||
          stored.before_hash !== (boundary?.beforeHash ?? item.patch.beforeHash) ||
          stored.after_hash !== item.afterHash ||
          stored.author !== row.author ||
          (origin && stored.reason !== 'INHERITED_CONSTRAINT')
        )
          throw new Error('NO_PAYLOAD')
        return [
          {
            ...item,
            constraintId: id,
            revisionId: row.base_revision_id,
            draftId: row.id,
            editSequence: sequence,
            author: origin?.provenance?.originalAuthor ?? origin?.author ?? stored.author,
            reason: stored.reason,
            beforeHash: stored.before_hash,
            boundaries: boundary ? [{ ...boundary, id }] : [],
            ...(origin
              ? {
                  provenance: {
                    rebaseId: context!.plan.id,
                    rebaseVersion: snapshot.adoption!.version,
                    sourceConstraintId: origin.constraintId,
                    sourceRevisionId: origin.revisionId,
                    originalConstraintId: origin.provenance?.originalConstraintId ?? origin.constraintId,
                    originalAuthor: origin.provenance?.originalAuthor ?? origin.author,
                    originalBeforeHash: origin.provenance?.originalBeforeHash ?? origin.beforeHash
                  }
                }
              : {})
          }
        ]
      })
    return { base, draftId: row.id, editSequence: sequence, patches: snapshot.patches, constraints }
  }
  private read(row: DraftRow, scope: RootPayloadScope, sequence = row.edit_sequence, selected?: ReadonlySet<string>): Snapshot {
    if (row.payload_scope_key !== payloadScopeKey(scope)) throw new Error('RESTRICTED')
    const edit = this.connection
      .prepare('SELECT patches_payload_id,content_hash,availability FROM representation_draft_edits WHERE draft_id=? AND edit_sequence=?')
      .get(row.id, sequence) as { patches_payload_id: string | null; content_hash: string; availability: string } | undefined
    if (
      !edit?.patches_payload_id ||
      edit.availability !== 'available' ||
      (sequence === row.edit_sequence && edit.patches_payload_id !== row.patches_payload_id)
    )
      throw new Error('NO_PAYLOAD')
    const bytes = readDerivedPayload(this.connection, edit.patches_payload_id, scope)
    if (!bytes || payloadHash(bytes) !== edit.content_hash) throw new Error('NO_PAYLOAD')
    try {
      const snapshot = snapshotSchema.parse(JSON.parse(bytes.toString())),
        patches = snapshot.patches.map((patch) => mapPatchSpans(patch as HealthPatch, (span) => qualifySpan(span, this.vaultId))),
        parsed = healthInputs.saveDraft.parse({
          ref: { vaultId: this.vaultId, entityType: scope.rootType, entityId: scope.rootId },
          baseRevisionId: row.base_revision_id,
          expectedEditSequence: sequence,
          patches
        })
      if (
        JSON.stringify(parsed.patches.map((patch) => mapPatchSpans(patch, (span) => qualifySpan(span, '')))) !==
        JSON.stringify(snapshot.patches)
      )
        throw new Error('NO_PAYLOAD')
      if ([...snapshot.undo, ...snapshot.redo].some((value) => value >= sequence)) throw new Error('NO_PAYLOAD')
      const patchSet = new Set(snapshot.patches.map((patch) => JSON.stringify(patch)))
      for (const id of snapshot.constraintIds) {
        if (selected && !selected.has(id)) continue
        const constraint = this.connection
          .prepare(
            'SELECT revision_id,draft_id,edit_sequence,patch_payload_id,availability,payload_scope_key FROM manual_unit_constraints WHERE id=?'
          )
          .get(id) as
          | {
              revision_id: string
              draft_id: string
              edit_sequence: number
              patch_payload_id: string | null
              availability: string
              payload_scope_key: string
            }
          | undefined
        if (
          !constraint ||
          constraint.revision_id !== row.base_revision_id ||
          constraint.draft_id !== row.id ||
          constraint.edit_sequence !== sequence ||
          constraint.availability !== 'available' ||
          !constraint.patch_payload_id ||
          constraint.payload_scope_key !== row.payload_scope_key
        )
          throw new Error('NO_PAYLOAD')
        const payload = readDerivedPayload(this.connection, constraint.patch_payload_id, scope)
        if (!payload) throw new Error('NO_PAYLOAD')
        const value = JSON.parse(payload.toString())
        if (value.version !== 'health-constraint-v1' || !patchSet.has(JSON.stringify(value.patch))) throw new Error('NO_PAYLOAD')
      }
      const adoption: DraftAdoption | undefined = snapshot.adoption
        ? {
            ...snapshot.adoption,
            normalized: snapshot.adoption.normalized.map((item) => ({
              ...item,
              boundaries: item.boundaries.map((boundary) =>
                ManualBoundaryConstraintSchema.parse(
                  mapBoundary(boundary as ManualBoundaryConstraint, (span) => qualifySpan(span, this.vaultId))
                )
              )
            }))
          }
        : undefined
      return { ...snapshot, patches: parsed.patches, adoption }
    } catch {
      throw new Error('NO_PAYLOAD')
    }
  }
  private info(row: DraftRow, snapshot: Snapshot, base: RebaseRevision): DraftInfo {
    return this.review(row, snapshot, base).info
  }
  private review(row: DraftRow, snapshot: Snapshot, base: RebaseRevision, includeOriginal = false) {
    const info: DraftInfo = {
        draftId: row.id,
        ref: base.ref,
        baseRevisionId: row.base_revision_id,
        editSequence: row.edit_sequence,
        constraintIds: snapshot.constraintIds,
        affectedUnitIds: snapshot.affectedUnitIds,
        validity: 'valid',
        conflicts: []
      },
      overrideChanges: OverrideConflict[] = [],
      textMaps = new Map<string, ReturnType<typeof createSourceTextMap>>()
    const describe = (original: SavedDraftConstraint, facts: Omit<OverrideConflict, 'originalAnchors'>): OverrideConflict => ({
      ...facts,
      originalAnchors: original.anchors,
      ...(includeOriginal
        ? {
            originalPatch: original.patch,
            sourceAuthor: original.provenance?.originalAuthor ?? original.author,
            originalTexts: original.anchors.map((span) => {
              if (!span.textRange) return { span, text: null }
              let map = textMaps.get(original.revisionId)
              if (!map) {
                map = createSourceTextMap(this.base(original.revisionId, base.ref, false).revision.sourceIR!)
                textMaps.set(original.revisionId, map)
              }
              return { span, text: map.resolve(span).text }
            })
          }
        : {})
    })
    if (snapshot.adoption) {
      const context = this.frozenAdoption(base, snapshot.adoption, row.author),
        state = base.stale
          ? 'stale'
          : context.latestCanceled
            ? 'canceled'
            : context.latestVersion !== snapshot.adoption.version
              ? 'stale'
              : context.snapshot.entries.some((entry) => !['mapped', 'discarded'].includes(entry.state))
                ? 'conflicted'
                : 'ready',
        reasonCode = base.stale
          ? 'SOURCE_CHANGED'
          : context.latestCanceled
            ? 'REBASE_CANCELED'
            : state === 'stale'
              ? 'REBASE_DECISION_CHANGED'
              : null
      info.rebase = {
        rebaseId: context.plan.id,
        version: snapshot.adoption.version,
        currentVersion: context.latestVersion,
        state,
        reasonCode,
        supersededConstraintIds: context.snapshot.entries
          .filter((entry) => entry.state === 'mapped' && entry.patch && !snapshot.adoption!.operations.includes(entry.patch.operationId))
          .map((entry) => entry.constraintId),
        discardedConstraintIds: context.snapshot.entries.filter((entry) => entry.state === 'discarded').map((entry) => entry.constraintId)
      }
      if (state !== 'ready') info.validity = 'conflicted'
      for (const entry of context.snapshot.entries) {
        const conflicted = !['mapped', 'discarded'].includes(entry.state) || (!!reasonCode && entry.state !== 'discarded')
        if (!conflicted && !includeOriginal) continue
        const item = describe(this.originRecord(base, context, entry.constraintId), {
          rebaseId: context.plan.id,
          constraintId: entry.constraintId,
          version: snapshot.adoption.version,
          state: conflicted && reasonCode ? 'conflicted' : entry.state,
          candidateAnchors: entry.candidateAnchors,
          reasonCode: reasonCode ?? entry.reasonCode,
          candidateRevisionId: row.base_revision_id
        })
        if (conflicted) info.conflicts.push(item)
        if (includeOriginal) overrideChanges.push(item)
      }
    } else if (base.row.origin === 'machine' && base.row.parent_revision_id) {
      // A new local action cannot erase the serving parent's applied intent.
      // Read only exact refs used by that parent, never another private draft.
      const inherited = this.readRebaseSource(row.base_revision_id)
      for (const original of inherited.constraints) {
        const item = describe(original, {
          constraintId: original.constraintId,
          version: 0,
          state: 'conflicted',
          candidateAnchors: [],
          reasonCode: 'REBASE_REQUIRED',
          candidateRevisionId: row.base_revision_id
        })
        info.conflicts.push(item)
        if (includeOriginal) overrideChanges.push(item)
      }
      if (info.conflicts.length) info.validity = 'conflicted'
    }
    try {
      captureSpeakerReferenceState(base.revision.sourceIR!, snapshot.patches).assertCurrent()
    } catch {
      info.validity = 'conflicted'
    }
    return { info, overrideChanges }
  }
  private snapshotBytes(snapshot: Snapshot): Buffer {
    return Buffer.from(
      JSON.stringify({
        ...snapshot,
        patches: snapshot.patches.map((patch) => mapPatchSpans(patch, (span) => qualifySpan(span, ''))),
        ...(snapshot.adoption
          ? {
              adoption: {
                ...snapshot.adoption,
                normalized: snapshot.adoption.normalized.map((item) => ({
                  ...item,
                  boundaries: item.boundaries.map((boundary) => mapBoundary(boundary, (span) => qualifySpan(span, '')))
                }))
              }
            }
          : {})
      })
    )
  }
  private append(row: DraftRow, scope: RootPayloadScope, snapshot: Snapshot, action: string, now: number): void {
    const bytes = this.snapshotBytes(snapshot),
      payloadId = putDerivedPayload(this.connection, scope, bytes, now)
    this.connection.prepare('UPDATE representation_drafts SET patches_payload_id=? WHERE id=?').run(payloadId, row.id)
    this.connection
      .prepare(
        'INSERT INTO representation_draft_edits(id,draft_id,edit_sequence,action,payload_scope_key,patches_payload_id,content_hash,author,availability,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
      )
      .run(uuidv7(), row.id, row.edit_sequence, action, payloadScopeKey(scope), payloadId, payloadHash(bytes), row.author, 'available', now)
  }
  private saveState(row: DraftRow, base: RebaseRevision, snapshot: Snapshot, validated: ValidatedDraftPatch[], action: string): Snapshot {
    const scope = base.scope,
      context = snapshot.adoption ? this.frozenAdoption(base, snapshot.adoption, row.author) : undefined,
      now = Date.now(),
      next = row.edit_sequence + 1
    if (!Number.isSafeInteger(next)) throw new Error('DRAFT_CONFLICT')
    const changed = this.connection
      .prepare(
        "UPDATE representation_drafts SET edit_sequence=?,updated_at=? WHERE id=? AND edit_sequence=? AND state='draft' AND availability='available'"
      )
      .run(next, now, row.id, row.edit_sequence)
    if (changed.changes !== 1) throw new Error('DRAFT_CONFLICT')
    row.edit_sequence = next
    snapshot.constraintIds = validated.flatMap((item) =>
      (item.boundaries.length ? item.boundaries : [null]).map((boundary) => {
        const id = uuidv7(),
          origin = snapshot.adoption?.operations.includes(item.patch.operationId)
            ? this.adoptionOrigin(base, context!, item.patch.operationId, boundary ?? undefined)
            : undefined,
          local = (span: SourceSpanRef) => qualifySpan(span, ''),
          normalized = boundary
            ? {
                ...boundary,
                id,
                anchors: boundary.anchors.map(local),
                intent:
                  boundary.intent.type === 'must_link'
                    ? { ...boundary.intent, spans: boundary.intent.spans.map(local) }
                    : { ...boundary.intent, left: local(boundary.intent.left), right: local(boundary.intent.right) }
              }
            : null,
          payload = Buffer.from(
            JSON.stringify({
              version: 'health-constraint-v1',
              patch: mapPatchSpans(item.patch, local),
              boundaries: normalized ? [normalized] : [],
              ...(item.relationEdit
                ? {
                    relationEdit: {
                      ...item.relationEdit,
                      relation: {
                        ...item.relationEdit.relation,
                        from: local(item.relationEdit.relation.from),
                        to: local(item.relationEdit.relation.to)
                      }
                    }
                  }
                : {})
            })
          )
        this.connection
          .prepare(
            'INSERT INTO manual_unit_constraints(id,payload_scope_key,root_type,root_id,revision_id,draft_id,operation,anchors,from_to_refs,before_hash,after_hash,patch_payload_id,author,reason,edit_sequence,availability,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
          )
          .run(
            id,
            payloadScopeKey(scope),
            scope.rootType,
            scope.rootId,
            row.base_revision_id,
            row.id,
            item.patch.type,
            JSON.stringify(item.anchors.map(structuralSpan)),
            JSON.stringify(
              item.patch.type === 'relation_edit' ? [structuralSpan(item.patch.edit.from), structuralSpan(item.patch.edit.to)] : []
            ),
            boundary?.beforeHash ?? item.patch.beforeHash,
            item.afterHash,
            putDerivedPayload(this.connection, scope, payload, now),
            this.author,
            origin ? 'INHERITED_CONSTRAINT' : 'HUMAN_DRAFT',
            next,
            'available',
            now
          )
        return id
      })
    )
    snapshot.affectedUnitIds = [...new Set(validated.flatMap((item) => item.affectedUnitIds))]
    this.append(row, scope, snapshot, action, now)
    return snapshot
  }
  private createRow(base: RebaseRevision, snapshot = empty()): DraftRow {
    if (
      this.connection
        .prepare("SELECT 1 FROM representation_drafts WHERE base_revision_id=? AND author=? AND state='draft' AND deleted_at IS NULL")
        .get(base.revision.revision.id, this.author)
    )
      throw new Error('DRAFT_CONFLICT')
    const row: DraftRow = {
        id: uuidv7(),
        base_revision_id: base.revision.revision.id,
        base_content_hash: base.row.content_hash,
        payload_scope_key: payloadScopeKey(base.scope),
        patches_payload_id: null,
        edit_sequence: 0,
        author: this.author,
        state: 'draft',
        availability: 'available'
      },
      now = Date.now()
    this.connection
      .prepare(
        "INSERT INTO representation_drafts(id,payload_scope_key,base_revision_id,base_content_hash,edit_sequence,author,state,availability,created_at,updated_at) VALUES(?,?,?,?,0,?,'draft','available',?,?)"
      )
      .run(row.id, row.payload_scope_key, row.base_revision_id, row.base_content_hash, row.author, now, now)
    this.append(row, base.scope, snapshot, 'initial', now)
    return row
  }
  /** Main-only adoption rereads the actual exact plan and source records.
   * No caller can supply normalized intent, provenance or an inherited flag. */
  adoptRebaseDraft(raw: unknown): DraftInfo {
    const parsed = adoptInput.safeParse(raw)
    if (!parsed.success) throw new Error('INVALID_INPUT')
    return this.connection
      .transaction(() => {
        const input = parsed.data,
          base = this.base(input.candidateRevisionId, input.ref),
          plan = readOverridePlan(this.connection, input.candidateRevisionId, this.author, input.rebaseId),
          current = readOverrideSnapshot(this.connection, this.vaultId, plan, base.scope)
        if (current.version !== input.expectedVersion) throw new Error('DRAFT_CONFLICT')
        if (current.snapshot.canceled) throw new Error('CANCELED')
        if (
          (plan.source_draft_id === null) !== (plan.source_edit_sequence === null) ||
          plan.base_revision_id !== base.row.parent_revision_id
        )
          throw new Error('NO_PAYLOAD')
        const sourceDraft =
            plan.source_draft_id !== null && plan.source_edit_sequence !== null
              ? { draftId: plan.source_draft_id, expectedEditSequence: plan.source_edit_sequence }
              : undefined,
          source = this.readRebaseSource(input.candidateRevisionId, sourceDraft),
          policy = (this.connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }).epoch
        if (policy !== plan.policy_epoch || rebaseBindingHash(source, base, policy) !== plan.binding_hash) throw new Error('STALE_INPUT')
        if (
          !isDeepStrictEqual(
            source.constraints.map((item) => item.constraintId),
            current.snapshot.sourceConstraintIds
          )
        )
          throw new Error('NO_PAYLOAD')
        const resolved = validateResolvedSnapshot({ plan, source, target: base, snapshot: current.snapshot }, (patches, decisions) =>
            this.validateRebasePatches(input.candidateRevisionId, patches, sourceDraft, decisions)
          ),
          adoption: DraftAdoption = {
            rebaseId: plan.id,
            version: current.version,
            editId: current.editId,
            contentHash: current.contentHash,
            bindingHash: plan.binding_hash,
            operations: resolved.patches.map((patch) => patch.operationId),
            normalized: resolved.validated.map((item) => ({ operationId: item.patch.operationId, boundaries: item.boundaries }))
          },
          existing = this.connection
            .prepare("SELECT id FROM representation_drafts WHERE base_revision_id=? AND author=? AND state='draft' AND deleted_at IS NULL")
            .get(input.candidateRevisionId, this.author) as { id: string } | undefined
        let row: DraftRow
        if (existing) {
          row = this.row(existing.id)
          if (row.base_content_hash !== base.row.content_hash) throw new Error('DRAFT_CONFLICT')
          const prior = this.read(row, base.scope)
          if (!prior.adoption || prior.adoption.rebaseId !== plan.id) throw new Error('DRAFT_CONFLICT')
          if (prior.adoption.version === current.version) return this.info(row, prior, base)
          const context = this.frozenAdoption(base, prior.adoption, row.author)
          if (
            !isDeepStrictEqual(prior.patches, context.patches) ||
            !isDeepStrictEqual(
              prior.adoption.operations,
              context.patches.map((patch) => patch.operationId)
            )
          )
            throw new Error('DRAFT_CONFLICT')
        } else row = this.createRow(base, { ...empty(), adoption: { ...adoption, operations: [] } })
        // An adoption/decision establishes the editable baseline. Ordinary undo
        // operates on later user edits; it cannot silently detach the rebase gate.
        const snapshot = this.saveState(row, base, { ...empty(), patches: resolved.patches, adoption }, resolved.validated, 'save')
        return this.info(row, snapshot, base)
      })
      .immediate()
  }
  save(raw: HealthInput<'saveDraft'>): DraftInfo {
    const input = this.parse('saveDraft', raw)
    return this.connection
      .transaction(() => {
        const base = this.base(input.baseRevisionId, input.ref)
        let row: DraftRow, snapshot: Snapshot
        if (input.draftId) {
          row = this.row(input.draftId)
          if (
            row.base_revision_id !== input.baseRevisionId ||
            row.base_content_hash !== base.row.content_hash ||
            row.edit_sequence !== input.expectedEditSequence
          )
            throw new Error('DRAFT_CONFLICT')
          snapshot = this.read(row, base.scope)
        } else {
          if (input.expectedEditSequence !== 0) throw new Error('DRAFT_CONFLICT')
          row = this.createRow(base)
          snapshot = empty()
        }
        const next: Snapshot = { ...snapshot, patches: input.patches, undo: [...snapshot.undo, row.edit_sequence], redo: [] }
        if (next.adoption)
          next.adoption = {
            ...next.adoption,
            operations: next.adoption.operations.filter((id) =>
              isDeepStrictEqual(
                snapshot.patches.find((patch) => patch.operationId === id),
                input.patches.find((patch) => patch.operationId === id)
              )
            )
          }
        const { validated } = this.validateWorking(base, next, row.author)
        snapshot = this.saveState(row, base, next, validated, 'save')
        return this.info(row, snapshot, base)
      })
      .immediate()
  }
  load(raw: HealthInput<'loadDraft'>): DraftView | null {
    const input = this.parse('loadDraft', raw)
    return this.connection.transaction(() => {
      const base = this.base(input.baseRevisionId, input.ref, false)
      const found =
        input.draftId ??
        (
          this.connection
            .prepare(
              "SELECT id FROM representation_drafts WHERE base_revision_id=? AND author=? AND state='draft' AND deleted_at IS NULL ORDER BY created_at DESC,id DESC LIMIT 1"
            )
            .get(input.baseRevisionId, this.author) as { id: string } | undefined
        )?.id
      if (!found) return null
      const row = this.row(found)
      if (row.base_revision_id !== input.baseRevisionId || row.base_content_hash !== base.row.content_hash)
        throw new Error('DRAFT_CONFLICT')
      const snapshot = this.read(row, base.scope),
        info = this.info(row, snapshot, base)
      this.readConstraintSnapshot(row, base, row.edit_sequence)
      if (base.stale) {
        info.validity = 'conflicted'
        info.conflicts = [
          ...info.conflicts,
          ...snapshot.constraintIds.map((constraintId) => ({
            constraintId,
            version: row.edit_sequence,
            state: 'conflicted' as const,
            originalAnchors: snapshot.patches.map((patch) => patch.anchor),
            candidateAnchors: [],
            reasonCode: 'SOURCE_CHANGED',
            candidateRevisionId: row.base_revision_id
          }))
        ]
      }
      return {
        ...info,
        patches: snapshot.patches,
        canUndo: snapshot.undo.length > 0 && !base.stale,
        canRedo: snapshot.redo.length > 0 && !base.stale
      }
    })()
  }
  edit(raw: HealthInput<'editDraft'>): DraftInfo {
    const input = this.parse('editDraft', raw)
    return this.connection
      .transaction(() => {
        const row = this.row(input.draftId)
        if (row.edit_sequence !== input.expectedEditSequence) throw new Error('DRAFT_CONFLICT')
        const base = this.base(row.base_revision_id),
          snapshot = this.read(row, base.scope),
          stack = input.action === 'undo' ? snapshot.undo : snapshot.redo,
          target = stack.at(-1)
        if (target === undefined) throw new Error('DRAFT_CONFLICT')
        const previous = this.read(row, base.scope, target),
          { validated } = this.validateWorking(base, previous, row.author),
          next = {
            ...previous,
            undo: input.action === 'undo' ? snapshot.undo.slice(0, -1) : [...snapshot.undo, row.edit_sequence],
            redo: input.action === 'redo' ? snapshot.redo.slice(0, -1) : [...snapshot.redo, row.edit_sequence]
          }
        this.saveState(row, base, next, validated, input.action)
        return this.info(row, next, base)
      })
      .immediate()
  }
  discard(raw: HealthInput<'discardDraft'>): DraftResult {
    const input = this.parse('discardDraft', raw)
    return this.connection
      .transaction(() => {
        const row = this.row(input.draftId)
        if (row.edit_sequence !== input.expectedEditSequence || !Number.isSafeInteger(row.edit_sequence + 1))
          throw new Error('DRAFT_CONFLICT')
        const base = this.base(row.base_revision_id, undefined, false),
          snapshot = this.read(row, base.scope)
        const now = Date.now(),
          changed = this.connection
            .prepare(
              "UPDATE representation_drafts SET state='discarded',edit_sequence=edit_sequence+1,updated_at=? WHERE id=? AND edit_sequence=? AND state='draft'"
            )
            .run(now, row.id, row.edit_sequence)
        if (changed.changes !== 1) throw new Error('DRAFT_CONFLICT')
        row.edit_sequence++
        this.append(row, base.scope, { ...snapshot, undo: [], redo: [] }, 'discard', now)
        return { draftId: row.id, state: 'discarded' as const, editSequence: row.edit_sequence }
      })
      .immediate()
  }
}
