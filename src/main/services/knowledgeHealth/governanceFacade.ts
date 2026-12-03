import { z } from 'zod'
import type Database from 'better-sqlite3'
import type { GovernancePreview, GovernanceResult, SourceRef } from '@shared/knowledgeHealth'
import { GovernanceRequestSchema, healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { DomainIdSchema, Sha256Schema } from '@shared/ragCore'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload, type PayloadScope } from '../../db/derivedPayloads'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { DuplicateGroupsService } from './duplicates'
import { unknown } from './readModels'
import { PublicationOwner } from './publication'

type Action = HealthInput<'previewGovernance'>
type FacadeAction = Extract<Action, { type: 'similarity_mark' | 'preferred_source' | 'history_restore' }>
const hash = (value: unknown) => payloadHash(JSON.stringify(value))
const sourceKey = (ref: SourceRef) => JSON.stringify([ref.vaultId, ref.entityType, ref.entityId])
const frozenSchema = z.strictObject({
  schemaVersion: z.literal('governance-facade-v1'),
  actor: z.string().min(1).max(128),
  previewToken: DomainIdSchema,
  domainHash: Sha256Schema,
  action: GovernanceRequestSchema
})
type PreviewRow = {
  id: string
  action: string
  content_hash: string
  permission_hash: string
  config_hash: string
  base_manifest_id: string | null
  payload_scope_key: string | null
  impact_payload_id: string | null
  availability: string
  expires_at: number
}
function domainPreview(db: Database.Database, token: string): PreviewRow {
  const row = db.prepare('SELECT * FROM change_previews WHERE id=?').get(token) as PreviewRow | undefined
  if (!row || row.availability !== 'available' || !row.payload_scope_key || !row.impact_payload_id) throw new Error('STALE_PREVIEW')
  return row
}
function previewScope(row: PreviewRow): PayloadScope {
  const parsed = z
    .tuple([z.literal('artifact'), z.literal(`change_preview:${row.id}`), z.string().min(1)])
    .parse(JSON.parse(row.payload_scope_key!))
  return { ownerType: parsed[0], ownerId: parsed[1], lifecycle: parsed[2] }
}

/** The exact request shares the underlying preview's erasable scope. Its token,
 * authority and idempotent business receipt still belong to the domain owner. */
export function bindGovernancePreview(opened: OpenedRepresentationVault, actor: string, action: FacadeAction, token: string): PreviewRow {
  return opened.connection.transaction(() => {
    const row = domainPreview(opened.connection, token),
      frozen = frozenSchema.parse({
        schemaVersion: 'governance-facade-v1',
        actor,
        previewToken: token,
        domainHash: row.content_hash,
        action
      }),
      bytes = Buffer.from(JSON.stringify(frozen)),
      scope = previewScope(row),
      stored = putDerivedPayload(opened.connection, scope, bytes)
    opened.connection
      .prepare(
        `INSERT INTO governance_actions(record_type,id,preview_id,actor,kind,domain_hash,action_hash,payload_scope_key,
          action_payload_id,availability,created_at) VALUES('facade_preview',?,?,?,?,?,?,?,?,'available',?)`
      )
      .run(token, token, actor, action.type, row.content_hash, payloadHash(bytes), payloadScopeKey(scope), stored, Date.now())
    return row
  })()
}

export function readGovernanceBinding(opened: OpenedRepresentationVault, actor: string, token: string): FacadeAction {
  const db = opened.connection,
    row = db.prepare('SELECT * FROM governance_preview_bindings WHERE preview_id=? AND actor=?').get(token, actor) as
      | {
          kind: string
          domain_hash: string
          action_hash: string
          payload_scope_key: string
          action_payload_id: string | null
          availability: string
        }
      | undefined,
    domain = domainPreview(db, token)
  if (
    !row ||
    row.availability !== 'available' ||
    !row.action_payload_id ||
    row.domain_hash !== domain.content_hash ||
    row.payload_scope_key !== domain.payload_scope_key
  )
    throw new Error('STALE_PREVIEW')
  const length = db.prepare('SELECT length(bytes) n FROM derived_payloads WHERE id=?').get(row.action_payload_id) as
    { n: number } | undefined
  if (!length || length.n > 128 * 1024) throw new Error('STALE_PREVIEW')
  const bytes = readDerivedPayload(db, row.action_payload_id, previewScope(domain))
  if (!bytes || payloadHash(bytes) !== row.action_hash) throw new Error('STALE_PREVIEW')
  const frozen = frozenSchema.parse(JSON.parse(bytes.toString()))
  if (
    frozen.actor !== actor ||
    frozen.previewToken !== token ||
    frozen.domainHash !== domain.content_hash ||
    frozen.action.type !== row.kind ||
    frozen.action.vaultId !== opened.vaultId
  )
    throw new Error('STALE_PREVIEW')
  const action = frozen.action
  if (!['similarity_mark', 'preferred_source', 'history_restore'].includes(action.type)) throw new Error('STALE_PREVIEW')
  if ((action.type === 'history_restore' ? 'rollback' : 'similarity_review') !== domain.action) throw new Error('STALE_PREVIEW')
  return action as FacadeAction
}

