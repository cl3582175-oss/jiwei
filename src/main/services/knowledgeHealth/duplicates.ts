import { consumeChangePreview, replayChangeReceipt, storeChangeConfirmation } from './previewConfirm'
import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { v7 as uuidv7 } from 'uuid'
import {
  DUPLICATE_LIMITS as LIMITS,
  DuplicateActionSchema,
  DuplicateConfirmInputSchema,
  DuplicatePreviewSchema,
  DuplicateReceiptSchema,
  type DuplicateAction,
  type DuplicateReviewState,
  type DuplicateUnitRef,
  type DuplicatePreview,
  type DuplicateReceipt
} from '@shared/knowledgeDuplicates'
import { DomainIdSchema } from '@shared/ragCore'
import { getSqlite } from '../../db'
import { payloadHash, payloadScopeKey, putDerivedPayload, type PayloadScope } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import { RepresentationStore, type OpenedRepresentationVault } from '../ai/representationStore'
import { groupEvidence } from '../ai/evidenceSelection'
import { createKnowledgeAccess } from './access'
import { assertRegisteredKnowledgeConnection } from './vault'
import { notifyHealthCommit } from './notifications'
import { ManualDraftSelectorSchema, type ManualDraftSelector } from '@shared/knowledgeManualDrafts'
import type { DuplicateDraftSnapshot } from '@shared/knowledgeDuplicateDraft'

import {
  DuplicateReadEngine,
  type DuplicateReadVault,
  type Definition,
  type Event,
  type EventRow,
  type BindingRow,
  type Budget,
  type Selected,
  ReadLimit,
  budget,
  payload,
  scopeFor,
  definitionSchema,
  selected as readSelected,
  group as readGroup,
  event as readEvent,
  reviewMemberLocations,
  validateReview
} from './duplicateReadEngine'

const hash = (value: unknown) => payloadHash(JSON.stringify(value))
const previewScope = (id: string): PayloadScope => ({
  ownerType: 'artifact',
  ownerId: `change_preview:${id}`,
  lifecycle: 'similarity-preview-v1'
})
const connections = new WeakMap<Database.Database, string>()
function namespace(opened: OpenedRepresentationVault) {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
}
function policy(opened: OpenedRepresentationVault) {
  namespace(opened)
  let connectionId = connections.get(opened.connection)
  if (!connectionId) {
    connectionId = uuidv7()
    connections.set(opened.connection, connectionId)
  }
  return { epoch: createKnowledgeAccess(opened.connection, opened.vaultId).policyStamp().epoch, connectionId }
}
type Frozen = {
  schemaVersion: 'similarity-preview-v1'
  vaultId: string
  actor: string
  policy: ReturnType<typeof policy>
  action: DuplicateAction
  definitions: Definition[]
  eventId: string | null
  stateHash: string
  preview: Extract<DuplicatePreview, { state: 'ready' }>
}
type PreviewRow = {
  id: string
  action: string
  content_hash: string
  permission_hash: string
  config_hash: string
  expires_at: number
  consumed_at: number | null
  impact_payload_id: string | null
  payload_scope_key: string | null
  availability: string
}
const readContext = (opened: OpenedRepresentationVault): DuplicateReadVault => ({
  ...opened,
  readRuntime: {
    assertNamespace: () => namespace(opened),
    createAccess: () => createKnowledgeAccess(opened.connection, opened.vaultId),
    policy: () => policy(opened),
    readSnapshotRevisionChunks: (revision, authority, ids) =>
      new RepresentationStore(opened).readSnapshotRevisionChunks(revision, authority, ids)
  }
})
const selected = (opened: OpenedRepresentationVault, values: DuplicateUnitRef[], b = budget()) =>
  readSelected(readContext(opened), values, b)
