import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  DUPLICATE_LIMITS as LIMITS,
  DuplicateGroupInputSchema,
  DuplicateGroupsInputSchema,
  DuplicateUnitsInputSchema,
  DuplicateUnitTextInputSchema,
  DuplicateReviewStateSchema,
  DuplicateAlgorithmSchema,
  DuplicateUnitSummarySchema,
  DuplicateGroupsPageSchema,
  DuplicateMembersPageSchema,
  DuplicateHistoryPageSchema,
  DuplicateUnitsPageSchema,
  DuplicateUnitTextSchema,
  type DuplicateReviewState,
  type DuplicateUnitRef
} from '@shared/knowledgeDuplicates'
import { DomainIdSchema, Sha256Schema, type SourceRef, type SemanticUnit } from '@shared/ragCore'
import { payloadHash, payloadScopeKey, readDerivedPayload, type PayloadScope } from '../../db/derivedPayloads'
import type { OpenedRepresentationVault, RevisionChunkRead } from '../ai/representationStore'
import type { KnowledgeAccess } from './accessPolicyTypes'
import { authorizedPayloadScope } from './accessPolicyTypes'
import { authorizePreviewRevision, type PreviewRevisionAuthority } from './previewPolicy'
import { healthPageStart, nextHealthCursor } from './healthPages'

const hash = (value: unknown) => payloadHash(JSON.stringify(value))
export const scopeFor = (id: string): PayloadScope => ({
  ownerType: 'artifact',
  ownerId: `similarity_group:${id}`,
  lifecycle: 'similarity-group-v1'
})
export interface DuplicateReadRuntime {
  assertNamespace(): void
  createAccess(): KnowledgeAccess
  policy(): { epoch: number; connectionId: string }
  readSnapshotRevisionChunks(
    revision: { vaultId: string; id: string },
    authority: PreviewRevisionAuthority,
    chunkIds: readonly string[]
  ): RevisionChunkRead
  pageStart?: typeof healthPageStart
  nextPage?: typeof nextHealthCursor
}
export type DuplicateReadVault = OpenedRepresentationVault & { readonly readRuntime: DuplicateReadRuntime }
function namespace(opened: DuplicateReadVault) {
  opened.readRuntime.assertNamespace()
}
function policy(opened: DuplicateReadVault) {
  namespace(opened)
  return opened.readRuntime.policy()
}
export class ReadLimit extends Error {
  constructor() {
    super('RESOURCE_LIMIT')
  }
}
export type Budget = { bytes: number }
export const budget = (): Budget => ({ bytes: 0 })
export function charge(b: Budget, size: number) {
  if (!Number.isSafeInteger(size) || size < 0 || b.bytes + size > LIMITS.readBytes) throw new ReadLimit()
  b.bytes += size
}
export function payload(db: Database.Database, id: string, scope: PayloadScope, b: Budget, maximum: number): Buffer {
  const row = db.prepare('SELECT length(bytes) n FROM derived_payloads WHERE id=? AND scope_key=?').get(id, payloadScopeKey(scope)) as
    { n: number } | undefined
  if (!row) throw new Error('DUPLICATE_GROUP_UNAVAILABLE')
  if (row.n > maximum) throw new ReadLimit()
  charge(b, row.n)
  const bytes = readDerivedPayload(db, id, scope)
  if (!bytes) throw new Error('DUPLICATE_GROUP_UNAVAILABLE')
  return bytes
}
const termsSchema = z.strictObject({
  class: z.literal('source'),
  bodyStorage: z.literal('persistent'),
  grantRef: z.string(),
  expiresAt: z.number().nullable()
})
const memberSchema = z.strictObject({
  id: DomainIdSchema,
  unit: DuplicateUnitSummarySchema,
  textHash: Sha256Schema,
  scopeKey: z.string(),
  terms: termsSchema
})
export const definitionSchema = z.strictObject({
  schemaVersion: z.literal('similarity-group-v1'),
  id: DomainIdSchema,
  actor: z.string().min(1).max(128),
  previewId: DomainIdSchema,
  kind: z.enum(['exact', 'near']),
  algorithm: DuplicateAlgorithmSchema,
  members: z.array(memberSchema).min(2).max(100)
})
export const eventSchema = z.strictObject({
  schemaVersion: z.literal('similarity-review-event-v1'),
  id: DomainIdSchema,
  groupId: DomainIdSchema,
  version: z.number().int().positive().safe(),
  actor: z.string().min(1).max(128),
  kind: z.enum(['review', 'undo']),
  undoOf: DomainIdSchema.nullable(),
  createdAt: z.number().int().nonnegative().safe(),
  before: DuplicateReviewStateSchema,
  review: DuplicateReviewStateSchema
})
export type Definition = z.infer<typeof definitionSchema>
export type Member = Definition['members'][number]
export type Event = z.infer<typeof eventSchema>
export type BindingRow = {
  id: string
  actor: string
  payload_scope_key: string
  definition_payload_id: string | null
  availability: string
}
export type EventRow = {
  id: string
  group_id: string
  version: number
  kind: 'review' | 'undo'
  actor: string
  undo_of: string | null
  preview_id: string
  payload_scope_key: string
  state_payload_id: string | null
  availability: string
  created_at: number
}
export type Selected = { member: Omit<Member, 'id'>; text: string; semantic: SemanticUnit }
export function authorize(opened: DuplicateReadVault, ref: SourceRef) {
  if (ref.vaultId !== opened.vaultId || !['note', 'source'].includes(ref.entityType)) throw new Error('RESTRICTED')
  const access = opened.readRuntime.createAccess()
  for (const purpose of ['semantic_judgment', 'persistence', 'local_preview'] as const) {
    const auth = access.authorize({ rootRef: ref, purpose, sink: { type: 'local' } })
    if (
      auth.decision !== 'allowed' ||
      auth.sourceClass !== 'knowledge' ||
      auth.retention.class !== 'source' ||
      auth.retention.bodyStorage !== 'persistent'
    )
      throw new Error('RESTRICTED')
  }
  const auth = access.authorize({ rootRef: ref, purpose: 'persistence', sink: { type: 'local' } }),
    scope = authorizedPayloadScope(auth)
  if (!scope) throw new Error('RESTRICTED')
  const { class: kind, bodyStorage, grantRef, expiresAt } = auth.retention
  return { access, scope, terms: termsSchema.parse({ class: kind, bodyStorage, grantRef, expiresAt }) }
}
function selectionKey(s: DuplicateUnitRef) {
  return JSON.stringify([s.ref, s.revisionId, s.chunkId])
}
/** The sole content reader: actual selected chunk IDs, fresh AI+durable+local
 * authority and the existing immutable revision decoder. No caller text. */
