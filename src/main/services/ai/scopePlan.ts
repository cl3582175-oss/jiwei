import type Database from 'better-sqlite3'
import { setImmediate } from 'node:timers/promises'
import { readQuery } from '../../db/readQuery'
import { v7 as uuidv7 } from 'uuid'
import { chatStorage } from './chatStorage'
import { z } from 'zod'
import { ChatScopeSchema } from '@shared/schemas'
import {
  SourceRefSchema,
  DomainIdSchema,
  PurposeSchema,
  SinkSchema,
  EffectiveScopeSchema,
  ScopeConstraintSchema,
  type SourceRef,
  type ScopePlan
} from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import { createKnowledgeAccess } from '../knowledgeHealth/access'
import { captureKnowledgeAdmission, openKnowledgeReadSnapshot, withRegisteredKnowledgeRead } from '../knowledgeHealth/vault'
import { conversationProjectSources, conversationNoteIds } from '../attachmentsAccess'
import { RepresentationStore, type OpenedRepresentationVault } from './representationStore'
import { privateSourceAncestorsOf } from '../notePrivacyRead'
import { freeze } from './representationEncoding'
import { knowledgeConnectionIdentity } from '../../db/knowledgeConnection'
import { readScopeMembership, type ScopeMembershipRow } from './scopeMembership'
import type { LookupMembersRequest } from '../../../worker/evidenceChunks'

const RequestSchema = z.strictObject({
  manifestId: DomainIdSchema,
  requestedHardScope: z.array(SourceRefSchema).nullable(),
  conversationId: z.string().min(1).max(64).nullable(),
  purpose: PurposeSchema,
  sink: SinkSchema,
  queryEmbeddingSink: SinkSchema.nullable(),
  constraints: z.array(ScopeConstraintSchema)
})
export type ScopePlanRequest = z.infer<typeof RequestSchema>
export const ScopeReadInputSchema = RequestSchema.omit({ manifestId: true })
const key = (r: SourceRef): string => JSON.stringify([r.vaultId, r.entityType, r.entityId])
const sort = <T>(items: T[]): T[] =>
  items
    .map((value) => ({ value, key: JSON.stringify(value) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ value }) => value)
const canonicalRefs = (refs: SourceRef[]): SourceRef[] => sort([...new Map(refs.map((r) => [key(r), r])).values()])

type AdmittedLookupPlan = {
  key: string
  scope: ScopePlan
  admissionCurrent: () => boolean
  continuityHash: (connectionId: string) => string
}
// Retain the latest committed proof for each scope shape on the attested
// connection. Each request still gets its own scope identity and reader pin.
const lookupPlans = new WeakMap<Database.Database, { library?: AdmittedLookupPlan; narrowed?: AdmittedLookupPlan }>()

function contextFreeLookup(request: ScopePlanRequest): boolean {
  return (
    request.conversationId === null &&
    request.purpose === 'semantic_judgment' &&
    request.sink.type === 'local' &&
    request.queryEmbeddingSink === null
  )
}

function scopeDefaults(opened: OpenedRepresentationVault, conversationId: string | null, includeSupplements: boolean) {
  const { connection: db, vaultId } = opened
  if (conversationId === null) return { scope: ChatScopeSchema.parse({ type: 'all' }), projectId: null, supplements: [] as SourceRef[] }
  const conversation = chatStorage(db).conversation(conversationId)
  const decision = conversation ? null : readQuery(db, 'SELECT id FROM decisions WHERE id=? AND deleted_at IS NULL').get(conversationId)
  if (!conversation && !decision) throw new Error('SCOPE_CONTEXT_UNAVAILABLE')
  const project = conversation?.projectId
    ? (readQuery(db, 'SELECT library_scope FROM chat_projects WHERE id=? AND deleted_at IS NULL').get(conversation.projectId) as
        { library_scope: string } | undefined)
    : null
  if (conversation?.projectId && !project) throw new Error('SCOPE_CONTEXT_UNAVAILABLE')
  // Advisor's actual decision owner has always searched library-all; it has no
  // project/scope setting. This does not manufacture a conversation or a grant.
  const owner = { project_id: conversation?.projectId ?? null }
  const scope = ChatScopeSchema.parse(conversation ? JSON.parse(conversation.scope) : { type: 'all' })
  if (!includeSupplements) return { scope, projectId: owner.project_id, supplements: [] as SourceRef[] }
  const supplements: SourceRef[] = conversationProjectSources(conversationId, db).map((s) => ({
    vaultId,
    entityType: s.itemType,
    entityId: s.itemId
  }))
  const attachments = readQuery(db, 'SELECT source_id FROM conversation_attachments WHERE conversation_id=? AND removed_at IS NULL').all(
    conversationId
  ) as { source_id: string }[]
  supplements.push(...attachments.map((s) => ({ vaultId, entityType: 'source' as const, entityId: s.source_id })))
  supplements.push(...conversationNoteIds(conversationId, db).map((entityId) => ({ vaultId, entityType: 'note' as const, entityId })))
  return { scope, projectId: owner.project_id, supplements: canonicalRefs(supplements) }
}

