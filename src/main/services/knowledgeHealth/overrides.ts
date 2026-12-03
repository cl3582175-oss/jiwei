import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  readOverrideSnapshot,
  readOverridePlan,
  rebaseBindingHash,
  mapBoundary,
  type PlanRow,
  type RebaseEntry as Entry,
  type RebaseSnapshot as Snapshot
} from './overrideSnapshots'
import { DomainIdSchema, EpochSchema, ReasonSchema, SourceRefSchema } from '@shared/ragCore'
import { CursorSchema, healthInputs } from '@shared/knowledgeHealthSchemas'
import type { HealthPatch, OverrideConflict, OverrideResolution, PageResult } from '@shared/knowledgeHealth'
import { payloadHash, payloadScopeKey, putDerivedPayload, type RootPayloadScope } from '../../db/derivedPayloads'
import { qualifySpan, structuralSpan } from '../ai/representationEncoding'
import { RepresentationDrafts, type SavedDraftConstraint } from './drafts'
import { mapPatchSpans } from './draftValidation'
import { prepareConstraintReplay } from './overridePatches'
import { overrideRemapAnchors, remapOverridePatch } from './overrideRemap'
import { isDeepStrictEqual } from 'node:util'
import { validateResolvedSnapshot } from './overrideValidation'
import { healthPageStart, nextHealthCursor } from './healthPages'
import { createSourceTextMap } from '../../lib/sourceSpans'

const querySchema = z.strictObject({
  ref: SourceRefSchema,
  candidateRevisionId: DomainIdSchema,
  rebaseId: DomainIdSchema.optional()
})
const prepareSchema = z.strictObject({
  ref: SourceRefSchema,
  candidateRevisionId: DomainIdSchema,
  sourceDraft: z.strictObject({ draftId: DomainIdSchema, expectedEditSequence: EpochSchema }).optional()
})
type RebaseQuery = z.infer<typeof querySchema>
const conflictsSchema = querySchema.extend({ cursor: CursorSchema.optional() })
type RebaseInput = z.infer<typeof prepareSchema>
/** Reparse correspondence only. This owner does not produce SourceIR, start a
 * parser, grant AI access, publish a candidate or replace an active revision. */
