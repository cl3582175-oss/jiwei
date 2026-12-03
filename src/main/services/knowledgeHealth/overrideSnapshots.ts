import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  DomainIdSchema,
  ReasonSchema,
  SourceSpanRefSchema,
  ManualBoundaryConstraintSchema,
  type SourceSpanRef,
  type ManualBoundaryConstraint
} from '@shared/ragCore'
import { healthInputs, MAX_OVERRIDE_REMAP_ANCHORS } from '@shared/knowledgeHealthSchemas'
import type { HealthPatch, OverrideConflict } from '@shared/knowledgeHealth'
import { payloadHash, payloadScopeKey, readDerivedPayload, type RootPayloadScope } from '../../db/derivedPayloads'
import { qualifySpan } from '../ai/representationEncoding'
import { mapPatchSpans } from './draftValidation'
import type { RebaseSource, RebaseRevision } from './drafts'

export type PlanRow = {
  id: string
  base_revision_id: string
  new_revision_id: string
  source_draft_id: string | null
  source_edit_sequence: number | null
  binding_hash: string
  source_epoch: number
  policy_epoch: number
  actor: string
}
export type RebaseEntry = {
  constraintId: string
  state: OverrideConflict['state']
  reasonCode: string
  candidateAnchors: SourceSpanRef[]
  patch: HealthPatch | null
  auditId: string
  boundaries?: ManualBoundaryConstraint[]
  remapped?: boolean
}
export type RebaseSnapshot = {
  version: 'health-rebase-v1'
  canceled: boolean
  sourceConstraintIds: string[]
  entries: RebaseEntry[]
  lastDecision: { actor: string; reason: string } | null
}
const snapshotSchema = z.strictObject({
  version: z.literal('health-rebase-v1'),
  canceled: z.boolean(),
  lastDecision: z.strictObject({ actor: z.string().min(1), reason: ReasonSchema }).nullable(),
  sourceConstraintIds: z.array(DomainIdSchema).max(200),
  entries: z
    .array(
      z.strictObject({
        constraintId: DomainIdSchema,
        state: z.enum(['mapped', 'conflicted', 'orphaned', 'discarded']),
        reasonCode: z.string().regex(/^[A-Z0-9_]+$/),
        candidateAnchors: z.array(z.unknown()).max(MAX_OVERRIDE_REMAP_ANCHORS),
        patch: z.unknown().nullable(),
        auditId: DomainIdSchema,
        boundaries: z.array(z.unknown()).max(200).optional(),
        remapped: z.boolean().optional()
      })
    )
    .max(200)
})

export function mapBoundary(boundary: ManualBoundaryConstraint, map: (span: SourceSpanRef) => SourceSpanRef): ManualBoundaryConstraint {
  return {
    ...boundary,
    anchors: boundary.anchors.map(map),
    intent:
      boundary.intent.type === 'must_link'
        ? { ...boundary.intent, spans: boundary.intent.spans.map(map) }
        : { ...boundary.intent, left: map(boundary.intent.left), right: map(boundary.intent.right) }
  }
}

