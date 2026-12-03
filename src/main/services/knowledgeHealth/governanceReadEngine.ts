import type Database from 'better-sqlite3'
import { SourceSpanRefSchema, sameSource, type SourceSpanRef } from '@shared/ragCore'
import {
  GovernanceReadInputSchema,
  GovernanceTargetSchema,
  LineagePageSchema,
  HistoryPageSchema,
  type GovernanceReadInput,
  type GovernanceTarget,
  type GovernancePage,
  type GovernanceSubjectSchema,
  type LineageEntry,
  type HistoryEntry,
  type LineagePage,
  type HistoryPage
} from '@shared/knowledgeGovernance'
import type { z } from 'zod'
import type { Citation } from '@shared/types'
import { payloadHash } from '../../db/derivedPayloads'
import { strategyCandidateOwned } from './strategyVisibility'
import type { readRetainedCitation } from './evidenceStore'
import type { KnowledgeAccess, KnowledgeContextOwner } from './accessPolicyTypes'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { RagRunView } from '@shared/knowledgeHealth'
import type { MessageRow } from '../ai/chatStorage'
import { qualifySpan } from '../ai/representationEncoding'
import { readGovernanceUnitSpans, readGovernanceConstraintSpans, readGovernanceNativeSpanValidator } from './governanceLocations'

export interface GovernanceReadRuntime {
  assertNamespace(connection: Database.Database, vaultId: string): void
  createAccess(connection: Database.Database, vaultId: string): KnowledgeAccess
  readTrace(connection: Database.Database, vaultId: string, input: HealthInput<'runDetail'>): RagRunView
  readMessage(connection: Database.Database, id: string): Pick<MessageRow, 'id' | 'role' | 'conversationId' | 'citations'> | undefined
  conversationIncognito(connection: Database.Database, id: string): boolean | undefined
  contextOwner(connection: Database.Database, id: string): KnowledgeContextOwner | null
  privateHistory(id: string, connection: Database.Database): boolean
  readRetainedCitation: typeof readRetainedCitation
  pageStart(connection: Database.Database, digest: string, token?: string): { offset: number; expiresAt: number }
  nextPage(connection: Database.Database, digest: string, window: { offset: number; expiresAt: number }): string
}

const LIMIT = 10000,
  PAGE = 50
type Revision = {
  id: string
  root_type: string
  root_id: string
  parent_revision_id: string | null
  origin: string
  author: string
  availability: string
  original_content_hash: string | null
  created_at: number
  reason: string
}
type Provenance = LineageEntry['provenance'][number]
type Subject = z.infer<typeof GovernanceSubjectSchema>
const metadataReasons = new Set([
  'SOURCE_INGEST',
  'HUMAN_CORRECTION',
  'LEGACY_MIGRATION',
  'HUMAN_DRAFT',
  'INHERITED_CONSTRAINT',
  'DRAFT_MATERIALIZED',
  'HUMAN_AUXILIARY_EDIT'
])
const safeReason = (value: string | null): string | null => (value && metadataReasons.has(value) ? value : null)
const provenance = (table: Provenance['table'], id: string): Provenance => ({ table, id })

/** Read existing domain rows on one registered snapshot. No graph/audit table is
 * populated, no producer/cleanup/model/job is started, and no body/title is a DTO.
 * A manifest binding is not a retrieval hit; a registration is not a final cite. */
export class GovernanceReadEngine {
  constructor(
    private readonly connection: Database.Database,
    private readonly vaultId: string,
    private readonly actor: string,
    private readonly runtime: GovernanceReadRuntime
  ) {}

  lineage(raw: GovernanceReadInput): LineagePage {
    return LineagePageSchema.parse(this.read(raw, 'lineage'))
  }
  history(raw: GovernanceReadInput): HistoryPage {
    return HistoryPageSchema.parse(this.read(raw, 'history'))
  }