function confirmationKind(opened: OpenedRepresentationVault, actor: string, token: string): FacadeAction['type'] {
  const row = opened.connection
    .prepare(
      `SELECT b.kind,b.domain_hash,p.action,p.content_hash,p.consumed_at FROM governance_preview_bindings b
     JOIN change_previews p ON p.id=b.preview_id WHERE b.preview_id=? AND b.actor=?`
    )
    .get(token, actor) as
    { kind: string; domain_hash: string; action: string; content_hash: string; consumed_at: number | null } | undefined
  if (
    !row ||
    row.domain_hash !== row.content_hash ||
    !['similarity_mark', 'preferred_source', 'history_restore'].includes(row.kind) ||
    (row.kind === 'history_restore' ? 'rollback' : 'similarity_review') !== row.action
  )
    throw new Error('STALE_PREVIEW')
  // A consumed token can recover only its actual domain receipt. The owner
  // still validates the exact key and current authority; erased request bodies
  // are never reconstructed merely to replay a completed operation.
  if (row.consumed_at !== null) return row.kind as FacadeAction['type']
  return readGovernanceBinding(opened, actor, token).type
}

function currentReview(service: DuplicateGroupsService, groupId: string) {
  const members = service.members({ groupId, pageSize: 100 }),
    history = service.history({ groupId, pageSize: 1 }),
    latest = history.events[0],
    review = latest?.review ?? {
      decision: 'unreviewed' as const,
      labels: members.members.map((member) => member.label),
      preferredMemberId: members.members.find((member) => member.preferred)?.memberId ?? null,
      note: '',
      keepAllReferences: true as const
    }
  if (members.page.nextCursor || !review || members.version !== history.version || (latest && latest.version !== members.version))
    throw new Error('STALE_INPUT')
  return { members, review }
}

function exactGroup(opened: OpenedRepresentationVault, actor: string, action: Extract<Action, { type: 'preferred_source' }>) {
  const keys = action.refs.map(sourceKey)
  if (
    new Set(keys).size !== keys.length ||
    !keys.includes(sourceKey(action.preferred)) ||
    action.refs.some((ref) => ref.vaultId !== opened.vaultId)
  )
    throw new Error('INVALID_INPUT')
  const refs = JSON.stringify(action.refs),
    rows = opened.connection
      .prepare(
        `SELECT b.id FROM similarity_group_bindings b WHERE b.actor=? AND b.availability='available'
       AND NOT EXISTS(SELECT 1 FROM similarity_group_members m WHERE m.group_id=b.id AND NOT EXISTS(
         SELECT 1 FROM json_each(?) r WHERE m.root_type=json_extract(r.value,'$.entityType') AND m.root_id=json_extract(r.value,'$.entityId')))
       AND NOT EXISTS(SELECT 1 FROM json_each(?) r WHERE NOT EXISTS(
         SELECT 1 FROM similarity_group_members m WHERE m.group_id=b.id AND m.root_type=json_extract(r.value,'$.entityType') AND m.root_id=json_extract(r.value,'$.entityId')))
       ORDER BY b.id LIMIT 2`
      )
      .all(actor, refs, refs) as { id: string }[]
  if (!rows.length) throw new Error('NOT_FOUND')
  if (rows.length !== 1) throw new Error('DRAFT_CONFLICT')
  return rows[0].id
}