/** Stored data only, never a read grant. Callers authorize the actual target. */
export function readOverrideSnapshot(
  connection: Database.Database,
  vaultId: string,
  plan: PlanRow,
  scope: RootPayloadScope,
  version?: number
) {
  const edit = connection
    .prepare(
      version === undefined
        ? 'SELECT * FROM override_rebase_edits WHERE rebase_id=? ORDER BY version DESC LIMIT 1'
        : 'SELECT * FROM override_rebase_edits WHERE rebase_id=? AND version=?'
    )
    .get(...(version === undefined ? [plan.id] : [plan.id, version])) as
    | {
        id: string
        version: number
        payload_id: string | null
        payload_scope_key: string
        content_hash: string
        availability: string
      }
    | undefined
  if (!edit?.payload_id || edit.availability !== 'available' || edit.payload_scope_key !== payloadScopeKey(scope))
    throw new Error('NO_PAYLOAD')
  const bytes = readDerivedPayload(connection, edit.payload_id, scope)
  if (!bytes || payloadHash(bytes) !== edit.content_hash) throw new Error('NO_PAYLOAD')
  let snapshot: RebaseSnapshot
  try {
    const parsed = snapshotSchema.parse(JSON.parse(bytes.toString())),
      ids = parsed.sourceConstraintIds
    if (new Set(ids).size !== ids.length || JSON.stringify(ids) !== JSON.stringify(parsed.entries.map((entry) => entry.constraintId)))
      throw new Error('NO_PAYLOAD')
    // The same complete operation/remap list is retained by each boundary's
    // audit entry. Decode equal JSON only within this actual payload/scope;
    // callers receive independent objects and every audit row is still read.
    const identity = JSON.stringify([vaultId, payloadScopeKey(scope), plan.id, plan.new_revision_id, edit.id, edit.content_hash]),
      patches = new Map<string, HealthPatch>(),
      anchors = new Map<string, SourceSpanRef[]>(),
      decodePatch = (raw: unknown): HealthPatch => {
        const key = identity + '\n' + JSON.stringify(raw)
        let checked = patches.get(key)
        if (!checked) {
          checked = healthInputs.saveDraft.parse({
            ref: { vaultId, entityType: scope.rootType, entityId: scope.rootId },
            baseRevisionId: plan.new_revision_id,
            expectedEditSequence: 0,
            patches: [mapPatchSpans(raw as HealthPatch, (span) => qualifySpan(span, vaultId))]
          }).patches[0]
          patches.set(key, checked)
        }
        return structuredClone(checked)
      },
      decodeAnchors = (raw: unknown[]): SourceSpanRef[] => {
        const key = identity + '\n' + JSON.stringify(raw)
        let checked = anchors.get(key)
        if (!checked) {
          checked = raw.map((span) => SourceSpanRefSchema.parse(qualifySpan(span as SourceSpanRef, vaultId)))
          anchors.set(key, checked)
        }
        return structuredClone(checked)
      }
    snapshot = {
      ...parsed,
      entries: parsed.entries.map((entry) => ({
        ...entry,
        boundaries: entry.boundaries?.map((boundary) =>
          ManualBoundaryConstraintSchema.parse(mapBoundary(boundary as ManualBoundaryConstraint, (span) => qualifySpan(span, vaultId)))
        ),
        candidateAnchors: decodeAnchors(entry.candidateAnchors),
        patch: entry.patch === null ? null : decodePatch(entry.patch)
      }))
    }
    for (const entry of snapshot.entries) {
      const decision = connection
        .prepare('SELECT original_constraint_id,new_revision_id,state,validation FROM override_rebase_decisions WHERE id=?')
        .get(entry.auditId) as { original_constraint_id: string; new_revision_id: string; state: string; validation: string } | undefined
      if (
        !decision ||
        decision.original_constraint_id !== entry.constraintId ||
        decision.new_revision_id !== plan.new_revision_id ||
        decision.state !== entry.state ||
        JSON.parse(decision.validation).rebaseId !== plan.id ||
        (entry.state === 'mapped') !== (entry.patch !== null)
      )
        throw new Error('NO_PAYLOAD')
    }
  } catch {
    throw new Error('NO_PAYLOAD')
  }
  return { version: edit.version, snapshot, editId: edit.id, contentHash: edit.content_hash }
}

export function readOverridePlan(connection: Database.Database, revisionId: string, actor: string, rebaseId?: string): PlanRow {
  const rows = connection
    .prepare(`SELECT * FROM override_rebase_plans WHERE new_revision_id=? AND actor=?${rebaseId ? ' AND id=?' : ''}`)
    .all(...(rebaseId ? [revisionId, actor, rebaseId] : [revisionId, actor])) as PlanRow[]
  if (!rows.length) throw new Error('NOT_FOUND')
  if (rows.length !== 1) throw new Error('DRAFT_CONFLICT')
  return rows[0]
}

export function rebaseBindingHash(source: RebaseSource, target: RebaseRevision, policyEpoch: number): string {
  return payloadHash(
    JSON.stringify({
      sourceRevisionId: source.base.revision.revision.id,
      sourceContentHash: source.base.row.content_hash,
      targetRevisionId: target.revision.revision.id,
      targetContentHash: target.row.content_hash,
      sourceEpoch: target.row.source_epoch,
      policyEpoch,
      draftId: source.draftId,
      editSequence: source.editSequence,
      constraints: source.constraints.map((item) => ({ id: item.constraintId, beforeHash: item.beforeHash, afterHash: item.afterHash }))
    })
  )
}
