import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  AuthorizationContextSchema,
  DomainIdSchema,
  NativeEvidenceBindingSchema,
  SinkSchema,
  type AuthorizationContext,
  type SourceRef,
  type RetentionGrant
} from '@shared/ragCore'
import { readQuery } from '../../db/readQuery'
import { parsePayloadScopeKey, payloadHash, payloadScopeKey, readDerivedPayload, type RootPayloadScope } from '../../db/derivedPayloads'
import { validateRepresentationMetadata } from '../../db/representationMetadata'
import { assertPublicLocalPreviewRoot } from './previewPolicy'
import { readVisibleMetadata, readMetadataList } from './metadataPolicy'
import { privateQueryContextIn } from './queryContextPrivacy'
import {
  AccessRequestSchema as RequestSchema,
  endpointIdentity,
  type AccessRequest,
  type KnowledgeAccess,
  type KnowledgeContextOwner as Owner,
  type NativeExportGrant,
  type NativeExportBinding,
  type PolicyStamp,
  type VisibleRootMetadata
} from './accessPolicyTypes'
import type { JobExecutionLease } from '../jobExecutionAuthority'
import type { EvaluationCellLease } from './evaluationExecution'
import type { EvaluationJudgeSlot } from './evaluationJudgeGrant'

type RootRow = { title: string; ai_excluded: number; user_ai_excluded?: number; deleted_at: number | null; space?: string }
const StoredLifecycleSchema = z.tuple([
  z.enum(['source', 'conversation', 'project']),
  z.string().min(1),
  z.number().int().nonnegative().nullable()
])
/** Effects and live authority stay with the actual Main/registered owner. This
 * engine contains the single source/purpose/sink and stored-retention rules. */
export interface KnowledgePolicyRuntime {
  assertVault(): void
  assertReceiptNamespace?(vaultId: string): void
  readKnowledgeContextOwner(connection: Database.Database, id: string | null): Owner | null
  canUseNote(id: string, conversationId: string | null, connection: Database.Database): boolean
  canReadSource(id: string, conversationId: string | null, connection: Database.Database): boolean
  privateAttachmentsOf(id: string, connection: Database.Database): string[]
  privateSourceAncestorsOf(id: string, connection: Database.Database): string[]
  readerSourceAccessible(id: string, conversationId: string, connection: Database.Database): boolean
  hasPrivateAttachmentHistory(conversationId: string, connection: Database.Database): boolean
  conversationNoteIds(conversationId: string, connection: Database.Database): string[]
  messageContextIds(conversationId: string, field: 'attachmentNotes', connection: Database.Database): string[]
  isProjectSource(id: string, conversationId: string, connection: Database.Database): boolean
  conversationProjectSources(conversationId: string, connection: Database.Database): { itemType: 'note' | 'source'; itemId: string }[]
  hasProjectReaderGrant(id: string, projectId: string, conversationId: string, connection: Database.Database): boolean
  assertJobExecution(lease: JobExecutionLease, connection: Database.Database, vaultId: string, purpose: 'metadata'): void
  assertEvaluationGenerationQueryOwner(
    lease: EvaluationCellLease,
    connection: Database.Database,
    vaultId: string,
    conversationId: string | null,
    sink: AuthorizationContext['sink']
  ): void
  evaluationJudgeSlotAllows(
    slot: EvaluationJudgeSlot | undefined,
    connection: Database.Database,
    vaultId: string,
    request: AccessRequest
  ): boolean
  exportGrants: { get(grant: NativeExportGrant): NativeExportBinding | undefined }
}