  private read(raw: GovernanceReadInput, kind: 'lineage' | 'history'): GovernancePage<LineageEntry | HistoryEntry> {
    const input = GovernanceReadInputSchema.parse(raw),
      db = this.connection
    if (input.ref.vaultId !== this.vaultId) throw new Error('WRONG_VAULT')
    this.runtime.assertNamespace(db, this.vaultId)
    return db.transaction((): GovernancePage<LineageEntry | HistoryEntry> => {
      const access = this.runtime.createAccess(db, this.vaultId),
        policy = access.policyStamp(),
        visible = access.visibleMetadata(input.ref)
      if (!visible || visible.private) throw new Error('RESTRICTED')
      const subject: Subject = {
          target: input.revisionId
            ? { type: 'revision', ref: input.ref, revisionId: input.revisionId }
            : { type: 'source', ref: input.ref },
          visibility: 'available',
          reasonCode: null
        },
        empty = (visibility: Subject['visibility'], reasonCode: string): GovernancePage<LineageEntry | HistoryEntry> => ({
          subject: { ...subject, visibility, reasonCode },
          items: [],
          nextCursor: null,
          coverage: { state: visibility === 'restricted' ? 'restricted' : 'not_collected', reasonCodes: [reasonCode] },
          total: { state: 'unknown', value: null, reasonCode }
        })
      // Metadata eligibility never supplies a historical body/owner grant. Do
      // not enumerate hidden versions, private drafts, citations or run counts.
      if (access.authorize({ rootRef: input.ref, purpose: 'semantic_judgment', sink: { type: 'local' } }).decision !== 'allowed')
        return empty('restricted', 'GOVERNANCE_BODY_RESTRICTED')
      const reasons = new Set<string>(['CONTROLLED_PUBLICATION_HISTORY_NOT_COLLECTED', 'DEPENDENCY_PRODUCER_HISTORY_NOT_COLLECTED']),
        budget = { rows: 0, bytes: 0, work: 0 },
        tick = () => {
          if (++budget.work > 200000) throw new Error('RESOURCE_LIMIT')
        },
        accountBytes = (size: number) => {
          budget.bytes += size
          if (budget.bytes > 32 * 1024 * 1024) throw new Error('RESOURCE_LIMIT')
        },
        rows = <T>(sql: string, ...values: unknown[]): T[] => {
          const result: T[] = []
          for (const raw of db.prepare(sql + ' LIMIT ' + (LIMIT + 1)).iterate(...values)) {
            if (++budget.rows > 200000) throw new Error('RESOURCE_LIMIT')
            for (const value of Object.values(raw as Record<string, unknown>))
              if (typeof value === 'string') {
                accountBytes(Buffer.byteLength(value))
              }
            result.push(raw as T)
          }
          if (result.length > LIMIT) reasons.add('GOVERNANCE_READ_LIMIT')
          return result.slice(0, LIMIT)
        },
        revisions = rows<Revision>(
          `SELECT * FROM representation_revisions WHERE root_type=? AND root_id=?${input.revisionId ? ' AND id=?' : ''} ORDER BY created_at,id`,
          input.ref.entityType,
          input.ref.entityId,
          ...(input.revisionId ? [input.revisionId] : [])
        )
      if (input.revisionId && !revisions.length) return empty('broken', 'GOVERNANCE_REVISION_UNAVAILABLE')
      if (input.revisionId && revisions[0].availability === 'restricted') return empty('restricted', 'GOVERNANCE_REVISION_RESTRICTED')
      if (input.revisionId && revisions[0].availability !== 'available') return empty('broken', 'GOVERNANCE_REVISION_UNAVAILABLE')
      const publishedRevision = new Map<string, boolean>(),
        revisionOwnerVisible = (revision: Revision) => {
          if (revision.origin === 'human' && revision.author !== this.actor) {
            if (!publishedRevision.has(revision.id))
              publishedRevision.set(
                revision.id,
                !!db
                  .prepare(
                    `SELECT 1 FROM index_manifest_entries e JOIN index_publications p
                ON p.to_manifest_id=e.manifest_id WHERE e.revision_id=? AND p.availability='available' LIMIT 1`
                  )
                  .get(revision.id)
              )
            if (!publishedRevision.get(revision.id)) return false
          }
          return true
        },
        readableRevision = (revision: Revision) => {
          if (revision.availability !== 'available' || !revisionOwnerVisible(revision)) return false
          return !!access.storedReadScope({ rootRef: input.ref, purpose: 'semantic_judgment', sink: { type: 'local' } }, revision.id)
        }
      if (input.revisionId && !readableRevision(revisions[0])) return empty('restricted', 'GOVERNANCE_REVISION_RESTRICTED')
      const edges: LineageEntry[] = [],
        history: HistoryEntry[] = [],
        revisionIds = new Set(revisions.map((row) => row.id)),
        revisionTarget = (id: string): GovernanceTarget => ({ type: 'revision', ref: input.ref, revisionId: id }),
        source: GovernanceTarget = { type: 'source', ref: input.ref },
        add = (
          id: string,
          from: GovernanceTarget,
          to: GovernanceTarget,
          relation: LineageEntry['relation'],
          proof: Provenance[],
          options: Partial<Pick<LineageEntry, 'basis' | 'validation' | 'visibility' | 'reasonCode'>> = {}
        ) => {
          tick()
          if (edges.length >= LIMIT) {
            reasons.add('GOVERNANCE_READ_LIMIT')
            return
          }
          edges.push({
            id,
            from,
            to,
            relation,
            basis: 'system',
            validation: 'verified',
            visibility: 'available',
            reasonCode: null,
            provenance: proof,
            ...options
          })
        },
        event = (
          id: string,
          revisionId: string | null,
          target: GovernanceTarget,
          action: HistoryEntry['action'],
          at: number,
          proof: Provenance[],
          options: Partial<Pick<HistoryEntry, 'auditId' | 'author' | 'reason' | 'visibility' | 'reasonCode'>> = {}
        ) => {
          tick()
          if (history.length >= LIMIT) {
            reasons.add('GOVERNANCE_READ_LIMIT')
            return
          }
          history.push({
            id,
            ref: input.ref,
            revisionId,
            target,
            action,
            at,
            auditId: null,
            author: null,
            reason: null,
            visibility: 'available',
            reasonCode: null,
            provenance: proof,
            ...options
          })
        },
        relatedRevision = (id: string): Revision | null => {
          const row = db.prepare('SELECT * FROM representation_revisions WHERE id=?').get(id) as Revision | undefined
          if (row && (row.root_type !== input.ref.entityType || row.root_id !== input.ref.entityId)) {
            reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
            return null
          }
          return row ?? null
        },
        snapshotHashes = new Map<string, string | null>(),
        span = (raw: unknown, revision: Revision): SourceSpanRef | null => {
          tick()
          if (!snapshotHashes.has(revision.id)) {
            const artifacts = db.prepare('SELECT snapshot_hash FROM parser_artifacts WHERE revision_id=? LIMIT 2').all(revision.id) as {
              snapshot_hash: string | null
            }[]
            snapshotHashes.set(revision.id, artifacts.length === 1 ? artifacts[0].snapshot_hash : null)
          }
          const stored = raw && typeof raw === 'object' ? (raw as { rootRef?: { vaultId?: unknown } }) : null
          // These owning tables deliberately localize their spans. Reuse the
          // canonical namespace adapter, but never relabel a foreign vault.
          if (!stored?.rootRef || (stored.rootRef.vaultId !== '' && stored.rootRef.vaultId !== this.vaultId)) {
            reasons.add('RECORDED_LOCATION_UNAVAILABLE')
            return null
          }
          const parsed = SourceSpanRefSchema.safeParse(qualifySpan(raw as SourceSpanRef, this.vaultId))
          if (
            !parsed.success ||
            !sameSource(parsed.data.rootRef, input.ref) ||
            parsed.data.revisionId !== revision.id ||
            parsed.data.sourceSnapshotHash !== snapshotHashes.get(revision.id)
          ) {
            reasons.add('RECORDED_LOCATION_UNAVAILABLE')
            return null
          }
          return parsed.data
        }
      const unitLocationCache = new Map<string, SourceSpanRef[] | null>(),
        unitLocations = (revision: Revision, chunkId: string) => {
          if (!unitLocationCache.has(chunkId)) {
            const scope = access.storedReadScope({ rootRef: input.ref, purpose: 'semantic_judgment', sink: { type: 'local' } }, revision.id)
            unitLocationCache.set(
              chunkId,
              scope ? readGovernanceUnitSpans(db, this.vaultId, revision.id, chunkId, scope, accountBytes) : null
            )
          }
          const refs = unitLocationCache.get(chunkId)
          if (!refs) reasons.add('RECORDED_LOCATION_UNAVAILABLE')
          return refs ?? []
        }
      for (const revision of revisions) {
        const proof = [provenance('representation_revisions', revision.id)],
          visibility =
            revision.availability === 'available' ? 'available' : revision.availability === 'restricted' ? 'restricted' : 'broken'
        if (visibility === 'restricted' || (visibility === 'available' && !readableRevision(revision))) {
          reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
          continue
        }
        add(`revision:${revision.id}`, source, revisionTarget(revision.id), 'derived_from', proof, {
          basis: revision.origin === 'human' ? 'human' : revision.origin === 'machine' ? 'parser' : 'system',
          validation: ['human', 'machine'].includes(revision.origin) ? 'verified' : 'suggested',
          visibility,
          reasonCode: visibility === 'broken' ? 'REVISION_BODY_UNAVAILABLE' : null
        })
        event(
          `revision:${revision.id}`,
          revision.id,
          revisionTarget(revision.id),
          revision.origin === 'human' ? 'correction' : revision.origin === 'machine' ? 'parse' : 'unknown',
          revision.created_at,
          proof,
          {
            author: revision.origin === 'human' ? 'human' : revision.origin === 'machine' ? 'machine' : null,
            reason: safeReason(revision.reason),
            visibility
          }
        )
        if (revision.parent_revision_id) {
          const parent = relatedRevision(revision.parent_revision_id)
          // A cross-root parent is not replaced with the current source identity.
          if (!parent) {
            reasons.add(
              db.prepare('SELECT 1 FROM representation_revisions WHERE id=?').get(revision.parent_revision_id)
                ? 'RELATED_RECORDS_NOT_DISCLOSED'
                : 'PARENT_REVISION_UNAVAILABLE'
            )
          } else if (!readableRevision(parent)) {
            reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
          } else
            add(
              `parent:${revision.id}`,
              revisionTarget(revision.parent_revision_id),
              revisionTarget(revision.id),
              revision.origin === 'human' ? 'corrected_from' : 'derived_from',
              proof,
              {
                basis: revision.origin === 'human' ? 'human' : revision.origin === 'machine' ? 'parser' : 'system',
                validation: 'verified'
              }
            )
        }
        const chunks = rows<{ id: string; availability: string }>(
          'SELECT id,availability FROM retrieval_chunk_revisions WHERE revision_id=? ORDER BY ordinal,id',
          revision.id
        )
        for (const chunk of chunks) {
          if (chunk.availability !== 'available' || visibility !== 'available') continue
          for (const [index, rawSpan] of unitLocations(revision, chunk.id).entries()) {
            const selected = span(rawSpan, revision)
            if (selected)
              add(`unit:${chunk.id}:${index}`, revisionTarget(revision.id), { type: 'unit', span: selected }, 'contains', [
                provenance('retrieval_chunk_revisions', chunk.id)
              ])
          }
        }
        const drafts = rows<{ id: string; availability: string; created_at: number }>(
          'SELECT id,availability,created_at FROM representation_drafts WHERE base_revision_id=? AND author=? AND deleted_at IS NULL ORDER BY created_at,id',
          revision.id,
          this.actor
        )
        for (const draft of drafts) {
          if (draft.availability !== 'available') {
            reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
            continue
          }
          const target: GovernanceTarget = { type: 'draft', ref: input.ref, revisionId: revision.id, draftId: draft.id }
          add(`draft:${draft.id}`, revisionTarget(revision.id), target, 'derived_from', [provenance('representation_drafts', draft.id)], {
            basis: 'human'
          })
          const edits = rows<{ id: string; author: string; availability: string; created_at: number }>(
            'SELECT id,author,availability,created_at FROM representation_draft_edits WHERE draft_id=? ORDER BY edit_sequence,id',
            draft.id
          )
          for (const edit of edits)
            if (edit.author === this.actor && edit.availability === 'available')
              event(
                `draft-edit:${edit.id}`,
                revision.id,
                target,
                'draft',
                edit.created_at,
                [provenance('representation_draft_edits', edit.id)],
                { author: 'human' }
              )
          const constraints = rows<{ id: string; availability: string; author: string }>(
            'SELECT id,availability,author FROM manual_unit_constraints WHERE draft_id=? ORDER BY edit_sequence,id',
            draft.id
          )
          for (const constraint of constraints) {
            if (constraint.availability !== 'available' || constraint.author !== this.actor) continue
            const targetConstraint: GovernanceTarget = {
                type: 'constraint',
                ref: input.ref,
                revisionId: revision.id,
                constraintId: constraint.id
              },
              proof = [provenance('manual_unit_constraints', constraint.id)]
            add(`constraint:${constraint.id}`, target, targetConstraint, 'contains', proof, { basis: 'human' })
            try {
              const scope = access.storedReadScope(
                  { rootRef: input.ref, purpose: 'semantic_judgment', sink: { type: 'local' } },
                  revision.id
                ),
                refs = scope
                  ? readGovernanceConstraintSpans(db, this.vaultId, revision.id, constraint.id, this.actor, scope, accountBytes)
                  : null
              if (!refs) reasons.add('RECORDED_LOCATION_UNAVAILABLE')
              if (refs)
                for (const [index, rawSpan] of refs.entries()) {
                  const selected = span(rawSpan, revision)
                  if (selected)
                    add(
                      `constraint-anchor:${constraint.id}:${index}`,
                      targetConstraint,
                      { type: 'unit', span: selected },
                      'bound_to',
                      proof,
                      { basis: 'human', reasonCode: 'SAVED_INTENT_NOT_PUBLICATION' }
                    )
                }
            } catch {
              reasons.add('RECORDED_LOCATION_UNAVAILABLE')
            }
          }
        }
      }
      const rebase = rows<{ id: string; base_revision_id: string; new_revision_id: string; created_at: number }>(
        `SELECT p.id,p.base_revision_id,p.new_revision_id,p.created_at FROM override_rebase_plans p JOIN representation_revisions r ON r.id=p.new_revision_id WHERE r.root_type=? AND r.root_id=? AND p.actor=?${input.revisionId ? ' AND (p.base_revision_id=? OR p.new_revision_id=?)' : ''} ORDER BY p.created_at,p.id`,
        input.ref.entityType,
        input.ref.entityId,
        this.actor,
        ...(input.revisionId ? [input.revisionId, input.revisionId] : [])
      )
      for (const plan of rebase) {
        const from = relatedRevision(plan.base_revision_id),
          to = relatedRevision(plan.new_revision_id)
        if (!from || !to || !readableRevision(from) || !readableRevision(to)) {
          reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
          continue
        }
        const proof = [provenance('override_rebase_plans', plan.id)]
        add(`rebase:${plan.id}`, revisionTarget(from.id), revisionTarget(to.id), 'rebased_to', proof, {
          validation: 'suggested',
          reasonCode: 'REBASE_PLAN_IS_NOT_APPLIED_INTENT'
        })
        event(`rebase:${plan.id}`, to.id, revisionTarget(to.id), 'rebase', plan.created_at, proof, {
          reason: 'REBASE_PLAN_RECORDED'
        })
        for (const edit of rows<{ id: string; availability: string; actor: string; created_at: number }>(
          'SELECT id,availability,actor,created_at FROM override_rebase_edits WHERE rebase_id=? ORDER BY version,id',
          plan.id
        ))
          if (edit.availability === 'available' && edit.actor === this.actor)
            event(
              `rebase-edit:${edit.id}`,
              to.id,
              revisionTarget(to.id),
              'rebase',
              edit.created_at,
              [provenance('override_rebase_edits', edit.id)],
              { reason: 'REBASE_DECISION_RECORDED' }
            )
      }
      for (const decision of rows<{
        id: string
        original_constraint_id: string
        base_revision_id: string
        new_revision_id: string
        snapshot_hash: string
        recipe_id: string
        target_snapshot: string | null
        target_recipe: string | null
        state: string
        availability: string
        created_at: number
      }>(
        `SELECT d.id,d.original_constraint_id,c.revision_id base_revision_id,d.new_revision_id,d.snapshot_hash,d.recipe_id,
        n.original_content_hash target_snapshot,n.recipe_id target_recipe,d.state,c.availability,d.created_at
        FROM override_rebase_decisions d JOIN manual_unit_constraints c ON c.id=d.original_constraint_id
        JOIN representation_revisions n ON n.id=d.new_revision_id
        WHERE c.root_type=? AND c.root_id=? AND n.root_type=c.root_type AND n.root_id=c.root_id AND c.author=? AND d.actor=?
        ${input.revisionId ? ' AND (c.revision_id=? OR d.new_revision_id=?)' : ''} ORDER BY d.created_at,d.id`,
        input.ref.entityType,
        input.ref.entityId,
        this.actor,
        this.actor,
        ...(input.revisionId ? [input.revisionId, input.revisionId] : [])
      )) {
        const from = relatedRevision(decision.base_revision_id),
          to = relatedRevision(decision.new_revision_id)
        if (decision.availability !== 'available' || !from || !to || !readableRevision(from) || !readableRevision(to)) {
          reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
          continue
        }
        const bound = decision.snapshot_hash === decision.target_snapshot && decision.recipe_id === decision.target_recipe,
          proof = [provenance('override_rebase_decisions', decision.id)],
          reasonCode = !bound
            ? 'MAPPING_DECISION_BINDING_UNAVAILABLE'
            : decision.state === 'mapped'
              ? 'RECORDED_MAPPING_NOT_PUBLICATION'
              : decision.state === 'discarded'
                ? 'OVERRIDE_DISCARDED'
                : 'OVERRIDE_UNRESOLVED'
        add(
          `rebase-decision:${decision.id}`,
          { type: 'constraint', ref: input.ref, revisionId: from.id, constraintId: decision.original_constraint_id },
          revisionTarget(to.id),
          'bound_to',
          proof,
          {
            validation: bound && decision.state === 'mapped' ? 'verified' : 'invalid',
            visibility: bound ? 'available' : 'broken',
            reasonCode
          }
        )
        event(`rebase-decision:${decision.id}`, to.id, revisionTarget(to.id), 'rebase', decision.created_at, proof, {
          auditId: decision.id,
          reason: reasonCode
        })
      }
      const memberships = rows<{
          id: string
          manifest_id: string
          revision_id: string
          state: string | null
          purpose: string | null
          created_at: number
        }>(
          `SELECT e.id,e.manifest_id,e.revision_id,m.state,m.purpose,m.created_at FROM index_manifest_entries e LEFT JOIN index_manifests m ON m.id=e.manifest_id WHERE e.root_type=? AND e.root_id=?${input.revisionId ? ' AND e.revision_id=?' : ''} ORDER BY e.created_at,e.id`,
          input.ref.entityType,
          input.ref.entityId,
          ...(input.revisionId ? [input.revisionId] : [])
        ),
        manifests = new Map<string, (typeof memberships)[number]>()
      for (const member of memberships) {
        const revision = relatedRevision(member.revision_id)
        if (!revisionIds.has(member.revision_id) || !revision || !readableRevision(revision)) continue
        if (member.purpose === 'health_correction') {
          const published = db
              .prepare("SELECT 1 FROM index_publications WHERE to_manifest_id=? AND availability='available' LIMIT 1")
              .get(member.manifest_id),
            owned = strategyCandidateOwned(db, this.actor, member.manifest_id, member.revision_id)
          if (!published && !owned) {
            reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
            continue
          }
        }
        const manifest: GovernanceTarget = { type: 'manifest', vaultId: this.vaultId, manifestId: member.manifest_id }
        add(
          `manifest-member:${member.id}`,
          revisionTarget(member.revision_id),
          manifest,
          'contains',
          [provenance('index_manifest_entries', member.id)],
          { visibility: member.state ? 'available' : 'broken', reasonCode: member.state ? null : 'MANIFEST_RECORD_UNAVAILABLE' }
        )
        if (!member.state) continue
        manifests.set(member.manifest_id, member)
        event(
          `manifest:${member.manifest_id}:${member.revision_id}`,
          member.revision_id,
          manifest,
          'build',
          member.created_at,
          [provenance('index_manifests', member.manifest_id)],
          { reason: member.purpose === 'health_correction' ? 'CANDIDATE_MANIFEST_RECORDED' : 'INGEST_MANIFEST_RECORDED' }
        )
      }
      const seenPublications = new Set<string>(),
        seenRuns = new Set<string>(),
        seenCandidateRuns = new Set<string>(),
        runDetails = new Map<string, RagRunView | null>(),
        traceReader = { detail: (request: HealthInput<'runDetail'>) => this.runtime.readTrace(db, this.vaultId, request) },
        canReadRun = (id: string) => {
          if (!runDetails.has(id)) {
            try {
              const detail = traceReader.detail({ vaultId: this.vaultId, runId: id })
              accountBytes(Buffer.byteLength(JSON.stringify(detail)))
              runDetails.set(id, detail)
            } catch (error) {
              if (error instanceof Error && error.message === 'RESOURCE_LIMIT') throw error
              runDetails.set(id, null)
            }
          }
          const allowed = runDetails.get(id)?.state === 'available'
          if (!allowed) reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
          return allowed
        },
        observedRunCandidates = (runId: string) => {
          if (seenCandidateRuns.has(runId) || !canReadRun(runId)) return
          seenCandidateRuns.add(runId)
          let detail = runDetails.get(runId)!
          while (detail?.state === 'available') {
            for (const candidate of detail.candidates.items) {
              tick()
              // Current producers retain channel observations inside the owned
              // run payload. The old rag_candidates table is not their writer.
              // A manifest binding alone never supplies this observation.
              if (
                !candidate.rootRef ||
                !sameSource(candidate.rootRef, input.ref) ||
                !candidate.revisionId ||
                !revisionIds.has(candidate.revisionId) ||
                !candidate.key.startsWith('chunk:')
              )
                continue
              const revision = relatedRevision(candidate.revisionId),
                chunkId = candidate.key.slice(6)
              if (!revision || !readableRevision(revision)) continue
              for (const [index, rawSpan] of unitLocations(revision, chunkId).entries()) {
                const selected = span(rawSpan, revision)
                if (!selected) continue
                const identity = payloadHash(
                  JSON.stringify([runId, candidate.retrievalRunId, candidate.eventSequence, candidate.channel, chunkId])
                )
                add(
                  `trace-candidate:${identity}:${index}`,
                  { type: 'unit', span: selected },
                  { type: 'run', vaultId: this.vaultId, runId },
                  'retrieved_in',
                  [provenance('rag_runs', runId), provenance('retrieval_chunk_revisions', chunkId)],
                  { reasonCode: 'CANDIDATE_RECORD_NOT_ACTUAL_READ_PROOF' }
                )
              }
            }
            if (!detail.candidates.nextCursor) break
            tick()
            detail = traceReader.detail({ vaultId: this.vaultId, runId, cursor: detail.candidates.nextCursor })
            accountBytes(Buffer.byteLength(JSON.stringify(detail)))
          }
        }
      for (const [manifestId, member] of manifests) {
        const manifest: GovernanceTarget = { type: 'manifest', vaultId: this.vaultId, manifestId }
        for (const publication of rows<{
          id: string
          from_manifest_id: string | null
          to_manifest_id: string
          rollback_of: string | null
          preview_id: string | null
          availability: string
          created_at: number
        }>(
          'SELECT id,from_manifest_id,to_manifest_id,rollback_of,preview_id,availability,created_at FROM index_publications WHERE from_manifest_id=? OR to_manifest_id=? ORDER BY created_at,id',
          manifestId,
          manifestId
        )) {
          if (seenPublications.has(publication.id)) continue
          seenPublications.add(publication.id)
          if (publication.availability !== 'available') {
            reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
            continue
          }
          const target: GovernanceTarget = { type: 'publication', vaultId: this.vaultId, publicationId: publication.id },
            proof = [provenance('index_publications', publication.id)]
          if (
            publication.preview_id &&
            db
              .prepare(
                `SELECT 1 FROM change_previews p JOIN index_manifests m ON m.id=?
            WHERE p.id=? AND p.action=? AND p.base_manifest_id IS ? AND p.consumed_at IS NOT NULL
            AND p.content_hash=m.member_hash AND p.config_hash=m.strategy_hash`
              )
              .get(
                publication.to_manifest_id,
                publication.preview_id,
                publication.rollback_of ? 'rollback' : 'publish',
                publication.from_manifest_id
              )
          )
            reasons.delete('CONTROLLED_PUBLICATION_HISTORY_NOT_COLLECTED')
          if (manifests.has(publication.to_manifest_id))
            add(
              `publication-to:${publication.id}`,
              { type: 'manifest', vaultId: this.vaultId, manifestId: publication.to_manifest_id },
              target,
              'published_as',
              proof
            )
          if (publication.from_manifest_id && manifests.has(publication.from_manifest_id))
            add(
              `publication-from:${publication.id}`,
              { type: 'manifest', vaultId: this.vaultId, manifestId: publication.from_manifest_id },
              target,
              'published_as',
              proof
            )
          if (publication.rollback_of) {
            const previous = db
              .prepare('SELECT from_manifest_id,to_manifest_id,availability FROM index_publications WHERE id=?')
              .get(publication.rollback_of) as { from_manifest_id: string | null; to_manifest_id: string; availability: string } | undefined
            if (
              previous?.availability === 'available' &&
              previous.to_manifest_id === publication.from_manifest_id &&
              manifests.has(previous.to_manifest_id) &&
              (!previous.from_manifest_id || manifests.has(previous.from_manifest_id))
            )
              add(
                `rollback-of:${publication.id}`,
                target,
                { type: 'publication', vaultId: this.vaultId, publicationId: publication.rollback_of },
                'derived_from',
                [...proof, provenance('index_publications', publication.rollback_of)],
                { reasonCode: 'ROLLBACK_OF_PUBLICATION' }
              )
            else reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
          }
          event(
            `publication:${publication.id}`,
            manifests.get(publication.to_manifest_id)?.revision_id ?? member.revision_id,
            target,
            publication.rollback_of ? 'rollback' : 'publication',
            publication.created_at,
            proof,
            {
              auditId: publication.id,
              author: !publication.rollback_of && member.purpose === 'ingest' ? 'machine' : null,
              reason: 'PUBLICATION_AUDIT_RECORDED'
            }
          )
        }
        for (const decision of rows<{ id: string; action: string; availability: string; created_at: number }>(
          'SELECT id,action,availability,created_at FROM index_candidate_decisions WHERE candidate_manifest_id=? ORDER BY created_at,id',
          manifestId
        ))
          if (decision.availability === 'available' && decision.action === 'reject')
            event(
              `rejection:${decision.id}`,
              member.revision_id,
              manifest,
              'rejection',
              decision.created_at,
              [provenance('index_candidate_decisions', decision.id)],
              { auditId: decision.id, reason: 'CANDIDATE_REJECTION_RECORDED' }
            )
        for (const run of rows<{ id: string; parent_run_id: string | null }>(
          'SELECT id,parent_run_id FROM rag_runs WHERE manifest_id=? ORDER BY created_at,id',
          manifestId
        )) {
          if (seenRuns.has(run.id) || !canReadRun(run.id)) continue
          seenRuns.add(run.id)
          const target: GovernanceTarget = { type: 'run', vaultId: this.vaultId, runId: run.id }
          add(`run-manifest:${run.id}`, manifest, target, 'bound_to', [provenance('rag_runs', run.id)], {
            reasonCode: 'FIXED_MANIFEST_NOT_SOURCE_USE_PROOF'
          })
          observedRunCandidates(run.id)
          if (run.parent_run_id && canReadRun(run.parent_run_id))
            add(`run-parent:${run.id}`, { type: 'run', vaultId: this.vaultId, runId: run.parent_run_id }, target, 'derived_from', [
              provenance('rag_runs', run.id)
            ])
        }
      }
      for (const candidate of rows<{
        id: string
        run_id: string
        chunk_revision_id: string
        revision_id: string
        availability: string
      }>(
        `SELECT c.id,c.run_id,c.chunk_revision_id,ch.revision_id,ch.availability FROM rag_candidates c
        JOIN retrieval_chunk_revisions ch ON ch.id=c.chunk_revision_id JOIN representation_revisions r ON r.id=ch.revision_id
        WHERE r.root_type=? AND r.root_id=?${input.revisionId ? ' AND r.id=?' : ''} ORDER BY c.created_at,c.id`,
        input.ref.entityType,
        input.ref.entityId,
        ...(input.revisionId ? [input.revisionId] : [])
      )) {
        if (candidate.availability !== 'available' || !canReadRun(candidate.run_id)) continue
        const revision = relatedRevision(candidate.revision_id)
        if (!revision || !readableRevision(revision)) continue
        try {
          for (const [index, rawSpan] of unitLocations(revision, candidate.chunk_revision_id).entries()) {
            const selected = span(rawSpan, revision)
            if (selected)
              add(
                `candidate:${candidate.id}:${index}`,
                { type: 'unit', span: selected },
                { type: 'run', vaultId: this.vaultId, runId: candidate.run_id },
                'retrieved_in',
                [provenance('rag_candidates', candidate.id), provenance('retrieval_chunk_revisions', candidate.chunk_revision_id)],
                { reasonCode: 'CANDIDATE_RECORD_NOT_ACTUAL_READ_PROOF' }
              )
          }
        } catch {
          reasons.add('RECORDED_LOCATION_UNAVAILABLE')
        }
      }
      // Existing canonical registrations remain registrations, even when they
      // were never sent or used. A final citation edge needs the existing
      // independent retained-citation reader and formal answer association.
      const citations = rows<{
        id: string
        scope_id: string
        scope_type: string
        citation_no: number
        evidence_id: string | null
        bundle_id: string | null
        scope_evidence_id: string | null
        revision_id: string
        availability: string
      }>(
        `SELECT c.id,c.scope_id,c.scope_type,c.citation_no,c.evidence_id,c.bundle_id,
        coalesce(e.id,first.id) scope_evidence_id,coalesce(e.revision_id,b.revision_id) revision_id,
        coalesce(e.availability,b.availability) availability FROM citation_entries c
        LEFT JOIN evidence_snapshots e ON e.id=c.evidence_id LEFT JOIN evidence_bundles b ON b.id=c.bundle_id
        LEFT JOIN evidence_bundle_members m ON m.bundle_id=b.id AND m.ordinal=0
        LEFT JOIN evidence_snapshots first ON first.id=m.evidence_id
        WHERE coalesce(e.vault_id,first.vault_id)=? AND coalesce(e.root_type,first.root_type)=?
        AND coalesce(e.root_id,first.root_id)=?${input.revisionId ? ' AND coalesce(e.revision_id,b.revision_id)=?' : ''} ORDER BY c.created_at,c.id`,
        this.vaultId,
        input.ref.entityType,
        input.ref.entityId,
        ...(input.revisionId ? [input.revisionId] : [])
      )
      for (const citation of citations) {
        if (!citation.revision_id || !revisionIds.has(citation.revision_id)) {
          reasons.add('CITATION_REVISION_NOT_COLLECTED')
          continue
        }
        const citationRevision = relatedRevision(citation.revision_id)
        if (!citationRevision || !readableRevision(citationRevision)) {
          reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
          continue
        }
        if (citation.scope_type !== 'message' || citation.availability !== 'available') {
          reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
          continue
        }
        const message = this.runtime.readMessage(db, citation.scope_id)
        if (
          !message ||
          message.role !== 'assistant' ||
          !this.runtime.contextOwner(db, message.conversationId) ||
          this.runtime.conversationIncognito(db, message.conversationId) ||
          this.runtime.privateHistory(message.conversationId, db)
        ) {
          reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
          continue
        }
        if (
          !access.storedEvidenceReadScope(
            { rootRef: input.ref, conversationId: message.conversationId, purpose: 'semantic_judgment', sink: { type: 'local' } },
            citation.scope_evidence_id!
          )
        ) {
          reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
          continue
        }
        let retained: ReturnType<typeof readRetainedCitation> | null = null
        if (citation.bundle_id) {
          // The first member only locates the bundle. Independent ownership,
          // every ordered member and every retained byte must all validate
          // before a bundle registration or its identities become visible.
          try {
            const originals = JSON.parse(message.citations ?? '[]') as Citation[],
              original = originals.find((item) => item.n === citation.citation_no)
            retained = original ? this.runtime.readRetainedCitation(db, message.id, original) : null
            if (retained?.bundle?.bundleId !== citation.bundle_id) throw new Error('BUNDLE_BINDING_UNAVAILABLE')
          } catch {
            reasons.add('CITATION_LOCATION_NOT_COLLECTED')
            continue
          }
        }
        const target: GovernanceTarget = {
            type: 'citation',
            vaultId: this.vaultId,
            citationEntryId: citation.id,
            scopeType: 'message',
            scopeId: citation.scope_id
          },
          proof = [
            provenance('citation_entries', citation.id),
            citation.bundle_id
              ? provenance('evidence_bundles', citation.bundle_id)
              : provenance('evidence_snapshots', citation.evidence_id!)
          ]
        add(`citation-registration:${citation.id}`, revisionTarget(citation.revision_id), target, 'contains', proof, {
          reasonCode: 'REGISTRATION_NOT_ACTUAL_CITATION_PROOF'
        })
        try {
          if (!retained) {
            const originals = JSON.parse(message.citations ?? '[]') as Citation[],
              original = originals.find((item) => item.n === citation.citation_no)
            retained = original ? this.runtime.readRetainedCitation(db, message.id, original) : null
          }
          if (!retained || retained.sendCertification !== 'formal_send_members') continue
          // Citation bodies/pins have their own lifetime. Diagnostic expiry or
          // an unreadable run cannot erase this independently authorized native
          // citation location, or disclose that run's identity/count instead.
          const nativeRefs = retained.selected?.nativeRefs ?? retained.bundle?.members.flatMap((member) => member.identity.spans) ?? []
          for (const [index, native] of nativeRefs.entries()) {
            const selected = span(native, citationRevision)
            if (selected)
              add(`citation-location:${citation.id}:${index}`, { type: 'unit', span: selected }, target, 'cited_by', proof, {
                reasonCode: 'CITATION_ASSOCIATION_NOT_ANSWER_SUPPORT'
              })
          }
          const links = rows<{ id: string; run_id: string }>(
            "SELECT id,run_id FROM answer_evidence_links WHERE citation_entry_id=? AND message_id=? AND availability='available' ORDER BY created_at,id",
            citation.id,
            message.id
          )
          for (const link of links) {
            if (!canReadRun(link.run_id)) continue
            add(
              `citation-run:${link.id}`,
              { type: 'run', vaultId: this.vaultId, runId: link.run_id },
              target,
              'cited_by',
              [...proof, provenance('answer_evidence_links', link.id)],
              { reasonCode: 'CITATION_ASSOCIATION_NOT_ANSWER_SUPPORT' }
            )
          }
        } catch {
          reasons.add('CITATION_LOCATION_NOT_COLLECTED')
        }
      }
      // Legacy explicit edges are read only when their exact stored endpoints
      // remain valid and authorized. No new knowledge_lineage rows are written.
      const nativeValidators = new Map<string, ReturnType<typeof readGovernanceNativeSpanValidator>>(),
        validNative = (endpoint: SourceSpanRef) => {
          if (endpoint.rootRef.entityType === 'web') return false
          const revision = db.prepare('SELECT * FROM representation_revisions WHERE id=?').get(endpoint.revisionId) as Revision | undefined
          if (!revision || revision.availability !== 'available' || !revisionOwnerVisible(revision)) return false
          if (!nativeValidators.has(endpoint.revisionId)) {
            const scope = access.storedReadScope(
              { rootRef: endpoint.rootRef, purpose: 'semantic_judgment', sink: { type: 'local' } },
              endpoint.revisionId
            )
            nativeValidators.set(
              endpoint.revisionId,
              scope ? readGovernanceNativeSpanValidator(db, this.vaultId, endpoint.revisionId, scope, accountBytes) : null
            )
          }
          return nativeValidators.get(endpoint.revisionId)?.(endpoint) === true
        }
      for (const row of rows<{ id: string; from_ref: string; to_ref: string; relation: string; basis: string; validation: string }>(
        `SELECT l.id,l.from_ref,l.to_ref,l.relation,l.basis,l.validation FROM knowledge_lineage l JOIN representation_revisions r ON r.id=l.revision_id WHERE r.root_type=? AND r.root_id=?${input.revisionId ? ' AND r.id=?' : ''} ORDER BY l.created_at,l.id`,
        input.ref.entityType,
        input.ref.entityId,
        ...(input.revisionId ? [input.revisionId] : [])
      )) {
        try {
          const from = SourceSpanRefSchema.parse(JSON.parse(row.from_ref)),
            to = SourceSpanRefSchema.parse(JSON.parse(row.to_ref)),
            endpoints = [from, to]
          if (
            endpoints.some((endpoint) => {
              if (endpoint.rootRef.entityType === 'web' || endpoint.rootRef.vaultId !== this.vaultId) return true
              const metadata = access.visibleMetadata(endpoint.rootRef)
              return (
                !metadata ||
                metadata.private ||
                access.authorize({ rootRef: endpoint.rootRef, purpose: 'semantic_judgment', sink: { type: 'local' } }).decision !==
                  'allowed'
              )
            })
          ) {
            reasons.add('RELATED_RECORDS_NOT_DISCLOSED')
            continue
          }
          if (!endpoints.every(validNative)) {
            reasons.add('LEGACY_LINEAGE_NOT_COLLECTED')
            continue
          }
          if (
            !['derived_from', 'corrected_from', 'published_as', 'cited_by'].includes(row.relation) ||
            !['parser', 'human', 'model'].includes(row.basis) ||
            !['verified', 'suggested', 'invalid'].includes(row.validation)
          ) {
            reasons.add('LEGACY_LINEAGE_NOT_COLLECTED')
            continue
          }
          const entry = {
            id: `explicit:${row.id}`,
            from: GovernanceTargetSchema.parse({ type: 'unit', span: from }),
            to: GovernanceTargetSchema.parse({ type: 'unit', span: to }),
            relation: row.relation,
            basis: row.basis,
            validation: row.validation,
            visibility: 'available',
            reasonCode: null,
            provenance: [provenance('knowledge_lineage', row.id)]
          }
          const parsed = LineagePageSchema.shape.items.element.safeParse(entry)
          if (parsed.success)
            add(parsed.data.id, parsed.data.from, parsed.data.to, parsed.data.relation, parsed.data.provenance, {
              basis: parsed.data.basis,
              validation: parsed.data.validation,
              visibility: parsed.data.visibility,
              reasonCode: parsed.data.reasonCode
            })
          else reasons.add('LEGACY_LINEAGE_NOT_COLLECTED')
        } catch {
          reasons.add('LEGACY_LINEAGE_NOT_COLLECTED')
        }
      }
      if (access.policyStamp().epoch !== policy.epoch || !access.visibleMetadata(input.ref)) throw new Error('PERMISSION_CHANGED')
      const items = kind === 'lineage' ? edges : history.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
        digest = payloadHash(
          JSON.stringify({ kind, input: { ...input, cursor: undefined }, policyEpoch: policy.epoch, actor: this.actor, items })
        ),
        page = this.runtime.pageStart(db, digest, input.cursor),
        end = page.offset + PAGE
      return {
        subject,
        coverage: { state: items.length ? 'partial' : 'not_collected', reasonCodes: [...reasons].sort() },
        items: items.slice(page.offset, end),
        nextCursor: end < items.length ? this.runtime.nextPage(db, digest, { ...page, offset: end }) : null,
        total: { state: 'unknown', value: null, reasonCode: 'GOVERNANCE_HISTORY_COMPLETENESS_NOT_ESTABLISHED' }
      }
    })()
  }
}
