import type { Citation } from '@shared/types'
import { sameSource, SourceRefSchema, SourceSpanRefSchema, type SourceRef } from '@shared/ragCore'
import {
  GovernanceDetailInputSchema,
  GovernanceDetailSchema,
  governanceTargetVault,
  type GovernanceDetail,
  type GovernanceDetailInput,
  type GovernanceDetailItem
} from '@shared/knowledgeGovernance'
import { payloadHash } from '../../db/derivedPayloads'
import { RepresentationStore, type OpenedRepresentationVault, type StoredManifest } from '../ai/representationStore'
import { chatStorage } from '../ai/chatStorage'
import { hasPrivateAttachmentHistory } from '../attachmentsAccess'
import { createKnowledgeAccess, readKnowledgeContextOwner } from './access'
import { assertRegisteredKnowledgeConnection } from './vault'
import { healthPageStart, nextHealthCursor } from './healthPages'
import { readRetainedCitation } from './evidenceStore'
import { readGovernanceNativeSpanValidator } from './governanceLocations'
import { ChatTraceReader } from './traceReadModel'
import { strategyCandidateOwned } from './strategyVisibility'

type Available = Extract<GovernanceDetail, { state: 'available' }>
type Failure = { state: 'restricted' | 'broken' | 'not_collected'; reason: string }
type Core = Pick<Available, 'detail' | 'provenance'> & { items: GovernanceDetailItem[]; hidden: boolean; reasons: string[] }
type Access = ReturnType<typeof createKnowledgeAccess>
type ManifestRead = { state: 'available'; manifest: StoredManifest } | Failure
const manifestTarget = (vaultId: string, manifestId: string) => ({ type: 'manifest' as const, vaultId, manifestId })
const failure = (state: Failure['state'], reason: string): Failure => ({ state, reason })

/** Exact local domain records. No write, current-revision substitution, route
 * synthesis, model call, artifact-owner guess, or source title/body is a result. */
export class GovernanceTargetReader {
  constructor(
    private readonly opened: OpenedRepresentationVault,
    private readonly actor: string
  ) {}

  detail(raw: GovernanceDetailInput): GovernanceDetail {
    const input = GovernanceDetailInputSchema.parse(raw),
      { connection: db, vaultId } = this.opened
    if (input.ref.vaultId !== vaultId || governanceTargetVault(input.target) !== vaultId) throw new Error('WRONG_VAULT')
    if (!this.actor.trim()) throw new Error('RESTRICTED')
    assertRegisteredKnowledgeConnection(db, vaultId)
    return db.transaction(() => {
      const access = createKnowledgeAccess(db, vaultId),
        stamp = access.policyStamp().epoch,
        unavailable = (value: Failure): GovernanceDetail =>
          GovernanceDetailSchema.parse({
            state: value.state,
            subject: { target: input.target, visibility: value.state, reasonCode: value.reason },
            detail: null,
            items: [],
            nextCursor: null,
            provenance: [],
            total: { state: 'unknown', value: null, reasonCode: value.reason },
            coverage: { state: value.state === 'restricted' ? 'restricted' : 'not_collected', reasonCodes: [value.reason] }
          }),
        metadata = access.visibleMetadata(input.ref)
      if (
        !metadata ||
        metadata.private ||
        access.authorize({ rootRef: input.ref, purpose: 'semantic_judgment', sink: { type: 'local' } }).decision !== 'allowed'
      )
        return unavailable(failure('restricted', 'GOVERNANCE_TARGET_RESTRICTED'))
      const core =
        input.target.type === 'manifest'
          ? this.manifest(input, access)
          : input.target.type === 'publication'
            ? this.publication(input, access)
            : this.citation(input, access)
      if ('state' in core) return unavailable(core)
      if (core.items.length > 10000) throw new Error('RESOURCE_LIMIT')
      if (access.policyStamp().epoch !== stamp) throw new Error('PERMISSION_CHANGED')
      assertRegisteredKnowledgeConnection(db, vaultId)
      const pageSize = input.pageSize ?? 50,
        digest = payloadHash(JSON.stringify({ ref: input.ref, target: input.target, pageSize, actor: this.actor, stamp, core })),
        page = healthPageStart(db, digest, input.cursor),
        end = page.offset + pageSize
      return GovernanceDetailSchema.parse({
        state: 'available',
        subject: { target: input.target, visibility: 'available', reasonCode: null },
        detail: core.detail,
        provenance: core.provenance,
        items: core.items.slice(page.offset, end),
        nextCursor: end < core.items.length ? nextHealthCursor(db, digest, { ...page, offset: end }) : null,
        total: core.hidden
          ? { state: 'unknown', value: null, reasonCode: 'RELATED_RECORDS_NOT_DISCLOSED' }
          : { state: 'known', value: core.items.length },
        coverage: { state: 'partial', reasonCodes: [...new Set(['LOCAL_TARGET_DETAILS_ONLY', ...core.reasons])].sort() }
      })
    })()
  }