const group = (opened: OpenedRepresentationVault, actor: string, id: string, b = budget()) => readGroup(readContext(opened), actor, id, b)
const event = (opened: OpenedRepresentationVault, row: EventRow, def: Definition, b: Budget) => readEvent(readContext(opened), row, def, b)
function readPreview(opened: OpenedRepresentationVault, actor: string, id: string) {
  const db = opened.connection,
    row = db.prepare('SELECT * FROM change_previews WHERE id=?').get(id) as PreviewRow | undefined
  if (
    !row ||
    row.action !== 'similarity_review' ||
    row.availability !== 'available' ||
    !row.impact_payload_id ||
    row.payload_scope_key !== payloadScopeKey(previewScope(id))
  )
    throw new Error('STALE_PREVIEW')
  const bytes = payload(db, row.impact_payload_id, previewScope(id), budget(), LIMITS.responseBytes + LIMITS.definitionBytes * 2),
    frozen = JSON.parse(bytes.toString()) as Frozen
  if (
    payloadHash(bytes) !== row.content_hash ||
    frozen.schemaVersion !== 'similarity-preview-v1' ||
    frozen.actor !== actor ||
    frozen.vaultId !== opened.vaultId ||
    frozen.preview.previewToken !== id ||
    frozen.preview.expiresAt !== row.expires_at ||
    hash(frozen.policy) !== row.permission_hash ||
    hash(frozen.stateHash) !== row.config_hash
  )
    throw new Error('STALE_PREVIEW')
  DuplicateActionSchema.parse(frozen.action)
  DuplicatePreviewSchema.parse(frozen.preview)
  frozen.definitions.forEach((def) => definitionSchema.parse(def))
  return { row, frozen }
}
function preparedReview(opened: OpenedRepresentationVault, actor: string, action: Exclude<DuplicateAction, { action: 'create_groups' }>) {
  const current = group(opened, actor, action.groupId)
  if (current.version !== action.expectedVersion) throw new Error('DRAFT_CONFLICT')
  let after: DuplicateReviewState
  if (action.action === 'review_group') {
    after = action.review
    validateReview(after, current.def)
  } else {
    if (!current.last || current.last.id !== action.eventId || current.last.kind !== 'review') throw new Error('UNDO_NOT_CURRENT')
    after = event(opened, current.last, current.def, budget()).before
  }
  return {
    current,
    after,
    stateHash: hash({ def: current.def, review: current.review, version: current.version, latestId: current.last?.id ?? null })
  }
}

/** Read-only authorization for a manual draft, independent from preview tokens
 * and review versions. Stale expectedVersion remains in the human's draft. */