export class RepresentationOverrides {
  private readonly drafts: RepresentationDrafts
  constructor(
    private readonly connection: Database.Database,
    private readonly vaultId: string,
    private readonly actor: string
  ) {
    this.drafts = new RepresentationDrafts(connection, vaultId, actor)
  }
  private policyEpoch(): number {
    return (this.connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }).epoch
  }
  private inputs(input: RebaseInput) {
    const target = this.drafts.readRebaseRevision(input.candidateRevisionId, input.ref),
      source = this.drafts.readRebaseSource(input.candidateRevisionId, input.sourceDraft)
    if (
      target.row.parent_revision_id !== source.base.revision.revision.id ||
      target.ref.entityType !== source.base.ref.entityType ||
      target.ref.entityId !== source.base.ref.entityId ||
      payloadScopeKey(target.scope) !== payloadScopeKey(source.base.scope)
    )
      throw new Error('STALE_INPUT')
    const policyEpoch = this.policyEpoch(),
      bindingHash = rebaseBindingHash(source, target, policyEpoch)
    return { target, source, policyEpoch, bindingHash }
  }
  private plan(input: RebaseQuery, requireCurrent = true): PlanRow {
    // Authorization precedes revealing whether another reparse plan exists.
    this.drafts.readRebaseRevision(input.candidateRevisionId, input.ref, requireCurrent)
    return readOverridePlan(this.connection, input.candidateRevisionId, this.actor, input.rebaseId)
  }
  private read(input: RebaseQuery) {
    const plan = this.plan(input)
    if ((plan.source_draft_id === null) !== (plan.source_edit_sequence === null)) throw new Error('NO_PAYLOAD')
    const live = this.inputs({
      ref: input.ref,
      candidateRevisionId: input.candidateRevisionId,
      sourceDraft:
        plan.source_draft_id !== null && plan.source_edit_sequence !== null
          ? { draftId: plan.source_draft_id, expectedEditSequence: plan.source_edit_sequence }
          : undefined
    })
    if (live.bindingHash !== plan.binding_hash || live.policyEpoch !== plan.policy_epoch) throw new Error('STALE_INPUT')
    const current = this.readSnapshot(plan, live.target),
      ids = live.source.constraints.map((item) => item.constraintId)
    if (JSON.stringify(ids) !== JSON.stringify(current.snapshot.sourceConstraintIds)) throw new Error('NO_PAYLOAD')
    return { plan, ...live, ...current }
  }
  private readSnapshot(plan: PlanRow, target: ReturnType<RepresentationDrafts['readRebaseRevision']>) {
    return readOverrideSnapshot(this.connection, this.vaultId, plan, target.scope)
  }
  private append(planId: string, version: number, scope: RootPayloadScope, snapshot: Snapshot, action: string) {
    const bytes = Buffer.from(
      JSON.stringify({
        ...snapshot,
        entries: snapshot.entries.map((entry) => ({
          ...entry,
          candidateAnchors: entry.candidateAnchors.map((span) => qualifySpan(span, '')),
          patch: entry.patch ? mapPatchSpans(entry.patch, (span) => qualifySpan(span, '')) : null,
          ...(entry.boundaries
            ? { boundaries: entry.boundaries.map((boundary) => mapBoundary(boundary, (span) => qualifySpan(span, ''))) }
            : {})
        }))
      })
    )
    this.connection
      .prepare(
        'INSERT INTO override_rebase_edits(id,rebase_id,version,action,payload_scope_key,payload_id,content_hash,availability,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        uuidv7(),
        planId,
        version,
        action,
        payloadScopeKey(scope),
        putDerivedPayload(this.connection, scope, bytes),
        payloadHash(bytes),
        'available',
        this.actor,
        Date.now()
      )
  }
  private audit(
    planId: string,
    constraint: SavedDraftConstraint,
    target: ReturnType<RepresentationDrafts['readRebaseRevision']>,
    entry: Omit<Entry, 'auditId'>,
    version: number
  ): string {
    const id = uuidv7()
    this.connection
      .prepare(
        'INSERT INTO override_rebase_decisions(id,original_constraint_id,new_revision_id,snapshot_hash,recipe_id,candidate_anchor_mappings,state,validation,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        id,
        constraint.constraintId,
        target.revision.revision.id,
        target.revision.sourceIR!.snapshotHash,
        target.row.recipe_id,
        JSON.stringify(entry.candidateAnchors.map(structuralSpan)),
        entry.state,
        JSON.stringify({ rebaseId: planId, version, reasonCode: entry.reasonCode, sourceAuthor: constraint.author }),
        this.actor,
        Date.now()
      )
    return id
  }
  /** Main-only parser/candidate integration. SourceIR must already exist in the
   * immutable store, with an actual parent; opening the conflict UI never runs this. */
  prepare(raw: RebaseInput) {
    const parsed = prepareSchema.safeParse(raw)
    if (!parsed.success) throw new Error('INVALID_INPUT')
    const input = parsed.data
    return this.connection
      .transaction(() => {
        const { target, source, policyEpoch, bindingHash } = this.inputs(input),
          old = this.connection
            .prepare('SELECT id FROM override_rebase_plans WHERE new_revision_id=? AND actor=? AND binding_hash=?')
            .get(input.candidateRevisionId, this.actor, bindingHash) as { id: string } | undefined
        if (old) return this.summary(this.read({ ref: input.ref, candidateRevisionId: input.candidateRevisionId, rebaseId: old.id }))
        const id = uuidv7(),
          replay = prepareConstraintReplay(source.groups, target),
          mapped = new Map<string, { patch: HealthPatch | null; state: Entry['state']; reasonCode: string }>(
            [...replay.mappings].map(([operationId, next]) => [
              operationId,
              { patch: next.patch, state: next.state, reasonCode: next.reasonCode }
            ])
          )
        const patches = [...mapped.values()].flatMap((entry) => (entry.patch ? [entry.patch] : []))
        try {
          this.drafts.validateRebasePatches(target.revision.revision.id, patches, input.sourceDraft)
        } catch (error) {
          if (!(error instanceof Error) || !['INVALID_INPUT', 'DRAFT_CONFLICT', 'STALE_INPUT'].includes(error.message)) throw error
          for (const item of mapped.values())
            if (item.state === 'mapped') {
              item.state = 'conflicted'
              item.reasonCode = 'PATCH_INCOMPATIBLE'
              item.patch = null
            }
        }
        this.connection
          .prepare(
            'INSERT INTO override_rebase_plans(id,base_revision_id,new_revision_id,source_draft_id,source_edit_sequence,binding_hash,source_epoch,policy_epoch,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
          )
          .run(
            id,
            source.base.revision.revision.id,
            target.revision.revision.id,
            source.draftId,
            source.editSequence,
            bindingHash,
            target.row.source_epoch,
            policyEpoch,
            this.actor,
            Date.now()
          )
        const entries = source.constraints.map((constraint): Entry => {
          const value = mapped.get(constraint.patch.operationId)!,
            entry = {
              constraintId: constraint.constraintId,
              ...value,
              boundaries: value.patch
                ? (replay.mappings
                    .get(constraint.patch.operationId)
                    ?.boundaries.filter((boundary) => boundary.id === constraint.constraintId) ?? [])
                : [],
              candidateAnchors: value.patch
                ? constraint.anchors
                    .map((span) => replay.mappers.get(constraint.revisionId)!(span))
                    .flatMap((result) => (result.state === 'mapped' ? [result.candidate] : []))
                : []
            }
          return { ...entry, auditId: this.audit(id, constraint, target, entry, 0) }
        })
        this.append(
          id,
          0,
          target.scope,
          {
            version: 'health-rebase-v1',
            canceled: false,
            sourceConstraintIds: source.constraints.map((item) => item.constraintId),
            entries,
            lastDecision: null
          },
          'prepare'
        )
        return this.summary(this.read({ ref: input.ref, candidateRevisionId: input.candidateRevisionId, rebaseId: id }))
      })
      .immediate()
  }
  private summary(value: Pick<ReturnType<RepresentationOverrides['read']>, 'plan' | 'snapshot' | 'version'>) {
    return {
      rebaseId: value.plan.id,
      candidateRevisionId: value.plan.new_revision_id,
      version: value.version,
      state: value.snapshot.canceled
        ? ('canceled' as const)
        : value.snapshot.entries.every((entry) => ['mapped', 'discarded'].includes(entry.state))
          ? ('mapped' as const)
          : ('conflicted' as const),
      constraintCount: value.snapshot.entries.length
    }
  }
  /** An explicit user action, never a side effect of opening a read view. */
  prepareAndAdopt(raw: RebaseInput) {
    return this.connection
      .transaction(() => {
        const plan = this.prepare(raw)
        return this.adoptDraft({
          ref: raw.ref,
          candidateRevisionId: plan.candidateRevisionId,
          rebaseId: plan.rebaseId,
          expectedVersion: plan.version
        })
      })
      .immediate()
  }
  conflicts(raw: RebaseQuery & { cursor?: string }): PageResult<OverrideConflict> {
    const parsed = conflictsSchema.safeParse(raw)
    if (!parsed.success) throw new Error('INVALID_INPUT')
    return this.connection.transaction(() => {
      const value = this.read(parsed.data)
      if (value.snapshot.canceled) throw new Error('CANCELED')
      const digest = payloadHash(
          JSON.stringify([
            'override-conflicts',
            this.vaultId,
            this.actor,
            value.target.ref,
            value.plan.id,
            value.bindingHash,
            value.version,
            value.contentHash
          ])
        ),
        window = healthPageStart(this.connection, digest, parsed.data.cursor),
        end = window.offset + 50,
        page = value.snapshot.entries.slice(window.offset, end),
        visibleOperations = new Set(page.map((_, index) => value.source.constraints[window.offset + index].patch.operationId))
      const groups = new Map<string, SavedDraftConstraint[]>()
      for (const constraint of value.source.constraints) {
        if (!visibleOperations.has(constraint.patch.operationId)) continue
        const group = groups.get(constraint.patch.operationId) ?? []
        group.push(constraint)
        groups.set(constraint.patch.operationId, group)
      }
      const remaps = new Map([...groups].map(([operationId, constraints]) => [operationId, overrideRemapAnchors(constraints)]))
      const textMaps = new Map<string, ReturnType<typeof createSourceTextMap>>()
      const originalTexts = (constraint: SavedDraftConstraint) =>
        constraint.anchors.map((span) => {
          if (!span.textRange) return { span, text: null }
          let textMap = textMaps.get(constraint.revisionId)
          if (!textMap) {
            const ir = value.source.groups.find((group) => group.base.revision.revision.id === constraint.revisionId)?.base.revision
              .sourceIR
            if (!ir) throw new Error('NO_PAYLOAD')
            textMap = createSourceTextMap(ir)
            textMaps.set(constraint.revisionId, textMap)
          }
          return { span, text: textMap.resolve(span).text }
        })
      const items = page.map((entry, index): OverrideConflict => ({
        originalPatch: value.source.constraints[window.offset + index].patch,
        sourceAuthor:
          value.source.constraints[window.offset + index].provenance?.originalAuthor ??
          value.source.constraints[window.offset + index].author,
        originalTexts: originalTexts(value.source.constraints[window.offset + index]),
        rebaseId: value.plan.id,
        operationId: value.source.constraints[window.offset + index].patch.operationId,
        remapAnchors: remaps.get(value.source.constraints[window.offset + index].patch.operationId)!,
        constraintId: entry.constraintId,
        version: value.version,
        state: entry.state,
        originalAnchors: value.source.constraints[window.offset + index].anchors,
        candidateAnchors: entry.candidateAnchors,
        reasonCode: entry.reasonCode,
        candidateRevisionId: value.plan.new_revision_id
      }))
      return {
        items,
        nextCursor:
          end < value.snapshot.entries.length
            ? nextHealthCursor(this.connection, digest, { offset: end, expiresAt: window.expiresAt })
            : null,
        total: { state: 'known' as const, value: value.snapshot.entries.length }
      }
    })()
  }
  /** Validate only intent actually retained by this immutable plan snapshot.
   * Partial compound discard must not resurrect all original boundaries. */
  private validateResolved(value: ReturnType<RepresentationOverrides['read']>) {
    return validateResolvedSnapshot(value, (patches, decisions) =>
      this.drafts.validateRebasePatches(
        value.plan.new_revision_id,
        patches,
        value.source.draftId !== null && value.source.editSequence !== null
          ? { draftId: value.source.draftId, expectedEditSequence: value.source.editSequence }
          : undefined,
        decisions
      )
    )
  }

  /** Durable exact-plan decisions. Public resolution is enabled only after the
   * target draft is materialized; this method does not manufacture DraftInfo. */
  resolve(raw: unknown) {
    const parsed = healthInputs.resolveOverrideConflict.safeParse(raw)
    if (!parsed.success) throw new Error('INVALID_INPUT')
    const input = parsed.data
    return this.connection
      .transaction(() => {
        const value = this.read(input),
          index = value.snapshot.entries.findIndex((entry) => entry.constraintId === input.constraintId)
        if (value.snapshot.canceled) throw new Error('CANCELED')
        if (value.version !== input.expectedVersion || !Number.isSafeInteger(value.version + 1)) throw new Error('DRAFT_CONFLICT')
        if (index < 0) throw new Error('NOT_FOUND')
        const snapshot = structuredClone(value.snapshot),
          source = value.source.constraints[index],
          entry = snapshot.entries[index],
          sources = value.source.constraints.filter((constraint) => constraint.patch.operationId === source.patch.operationId),
          affected = new Set<string>([input.constraintId])
        if (input.decision === 'discard') {
          Object.assign(entry, {
            state: 'discarded',
            reasonCode: 'HUMAN_DISCARDED',
            patch: null,
            candidateAnchors: [],
            boundaries: [],
            remapped: false
          })
        } else if (input.decision === 'retain') {
          const replay = prepareConstraintReplay(value.source.groups, value.target).mappings.get(source.patch.operationId)
          if (!entry.remapped) {
            if (replay?.state !== 'mapped') throw new Error('DRAFT_CONFLICT')
            entry.patch = replay.patch
            entry.boundaries = replay.boundaries.filter((boundary) => boundary.id === entry.constraintId)
            const mapper = prepareConstraintReplay(value.source.groups, value.target).mappers.get(source.revisionId)!
            entry.candidateAnchors = source.anchors.map((span) => {
              const mapped = mapper(span)
              if (mapped.state !== 'mapped') throw new Error('DRAFT_CONFLICT')
              return mapped.candidate
            })
          }
          if (!isDeepStrictEqual(entry.candidateAnchors, input.verifiedTargetAnchors)) throw new Error('DRAFT_CONFLICT')
          Object.assign(entry, { state: 'mapped', reasonCode: 'HUMAN_RETAINED' })
        } else {
          const opOrder = value.source.patches.map((patch) => patch.operationId),
            before = snapshot.entries.filter(
              (item, i) => opOrder.indexOf(value.source.constraints[i].patch.operationId) < opOrder.indexOf(source.patch.operationId)
            ),
            prior = this.validateResolved({
              ...value,
              snapshot: { ...snapshot, entries: before },
              source: {
                ...value.source,
                constraints: value.source.constraints.filter(
                  (constraint) => opOrder.indexOf(constraint.patch.operationId) < opOrder.indexOf(source.patch.operationId)
                )
              }
            }),
            replay = remapOverridePatch(
              sources,
              input.verifiedTargetAnchors,
              value.target,
              prior.validated.flatMap((item) => (item.relationEdit ? [item.relationEdit] : []))
            )
          for (const [i, item] of snapshot.entries.entries()) {
            if (value.source.constraints[i].patch.operationId !== source.patch.operationId || (item.state === 'discarded' && i !== index))
              continue
            Object.assign(item, {
              state: 'mapped',
              reasonCode: 'HUMAN_REMAPPED',
              patch: replay.patch,
              boundaries: replay.boundaries.filter((boundary) => boundary.id === item.constraintId),
              remapped: true,
              candidateAnchors: input.verifiedTargetAnchors
            })
            affected.add(item.constraintId)
          }
        }
        const next = { ...value, snapshot }
        this.validateResolved(next)
        const version = value.version + 1
        for (const [i, item] of snapshot.entries.entries())
          if (affected.has(item.constraintId))
            item.auditId = this.audit(value.plan.id, value.source.constraints[i], value.target, item, version)
        snapshot.lastDecision = { actor: this.actor, reason: input.reason }
        this.append(value.plan.id, version, value.target.scope, snapshot, input.decision)
        return { ...this.summary({ plan: value.plan, snapshot, version }), affectedConstraintIds: [...affected] }
      })
      .immediate()
  }
  /** The public decision and its working draft are one commit. A materialization
   * conflict rolls back every decision, audit and derived payload written here. */
  resolveAndAdopt(raw: unknown): OverrideResolution {
    const parsed = healthInputs.resolveOverrideConflict.safeParse(raw)
    if (!parsed.success) throw new Error('INVALID_INPUT')
    const input = parsed.data
    return this.connection
      .transaction(() => {
        const resolved = this.resolve(input),
          draft = this.drafts.adoptRebaseDraft({
            ref: input.ref,
            candidateRevisionId: input.candidateRevisionId,
            rebaseId: input.rebaseId,
            expectedVersion: resolved.version
          }),
          current = this.read(input),
          entry = current.snapshot.entries.find((item) => item.constraintId === input.constraintId)
        if (!entry || current.version !== resolved.version) throw new Error('DRAFT_CONFLICT')
        return {
          constraintId: input.constraintId,
          version: current.version,
          decision: input.decision,
          draft,
          auditId: entry.auditId
        }
      })
      .immediate()
  }
  /** Required by the later projection/activation owner. Missing evidence fails
   * closed, even for a source which might have no manual constraints. */
  assertReady(raw: RebaseQuery) {
    const parsed = querySchema.safeParse(raw)
    if (!parsed.success) throw new Error('INVALID_INPUT')
    return this.connection.transaction(() => {
      const value = this.read(parsed.data)
      if (this.summary(value).state !== 'mapped') throw new Error(value.snapshot.canceled ? 'CANCELED' : 'DRAFT_CONFLICT')
      const { patches, validated } = this.validateResolved(value)
      return {
        rebaseId: value.plan.id,
        version: value.version,
        candidateRevisionId: value.plan.new_revision_id,
        sourceConstraintIds: value.snapshot.sourceConstraintIds,
        retainedConstraintIds: value.snapshot.entries.filter((entry) => entry.state === 'mapped').map((entry) => entry.constraintId),
        discardedConstraintIds: value.snapshot.entries.filter((entry) => entry.state === 'discarded').map((entry) => entry.constraintId),
        patches,
        validated
      }
    })()
  }
  adoptDraft(raw: unknown) {
    return this.drafts.adoptRebaseDraft(raw)
  }
  /** A candidate owner can cancel its exact rebase; the original draft and all
   * previous mapping/decision snapshots remain available to their owner. */
  cancel(raw: RebaseQuery & { rebaseId: string; expectedVersion: number; reason: string }) {
    const parsed = querySchema.extend({ rebaseId: DomainIdSchema, expectedVersion: EpochSchema, reason: ReasonSchema }).safeParse(raw)
    if (!parsed.success) throw new Error('INVALID_INPUT')
    return this.connection
      .transaction(() => {
        const { expectedVersion, reason, ...input } = parsed.data,
          plan = this.plan(input, false),
          target = this.drafts.readRebaseRevision(input.candidateRevisionId, input.ref, false),
          value = this.readSnapshot(plan, target)
        if (value.version !== expectedVersion || value.snapshot.canceled || !Number.isSafeInteger(value.version + 1))
          throw new Error('DRAFT_CONFLICT')
        this.append(
          plan.id,
          value.version + 1,
          target.scope,
          { ...value.snapshot, canceled: true, lastDecision: { actor: this.actor, reason } },
          'cancel'
        )
        return this.summary({
          plan,
          version: value.version + 1,
          snapshot: { ...value.snapshot, canceled: true, lastDecision: { actor: this.actor, reason } }
        })
      })
      .immediate()
  }
}