  private readManifest(id: string, ref: SourceRef, access: Access): ManifestRead {
    const db = this.opened.connection
    let manifest: StoredManifest
    try {
      manifest = new RepresentationStore(this.opened).getManifest({ vaultId: this.opened.vaultId, id })
    } catch {
      return failure('broken', 'GOVERNANCE_MANIFEST_UNAVAILABLE')
    }
    if (!manifest.roots.some((root) => root.rootType === ref.entityType && root.rootId === ref.entityId))
      return failure('restricted', 'GOVERNANCE_TARGET_RESTRICTED')
    const published = !!db.prepare("SELECT 1 FROM index_publications WHERE to_manifest_id=? AND availability='available' LIMIT 1").get(id)
    if (manifest.purpose === 'health_correction' && !published && !strategyCandidateOwned(db, this.actor, id))
      return failure('restricted', 'GOVERNANCE_TARGET_RESTRICTED')
    for (const root of manifest.roots) {
      const source = SourceRefSchema.parse({ vaultId: this.opened.vaultId, entityType: root.rootType, entityId: root.rootId }),
        metadata = access.visibleMetadata(source),
        row = db
          .prepare('SELECT origin,author,availability FROM representation_revisions WHERE id=? AND root_type=? AND root_id=?')
          .get(root.revisionId, root.rootType, root.rootId) as { origin: string; author: string; availability: string } | undefined
      if (
        !metadata ||
        metadata.private ||
        access.authorize({ rootRef: source, purpose: 'semantic_judgment', sink: { type: 'local' } }).decision !== 'allowed'
      )
        return failure('restricted', 'GOVERNANCE_TARGET_RESTRICTED')
      if (!row || (row.availability !== 'available' && row.availability !== 'restricted'))
        return failure('broken', 'GOVERNANCE_MANIFEST_BODY_UNAVAILABLE')
      if (
        row.availability === 'restricted' ||
        !access.storedReadScope({ rootRef: source, purpose: 'semantic_judgment', sink: { type: 'local' } }, root.revisionId)
      )
        return failure('restricted', 'GOVERNANCE_TARGET_RESTRICTED')
      if (
        row.origin === 'human' &&
        row.author !== this.actor &&
        !db
          .prepare(
            `SELECT 1 FROM index_manifest_entries e JOIN index_publications p
        ON p.to_manifest_id=e.manifest_id WHERE e.revision_id=? AND p.availability='available' LIMIT 1`
          )
          .get(root.revisionId)
      )
        return failure('restricted', 'GOVERNANCE_TARGET_RESTRICTED')
    }
    return { state: 'available', manifest }
  }

  private manifest(input: GovernanceDetailInput, access: Access): Core | Failure {
    if (input.target.type !== 'manifest') throw new Error('INVALID_TARGET')
    const read = this.readManifest(input.target.manifestId, input.ref, access)
    if (read.state !== 'available') return read
    const value = read.manifest,
      store = new RepresentationStore(this.opened),
      active = store.active(),
      reasons: string[] = []
    const pointer = (id: string | null) => {
        if (!id) return null
        if (this.readManifest(id, input.ref, access).state === 'available') return manifestTarget(this.opened.vaultId, id)
        reasons.push('RELATED_RECORDS_NOT_DISCLOSED')
        return null
      },
      base = pointer(value.baseManifestId),
      activeTarget = pointer(active?.manifest.id ?? null)
    return {
      detail: {
        type: 'manifest',
        purpose: value.purpose,
        state: value.state,
        memberHash: value.memberHash,
        base,
        active: active && activeTarget ? { target: activeTarget, sequence: active.sequence } : null,
        embeddingProfileId: value.embeddingProfileId,
        compatibilityEpoch: value.compatibilityEpoch
      },
      items: value.roots.map((root) => ({
        type: 'member',
        target: {
          type: 'revision',
          ref: SourceRefSchema.parse({ vaultId: this.opened.vaultId, entityType: root.rootType, entityId: root.rootId }),
          revisionId: root.revisionId
        }
      })),
      provenance: [{ table: 'index_manifests', id: value.ref.id }],
      hidden: false,
      reasons
    }
  }

