import type Database from 'better-sqlite3'
import { SourceRefSchema, DomainIdSchema, type SourceRef } from '@shared/ragCore'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { parsePayloadScopeKey, type RootPayloadScope } from '../../db/derivedPayloads'
import { privateAttachmentsOf } from '../notePrivacyRead'
import type { SourceEvidenceNamespaceCheck } from '../sourceEvidenceRead'
import type { KnowledgeAccess } from './access'
import { issuePreviewRevisionAuthority, type PreviewRevisionAuthority } from './previewRevisionAuthority'
export { previewRevisionScope, type PreviewRevisionAuthority } from './previewRevisionAuthority'

/** Human local viewing is separate from AI reuse. This never grants private/context access. */
export function assertPublicLocalPreviewRoot(
  connection: Database.Database,
  vaultId: string,
  ref: SourceRef,
  assertNamespace?: SourceEvidenceNamespaceCheck
): void {
  SourceRefSchema.parse(ref)
  assertKnowledgeConnection(connection)
  if (ref.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  if (!['source', 'note'].includes(ref.entityType)) throw new Error('UNSUPPORTED')
  const row = connection
    .prepare(ref.entityType === 'source' ? 'SELECT deleted_at,space FROM sources WHERE id=?' : 'SELECT deleted_at FROM notes WHERE id=?')
    .get(ref.entityId) as { deleted_at: number | null; space?: string } | undefined
  if (!row || row.deleted_at !== null) throw new Error('RESTRICTED')
  if (row.space === 'attachment' || (ref.entityType === 'note' && privateAttachmentsOf(ref.entityId, connection, assertNamespace).length))
    throw new Error('RESTRICTED')
}
export function publicLocalPreviewScope(
  connection: Database.Database,
  vaultId: string,
  ref: SourceRef,
  revisionId: string
): RootPayloadScope {
  assertPublicLocalPreviewRoot(connection, vaultId, ref)
  DomainIdSchema.parse(revisionId)
  const row = connection
    .prepare('SELECT root_type,root_id,payload_scope_key,availability FROM representation_revisions WHERE id=?')
    .get(revisionId) as { root_type: string; root_id: string; payload_scope_key: string | null; availability: string } | undefined
  if (!row || row.root_type !== ref.entityType || row.root_id !== ref.entityId) throw new Error('NOT_FOUND')
  if (row.availability !== 'available' || !row.payload_scope_key) throw new Error('NO_PAYLOAD')
  const [rootType, rootId, lifecycle] = parsePayloadScopeKey(row.payload_scope_key)
  let retention: unknown
  try {
    retention = JSON.parse(lifecycle)
  } catch {
    throw new Error('RESTRICTED')
  }
  if (
    rootType !== ref.entityType ||
    rootId !== ref.entityId ||
    !Array.isArray(retention) ||
    retention.length !== 3 ||
    retention[0] !== 'source' ||
    retention[1] !== rootId ||
    (retention[2] !== null && (!Number.isSafeInteger(retention[2]) || retention[2] <= Date.now()))
  )
    throw new Error('RESTRICTED')
  return { rootType: rootType as 'source' | 'note', rootId, lifecycle }
}
export function authorizePreviewRevision(
  connection: Database.Database,
  vaultId: string,
  ref: SourceRef,
  revisionId: string,
  live?: { access: KnowledgeAccess; conversationId?: string }
): PreviewRevisionAuthority {
  const request = {
    rootRef: ref,
    purpose: 'local_preview' as const,
    sink: { type: 'local' as const },
    conversationId: live?.conversationId ?? null
  }
  const scope = live ? live.access.storedReadScope(request, revisionId) : publicLocalPreviewScope(connection, vaultId, ref, revisionId)
  if (!scope) throw new Error('RESTRICTED')
  const policy = connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }
  const check = () => {
    assertKnowledgeConnection(connection)
    const now = connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }
    if (now.epoch !== policy.epoch) throw new Error('PERMISSION_CHANGED')
    const current = live ? live.access.storedReadScope(request, revisionId) : publicLocalPreviewScope(connection, vaultId, ref, revisionId)
    if (!current || JSON.stringify(current) !== JSON.stringify(scope)) throw new Error('RESTRICTED')
  }
  return issuePreviewRevisionAuthority(revisionId, { connection, vaultId, scope, check })
}