export function createKnowledgePolicyEngine(
  connection: Database.Database,
  vaultId: string,
  runtime: KnowledgePolicyRuntime,
  exportGrant?: NativeExportGrant,
  evaluationJudgeSlot?: EvaluationJudgeSlot
): KnowledgeAccess {
  const {
    readKnowledgeContextOwner,
    canUseNote,
    privateAttachmentsOf,
    privateSourceAncestorsOf,
    readerSourceAccessible,
    isProjectSource,
    canReadSource,
    conversationProjectSources,
    hasProjectReaderGrant,
    assertJobExecution,
    assertEvaluationGenerationQueryOwner,
    evaluationJudgeSlotAllows,
    exportGrants
  } = runtime
  const connectionId = randomUUID()
  function assertVault(): void {
    runtime.assertVault()
  }
  assertVault()
  // Supplied/read-only connections cannot bypass T006's safe-open guard; never migrate here.
  validateRepresentationMetadata(connection)
  function policyStamp(): PolicyStamp {
    assertVault()
    const row = readQuery(connection, 'SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number } | undefined
    if (!row || !Number.isSafeInteger(row.epoch) || row.epoch < 0) throw new Error('POLICY_EPOCH_UNAVAILABLE')
    return Object.freeze({ epoch: row.epoch, connectionId })
  }
  policyStamp()
  function owner(id: string | null): Owner | null {
    return id === null ? null : readKnowledgeContextOwner(connection, id)
  }
  function rootRow(root: SourceRef): RootRow | undefined {
    if (root.vaultId !== vaultId || !['note', 'source'].includes(root.entityType)) return undefined
    return readQuery(
      connection,
      root.entityType === 'note'
        ? 'SELECT title,ai_excluded,user_ai_excluded,deleted_at FROM notes WHERE id=?'
        : 'SELECT title,ai_excluded,deleted_at,space FROM sources WHERE id=?'
    ).get(root.entityId) as RootRow | undefined
  }
  function privateLifetime(id: string): { temporary: boolean; project: string | null; conversation: string | null } {
    const temporary = !!readQuery(
      connection,
      `SELECT 1 FROM conversation_attachments ca LEFT JOIN conversations c ON c.id=ca.conversation_id
      WHERE ca.source_id=? AND ca.removed_at IS NULL AND (c.incognito=1 OR ca.conversation_id LIKE 'incognito-draft:%') LIMIT 1`
    ).get(id)
    const project = readQuery(
      connection,
      `SELECT p.id FROM project_sources ps JOIN chat_projects p ON p.id=ps.project_id AND p.deleted_at IS NULL
      WHERE ps.item_type='source' AND ps.item_id=? AND ps.origin<>'library' ORDER BY p.id LIMIT 1`
    ).get(id) as { id: string } | undefined
    const conversation = readQuery(
      connection,
      `SELECT ca.conversation_id AS id FROM conversation_attachments ca
      WHERE ca.source_id=? AND ca.removed_at IS NULL AND (
        EXISTS (SELECT 1 FROM conversations c WHERE c.id=ca.conversation_id AND c.incognito=0 AND c.deleted_at IS NULL)
        OR EXISTS (SELECT 1 FROM decisions d WHERE d.id=ca.conversation_id AND d.deleted_at IS NULL)
        OR ca.conversation_id LIKE 'orphan:%') ORDER BY ca.conversation_id`
    ).all(id) as { id: string }[]
    const liveConversation = conversation.find((c) => readerSourceAccessible(id, c.id, connection))
    return { temporary, project: project?.id ?? null, conversation: liveConversation?.id ?? null }
  }
  function aiSettings(): {
    embedding: { mode?: string; providerId?: string; model?: string }
    chat?: { providerId?: string; model?: string }
  } {
    const r = readQuery(connection, "SELECT value FROM settings WHERE key='ai'").get() as { value: string } | undefined
    const parsed = r ? JSON.parse(r.value) : {}
    return { ...parsed, embedding: parsed.embedding ?? { mode: 'local' } }
  }
  function sinkAllowed(purpose: AuthorizationContext['purpose'], sink: AuthorizationContext['sink']): boolean {
    if (purpose === 'export') return sink.type === 'export' && sink.target === 'local_file' && !!exportGrant
    const ai = aiSettings()
    if (purpose === 'generation') {
      if (sink.type !== 'cloud') return false
    } else if (['query_embedding', 'local_embedding', 'cloud_embedding'].includes(purpose)) {
      if (sink.type === 'local') return ai.embedding.mode === 'local' || (purpose === 'query_embedding' && ai.embedding.mode === 'cloud')
      if (sink.type !== 'cloud' || ai.embedding.mode !== 'cloud') return false
    } else return sink.type === 'local'
    const config = purpose === 'generation' ? ai.chat : ai.embedding
    if (sink.type !== 'cloud' || !config?.model || config.providerId !== sink.providerId) return false
    const row = readQuery(connection, 'SELECT base_url FROM providers WHERE id=? AND deleted_at IS NULL AND enabled=1').get(
      sink.providerId
    ) as { base_url: string } | undefined
    return !!row && endpointIdentity(row.base_url) === sink.endpointIdentity
  }
  function hasCloudEmbeddingIntent(purpose: AuthorizationContext['purpose'], sink: AuthorizationContext['sink']): boolean {
    return sink.type === 'cloud' || (purpose === 'query_embedding' && sink.type === 'local' && aiSettings().embedding.mode === 'cloud')
  }
  function privateNoteOrigins(root: SourceRef): string[] {
    return root.entityType === 'note' ? privateAttachmentsOf(root.entityId, connection) : []
  }
  function privateQueryContext(conversationId: string): boolean {
    return privateQueryContextIn(connection, conversationId, runtime)
  }
  function visibleMetadata(root: SourceRef, conversationId: string | null = null): VisibleRootMetadata | null {
    assertVault()
    return readVisibleMetadata(
      connection,
      vaultId,
      root,
      (privateNote) =>
        !!owner(conversationId) &&
        (privateNote ? canUseNote(root.entityId, conversationId, connection) : canReadSource(root.entityId, conversationId, connection)),
      runtime.assertReceiptNamespace
    )
  }
  function listMetadata(conversationId: string | null = null): { items: VisibleRootMetadata[]; count: number } {
    assertVault()
    return readMetadataList(connection, vaultId, (root) => visibleMetadata(root, conversationId), assertVault)
  }
  function authorize(input: AccessRequest, expected?: PolicyStamp): AuthorizationContext {
    const request = RequestSchema.parse(input)
    const stamp = policyStamp()
    const { rootRef, purpose, sink, conversationId } = request
    const row = rootRow(rootRef)
    const contextOwner = owner(conversationId)
    const privateNote = privateNoteOrigins(rootRef).length > 0
    const privateSource =
      rootRef.entityType === 'source' && purpose !== 'local_preview' && privateSourceAncestorsOf(rootRef.entityId, connection).length > 0
    const privateRoot = row?.space === 'attachment' || privateNote || privateSource
    const lifetime = row?.space === 'attachment' ? privateLifetime(rootRef.entityId) : null
    // canUseNote grants scoped input use, never a persistent RAG/index grant.
    const ephemeral = !!(contextOwner?.incognito || lifetime?.temporary || privateNote || privateSource)
    const retainedProject =
      !privateNote && privateRoot && conversationId && isProjectSource(rootRef.entityId, conversationId, connection)
        ? contextOwner?.project_id
        : purpose === 'local_embedding'
          ? lifetime?.project
          : null
    const readablePrivate =
      !!privateRoot &&
      (privateNote ? canUseNote(rootRef.entityId, conversationId, connection) : canReadSource(rootRef.entityId, conversationId, connection))
    const retainedConversation = privateRoot ? (readablePrivate ? conversationId : lifetime?.conversation) : null
    let sourceClass: AuthorizationContext['sourceClass'] = !row
      ? 'unauthorized'
      : row.deleted_at !== null
        ? 'deleted'
        : privateRoot
          ? ephemeral
            ? 'ephemeral'
            : 'private_attachment'
          : row.ai_excluded
            ? 'excluded'
            : 'knowledge'
    const retention: RetentionGrant = {
      class: ephemeral
        ? 'ephemeral'
        : privateRoot
          ? retainedProject
            ? 'project'
            : retainedConversation
              ? 'conversation'
              : 'none'
          : 'source',
      bodyStorage: ephemeral ? 'memory_only' : privateRoot && !lifetime?.project && !lifetime?.conversation ? 'forbidden' : 'persistent',
      expiresAt: null,
      grantRef: retainedProject ?? retainedConversation ?? rootRef.entityId,
      policyEpoch: stamp.epoch
    }
    let reason = 'ALLOWED'
    if (expected && (expected.epoch !== stamp.epoch || expected.connectionId !== connectionId)) reason = 'PERMISSION_CHANGED'
    else if (!row || row.deleted_at !== null) reason = 'SOURCE_UNAVAILABLE'
    else if (conversationId && !contextOwner) reason = 'CONTEXT_UNAUTHORIZED'
    else if (purpose !== 'local_preview' && (row.user_ai_excluded || (!privateRoot && row.ai_excluded))) reason = 'AI_EXCLUDED'
    else if (purpose !== 'local_preview' && rootRef.entityType === 'note' && !canUseNote(rootRef.entityId, conversationId, connection))
      reason = 'EVIDENCE_DEPENDENCY_RESTRICTED'
    else if (
      purpose !== 'local_preview' &&
      !privateRoot &&
      rootRef.entityType === 'source' &&
      !canReadSource(rootRef.entityId, conversationId, connection)
    )
      reason = 'EVIDENCE_DEPENDENCY_RESTRICTED'
    else if (
      privateRoot &&
      !readablePrivate &&
      !(purpose === 'local_embedding' && !ephemeral && (lifetime?.project || lifetime?.conversation))
    )
      reason = 'SOURCE_UNAUTHORIZED'
    else if (
      ['cloud_embedding', 'query_embedding'].includes(purpose) &&
      hasCloudEmbeddingIntent(purpose, sink) &&
      (privateRoot || (conversationId && privateQueryContext(conversationId)))
    )
      reason = 'PRIVATE_CLOUD_EMBEDDING_FORBIDDEN'
    else if (
      purpose === 'export' &&
      (() => {
        const grant = exportGrant && exportGrants.get(exportGrant)
        return (
          !grant ||
          grant.connection !== connection ||
          grant.vaultId !== vaultId ||
          grant.epoch !== stamp.epoch ||
          grant.expiresAt <= Date.now() ||
          grant.root.entityType !== rootRef.entityType ||
          grant.root.entityId !== rootRef.entityId ||
          privateRoot ||
          retention.class !== 'source' ||
          retention.bodyStorage !== 'persistent'
        )
      })()
    )
      reason = 'EXPORT_NOT_AUTHORIZED'
    else if (purpose === 'persistence' && retention.bodyStorage !== 'persistent') reason = 'PERSISTENCE_FORBIDDEN'
    else if (purpose === 'local_embedding' && ephemeral) reason = 'PERSISTENT_INDEX_FORBIDDEN'
    else if (purpose === 'evaluation_judge' && sink.type === 'cloud') {
      if (!evaluationJudgeSlotAllows(evaluationJudgeSlot, connection, vaultId, request)) reason = 'PURPOSE_NOT_AUTHORIZED'
    } else if (['semantic_judgment', 'reranking', 'evaluation_judge'].includes(purpose) && sink.type !== 'local')
      reason = 'PURPOSE_NOT_AUTHORIZED'
    else {
      try {
        if (purpose === 'local_preview' && !privateRoot)
          assertPublicLocalPreviewRoot(connection, vaultId, rootRef, runtime.assertReceiptNamespace)
        if (!sinkAllowed(purpose, sink)) reason = 'PURPOSE_SINK_NOT_AUTHORIZED'
      } catch {
        reason = 'PURPOSE_SINK_NOT_AUTHORIZED'
      }
    }
    if (reason === 'SOURCE_UNAUTHORIZED' || reason === 'CONTEXT_UNAUTHORIZED') sourceClass = 'unauthorized'
    if (reason !== 'ALLOWED') {
      retention.class = 'none'
      retention.bodyStorage = 'forbidden'
    }
    return AuthorizationContextSchema.parse({
      ...request,
      projectId: contextOwner?.project_id ?? null,
      retention,
      policyEpoch: stamp.epoch,
      decision: reason === 'ALLOWED' ? 'allowed' : 'denied',
      reasonCode: reason,
      sourceClass
    })
  }
  /** Reading an existing input is not permission to persist new output. The
   * lifecycle comes only from the selected stored revision and its live owner. */
  function storedReadScope(input: AccessRequest, revisionId: string): RootPayloadScope | null {
    const request = RequestSchema.parse(input)
    DomainIdSchema.parse(revisionId)
    const { rootRef } = request
    const row = readQuery(
      connection,
      'SELECT root_type,root_id,payload_scope_key,availability FROM representation_revisions WHERE id=?'
    ).get(revisionId) as { root_type: string; root_id: string; payload_scope_key: string | null; availability: string } | undefined
    if (
      !row ||
      row.availability !== 'available' ||
      row.root_type !== rootRef.entityType ||
      row.root_id !== rootRef.entityId ||
      !row.payload_scope_key
    )
      return null
    return storedPayloadReadScope(request, row.payload_scope_key)
  }
  /** The stored evidence row owns this scope; a native request ID is never
   * passed to the persistent-revision API or accepted as an input grant. */
  function storedEvidenceReadScope(input: AccessRequest, evidenceId: string): RootPayloadScope | null {
    const request = RequestSchema.parse(input)
    DomainIdSchema.parse(evidenceId)
    const row = readQuery(
      connection,
      'SELECT vault_id,root_type,root_id,revision_id,native_binding,payload_scope_key FROM evidence_snapshots WHERE id=?'
    ).get(evidenceId) as
      | {
          vault_id: string
          root_type: string
          root_id: string
          revision_id: string | null
          native_binding: string | null
          payload_scope_key: string | null
        }
      | undefined
    if (
      !row ||
      row.vault_id !== vaultId ||
      row.root_type !== request.rootRef.entityType ||
      row.root_id !== request.rootRef.entityId ||
      !row.payload_scope_key
    )
      return null
    if (row.revision_id !== null) return row.native_binding === null ? storedReadScope(request, row.revision_id) : null
    try {
      const binding = NativeEvidenceBindingSchema.parse(JSON.parse(row.native_binding ?? 'null'))
      if (
        binding.provenance !== 'captured_annotation_state' &&
        (row.root_type === 'note') !== (binding.provenance === 'captured_native_state')
      )
        return null
    } catch {
      return null
    }
    return storedPayloadReadScope(request, row.payload_scope_key)
  }
  function storedPayloadReadScope(request: z.output<typeof RequestSchema>, scopeKey: string): RootPayloadScope | null {
    const auth = authorize(request)
    // A knowledge classification has already checked the root's row and
    // private note origins in this same snapshot.
    const publicKnowledge = auth.sourceClass === 'knowledge'
    if (auth.decision !== 'allowed' || (!publicKnowledge && privateNoteOrigins(request.rootRef).length)) return null
    const { rootRef, conversationId } = request
    try {
      const [rootType, rootId, lifecycle] = parsePayloadScopeKey(scopeKey)
      if (rootType !== rootRef.entityType || rootId !== rootRef.entityId || !['source', 'note'].includes(rootType)) return null
      const [retention, grantRef, expiresAt] = StoredLifecycleSchema.parse(JSON.parse(lifecycle))
      if (expiresAt !== null && expiresAt <= Date.now()) return null
      if (retention === 'source') {
        if (grantRef !== rootId || (!publicKnowledge && rootRow(rootRef)?.space === 'attachment')) return null
      } else if (retention === 'conversation') {
        const storedOwner = owner(grantRef)
        if (!conversationId || conversationId !== grantRef || !storedOwner || storedOwner.incognito) return null
      } else {
        if (!conversationId || !readQuery(connection, 'SELECT 1 FROM chat_projects WHERE id=? AND deleted_at IS NULL').get(grantRef))
          return null
        const inProject =
          owner(conversationId)?.project_id === grantRef &&
          conversationProjectSources(conversationId, connection).some((item) => item.itemType === rootType && item.itemId === rootId)
        const dedicated = rootType === 'source' && hasProjectReaderGrant(rootId, grantRef, conversationId, connection)
        if (!inProject && !dedicated) return null
      }
      return { rootType: rootType as 'source' | 'note', rootId, lifecycle }
    } catch {
      return null
    }
  }
  /** Query gate is independent of hits/hard scope, including an empty result set. */
  function queryGate(
    sink: AuthorizationContext['sink'],
    conversationId: string | null,
    expected?: PolicyStamp,
    purpose: 'query_embedding' | 'generation' = 'query_embedding'
  ): { allowed: boolean; reasonCode: string; policy: PolicyStamp } {
    const policy = policyStamp()
    SinkSchema.parse(sink)
    let reasonCode = 'ALLOWED'
    if (expected && (expected.epoch !== policy.epoch || expected.connectionId !== connectionId)) reasonCode = 'PERMISSION_CHANGED'
    else if (conversationId && !owner(conversationId)) reasonCode = 'CONTEXT_UNAUTHORIZED'
    else if (conversationId && hasCloudEmbeddingIntent(purpose, sink) && privateQueryContext(conversationId))
      reasonCode = purpose === 'query_embedding' ? 'PRIVATE_CLOUD_EMBEDDING_FORBIDDEN' : 'PRIVATE_CLOUD_QUERY_FORBIDDEN'
    else {
      try {
        if (!sinkAllowed(purpose, sink)) reasonCode = 'PURPOSE_SINK_NOT_AUTHORIZED'
      } catch {
        reasonCode = 'PURPOSE_SINK_NOT_AUTHORIZED'
      }
    }
    return { allowed: reasonCode === 'ALLOWED', reasonCode, policy }
  }
  function authorizeWorkGenerationQuery(
    sink: AuthorizationContext['sink'],
    conversationId: string | null,
    lease: JobExecutionLease,
    expected?: PolicyStamp
  ) {
    assertJobExecution(lease, connection, vaultId, 'metadata')
    const row = readQuery(
      connection,
      `SELECT p.id,p.payload_scope_key,p.impact_payload_id,p.content_hash,c.actor,j.payload FROM jobs j
      JOIN knowledge_work_confirmations c ON c.job_id=j.id JOIN change_previews p ON p.id=c.preview_id
      WHERE j.id=? AND j.kind='knowledge.reexecute' AND p.action='reexecute' AND p.availability='available'
      AND p.consumed_at IS NOT NULL AND p.content_hash=c.request_hash`
    ).get(lease.jobId) as
      | {
          id: string
          payload_scope_key: string
          impact_payload_id: string | null
          content_hash: string
          actor: string
          payload: string
        }
      | undefined
    if (!row || !row.impact_payload_id) throw new Error('UNCONFIRMED_REEXECUTION')
    const scope = { ownerType: 'artifact' as const, ownerId: `change_preview:${row.id}` as const, lifecycle: 'work-preview-v1' }
    if (row.payload_scope_key !== payloadScopeKey(scope)) throw new Error('WORK_QUERY_OWNER_MISMATCH')
    const bytes = readDerivedPayload(connection, row.impact_payload_id, scope)
    if (!bytes || payloadHash(bytes) !== row.content_hash) throw new Error('WORK_QUERY_OWNER_MISMATCH')
    try {
      const job = JSON.parse(row.payload) as { vaultId: string; actor: string; previewId: string },
        frozen = JSON.parse(bytes.toString()) as {
          version: string
          vaultId: string
          actor: string
          request: {
            includeAnswer: boolean
            scope: { conversationId: string | null }
            configuration: { modelTarget?: { providerId: string } }
          }
          snapshot: { policyEpoch: number; roots: { ref: SourceRef; authorizations: AuthorizationContext[] }[] }
        }
      if (
        job.vaultId !== vaultId ||
        job.actor !== row.actor ||
        job.previewId !== row.id ||
        frozen.version !== 'knowledge-reexecution-v1' ||
        frozen.vaultId !== vaultId ||
        frozen.actor !== row.actor ||
        !frozen.request.includeAnswer ||
        frozen.request.scope.conversationId !== conversationId ||
        sink.type !== 'cloud' ||
        frozen.request.configuration.modelTarget?.providerId !== sink.providerId ||
        frozen.snapshot.policyEpoch !== policyStamp().epoch
      )
        throw new Error('WORK_QUERY_OWNER_MISMATCH')
      for (const root of frozen.snapshot.roots) {
        const current = authorize({ rootRef: root.ref, conversationId, purpose: 'generation', sink }, expected),
          prior = root.authorizations.find((item) => item.purpose === 'generation')
        if (current.decision !== 'allowed' || JSON.stringify(current.retention) !== JSON.stringify(prior?.retention))
          throw new Error('WORK_QUERY_OWNER_MISMATCH')
      }
      return queryGate(sink, conversationId, expected, 'generation')
    } finally {
      bytes.fill(0)
    }
  }
  function readSnapshot<Args extends unknown[], Result>(operation: (...args: Args) => Result): (...args: Args) => Result {
    const transaction = connection.transaction(operation)
    return (...args) => {
      assertVault()
      return transaction(...args)
    }
  }
  return Object.freeze({
    authorize: readSnapshot(authorize),
    storedReadScope: readSnapshot(storedReadScope),
    storedEvidenceReadScope: readSnapshot(storedEvidenceReadScope),
    authorizeQuery: readSnapshot((sink: AuthorizationContext['sink'], conversationId: string | null, expected?: PolicyStamp) =>
      queryGate(sink, conversationId, expected)
    ),
    inspectGenerationQuery: readSnapshot((sink: AuthorizationContext['sink'], conversationId: string | null) =>
      queryGate(sink, conversationId, undefined, 'generation')
    ),
    authorizeWorkGenerationQuery: readSnapshot(authorizeWorkGenerationQuery),
    authorizeEvaluationGenerationQuery: readSnapshot(
      (sink: AuthorizationContext['sink'], conversationId: string | null, lease: EvaluationCellLease, expected?: PolicyStamp) => {
        assertEvaluationGenerationQueryOwner(lease, connection, vaultId, conversationId, sink)
        return queryGate(sink, conversationId, expected, 'generation')
      }
    ),
    visibleMetadata: readSnapshot(visibleMetadata),
    listMetadata: readSnapshot(listMetadata),
    policyStamp
  })
}