  private publication(input: GovernanceDetailInput, access: Access): Core | Failure {
    if (input.target.type !== 'publication') throw new Error('INVALID_TARGET')
    const db = this.opened.connection,
      vaultId = this.opened.vaultId,
      row = db.prepare('SELECT * FROM index_publications WHERE id=?').get(input.target.publicationId) as
        | {
            id: string
            from_manifest_id: string | null
            to_manifest_id: string
            rollback_of: string | null
            gate_run_id: string | null
            created_at: number
            availability: string
          }
        | undefined
    if (!row || row.availability !== 'available') return failure('broken', 'GOVERNANCE_PUBLICATION_UNAVAILABLE')
    const to = this.readManifest(row.to_manifest_id, input.ref, access)
    if (to.state !== 'available') return to
    const reasons: string[] = [],
      from =
        row.from_manifest_id && this.readManifest(row.from_manifest_id, input.ref, access).state === 'available'
          ? manifestTarget(vaultId, row.from_manifest_id)
          : null
    if (row.from_manifest_id && !from) reasons.push('RELATED_RECORDS_NOT_DISCLOSED')
    const previous = row.rollback_of
        ? (db.prepare('SELECT to_manifest_id,availability FROM index_publications WHERE id=?').get(row.rollback_of) as
            { to_manifest_id: string; availability: string } | undefined)
        : undefined,
      rollbackOf =
        previous?.availability === 'available' && this.readManifest(previous.to_manifest_id, input.ref, access).state === 'available'
          ? { type: 'publication' as const, vaultId, publicationId: row.rollback_of! }
          : null
    if (row.rollback_of && !rollbackOf) reasons.push('RELATED_RECORDS_NOT_DISCLOSED')
    const gate = row.gate_run_id
      ? (db
          .prepare(
            `SELECT g.id gateRunId,g.eval_run_id evalRunId,g.policy_id policyId,g.decision
      FROM quality_gate_runs g JOIN eval_runs r ON r.id=g.eval_run_id JOIN eval_plans p ON p.id=r.eval_plan_id
      WHERE g.id=? AND p.confirmation_actor=? AND p.candidate_manifest_id=?`
          )
          .get(row.gate_run_id, this.actor, row.to_manifest_id) as
          | { gateRunId: string; evalRunId: string; policyId: string; decision: 'pass' | 'blocked' | 'unconfigured' | 'incomparable' }
          | undefined)
      : undefined
    if (row.gate_run_id && !gate) reasons.push('GATE_DETAIL_NOT_DISCLOSED')
    const active = new RepresentationStore(this.opened).active(),
      latest = db.prepare('SELECT id FROM index_publications ORDER BY rowid DESC LIMIT 1').get() as { id: string } | undefined
    return {
      detail: {
        type: 'publication',
        action: row.rollback_of ? 'rollback' : 'publish',
        at: row.created_at,
        from,
        to: manifestTarget(vaultId, row.to_manifest_id),
        rollbackOf,
        gate: gate ?? null,
        sequence:
          active?.manifest.id === row.to_manifest_id && latest?.id === row.id
            ? { state: 'known', value: active.sequence }
            : { state: 'unknown', value: null, reasonCode: 'PUBLICATION_SEQUENCE_NOT_RETAINED' }
      },
      items: [],
      hidden: false,
      reasons,
      provenance: [{ table: 'index_publications', id: row.id }]
    }
  }