export function selected(opened: DuplicateReadVault, selections: DuplicateUnitRef[], b = budget(), allowEmptyText = false): Selected[] {
  if (!opened.connection.inTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
  const keys = selections.map(selectionKey)
  if (new Set(keys).size !== keys.length) throw new Error('DUPLICATE_SELECTION')
  const db = opened.connection,
    groups = new Map<string, DuplicateUnitRef[]>(),
    out = new Map<string, Selected>()
  for (const s of selections) {
    const key = JSON.stringify([s.ref, s.revisionId])
    groups.set(key, [...(groups.get(key) ?? []), s])
  }
  // Reauthorize every root before any body read, so one large permitted IR
  // cannot delay erasure when another member has already lost authority.
  const grants = new Map([...groups].map(([key, list]) => [key, authorize(opened, list[0].ref)]))
  for (const list of groups.values()) {
    const first = list[0],
      grant = grants.get(JSON.stringify([first.ref, first.revisionId]))!,
      ids = JSON.stringify(list.map((s) => s.chunkId))
    const ir = db
      .prepare(
        'SELECT length(p.bytes) n FROM parser_artifacts a JOIN derived_payloads p ON p.id=a.source_ir_payload_id WHERE a.revision_id=?'
      )
      .get(first.revisionId) as { n: number } | undefined
    if (!ir) throw new Error('SELECTED_CHUNKS_UNAVAILABLE')
    if (ir.n > LIMITS.sourceIrBytes) throw new ReadLimit()
    charge(b, ir.n)
    const parts = db
      .prepare(
        `SELECT length(d.bytes) n FROM retrieval_chunk_revisions c JOIN derived_payloads d ON d.id IN(c.body_payload_id,c.aux_payload_id) WHERE c.revision_id=? AND c.id IN(SELECT value FROM json_each(?))
      UNION ALL SELECT length(d.bytes) n FROM retrieval_projections p JOIN derived_payloads d ON d.id=p.metadata_payload_id
        WHERE p.revision_id=? AND p.projection_index_id IS NULL AND p.chunk_revision_id IN(SELECT value FROM json_each(?))`
      )
      .iterate(first.revisionId, ids, first.revisionId, ids)
    for (const row of parts) charge(b, (row as { n: number }).n)
    const authority = authorizePreviewRevision(db, opened.vaultId, first.ref, first.revisionId, { access: grant.access }),
      read = opened.readRuntime.readSnapshotRevisionChunks(
        { vaultId: opened.vaultId, id: first.revisionId },
        authority,
        list.map((s) => s.chunkId)
      )
    if (read.availability !== 'available') throw new Error('SELECTED_CHUNKS_UNAVAILABLE')
    const metadata = grant.access.visibleMetadata(first.ref)
    if (!metadata || metadata.title.length > 8000) throw new Error('RESTRICTED')
    const revision = db.prepare('SELECT origin,payload_scope_key FROM representation_revisions WHERE id=?').get(first.revisionId) as {
      origin: 'human' | 'machine'
      payload_scope_key: string
    }
    if (revision.payload_scope_key !== payloadScopeKey(grant.scope)) throw new Error('RETENTION_CHANGED')
    for (const actual of read.units) {
      if (actual.text === null || (!allowEmptyText && !actual.text.trim())) throw new Error('SELECTED_CHUNKS_UNAVAILABLE')
      if (actual.text.length > LIMITS.unitTextUnits) throw new ReadLimit()
      const selection = list.find((s) => s.chunkId === actual.chunkId)!,
        unit = DuplicateUnitSummarySchema.parse({
          selection,
          unitId: actual.unit.unitId,
          ordinal: actual.ordinal ?? 0,
          sourceTitle: metadata.title,
          kind: actual.unit.kind,
          origin: revision.origin,
          textLength: actual.text.length,
          preview: actual.text.slice(0, 2000),
          previewComplete: actual.text.length <= 2000,
          comparisonExtent: 'selected_unit_text_only'
        })
      out.set(selectionKey(selection), {
        member: { unit, textHash: payloadHash(actual.text), scopeKey: revision.payload_scope_key, terms: grant.terms },
        text: actual.text,
        semantic: actual.unit
      })
    }
  }
  return keys.map((key) => {
    const value = out.get(key)
    if (!value) throw new Error('SELECTED_CHUNKS_UNAVAILABLE')
    return value
  })
}
export function initial(definition: Definition): DuplicateReviewState {
  return {
    decision: 'unreviewed',
    labels: definition.members.map((m) => ({
      memberId: m.id,
      role: 'unassigned',
      version: { state: 'unknown', reasonCode: 'NOT_REVIEWED' },
      condition: { state: 'unknown', reasonCode: 'NOT_REVIEWED' },
      effectiveTime: { state: 'unknown', reasonCode: 'NOT_REVIEWED' }
    })),
    preferredMemberId: null,
    note: '',
    keepAllReferences: true
  }
}
export function validateReview(state: DuplicateReviewState, def: Definition) {
  const ids = def.members.map((m) => m.id)
  if (
    state.labels.length !== ids.length ||
    new Set(state.labels.map((l) => l.memberId)).size !== ids.length ||
    state.labels.some((l) => !ids.includes(l.memberId)) ||
    (state.preferredMemberId !== null && !ids.includes(state.preferredMemberId))
  )
    throw new Error('INVALID_DUPLICATE_REVIEW')
  if (Buffer.byteLength(JSON.stringify(state)) > LIMITS.reviewBytes) throw new ReadLimit()
}
export function latest(db: Database.Database, id: string) {
  return db.prepare('SELECT * FROM similarity_review_events WHERE group_id=? ORDER BY version DESC LIMIT 1').get(id) as EventRow | undefined
}
export function event(opened: DuplicateReadVault, row: EventRow, def: Definition, b: Budget): Event {
  if (
    row.actor !== def.actor ||
    row.group_id !== def.id ||
    row.availability !== 'available' ||
    !row.state_payload_id ||
    row.payload_scope_key !== payloadScopeKey(scopeFor(def.id))
  )
    throw new Error('DUPLICATE_GROUP_UNAVAILABLE')
  const data = eventSchema.parse(
    JSON.parse(payload(opened.connection, row.state_payload_id, scopeFor(def.id), b, LIMITS.reviewBytes * 2 + 8192).toString())
  )
  if (
    data.id !== row.id ||
    data.groupId !== row.group_id ||
    data.actor !== row.actor ||
    data.version !== row.version ||
    data.kind !== row.kind ||
    data.undoOf !== row.undo_of ||
    data.createdAt !== row.created_at
  )
    throw new Error('DUPLICATE_GROUP_UNAVAILABLE')
  validateReview(data.review, def)
  validateReview(data.before, def)
  return data
}
export function group(opened: DuplicateReadVault, actor: string, id: string, b = budget()) {
  const db = opened.connection,
    row = db.prepare('SELECT * FROM similarity_group_bindings WHERE id=? AND actor=?').get(id, actor) as BindingRow | undefined
  if (!row || row.availability !== 'available' || !row.definition_payload_id || row.payload_scope_key !== payloadScopeKey(scopeFor(id)))
    throw new Error('DUPLICATE_GROUP_UNAVAILABLE')
  const def = definitionSchema.parse(JSON.parse(payload(db, row.definition_payload_id, scopeFor(id), b, LIMITS.definitionBytes).toString()))
  if (def.id !== id || def.actor !== actor) throw new Error('DUPLICATE_GROUP_UNAVAILABLE')
  const actual = selected(
      opened,
      def.members.map((m) => m.unit.selection),
      b
    ),
    identity = db
      .prepare(
        'SELECT id,root_type,root_id,revision_id,chunk_id,unit_id FROM similarity_group_members WHERE group_id=? ORDER BY id LIMIT 101'
      )
      .all(id) as { id: string; root_type: string; root_id: string; revision_id: string; chunk_id: string; unit_id: string }[]
  if (identity.length !== def.members.length) throw new Error('DUPLICATE_GROUP_UNAVAILABLE')
  def.members.forEach((m, i) => {
    const stored = identity.find((r) => r.id === m.id),
      current = actual[i].member
    if (
      !stored ||
      stored.root_type !== m.unit.selection.ref.entityType ||
      stored.root_id !== m.unit.selection.ref.entityId ||
      stored.revision_id !== m.unit.selection.revisionId ||
      stored.chunk_id !== m.unit.selection.chunkId ||
      stored.unit_id !== m.unit.unitId ||
      current.textHash !== m.textHash ||
      current.unit.unitId !== m.unit.unitId ||
      current.scopeKey !== m.scopeKey ||
      !isDeepStrictEqual(current.terms, m.terms)
    )
      throw new Error('DUPLICATE_GROUP_UNAVAILABLE')
  })
  const last = latest(db, id),
    value = last ? event(opened, last, def, b) : null
  return { def, actual, last, review: value?.review ?? initial(def), version: last?.version ?? 0 }
}
export function reviewMemberLocations({ def, actual }: ReturnType<typeof group>) {
  return def.members.map(({ id: memberId }, index) => {
    const { sourceTitle, ordinal } = actual[index].member.unit
    // Keep the extra display metadata bounded even for legacy imported titles.
    const titleCharacters = sourceTitle.length > 500 ? Array.from(sourceTitle) : []
    const title = titleCharacters.length > 500 ? `${titleCharacters.slice(0, 499).join('')}…` : sourceTitle
    return { memberId, sourceTitle: title, ordinal }
  })
}
function digest(opened: DuplicateReadVault, actor: string, kind: string, view: unknown) {
  return hash([opened.vaultId, actor, kind, policy(opened), view])
}
function page<T>(
  opened: DuplicateReadVault,
  key: string,
  input: { pageSize: number; cursor?: string },
  items: T[],
  offset: number,
  expiresAt: number,
  more: boolean
) {
  const db = opened.connection
  const result: T[] = [],
    max = LIMITS.pageBytes
  let bytes = 0,
    byteLimited = false
  for (const item of items.slice(0, input.pageSize)) {
    const size = Buffer.byteLength(JSON.stringify(item)) + 1
    if (bytes + size > max) {
      byteLimited = true
      break
    }
    bytes += size
    result.push(item)
  }
  if (!result.length && items.length) throw new ReadLimit()
  return {
    items: result,
    page: {
      cursor: input.cursor ?? null,
      nextCursor:
        more || result.length < items.length
          ? (opened.readRuntime.nextPage ?? nextHealthCursor)(db, key, { offset: offset + result.length, expiresAt })
          : null,
      pageSize: input.pageSize,
      returned: result.length,
      byteLimited
    }
  }
}

export class DuplicateReadEngine {
  constructor(
    protected readonly opened: DuplicateReadVault,
    protected readonly actor: string
  ) {
    if (!actor || actor.length > 128) throw new Error('ACTOR_REQUIRED')
    namespace(opened)
  }
  units(raw: unknown) {
    const input = DuplicateUnitsInputSchema.parse(raw),
      { connection: db, vaultId } = this.opened
    namespace(this.opened)
    return db.transaction(() => {
      const grant = authorize(this.opened, input.ref),
        revision = db
          .prepare('SELECT root_type,root_id,availability,payload_scope_key FROM representation_revisions WHERE id=?')
          .get(input.revisionId) as { root_type: string; root_id: string; availability: string; payload_scope_key: string } | undefined
      if (
        !revision ||
        revision.root_type !== input.ref.entityType ||
        revision.root_id !== input.ref.entityId ||
        revision.availability !== 'available' ||
        revision.payload_scope_key !== payloadScopeKey(grant.scope)
      )
        throw new Error('SELECTED_CHUNKS_UNAVAILABLE')
      const key = digest(this.opened, this.actor, 'units', [input.ref, input.revisionId, input.pageSize, revision]),
        w = (this.opened.readRuntime.pageStart ?? healthPageStart)(db, key, input.cursor),
        rows = db
          .prepare('SELECT id FROM retrieval_chunk_revisions WHERE revision_id=? ORDER BY ordinal,id LIMIT ? OFFSET ?')
          .all(input.revisionId, input.pageSize + 1, w.offset) as { id: string }[],
        values = rows.length
          ? selected(
              this.opened,
              rows.slice(0, input.pageSize).map((row) => ({ ref: input.ref, revisionId: input.revisionId, chunkId: row.id })),
              budget(),
              true
            )
          : [],
        result = page(
          this.opened,
          key,
          input,
          values.map((v) => v.member.unit),
          w.offset,
          w.expiresAt,
          rows.length > input.pageSize
        )
      return DuplicateUnitsPageSchema.parse({ vaultId, ref: input.ref, revisionId: input.revisionId, ...result, reasonCodes: [] })
    })()
  }
  unitText(raw: unknown) {
    const input = DuplicateUnitTextInputSchema.parse(raw),
      db = this.opened.connection
    namespace(this.opened)
    return db.transaction(() => {
      const actual = selected(this.opened, [input.selection])[0],
        key = digest(this.opened, this.actor, 'unit_text', actual.member),
        w = (this.opened.readRuntime.pageStart ?? healthPageStart)(db, key, input.cursor),
        start = w.offset
      let end = Math.min(actual.text.length, start + 16384)
      if (end < actual.text.length && /[\uD800-\uDBFF]/.test(actual.text[end - 1]) && /[\uDC00-\uDFFF]/.test(actual.text[end])) end--
      return DuplicateUnitTextSchema.parse({
        selection: input.selection,
        text: actual.text.slice(start, end),
        range: { start, end, total: actual.text.length },
        nextCursor:
          end < actual.text.length
            ? (this.opened.readRuntime.nextPage ?? nextHealthCursor)(db, key, { offset: end, expiresAt: w.expiresAt })
            : null,
        reasonCodes: []
      })
    })()
  }
  groups(raw: unknown) {
    const input = DuplicateGroupsInputSchema.parse(raw),
      db = this.opened.connection
    namespace(this.opened)
    return db.transaction(() => {
      const refs = input.refs ?? null
      for (const ref of refs ?? []) authorize(this.opened, ref)
      const where = `b.actor=? ${refs ? "AND EXISTS(SELECT 1 FROM similarity_group_members m JOIN json_each(?) r ON m.root_type=json_extract(r.value,'$.entityType') AND m.root_id=json_extract(r.value,'$.entityId') WHERE m.group_id=b.id)" : ''}`,
        args = refs ? [this.actor, JSON.stringify(refs)] : [this.actor],
        stamp = createHash('sha256')
      for (const row of db
        .prepare(
          `SELECT b.id,b.availability,b.definition_payload_id,(SELECT max(version) FROM similarity_review_events e WHERE e.group_id=b.id) v FROM similarity_group_bindings b WHERE ${where} ORDER BY b.id`
        )
        .iterate(...args))
        stamp.update(JSON.stringify(row))
      const key = digest(this.opened, this.actor, 'groups', [refs, input.pageSize, stamp.digest('hex')]),
        w = (this.opened.readRuntime.pageStart ?? healthPageStart)(db, key, input.cursor),
        rows = db
          .prepare(`SELECT b.id FROM similarity_group_bindings b WHERE ${where} ORDER BY b.created_at,b.id LIMIT ? OFFSET ?`)
          .all(...args, input.pageSize + 1, w.offset) as { id: string }[],
        b = budget(),
        items = rows.slice(0, input.pageSize).map((row) => {
          try {
            const g = group(this.opened, this.actor, row.id, b)
            return {
              groupId: row.id,
              state: 'available' as const,
              version: g.version,
              kind: g.def.kind,
              algorithm: g.def.algorithm,
              memberCount: g.def.members.length,
              decision: g.review.decision,
              preferredMemberId: g.review.preferredMemberId,
              latestEventId: g.last?.id ?? null,
              reasonCodes: ['TEXT_RESEMBLANCE_NOT_SEMANTIC_EQUIVALENCE', 'ALL_REFERENCES_RETAINED']
            }
          } catch (error) {
            if (error instanceof ReadLimit) throw error
            return {
              groupId: row.id,
              state: 'unavailable' as const,
              version: latest(db, row.id)?.version ?? 0,
              kind: null,
              algorithm: null,
              memberCount: null,
              decision: null,
              preferredMemberId: null,
              latestEventId: null,
              reasonCodes: ['DUPLICATE_GROUP_UNAVAILABLE']
            }
          }
        }),
        result = page(this.opened, key, input, items, w.offset, w.expiresAt, rows.length > input.pageSize)
      return DuplicateGroupsPageSchema.parse({ vaultId: this.opened.vaultId, ...result, reasonCodes: [] })
    })()
  }
  members(raw: unknown) {
    const input = DuplicateGroupInputSchema.parse(raw),
      db = this.opened.connection
    namespace(this.opened)
    return db.transaction(() => {
      const current = group(this.opened, this.actor, input.groupId),
        key = digest(this.opened, this.actor, 'members', [current.def, current.version, input.pageSize]),
        w = (this.opened.readRuntime.pageStart ?? healthPageStart)(db, key, input.cursor),
        values = current.def.members.slice(w.offset, w.offset + input.pageSize).map((m, i) => {
          const actual = current.actual[w.offset + i]
          return {
            memberId: m.id,
            unit: actual.member.unit,
            label: current.review.labels.find((l) => l.memberId === m.id)!,
            preferred: current.review.preferredMemberId === m.id,
            nativeRefCount: actual.semantic.nativeRefs.length,
            primaryNativeRef: actual.semantic.nativeRefs[0] ?? null,
            contextRelationCount: actual.semantic.relations.length
          }
        }),
        result = page(this.opened, key, input, values, w.offset, w.expiresAt, w.offset + values.length < current.def.members.length)
      return DuplicateMembersPageSchema.parse({
        groupId: input.groupId,
        state: 'available',
        version: current.version,
        members: result.items,
        page: result.page,
        reasonCodes: ['ALL_REFERENCES_RETAINED']
      })
    })()
  }
  history(raw: unknown) {
    const input = DuplicateGroupInputSchema.parse(raw),
      db = this.opened.connection
    namespace(this.opened)
    return db.transaction(() => {
      const current = group(this.opened, this.actor, input.groupId),
        locations = new Map(reviewMemberLocations(current).map(({ memberId, ...location }) => [memberId, location])),
        key = digest(this.opened, this.actor, 'history', [current.def, current.version, input.pageSize]),
        w = (this.opened.readRuntime.pageStart ?? healthPageStart)(db, key, input.cursor),
        rows = db
          .prepare('SELECT * FROM similarity_review_events WHERE group_id=? ORDER BY version DESC LIMIT ? OFFSET ?')
          .all(input.groupId, input.pageSize + 1, w.offset) as EventRow[],
        b = budget(),
        values = rows.slice(0, input.pageSize).map((row) => {
          const data = event(this.opened, row, current.def, b)
          return {
            id: data.id,
            version: data.version,
            actor: data.actor,
            kind: data.kind,
            createdAt: data.createdAt,
            undoOf: data.undoOf,
            state: 'available' as const,
            review: data.review,
            reasonCodes: []
          }
        }),
        result = page(this.opened, key, input, values, w.offset, w.expiresAt, rows.length > input.pageSize)
      // Paginate the historical records using their existing byte budget.
      // The bounded display locations fit within the overall response budget.
      const events = result.items.map((record) => ({
        ...record,
        preferredUnit: record.review.preferredMemberId ? (locations.get(record.review.preferredMemberId) ?? null) : null
      }))
      return DuplicateHistoryPageSchema.parse({
        groupId: input.groupId,
        state: 'available',
        version: current.version,
        events,
        page: result.page,
        reasonCodes: []
      })
    })()
  }
}