/** Shared scope intent for durable and explicitly captured native supplements.
 * These identities are narrowing only; every root still needs live Access authorization. */
export function resolveScopeIntent(
  opened: OpenedRepresentationVault,
  requestedHardScope: SourceRef[] | null,
  conversationId: string | null
) {
  const hard = requestedHardScope === null ? null : canonicalRefs(requestedHardScope.map((r) => SourceRefSchema.parse(r)))
  if (hard?.some((r) => r.vaultId !== opened.vaultId || !['note', 'source'].includes(r.entityType)))
    throw new Error('CROSS_VAULT_OR_INVALID_SCOPE')
  const defaults = scopeDefaults(opened, conversationId, hard === null)
  const refs =
    hard ??
    (defaults.scope.type === 'all'
      ? null
      : canonicalRefs([
          ...defaults.supplements,
          ...(defaults.scope.type === 'items'
            ? [
                ...defaults.scope.notes.map((entityId) => ({ vaultId: opened.vaultId, entityType: 'note' as const, entityId })),
                ...defaults.scope.sources.map((entityId) => ({ vaultId: opened.vaultId, entityType: 'source' as const, entityId }))
              ]
            : [])
        ]))
  return freeze({ narrowedRefs: refs, projectId: defaults.projectId })
}

/** Captured actual default inputs, not a reconstruction from a historical scope hash. */
export function requestScopeContextHash(
  opened: OpenedRepresentationVault,
  hardScope: SourceRef[] | null,
  conversationId: string | null
): string {
  const defaults = scopeDefaults(opened, conversationId, hardScope === null)
  return payloadHash(
    JSON.stringify({
      vaultId: opened.vaultId,
      conversationId,
      projectId: defaults.projectId,
      ...(hardScope === null ? { defaults } : { explicitHardScope: true })
    })
  )
}

/** Main-only planner. Its constructor obtains both storage and live authority from the
 * same attested opened connection. No caller-supplied permission or metadata resolver. */