  private citation(input: GovernanceDetailInput, access: Access): Core | Failure {
    if (input.target.type !== 'citation') throw new Error('INVALID_TARGET')
    // There is no artifact citation producer/owner in the current application.
    // A canonical-looking row and a source grant cannot invent that ownership.
    if (input.target.scopeType === 'artifact') return failure('not_collected', 'ARTIFACT_CITATION_OWNER_NOT_COLLECTED')
    const db = this.opened.connection,
      target = input.target,
      row = db
        .prepare('SELECT id,scope_id,scope_type,citation_no,evidence_id,bundle_id,content_hash,retired FROM citation_entries WHERE id=?')
        .get(target.citationEntryId) as
        | {
            id: string
            scope_id: string
            scope_type: string
            citation_no: number
            evidence_id: string | null
            bundle_id: string | null
            content_hash: string
            retired: number
          }
        | undefined
    if (!row || row.scope_id !== target.scopeId || row.scope_type !== target.scopeType)
      return failure('broken', 'GOVERNANCE_CITATION_UNAVAILABLE')
    const message = chatStorage(db).message(row.scope_id)
    if (
      !message ||
      message.role !== 'assistant' ||
      !readKnowledgeContextOwner(db, message.conversationId) ||
      chatStorage(db).conversation(message.conversationId)?.incognito ||
      hasPrivateAttachmentHistory(message.conversationId, db)
    )
      return failure('restricted', 'GOVERNANCE_TARGET_RESTRICTED')
    let original: Citation | undefined, retained: ReturnType<typeof readRetainedCitation>
    try {
      original = (JSON.parse(message.citations ?? '[]') as Citation[]).find((value) => value.n === row.citation_no)
      if (!original) return failure('not_collected', 'CITATION_LOCATION_NOT_COLLECTED')
      retained = readRetainedCitation(db, message.id, original)
    } catch (error) {
      return failure(
        error instanceof Error && error.message === 'EVIDENCE_RESTRICTED' ? 'restricted' : 'broken',
        'CITATION_LOCATION_UNAVAILABLE'
      )
    }
    if (retained.contentHash !== row.content_hash) return failure('broken', 'CITATION_BINDING_MISMATCH')
    const spans = retained.selected?.nativeRefs ?? retained.bundle?.members.flatMap((member) => member.identity.spans) ?? []
    if (!spans.length || spans.some((span) => !sameSource(span.rootRef, input.ref)))
      return failure('restricted', 'GOVERNANCE_TARGET_RESTRICTED')
    const items: GovernanceDetailItem[] = [],
      reasons: string[] = [],
      validators = new Map<string, ReturnType<typeof readGovernanceNativeSpanValidator>>()
    let readBytes = 0
    for (const raw of spans) {
      const span = SourceSpanRefSchema.parse(raw)
      if (!validators.has(span.revisionId)) {
        const scope = access.storedReadScope(
          { rootRef: input.ref, conversationId: message.conversationId, purpose: 'semantic_judgment', sink: { type: 'local' } },
          span.revisionId
        )
        validators.set(
          span.revisionId,
          scope
            ? readGovernanceNativeSpanValidator(db, this.opened.vaultId, span.revisionId, scope, (size) => {
                readBytes += size
                if (readBytes > 32 * 1024 * 1024) throw new Error('RESOURCE_LIMIT')
              })
            : null
        )
      }
      const navigable = validators.get(span.revisionId)?.(span) === true
      if (!navigable) reasons.push('CITATION_HAS_NO_NAVIGABLE_DURABLE_REVISION')
      items.push({ type: 'location', span, target: navigable ? { type: 'unit', span } : null })
    }
    let hidden = false
    const trace = new ChatTraceReader(db, this.opened.vaultId)
    const links =
      retained.sendCertification === 'formal_send_members'
        ? (db
            .prepare(
              "SELECT DISTINCT run_id FROM answer_evidence_links WHERE citation_entry_id=? AND message_id=? AND availability='available' ORDER BY run_id"
            )
            .all(row.id, message.id) as { run_id: string }[])
        : []
    for (const link of links) {
      try {
        if (trace.detail({ vaultId: this.opened.vaultId, runId: link.run_id }).state !== 'available') {
          hidden = true
          continue
        }
        items.push({ type: 'related', target: { type: 'run', vaultId: this.opened.vaultId, runId: link.run_id } })
      } catch {
        hidden = true
      }
    }
    if (hidden) reasons.push('RELATED_RECORDS_NOT_DISCLOSED')
    return {
      detail: {
        type: 'citation',
        scopeType: 'message',
        scopeId: row.scope_id,
        citationNo: row.citation_no,
        retired: !!row.retired,
        evidenceRef: row.bundle_id
          ? { type: 'bundle', bundleId: row.bundle_id, contentHash: row.content_hash }
          : { type: 'evidence', evidenceId: row.evidence_id!, contentHash: row.content_hash },
        sendCertification: retained.sendCertification
      },
      items,
      hidden,
      reasons,
      provenance: [
        { table: 'citation_entries', id: row.id },
        row.bundle_id ? { table: 'evidence_bundles', id: row.bundle_id } : { table: 'evidence_snapshots', id: row.evidence_id! }
      ]
    }
  }
}