export function captureDuplicateManualDraftAuthority(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: Extract<ManualDraftSelector, { kind: 'duplicate' }>,
  draft?: DuplicateDraftSnapshot
) {
  const selector = ManualDraftSelectorSchema.parse(raw)
  if (selector.kind !== 'duplicate') throw new Error('INVALID_INPUT')
  namespace(opened)
  const b = budget(),
    chosen = selected(opened, selector.selections, b),
    groups = selector.groupIds.map((id) => group(opened, actor, id, b)),
    parentIds = new Set<string>(),
    db = opened.connection
  if (draft && draft.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  for (const [i, item] of groups.entries()) {
    if (draft) validateReview(draft.reviews[i].review, item.def)
    const row = db
      .prepare('SELECT definition_payload_id FROM similarity_group_bindings WHERE id=? AND actor=?')
      .get(item.def.id, actor) as { definition_payload_id: string }
    parentIds.add(row.definition_payload_id)
  }
  const units = [...chosen, ...groups.flatMap((item) => item.actual)]
  for (const item of units) {
    const ref = item.member.unit.selection,
      rows = db
        .prepare(
          `SELECT source_ir_payload_id,source_maps_payload_id,body_payload_id FROM parser_artifacts WHERE revision_id=?
        UNION ALL SELECT body_payload_id,aux_payload_id,NULL FROM retrieval_chunk_revisions WHERE id=?
        UNION ALL SELECT body_payload_id,location_payload_id,NULL FROM representation_units WHERE id=?`
        )
        .all(ref.revisionId, ref.chunkId, item.member.unit.unitId) as Record<string, string | null>[]
    for (const row of rows) for (const id of Object.values(row)) if (id) parentIds.add(id)
  }
  return { signature: hash([chosen.map((item) => item.member), groups.map((item) => item.def)]), parentIds: [...parentIds].sort() }
}

/** Destruction-only backup preflight. The live domain owner authorizes actual
 * selected units; the private restore stage receives no read or write grant. */
export function captureDuplicateRetentionOwner(
  opened: OpenedRepresentationVault,
  actor: string,
  subject: { kind: 'group' | 'preview'; id: string }
) {
  namespace(opened)
  DomainIdSchema.parse(subject.id)
  const read = () =>
    opened.connection.transaction(() => {
      namespace(opened)
      let chosen: Selected[], groupIds: string[]
      let validUntil: number | null = null
      if (subject.kind === 'group') {
        chosen = group(opened, actor, subject.id).actual
        groupIds = [subject.id]
      } else {
        const { frozen } = readPreview(opened, actor, subject.id)
        if (frozen.preview.expiresAt <= Date.now()) throw new Error('STALE_PREVIEW')
        validUntil = frozen.preview.expiresAt
        if (frozen.action.action === 'create_groups') {
          chosen = selected(opened, frozen.action.members)
          if (hash(chosen.map((item) => item.member)) !== frozen.stateHash) throw new Error('STALE_PREVIEW')
          groupIds = []
        } else {
          chosen = group(opened, actor, frozen.action.groupId).actual
          groupIds = [frozen.action.groupId]
        }
      }
      const captured = captureDuplicateManualDraftAuthority(opened, actor, {
        kind: 'duplicate',
        selections: chosen.map((item) => item.member.unit.selection),
        groupIds
      })
      return {
        validUntil,
        parentIds: captured.parentIds,
        roots: chosen.map(({ member }) => ({ ref: member.unit.selection.ref, scopeKey: member.scopeKey }))
      }
    })()
  const captured = read()
  return {
    ...captured,
    assertCurrent: () => {
      if (!isDeepStrictEqual(captured, read())) throw new Error('DUPLICATE_GROUP_UNAVAILABLE')
    }
  }
}

/** Source-bound, actor-scoped human governance. It does not select retrieval
 * winners, invoke embeddings, change source content, or delete a member. */
export class DuplicateGroupsService extends DuplicateReadEngine {
  constructor(opened: OpenedRepresentationVault, actor: string) {
    super(readContext(opened), actor)
  }
  async preview(raw: unknown): Promise<DuplicatePreview> {
    const action = DuplicateActionSchema.parse(raw),
      db = this.opened.connection
    namespace(this.opened)
    enforceDuplicateGovernanceLifetime(db, this.opened.vaultId)
    const startPolicy = policy(this.opened),
      token = uuidv7()
    let definitions: Definition[] = [],
      stateHash = ''
    if (action.action === 'create_groups') {
      const values = db.transaction(() => selected(this.opened, action.members))()
      if (values.reduce((n, v) => n + v.text.length, 0) > LIMITS.comparisonTextUnits)
        return { state: 'blocked', previewToken: null, requiresConfirmation: false, reasonCodes: ['RESOURCE_LIMIT'] }
      const grouping = await groupEvidence(
        values.map((v, i) => ({
          key: String(i),
          value: {
            text: v.text,
            parentType: action.members[i].ref.entityType === 'source' ? ('source' as const) : ('note' as const),
            parentId: action.members[i].ref.entityId,
            ownerId: v.member.unit.unitId,
            evidence: undefined
          }
        })),
        [],
        {
          assertCurrent: () => {
            if (!isDeepStrictEqual(startPolicy, policy(this.opened))) throw new Error('STALE_INPUT')
          },
          deadline: performance.now() + 5000
        }
      )
      if (grouping.state !== 'complete')
        return { state: 'blocked', previewToken: null, requiresConfirmation: false, reasonCodes: [grouping.reasonCode ?? 'RESOURCE_LIMIT'] }
      definitions = grouping.groups
        .filter((g) => g.kind !== 'single')
        .map((g) =>
          definitionSchema.parse({
            schemaVersion: 'similarity-group-v1',
            id: uuidv7(),
            actor: this.actor,
            previewId: token,
            kind: g.kind,
            algorithm: {
              method: g.method,
              threshold: g.kind === 'near' ? 0.8 : null,
              grouping: g.kind === 'near' ? 'connected_text_resemblance' : 'identical_unit_bytes',
              semanticSupport: 'unverified',
              pairwiseScore: null
            },
            members: g.members.map((m) => ({ id: uuidv7(), ...values[Number(m.key)].member }))
          })
        )
      if (!definitions.length)
        return { state: 'no_matches', previewToken: null, requiresConfirmation: false, reasonCodes: ['NO_TEXT_GROUP_MATCHES'] }
      stateHash = hash(values.map((v) => v.member))
    }
    return db.transaction(() => {
      if (!isDeepStrictEqual(startPolicy, policy(this.opened))) throw new Error('STALE_INPUT')
      let prepared: ReturnType<typeof preparedReview> | undefined
      if (action.action === 'create_groups') {
        if (hash(selected(this.opened, action.members).map((v) => v.member)) !== stateHash) throw new Error('STALE_INPUT')
      } else {
        prepared = preparedReview(this.opened, this.actor, action)
        stateHash = prepared.stateHash
      }
      const now = Date.now(),
        preview = DuplicatePreviewSchema.parse({
          state: 'ready',
          previewToken: token,
          expiresAt: now + 600000,
          action: action.action,
          groups: definitions.map((d) => ({
            groupId: d.id,
            kind: d.kind,
            algorithm: d.algorithm,
            members: d.members.map((m) => ({ memberId: m.id, unit: m.unit }))
          })),
          groupId: action.action === 'create_groups' ? null : action.groupId,
          expectedVersion: action.action === 'create_groups' ? 0 : action.expectedVersion,
          before: prepared?.current.review ?? null,
          after: prepared?.after ?? null,
          requiresConfirmation: true,
          reasonCodes: ['ALL_REFERENCES_RETAINED', 'NO_AUTOMATIC_SOURCE_EDIT', 'TEXT_RESEMBLANCE_NOT_SEMANTIC_EQUIVALENCE']
        }) as Extract<DuplicatePreview, { state: 'ready' }>,
        frozen: Frozen = {
          schemaVersion: 'similarity-preview-v1',
          vaultId: this.opened.vaultId,
          actor: this.actor,
          policy: startPolicy,
          action,
          definitions,
          eventId: action.action === 'create_groups' ? null : uuidv7(),
          stateHash,
          preview
        },
        bytes = Buffer.from(JSON.stringify(frozen)),
        response = prepared ? { ...preview, reviewMembers: reviewMemberLocations(prepared.current) } : preview
      if (
        Buffer.byteLength(JSON.stringify(response)) > LIMITS.responseBytes ||
        definitions.some((d) => Buffer.byteLength(JSON.stringify(d)) > LIMITS.definitionBytes) ||
        bytes.length > LIMITS.responseBytes + LIMITS.definitionBytes * 2
      )
        throw new ReadLimit()
      const stored = putDerivedPayload(db, previewScope(token), bytes, now)
      db.prepare(
        "INSERT INTO change_previews(id,payload_scope_key,action,content_hash,permission_hash,config_hash,impact_payload_id,expires_at,availability,created_at) VALUES(?,?,'similarity_review',?,?,?,?,?,'available',?)"
      ).run(
        token,
        payloadScopeKey(previewScope(token)),
        payloadHash(bytes),
        hash(startPolicy),
        hash(stateHash),
        stored,
        preview.expiresAt,
        now
      )
      return response
    })()
  }
  confirm(raw: unknown): DuplicateReceipt {
    const input = DuplicateConfirmInputSchema.parse(raw),
      db = this.opened.connection
    namespace(this.opened)
    enforceDuplicateGovernanceLifetime(db, this.opened.vaultId)
    const receipt = db.transaction(() => {
      const old = replayChangeReceipt(db, 'similarity_confirmation', this.actor, input)
      if (old !== null) {
        const receipt = DuplicateReceiptSchema.parse(JSON.parse(old))
        receipt.changes.forEach((c) => group(this.opened, this.actor, c.groupId))
        return receipt
      }
      const { row, frozen } = readPreview(this.opened, this.actor, input.previewToken),
        now = Date.now()
      if (row.consumed_at !== null || row.expires_at <= now || !isDeepStrictEqual(policy(this.opened), frozen.policy))
        throw new Error('STALE_PREVIEW')
      if (frozen.action.action === 'create_groups') {
        if (hash(selected(this.opened, frozen.action.members).map((v) => v.member)) !== frozen.stateHash) throw new Error('STALE_PREVIEW')
      } else {
        const actual = preparedReview(this.opened, this.actor, frozen.action)
        if (actual.stateHash !== frozen.stateHash || !isDeepStrictEqual(actual.after, frozen.preview.after))
          throw new Error('STALE_PREVIEW')
      }
      consumeChangePreview(db, 'similarity_review', row.id, now)
      const changes: DuplicateReceipt['changes'] = []
      for (const def of frozen.definitions) {
        const scope = scopeFor(def.id),
          stored = putDerivedPayload(db, scope, Buffer.from(JSON.stringify(def)), now)
        db.prepare(
          "INSERT INTO similarity_groups(id,member_refs,type,similarity,time_condition,human_decision,created_at) VALUES(?,'[]',?,NULL,'{}','unreviewed',?)"
        ).run(def.id, def.kind, now)
        for (const m of def.members)
          db.prepare(
            'INSERT INTO similarity_group_members(id,group_id,root_type,root_id,revision_id,chunk_id,unit_id,created_at) VALUES(?,?,?,?,?,?,?,?)'
          ).run(
            m.id,
            def.id,
            m.unit.selection.ref.entityType,
            m.unit.selection.ref.entityId,
            m.unit.selection.revisionId,
            m.unit.selection.chunkId,
            m.unit.unitId,
            now
          )
        db.prepare(
          "INSERT INTO similarity_group_bindings(id,actor,payload_scope_key,definition_payload_id,availability,created_at) VALUES(?,?,?,?,'available',?)"
        ).run(def.id, this.actor, payloadScopeKey(scope), stored, now)
        changes.push({ groupId: def.id, version: 0, eventId: null })
      }
      if (frozen.action.action !== 'create_groups') {
        const scope = scopeFor(frozen.action.groupId),
          data: Event = {
            schemaVersion: 'similarity-review-event-v1',
            id: frozen.eventId!,
            groupId: frozen.action.groupId,
            version: frozen.action.expectedVersion + 1,
            actor: this.actor,
            kind: frozen.action.action === 'review_group' ? 'review' : 'undo',
            undoOf: frozen.action.action === 'undo_review' ? frozen.action.eventId : null,
            createdAt: now,
            before: frozen.preview.before!,
            review: frozen.preview.after!
          },
          stored = putDerivedPayload(db, scope, Buffer.from(JSON.stringify(data)), now)
        db.prepare(
          "INSERT INTO similarity_review_events(id,group_id,version,kind,actor,undo_of,preview_id,payload_scope_key,state_payload_id,availability,created_at) VALUES(?,?,?,?,?,?,?,?,?,'available',?)"
        ).run(data.id, data.groupId, data.version, data.kind, this.actor, data.undoOf, row.id, payloadScopeKey(scope), stored, now)
        changes.push({ groupId: data.groupId, version: data.version, eventId: data.id })
      }
      const receipt = DuplicateReceiptSchema.parse({ auditId: uuidv7(), changes, createdAt: now })
      storeChangeConfirmation(db, {
        recordType: 'similarity_confirmation',
        id: receipt.auditId,
        previewId: row.id,
        actor: this.actor,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
        requestHash: row.content_hash,
        receipt: JSON.stringify(receipt)
      })
      return receipt
    })()
    notifyHealthCommit(
      'governance',
      this.opened.vaultId,
      receipt.changes.map((c) => c.groupId)
    )
    return receipt
  }
}
/** Main lifecycle owner calls this on permission/source/lifetime changes and
 * periodic retention. Only protected payloads are erased; identities survive. */
export function enforceDuplicateGovernanceLifetime(connection: Database.Database, vaultId: string) {
  const opened = { connection, vaultId }
  namespace(opened)
  if (!connection.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='similarity_group_bindings'").get()) return
  let cursor = ''
  for (;;) {
    const rows = connection
      .prepare('SELECT * FROM similarity_group_bindings WHERE definition_payload_id IS NOT NULL AND id>? ORDER BY id LIMIT 16')
      .all(cursor) as BindingRow[]
    if (!rows.length) break
    for (const row of rows) {
      try {
        connection.transaction(() => group(opened, row.actor, row.id))()
      } catch (error) {
        if (!(error instanceof ReadLimit)) purgeDerivedScope(connection, scopeFor(row.id))
      }
    }
    cursor = rows.at(-1)!.id
  }
  cursor = ''
  for (;;) {
    const rows = connection
      .prepare(
        "SELECT id FROM change_previews WHERE action='similarity_review' AND impact_payload_id IS NOT NULL AND id>? ORDER BY id LIMIT 16"
      )
      .all(cursor) as { id: string }[]
    if (!rows.length) break
    for (const row of rows) {
      try {
        connection.transaction(() => {
          const info = connection
            .prepare(
              'SELECT d.id,length(d.bytes) n FROM change_previews p JOIN derived_payloads d ON d.id=p.impact_payload_id WHERE p.id=?'
            )
            .get(row.id) as { id: string; n: number }
          if (!info || info.n > LIMITS.responseBytes + LIMITS.definitionBytes * 2) throw new Error('STALE_PREVIEW')
          const bytes = payload(connection, info.id, previewScope(row.id), budget(), LIMITS.responseBytes + LIMITS.definitionBytes * 2),
            actor = (JSON.parse(bytes.toString()) as Frozen).actor,
            { frozen } = readPreview(opened, actor, row.id)
          if (frozen.preview.expiresAt <= Date.now()) throw new Error('STALE_PREVIEW')
          if (frozen.action.action === 'create_groups') {
            if (hash(selected(opened, frozen.action.members).map((v) => v.member)) !== frozen.stateHash) throw new Error('STALE_PREVIEW')
          } else group(opened, actor, frozen.action.groupId)
        })()
      } catch (error) {
        if (!(error instanceof ReadLimit)) purgeDerivedScope(connection, previewScope(row.id))
      }
    }
    cursor = rows.at(-1)!.id
  }
}