export function createScopePlanner(opened: OpenedRepresentationVault) {
  const { connection: db, vaultId } = opened
  const access = createKnowledgeAccess(db, vaultId)
  const store = new RepresentationStore(opened)
  const owned = new WeakMap<
    ScopePlan,
    { request: ScopePlanRequest; continuityHash: () => string; verifiedSnapshot: string | null; admissionCurrent?: () => boolean }
  >()
  // A request may reuse its immutable member proof only while this attested
  // connection sees no local writes, external commits or schema changes. This
  // never replaces live authorization, and never records an uncommitted proof.
  const databaseSnapshot = (): string | null => {
    const writes = (readQuery(db, 'SELECT total_changes() AS n').get() as { n: number }).n,
      data = db.pragma('data_version', { simple: true }),
      schema = db.pragma('schema_version', { simple: true }),
      temporarySchema = db.pragma('temp.schema_version', { simple: true })
    return [writes, data, schema, temporarySchema].every((value) => typeof value === 'number' && Number.isSafeInteger(value))
      ? JSON.stringify([writes, data, schema, temporarySchema])
      : null
  }
  function* compute(
    raw: ScopePlanRequest,
    preparedCurrent?: () => boolean,
    workerMembership = false
  ): Generator<void | Omit<LookupMembersRequest, 'file'>, ScopePlan, Uint8Array[] | null> {
    const request = RequestSchema.parse(raw)
    if (request.requestedHardScope?.some((r) => r.vaultId !== vaultId || !['note', 'source'].includes(r.entityType)))
      throw new Error('CROSS_VAULT_OR_INVALID_SCOPE')
    request.requestedHardScope = request.requestedHardScope === null ? null : canonicalRefs(request.requestedHardScope)
    request.constraints = sort(request.constraints)
    const policy = access.policyStamp()
    const cooperative = preparedCurrent !== undefined
    const admissionCurrent = contextFreeLookup(request) ? (preparedCurrent ?? captureKnowledgeAdmission(db, vaultId)) : undefined
    const slot = request.requestedHardScope === null ? 'library' : 'narrowed'
    const planKey = admissionCurrent ? JSON.stringify([vaultId, request]) : null
    const previous = planKey ? lookupPlans.get(db)?.[slot] : undefined
    if (previous && previous.key === planKey && previous.scope.policy.epoch === policy.epoch && previous.admissionCurrent()) {
      const scope: ScopePlan = Object.freeze({
        ...previous.scope,
        policy,
        effectiveScope: Object.freeze({ ...previous.scope.effectiveScope, id: uuidv7() })
      })
      owned.set(scope, {
        request,
        continuityHash: () => previous.continuityHash(policy.connectionId),
        verifiedSnapshot: null,
        admissionCurrent
      })
      return scope
    }
    const manifest = store.getManifest({ vaultId, id: request.manifestId })
    // A gate assessment does not unseal a candidate. Fixed evaluation readers
    // must still be able to score it after an incomplete/failed assessment;
    // ordinary request readers select only the active manifest.
    if (!['candidate_ready', 'evaluating', 'gate_passed', 'gate_blocked', 'unconfigured', 'active', 'superseded'].includes(manifest.state))
      throw new Error('SCOPE_MANIFEST_UNAVAILABLE')
    const defaultPolicy = scopeDefaults(opened, request.conversationId, request.requestedHardScope === null)
    const hard = request.requestedHardScope === null ? null : new Set(request.requestedHardScope.map(key))
    const defaultRefs = new Set(defaultPolicy.supplements.map(key))
    if (defaultPolicy.scope.type === 'items') {
      for (const entityId of defaultPolicy.scope.notes) defaultRefs.add(key({ vaultId, entityType: 'note', entityId }))
      for (const entityId of defaultPolicy.scope.sources) defaultRefs.add(key({ vaultId, entityType: 'source', entityId }))
    }
    const unknownConstraints = request.constraints.filter((c) => !('values' in c))
    const constraintIssues: ScopePlan['constraintIssues'] = []
    const factProof: unknown[] = []
    const selectedRoots: ScopePlan['roots'] = []
    let visited = 0
    for (const selected of manifest.roots) {
      if (cooperative && ++visited % 256 === 0) yield
      const root = SourceRefSchema.parse({ vaultId, entityType: selected.rootType, entityId: selected.rootId })
      if (hard !== null ? !hard.has(key(root)) : defaultPolicy.scope.type !== 'all' && !defaultRefs.has(key(root))) continue
      const authorization = access.authorize(
        { rootRef: root, purpose: request.purpose, sink: request.sink, conversationId: request.conversationId },
        policy
      )
      if (authorization.decision !== 'allowed' || unknownConstraints.length) continue
      // Scoped use of private-derived content is not durable index eligibility.
      // Incognito public originals remain 'knowledge' and retain existing reads.
      if (
        authorization.sourceClass !== 'knowledge' &&
        (root.entityType === 'note' || privateSourceAncestorsOf(root.entityId, db).length > 0)
      )
        continue
      const revision = readQuery(
        db,
        'SELECT origin,availability FROM representation_revisions WHERE id=? AND root_type=? AND root_id=?'
      ).get(selected.revisionId, selected.rootType, selected.rootId) as { origin: string; availability: string } | undefined
      if (!revision || revision.availability !== 'available') continue
      const source =
        root.entityType === 'source' ? (readQuery(db, 'SELECT kind FROM sources WHERE id=?').get(root.entityId) as { kind: string }) : null
      const facts: Record<string, string> = {
        root_type: root.entityType,
        source_kind: source?.kind ?? 'note',
        revision_origin: revision.origin
      }
      const assigned: { field: string; recordingId: string | null; value: string | null; reasonCode: string | null }[] = []
      for (const constraint of request.constraints) {
        if (constraint.field !== 'recording_scene' && constraint.field !== 'recording_series') continue
        // Only assigned source-bound recording metadata; scene_guess, started_at,
        // locators and personal speaker/profile databases are deliberately not facts.
        const recordings =
          root.entityType === 'source'
            ? (readQuery(
                db,
                `SELECT r.id,r.scene,r.series_id,s.id AS live_series_id
          FROM recordings r LEFT JOIN series s ON s.id=r.series_id AND s.deleted_at IS NULL
          WHERE r.source_id=? AND r.deleted_at IS NULL ORDER BY r.id`
              ).all(root.entityId) as { id: string; scene: string; series_id: string | null; live_series_id: string | null }[])
            : []
        const recording = recordings.length === 1 ? recordings[0] : null
        const value = !recording
          ? null
          : constraint.field === 'recording_scene'
            ? ['meeting', 'lecture', 'thought', 'unspecified'].includes(recording.scene)
              ? recording.scene
              : null
            : recording.live_series_id
        const reasonCode =
          recordings.length > 1
            ? 'RECORDING_ASSOCIATION_AMBIGUOUS'
            : !recording
              ? null
              : constraint.field === 'recording_scene' && value === null
                ? 'STORED_SCENE_INVALID'
                : constraint.field === 'recording_series' && recording.series_id !== null && recording.live_series_id === null
                  ? 'SERIES_TARGET_UNAVAILABLE'
                  : null
        assigned.push({ field: constraint.field, recordingId: recording?.id ?? null, value, reasonCode })
        if (reasonCode) constraintIssues.push({ rootRef: root, field: constraint.field, reasonCode })
        else if (value !== null) facts[constraint.field] = value
      }
      factProof.push({ rootRef: root, revisionId: selected.revisionId, facts, assigned })
      if (request.constraints.some((c) => 'values' in c && !c.values.includes(facts[c.field]))) continue
      selectedRoots.push({ rootRef: root, revisionId: selected.revisionId, authorization })
    }
    if (cooperative) yield
    const selectedByRevision = new Map(selectedRoots.map((item) => [item.revisionId, item]))
    const revisionIds = [...selectedByRevision.keys()]
    const { ref, memberHash, lexicalBinding, vectorBinding } = manifest
    const packed =
      workerMembership && revisionIds.length ? yield { manifest: { ref, memberHash, lexicalBinding, vectorBinding }, revisionIds } : null
    const members: ScopePlan['members'] = [],
      revisionsWithChunks = new Set<string>()
    const addMembers = (rows: ScopeMembershipRow[]) => {
      for (const row of rows) {
        const owner = selectedByRevision.get(row.revisionId)
        if (!owner) throw new Error('CHUNK_OUTSIDE_EFFECTIVE_SCOPE')
        revisionsWithChunks.add(row.revisionId)
        members.push({
          rootRef: owner.rootRef,
          revisionId: row.revisionId,
          chunkRevisionId: row.chunkRevisionId,
          unitId: row.unitId,
          lexicalEntryIds: row.lexicalEntryIds,
          vectorEntries: row.vectorEntries
        })
      }
    }
    if (packed) {
      for (const part of packed) {
        const rows = JSON.parse(Buffer.from(part.buffer, part.byteOffset, part.byteLength).toString()) as ScopeMembershipRow[]
        addMembers(rows)
        yield
      }
    } else addMembers(yield* readScopeMembership(db, manifest, revisionIds, cooperative))
    const roots = selectedRoots.filter((root) => revisionsWithChunks.has(root.revisionId))
    const queryEmbedding =
      request.queryEmbeddingSink === null ? null : access.authorizeQuery(request.queryEmbeddingSink, request.conversationId, policy)
    const canonicalRoots = sort(roots)
    if (cooperative) yield
    const canonicalMembers = sort(members)
    if (cooperative) yield
    const proof = {
      version: 'scope-plan-v1' as const,
      vaultId,
      manifestId: manifest.ref.id,
      memberHash: manifest.memberHash,
      request,
      defaultPolicy: hard === null ? defaultPolicy : { projectId: defaultPolicy.projectId },
      policy,
      roots: canonicalRoots,
      members: canonicalMembers,
      queryEmbedding,
      factProof,
      constraintIssues,
      status:
        unknownConstraints.length || (constraintIssues.length && !members.length)
          ? ('blocked' as const)
          : constraintIssues.length
            ? ('partial' as const)
            : ('ready' as const),
      unknownConstraints
    }
    const effectiveScope = EffectiveScopeSchema.parse({
      id: uuidv7(),
      vaultId,
      requestedHardScope: request.requestedHardScope,
      authorizedRefs: canonicalRefs(roots.map((r) => r.rootRef)),
      manifestId: manifest.ref.id,
      // Process-local policy owner IDs prevent grant transfer, but are not semantic
      // inputs. A restarted worker must replan and acquire new live ownership.
      scopeHash: payloadHash(
        JSON.stringify({
          ...proof,
          policy: { epoch: policy.epoch },
          queryEmbedding: queryEmbedding === null ? null : { ...queryEmbedding, policy: { epoch: queryEmbedding.policy.epoch } }
        })
      ),
      policyEpoch: policy.epoch,
      origin: 'main'
    })
    if (cooperative) yield
    const result: ScopePlan = freeze({
      version: proof.version,
      vaultId,
      manifestId: manifest.ref.id,
      memberHash: manifest.memberHash,
      policy,
      roots: proof.roots,
      members: proof.members,
      queryEmbedding,
      status: proof.status,
      unknownConstraints,
      constraintIssues,
      effectiveScope
    })
    // Used only by synchronous owned note creation/provenance writes. Keep the
    // actual connection owner, every authority/retention field and fact/member
    // proof; only the database policy counter is expected to advance.
    const continuityHash = (connectionId: string) =>
      payloadHash(
        JSON.stringify({
          ...proof,
          policy: { epoch: 0, connectionId },
          roots: proof.roots.map((root) => ({
            ...root,
            authorization: {
              ...root.authorization,
              policyEpoch: 0,
              retention: { ...root.authorization.retention, policyEpoch: 0 }
            }
          })),
          queryEmbedding: queryEmbedding === null ? null : { ...queryEmbedding, policy: { ...queryEmbedding.policy, epoch: 0 } }
        })
      )
    owned.set(result, {
      request,
      continuityHash: () => continuityHash(policy.connectionId),
      verifiedSnapshot: null,
      admissionCurrent
    })
    if (planKey && admissionCurrent && roots.every((root) => root.authorization.retention.expiresAt === null)) {
      const cached = lookupPlans.get(db) ?? {}
      cached[slot] = { key: planKey, scope: result, admissionCurrent, continuityHash }
      lookupPlans.set(db, cached)
    }
    return result
  }
  const transaction = db.transaction((request: ScopePlanRequest) => {
    const result = compute(request).next()
    if (!result.done) throw new Error('SYNCHRONOUS_SCOPE_PLAN_REQUIRED')
    return result.value
  })
  async function prepareLookup(request: ScopePlanRequest, signal?: AbortSignal): Promise<ScopePlan | null> {
    if (!contextFreeLookup(request)) throw new Error('LOOKUP_SCOPE_REQUIRED')
    const snapshot = openKnowledgeReadSnapshot(db, vaultId)
    if (!snapshot) return null
    const file =
      process.type === 'browser'
        ? snapshot.read(() => {
            // A separate connection can see only the file-backed tables.
            const shadow = readQuery(
              db,
              `SELECT 1 FROM temp.sqlite_schema WHERE type IN ('table','view')
              AND name IN ('index_manifests','index_manifest_entries','manifest_projection_members','manifest_lexical_members',
                'retrieval_chunk_revisions','lexical_index_entries','index_revision_entries','retrieval_projections')
              LIMIT 1`
            ).get()
            return shadow ? null : knowledgeConnectionIdentity(db)
          })
        : null
    if (file) {
      await store.prepareLookupManifest({ vaultId, id: request.manifestId }, signal)
      snapshot.check()
    }
    let committed = false
    const plan = compute(request, () => committed && snapshot.current(), file !== null)
    let packed: Uint8Array[] | null = null
    for (;;) {
      signal?.throwIfAborted()
      const step = snapshot.read(() => plan.next(packed))
      if (step.done) {
        committed = true
        return step.value
      }
      packed = null
      if (step.value && file) {
        const { runInWorker } = await import('../jobs')
        packed = await runInWorker<Uint8Array[] | null>('lookupMembers', { ...step.value, file }, undefined, signal)
      } else await setImmediate()
    }
  }
  const plan = (request: ScopePlanRequest): ScopePlan => withRegisteredKnowledgeRead(db, vaultId, () => transaction(request))
  function assertCurrent(scope: ScopePlan): void {
    const owner = owned.get(scope)
    if (!owner) throw new Error('UNOWNED_SCOPE_PLAN')
    const policy = access.policyStamp()
    if (policy.epoch !== scope.policy.epoch || policy.connectionId !== scope.policy.connectionId) throw new Error('SCOPE_PLAN_STALE')
    if (owner.admissionCurrent?.()) return
    const before = databaseSnapshot()
    if (before !== null && before === owner.verifiedSnapshot) {
      withRegisteredKnowledgeRead(db, vaultId, () => {
        for (const selected of scope.roots) {
          const authorization = access.authorize(
            {
              rootRef: selected.rootRef,
              purpose: owner.request.purpose,
              sink: owner.request.sink,
              conversationId: owner.request.conversationId
            },
            policy
          )
          if (JSON.stringify(authorization) !== JSON.stringify(selected.authorization)) throw new Error('SCOPE_PLAN_STALE')
        }
        if (
          owner.request.queryEmbeddingSink !== null &&
          JSON.stringify(access.authorizeQuery(owner.request.queryEmbeddingSink, owner.request.conversationId, policy)) !==
            JSON.stringify(scope.queryEmbedding)
        )
          throw new Error('SCOPE_PLAN_STALE')
      })
      if (databaseSnapshot() === before) return
    }
    if (plan(owner.request).effectiveScope.scopeHash !== scope.effectiveScope.scopeHash) throw new Error('SCOPE_PLAN_STALE')
    const after = databaseSnapshot()
    // total_changes does not roll back. A proof produced inside a write
    // transaction must not survive its rollback under the same counter value.
    owner.verifiedSnapshot = !db.inTransaction && before !== null && before === after ? after : null
  }
  function reauthorizeNoteCreation(scope: ScopePlan): ScopePlan {
    if (!db.inTransaction) throw new Error('NOTE_CREATION_TRANSACTION_REQUIRED')
    const owner = owned.get(scope)
    if (!owner) throw new Error('UNOWNED_SCOPE_PLAN')
    const next = plan(owner.request)
    if (owned.get(next)!.continuityHash() !== owner.continuityHash()) throw new Error('NOTE_CREATION_SCOPE_CHANGED')
    return next
  }
  /** Use this relation in the candidate SQL BEFORE ORDER/LIMIT or as the KNN allowed
   * rowid set. It contains exact selected identities, not root-only post-filtering.
   * Call inside the same synchronous read transaction as candidate selection. */
  function eligibility(scope: ScopePlan, channel: 'chunk' | 'lexical' | 'vector'): { sql: string; parameters: [string] } {
    if (!db.inTransaction) throw new Error('SCOPE_READ_TRANSACTION_REQUIRED')
    assertCurrent(scope)
    const ids = scope.members.flatMap<string | number>((m) =>
      channel === 'chunk' ? [m.chunkRevisionId] : channel === 'lexical' ? m.lexicalEntryIds : m.vectorEntries.map((e) => e.rowid)
    )
    return { sql: 'SELECT value AS id FROM json_each(?)', parameters: [JSON.stringify(ids)] }
  }
  return Object.freeze({ plan, prepareLookup, assertCurrent, eligibility, reauthorizeNoteCreation })
}