export async function previewDuplicateGovernance(
  opened: OpenedRepresentationVault,
  actor: string,
  action: Extract<Action, { type: 'similarity_mark' | 'preferred_source' }>
): Promise<GovernancePreview> {
  if (action.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  const service = new DuplicateGroupsService(opened, actor),
    prepared = opened.connection.transaction(() => {
      const groupId = action.type === 'similarity_mark' ? action.groupId : exactGroup(opened, actor, action),
        { members, review } = currentReview(service, groupId)
      if (action.type === 'similarity_mark' && action.expectedVersion !== members.version) throw new Error('DRAFT_CONFLICT')
      const preferred =
        action.type === 'preferred_source'
          ? members.members.filter((member) => sourceKey(member.unit.selection.ref) === sourceKey(action.preferred))
          : null
      if (preferred && preferred.length !== 1) throw new Error('DRAFT_CONFLICT')
      return {
        groupId,
        members,
        review: {
          ...review,
          ...(action.type === 'similarity_mark' ? { decision: action.decision } : { preferredMemberId: preferred![0].memberId }),
          note: action.reason
        }
      }
    })(),
    preview = await service.preview({
      action: 'review_group',
      groupId: prepared.groupId,
      expectedVersion: prepared.members.version,
      review: prepared.review
    })
  if (preview.state !== 'ready') throw new Error('STALE_INPUT')
  const row = bindGovernancePreview(opened, actor, action, preview.previewToken),
    refs = [
      ...new Map(prepared.members.members.map((member) => [sourceKey(member.unit.selection.ref), member.unit.selection.ref])).values()
    ]
  return {
    previewToken: row.id,
    expiresAt: row.expires_at,
    vaultId: opened.vaultId,
    scopeHash: hash(refs),
    baseManifestId: row.base_manifest_id,
    permissionHash: row.permission_hash,
    configurationHash: row.config_hash,
    action,
    impact: {
      sourceRefs: refs,
      semanticUnitIds: prepared.members.members.map((member) => member.unit.unitId),
      projectionIds: [],
      indexIds: [],
      evidenceBundleIds: [],
      caseIds: [],
      citationCount: unknown('GOVERNANCE_REVIEW_DOES_NOT_MEASURE_CITATIONS'),
      unencodedSpans: [],
      overrideConflicts: []
    }
  }
}

export function confirmDuplicateGovernance(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: HealthInput<'confirmGovernance'>
): GovernanceResult {
  const input = healthInputs.confirmGovernance.parse(raw),
    kind = confirmationKind(opened, actor, input.previewToken)
  if (kind !== 'similarity_mark' && kind !== 'preferred_source') throw new Error('STALE_PREVIEW')
  const receipt = new DuplicateGroupsService(opened, actor).confirm(input)
  if (receipt.changes.length !== 1 || receipt.changes[0].version < 1) throw new Error('STALE_PREVIEW')
  return { auditId: receipt.auditId, changedIds: receipt.changes.map((change) => change.groupId), sequence: receipt.changes[0].version }
}

export async function previewHistoryGovernance(
  opened: OpenedRepresentationVault,
  actor: string,
  action: Extract<Action, { type: 'history_restore' }>
): Promise<GovernancePreview> {
  const preview = await new PublicationOwner(opened, actor).previewHistoryRestore(action)
  bindGovernancePreview(opened, actor, action, preview.previewToken)
  const { fromManifestId, toManifestId, expectedActiveSequence, gate, integrity, rollbackEligibility } = preview
  return {
    previewToken: preview.previewToken,
    expiresAt: preview.expiresAt,
    vaultId: preview.vaultId,
    scopeHash: preview.scopeHash,
    baseManifestId: preview.baseManifestId,
    permissionHash: preview.permissionHash,
    configurationHash: preview.configurationHash,
    action,
    impact: preview.impact,
    publication: { fromManifestId, toManifestId, expectedActiveSequence, gate, integrity, rollbackEligibility }
  }
}
export async function confirmHistoryGovernance(
  opened: OpenedRepresentationVault,
  actor: string,
  input: HealthInput<'confirmGovernance'>
): Promise<GovernanceResult> {
  if (confirmationKind(opened, actor, input.previewToken) !== 'history_restore') throw new Error('STALE_PREVIEW')
  const receipt = await new PublicationOwner(opened, actor).confirmPublication(input)
  return { auditId: receipt.auditId, changedIds: [receipt.toManifestId], sequence: receipt.sequence }
}
